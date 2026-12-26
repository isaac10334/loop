//! Headless, grant-free project-owned WIT. Cargo is still trusted local execution.
mod panel;
mod values;
pub(crate) use panel::serve_panel;

use crate::{
    dev::{self, Manifest},
    sha256_bytes,
};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};
use wasmtime::{
    Config, Engine, Store, StoreLimits, StoreLimitsBuilder,
    component::{Component, Linker, Val},
};
use wit_parser::{FunctionKind, Resolve, WorldItem};

const MAX_FUEL: u64 = 8_000_000_000;
const JSON_BYTES: u64 = 256 * 1024;
const COMPONENT_BYTES: u64 = 32 * 1024 * 1024;

#[derive(clap::Args)]
pub struct Invocation {
    #[arg(long, value_delimiter = ',', default_value = "refresh")]
    pub actions: Vec<String>,
    /// JSON call {"export":"interface#function","args":{...}} for a grant-free custom world.
    #[arg(long, requires="headless", conflicts_with_all=["actions","writable","config","target","instance","profile","port","trust_local_config","approve_tools","scope","brush","brush_sha256","trace","checkpoint","save_checkpoint","smoke","measure","screenshot","hold_ms","offscreen","record_interaction","replay_interaction"])]
    pub wit_input: Option<PathBuf>,
    /// Tighten the manifest fuel ceiling for this custom call.
    #[arg(long, requires = "wit_input")]
    pub max_fuel: Option<u64>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Profile {
    pub(crate) wit: PathBuf,
    world: String,
    max_fuel: u64,
    #[serde(default)]
    wasi: Wasi,
}

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Wasi {
    #[default]
    Deny,
    Trap,
}

impl Profile {
    pub(crate) fn moonbit(world: &str) -> Self {
        Self {
            wit: "component/wit/contract.wit".into(),
            world: world.into(),
            max_fuel: 30_000_000,
            wasi: Wasi::Deny,
        }
    }

    pub(crate) fn denies_wasi(&self, world: &str) -> bool {
        self.world == world && matches!(self.wasi, Wasi::Deny)
    }

    pub fn validate(&self) -> Result<()> {
        ensure!(
            (1..=MAX_FUEL).contains(&self.max_fuel),
            "E_WIT_FUEL: max_fuel must be in 1..={MAX_FUEL}"
        );
        ensure!(
            self.wit.extension().is_some_and(|x| x == "wit")
                && self
                    .wit
                    .components()
                    .all(|p| matches!(p, std::path::Component::Normal(_))),
            "E_WIT_PATH: expected a relative .wit file under the project"
        );
        ensure!(!self.world.is_empty(), "E_WIT_WORLD: expected world name");
        Ok(())
    }
    fn fuel(&self, limit: Option<u64>) -> Result<u64> {
        let fuel = limit.unwrap_or(self.max_fuel);
        ensure!(
            (1..=self.max_fuel).contains(&fuel),
            "E_WIT_FUEL: requested budget must be positive and cannot exceed manifest max_fuel"
        );
        Ok(fuel)
    }
}

fn read(path: &Path, limit: u64) -> Result<Vec<u8>> {
    ensure!(
        path.is_file(),
        "E_WIT_FILE: expected file {}",
        path.display()
    );
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(limit + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= limit,
        "E_WIT_BUDGET: {} exceeds {limit} bytes",
        path.display()
    );
    Ok(bytes)
}

struct Contract {
    identity: String,
    digest: String,
    exports: BTreeSet<String>,
    resolve: Resolve,
    world: wit_parser::WorldId,
    wasi: Wasi,
}

impl Contract {
    fn read(root: &Path, m: &Manifest) -> Result<Self> {
        Self::parse(root, m, false)
    }

    fn parse(root: &Path, m: &Manifest, building: bool) -> Result<Self> {
        let profile = m
            .runtime
            .as_ref()
            .context("E_WIT_PROFILE: expected custom [runtime]")?;
        let root = root.canonicalize()?;
        let file = root
            .join(&profile.wit)
            .canonicalize()
            .context("E_WIT_PATH: missing contract")?;
        ensure!(file.starts_with(&root), "E_WIT_PATH: outside project");
        let bytes = read(&file, JSON_BYTES)?;
        let mut resolve = Resolve::default();
        let package = resolve
            .push_str("contract.wit", std::str::from_utf8(&bytes)?)
            .context("E_WIT_WORLD: invalid single-file WIT")?;
        let world = *resolve.packages[package]
            .worlds
            .get(&profile.world)
            .context("E_WIT_WORLD: no such world in contract")?;
        let identity = resolve.id_of_name(package, &profile.world);
        ensure!(
            resolve.packages[package].name.version.is_some() && identity == m.bindings,
            "E_WIT_WORLD: expected versioned bindings = {identity}"
        );
        let declared = &resolve.worlds[world];
        ensure!(
            declared.imports.is_empty()
                || (building
                    && identity == dev::moonbit::PARENT
                    && bytes == panel::contract("parent")?.as_bytes()),
            "E_WIT_GRANTS: custom worlds must not declare imports"
        );
        let mut exports = BTreeSet::new();
        for (key, item) in &declared.exports {
            let name = resolve.name_world_key(key);
            match item {
                WorldItem::Function(f) if matches!(f.kind, FunctionKind::Freestanding) => {
                    exports.insert(name);
                }
                WorldItem::Interface { id, .. } => {
                    for (function, f) in &resolve.interfaces[*id].functions {
                        ensure!(
                            matches!(f.kind, FunctionKind::Freestanding),
                            "E_WIT_PROFILE: synchronous freestanding functions only"
                        );
                        exports.insert(format!("{name}#{function}"));
                    }
                }
                _ => bail!("E_WIT_PROFILE: synchronous functions or interfaces only"),
            }
        }
        ensure!(!exports.is_empty(), "E_WIT_WORLD: no callable exports");
        Ok(Self {
            identity,
            digest: sha256_bytes(&bytes),
            exports,
            resolve,
            world,
            wasi: profile.wasi,
        })
    }

    fn verify(&mut self, bytes: &[u8]) -> Result<Vec<String>> {
        let wit_component::DecodedWasm::Component(actual, root) =
            wit_component::decode(bytes).context("E_WIT_COMPONENT: cannot decode candidate")?
        else {
            bail!("E_WIT_COMPONENT: expected an executable component")
        };
        let imports = actual.worlds[root]
            .imports
            .keys()
            .map(|key| actual.name_world_key(key))
            .collect::<Vec<_>>();
        for import in &imports {
            ensure!(
                matches!(self.wasi, Wasi::Trap) && import.starts_with("wasi:"),
                "E_WIT_GRANTS: denied import {import}"
            );
        }
        if !imports.is_empty() {
            // Rust's wasip2 adapter can retain unused WASI imports even when
            // the project WIT imports nothing. Include just those requirements
            // in structural validation; the runtime below never links WASI.
            let remap = self
                .resolve
                .merge(actual)
                .context("E_WIT_WORLD: incompatible component interfaces")?;
            let mapped =
                remap.worlds[root.index()].context("E_WIT_WORLD: missing candidate world")?;
            self.resolve.worlds[self.world].imports = self.resolve.worlds[mapped].imports.clone();
        }
        wit_component::targets(&self.resolve, self.world, bytes)
            .context("E_WIT_WORLD: artifact does not implement the declared exports")?;
        Ok(imports)
    }
}

pub fn check_artifact(mut file: fs::File, dir: &Path, expected: &Path) -> Result<()> {
    use std::io::{BufRead, BufReader, Seek};
    file.rewind()?;
    let manifest = dir.join("Cargo.toml").canonicalize()?;
    let expected = expected
        .canonicalize()
        .context("E_WIT_ARTIFACT: expected manifest-named Wasm cdylib")?;
    for message in BufReader::new(file).lines() {
        let message: Value = serde_json::from_str(&message?)?;
        if message["reason"] == "compiler-artifact"
            // Cargo reports both outputs together when a guest also exports an rlib.
            && message["target"]["crate_types"].as_array().is_some_and(|types| {
                match types.as_slice() {
                    [one] => one == "cdylib",
                    [a, b] => (a == "cdylib" && b == "rlib") || (a == "rlib" && b == "cdylib"),
                    _ => false,
                }
            })
            && message["manifest_path"]
                .as_str()
                .and_then(|p| Path::new(p).canonicalize().ok())
                .as_ref()
                == Some(&manifest)
            && message["filenames"].as_array().is_some_and(|names| {
                names
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|p| Path::new(p).canonicalize().ok().as_ref() == Some(&expected))
            })
        {
            return Ok(());
        }
    }
    bail!("E_WIT_ARTIFACT: this build did not emit the expected root cdylib")
}

#[test]
fn mixed_library_still_requires_a_root_wasm_artifact() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let manifest = root.join("Cargo.toml");
    let other = root.join("other.toml");
    let wasm = root.join("app.wasm");
    let rlib = root.join("libapp.rlib");
    for path in [&manifest, &other, &wasm, &rlib] {
        fs::write(path, [])?;
    }
    let check = |types: Value, source: &Path, files: Value| -> Result<()> {
        let mut log = tempfile::tempfile()?;
        serde_json::to_writer(
            &mut log,
            &json!({
                "reason": "compiler-artifact", "target": {"crate_types": types},
                "manifest_path": source, "filenames": files, "fresh": true
            }),
        )?;
        check_artifact(log, root, &wasm)
    };
    let both = json!(["cdylib", "rlib"]);
    check(json!(["cdylib"]), &manifest, json!([wasm]))?;
    check(both.clone(), &manifest, json!([rlib, wasm]))?;
    check(json!(["rlib", "cdylib"]), &manifest, json!([wasm, rlib]))?;
    for rejected in [
        check(both.clone(), &other, json!([wasm])),
        check(both, &manifest, json!([rlib])),
        check(json!(["rlib"]), &manifest, json!([wasm])),
        check(json!(["cdylib", "bin"]), &manifest, json!([wasm])),
    ] {
        assert!(rejected.unwrap_err().to_string().contains("E_WIT_ARTIFACT"));
    }
    Ok(())
}

pub(crate) fn moonbit_contract(root: &Path, manifest: &Manifest) -> Result<Vec<u8>> {
    let contract = Contract::parse(root, manifest, true)?;
    let bytes = read(
        &root.join(&manifest.runtime.as_ref().unwrap().wit),
        JSON_BYTES,
    )?;
    ensure!(
        sha256_bytes(&bytes) == contract.digest,
        "E_STALE_INPUT: contract changed"
    );
    Ok(bytes)
}

pub(crate) fn moonbit_component(
    root: &Path,
    manifest: &Manifest,
    wit: &[u8],
    mut core: Vec<u8>,
) -> Result<Vec<u8>> {
    let mut contract = Contract::parse(root, manifest, true)?;
    ensure!(
        sha256_bytes(wit) == contract.digest,
        "E_STALE_INPUT: contract changed during build"
    );
    wit_component::embed_component_metadata(
        &mut core,
        &contract.resolve,
        contract.world,
        wit_component::StringEncoding::UTF16,
    )?;
    let component = wit_component::ComponentEncoder::default()
        .module(&core)?
        .validate(true)
        .encode()?;
    if contract.identity == dev::moonbit::PARENT {
        panel::verify(&component, true)?;
    } else {
        contract.verify(&component)?;
    }
    Ok(component)
}

pub fn verify(root: &Path, manifest: &Manifest, component: &Path) -> Result<()> {
    Contract::read(root, manifest)?.verify(&read(component, COMPONENT_BYTES)?)?;
    Ok(())
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Call {
    export: String,
    args: Value,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Case {
    call: Call,
    expect: Value,
}

struct Program {
    component: Component,
    linker: Linker<StoreLimits>,
    source: Value,
    allowed: BTreeSet<String>,
    fuel: u64,
    _interrupt: Interrupt,
}

fn active() -> Result<()> {
    ensure!(
        !dev::cancellation_requested(),
        "E_WIT_CANCELLED: invocation cancelled"
    );
    Ok(())
}

struct Interrupt {
    stop: std::sync::mpsc::Sender<()>,
    worker: Option<std::thread::JoinHandle<()>>,
}
impl Interrupt {
    fn start(engine: &Engine) -> Result<Self> {
        let (stop, rx) = std::sync::mpsc::channel();
        let engine = engine.clone();
        let worker = std::thread::Builder::new().spawn(move || {
            while matches!(
                rx.recv_timeout(std::time::Duration::from_millis(25)),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout)
            ) {
                if dev::cancellation_requested() {
                    engine.increment_epoch();
                    break;
                }
            }
        })?;
        Ok(Self {
            stop,
            worker: Some(worker),
        })
    }
}
impl Drop for Interrupt {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
fn compile(bytes: &[u8]) -> Result<(Engine, Component)> {
    let mut config = Config::new();
    config
        .wasm_component_model(true)
        .consume_fuel(true)
        .epoch_interruption(true)
        .relaxed_simd_deterministic(true)
        .cranelift_nan_canonicalization(true);
    let engine = Engine::new(&config)?;
    let component = Component::from_binary(&engine, bytes)
        .map_err(|err| anyhow::anyhow!("E_WIT_COMPONENT: compilation failed: {err:#}"))?;
    Ok((engine, component))
}

fn limited_store(engine: &Engine, fuel: u64) -> Result<Store<StoreLimits>> {
    let limits = StoreLimitsBuilder::new()
        .memory_size(32 * 1024 * 1024)
        .memories(2)
        .instances(32)
        .tables(8)
        .table_elements(65536)
        .build();
    let mut store = Store::new(engine, limits);
    store.limiter(|limits| limits);
    store.set_hostcall_fuel(values::TRANSFER_BYTES);
    store.set_fuel(fuel)?;
    store.set_epoch_deadline(1);
    active()?;
    Ok(store)
}

impl Program {
    fn load(mut contract: Contract, path: &Path, fuel: u64) -> Result<Self> {
        let bytes = read(path, COMPONENT_BYTES)?;
        let imports = contract.verify(&bytes)?;
        let source = json!({
            "world":contract.identity,"witSha256":contract.digest,"componentSha256":sha256_bytes(&bytes),
            "grants":"none","wasi":contract.wasi,"trappedImports":imports,"maxFuel":fuel,
        });
        let (engine, component) = compile(&bytes)?;
        let mut linker = Linker::new(&engine);
        if matches!(contract.wasi, Wasi::Trap) {
            // Dynamic trap stubs lift parameters before denying the call. Check
            // every stub, even unused ones, before any guest initializer runs.
            values::check_trap_imports(&component)?;
            linker
                .define_unknown_imports_as_traps(&component)
                .map_err(|err| {
                    anyhow::anyhow!("E_WIT_GRANTS: cannot trap adapter imports: {err:#}")
                })?;
        }
        Ok(Self {
            component,
            linker,
            source,
            allowed: contract.exports,
            _interrupt: Interrupt::start(&engine)?,
            fuel,
        })
    }

    fn invoke(&self, call: &Call, reference: Option<&Value>) -> Result<(Value, Option<bool>)> {
        active()?;
        ensure!(
            self.allowed.contains(&call.export),
            "E_WIT_EXPORT: not declared in selected world: {}",
            call.export
        );
        // No ambient context or host handles. Each case starts from scratch,
        // with a single fuel account for initialization, call and cleanup.
        let mut store = limited_store(self.component.engine(), self.fuel)?;
        let instance = self
            .linker
            .instantiate(&mut store, &self.component)
            .map_err(trap)?;
        let func = if let Some((interface, name)) = call.export.split_once('#') {
            let parent = instance
                .get_export_index(&mut store, None, interface)
                .context("E_WIT_EXPORT: missing interface")?;
            let index = instance
                .get_export_index(&mut store, Some(&parent), name)
                .context("E_WIT_EXPORT: missing function")?;
            instance.get_func(&mut store, index)
        } else {
            instance.get_func(&mut store, call.export.as_str())
        }
        .context("E_WIT_EXPORT: not a function")?;
        let ty = func.ty(&store);
        // This can only tighten the stub-safe ceiling. Wasmtime 48 runs
        // post-return inside Func::call with the same store settings.
        store.set_hostcall_fuel(values::transfer_limit(&ty)?);
        let args =
            values::args(&ty, &call.args).context("E_WIT_INPUT: typed arguments rejected")?;
        let expected = reference
            .map(|v| values::expected(&ty, v))
            .transpose()
            .context("E_WIT_CASES: invalid typed expectation")?;
        let mut results = vec![Val::Bool(false); ty.results().len()];
        func.call(&mut store, &args, &mut results).map_err(trap)?;
        let result = match results.as_slice() {
            [] => Value::Null,
            [item] => values::output(item)?,
            _ => bail!("E_WIT_PROFILE: multiple results not supported"),
        };
        let consumed = self.fuel - store.get_fuel()?;
        active()?;
        Ok((
            json!({"call":call,"result":result,"fuelUsed":consumed}),
            expected.map(|reference| reference == results),
        ))
    }
}

fn trap(error: wasmtime::Error) -> anyhow::Error {
    if let Err(cancel) = active() {
        return cancel;
    }
    if matches!(
        error.downcast_ref::<wasmtime::Trap>(),
        Some(wasmtime::Trap::OutOfFuel)
    ) {
        anyhow::anyhow!("E_WIT_FUEL: invocation exhausted fuel")
    } else {
        anyhow::anyhow!("E_WIT_TRAP: {error:#}")
    }
}

pub(crate) fn receipt(report: Value) -> Result<String> {
    let digest = sha256_bytes(&serde_json::to_vec(&report)?);
    let text = serde_json::to_string(&json!({"receipt":report,"sha256":digest}))?;
    ensure!(
        text.len() <= 1024 * 1024,
        "E_WIT_BUDGET: receipt exceeds 1 MiB"
    );
    active()?;
    Ok(text)
}

fn emit(report: Value, out: Option<&Path>) -> Result<()> {
    let text = receipt(report)?;
    if let Some(path) = out {
        let mut file = tempfile::NamedTempFile::new_in(
            path.parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new(".")),
        )?;
        file.write_all(text.as_bytes())?;
        active()?;
        file.persist_noclobber(path)
            .context("E_WIT_OUTPUT: expected a new receipt path")?;
    }
    println!("{text}");
    Ok(())
}

pub(crate) fn read_call_input(path: &Path) -> Result<Vec<u8>> {
    read(path, JSON_BYTES)
}

pub fn run(root: &Path, offline: bool, input: &Path, limit: Option<u64>) -> Result<()> {
    let manifest = Manifest::parse(
        &crate::tasks::literal(root, "loop.toml")?.context("E_WIT_PROFILE: missing loop.toml")?,
    )?;
    let contract = Contract::read(root, &manifest)?;
    let fuel = manifest.runtime.as_ref().unwrap().fuel(limit)?;
    let value = loop_core::json::decode_strict_json(&read_call_input(input)?)
        .context("E_WIT_INPUT: invalid JSON")?;
    ensure!(value.is_object(), "E_WIT_INPUT: expected a call object");
    let call: Call =
        serde_json::from_value(value).context("E_WIT_INPUT: expected export and args")?;
    let path = dev::build(root, false, false, offline)?;
    let program = Program::load(contract, &path, fuel)?;
    let (observation, _) = program.invoke(&call, None)?;
    emit(
        json!({"schemaVersion":1,"profile":"wit-call","source":program.source,"observation":observation}),
        None,
    )
}

pub fn oracle(
    root: &Path,
    candidate: &Path,
    cases: &Path,
    limit: Option<u64>,
    out: Option<&Path>,
) -> Result<()> {
    let report = judge(root, candidate, cases, limit)?;
    let passed = report["passed"] == true;
    emit(report, out)?;
    ensure!(
        passed,
        "E_WIT_MISMATCH: custom output differed from reference"
    );
    Ok(())
}

pub(crate) fn judge(
    root: &Path,
    candidate: &Path,
    cases: &Path,
    limit: Option<u64>,
) -> Result<Value> {
    let manifest = Manifest::parse(
        &crate::tasks::literal(root, "loop.toml")?.context("E_WIT_PROFILE: missing loop.toml")?,
    )?;
    let contract = Contract::read(root, &manifest)?;
    let fuel = manifest.runtime.as_ref().unwrap().fuel(limit)?;
    let bytes = read(cases, JSON_BYTES)?;
    let value = loop_core::json::decode_strict_json(&bytes).context("E_WIT_CASES: invalid JSON")?;
    ensure!(
        value
            .as_array()
            .is_some_and(|cases| cases.iter().all(|v| v.is_object() && v["call"].is_object())),
        "E_WIT_CASES: expected case and call objects"
    );
    let cases: Vec<Case> = serde_json::from_value(value)
        .context("E_WIT_CASES: expected an array of call and expect pairs")?;
    ensure!(
        (1..=32).contains(&cases.len()),
        "E_WIT_CASES: expected 1..=32 cases"
    );
    let program = Program::load(contract, candidate, fuel)?;
    let mut observations = Vec::new();
    let mut passed = true;
    let mut size = 0;
    for (index, case) in cases.iter().enumerate() {
        let (observed, expected) = program
            .invoke(&case.call, Some(&case.expect))
            .with_context(|| format!("case {index}"))?;
        let same = expected.context("E_WIT_CASES: missing comparison")?;
        passed &= same;
        let row = json!({"index":index,"passed":same,"observation":observed,"expect":case.expect});
        size += serde_json::to_vec(&row)?.len();
        ensure!(
            size <= 1024 * 1024,
            "E_WIT_BUDGET: oracle output exceeds 1 MiB"
        );
        observations.push(row);
    }
    Ok(
        json!({"schemaVersion":1,"profile":"wit-cases","source":program.source,
        "casesSha256":sha256_bytes(&bytes),"passed":passed,"cases":observations}),
    )
}
