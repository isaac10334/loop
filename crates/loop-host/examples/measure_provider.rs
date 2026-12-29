use anyhow::{Context, Result, anyhow, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{env, ffi::OsStr, fs::File, io::Read, time::Instant};
use wasmtime::component::{
    Component, ComponentExportIndex, Linker, TypedFunc,
    types::{ComponentItem, Type},
};
use wasmtime::{Config, Engine, Store, StoreLimits, StoreLimitsBuilder};

const INTERFACE: &str = "sample:measure/scale@1.0.0";
const FUEL: u64 = 2_000_000_000;
const MEMORY: usize = 512 << 20;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Vectors {
    version: u32,
    cases: Vec<Case>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Case {
    input: u32,
    expected: Outcome,
}
#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Outcome {
    Ok(u32),
    Err(u32),
}

fn read(path: &OsStr, cap: u64) -> Result<Vec<u8>> {
    let file = File::open(path)?;
    ensure!(file.metadata()?.is_file(), "regular file required");
    let mut bytes = Vec::new();
    file.take(cap + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= cap, "input exceeds {cap} bytes");
    Ok(bytes)
}

fn validate(engine: &Engine, component: &Component) -> Result<ComponentExportIndex> {
    let ty = component.component_type();
    ensure!(ty.imports(engine).len() == 0, "imports denied");
    // Enumerate exact names before lookup, which can match compatible versions.
    let mut exports = ty.exports(engine);
    ensure!(exports.len() == 1, "expected only {INTERFACE}");
    let (name, item) = exports.next().context("missing interface")?;
    ensure!(name == INTERFACE, "unexpected export {name}");
    let ComponentItem::ComponentInstance(scale) = item.ty else {
        bail!("expected interface")
    };
    let mut members = scale.exports(engine);
    ensure!(members.len() == 1, "expected only double");
    let Some(("double", member)) = members.next() else {
        bail!("missing double")
    };
    let ComponentItem::ComponentFunc(f) = member.ty else {
        bail!("expected function")
    };
    ensure!(
        !f.async_() && f.params().eq([("value", Type::U32)]),
        "expected synchronous double(value: u32)"
    );
    let mut results = f.results();
    ensure!(
        results.len() == 1
            && matches!(results.next(), Some(Type::Result(r)) if r.ok() == Some(Type::U32) && r.err() == Some(Type::U32)),
        "expected result<u32, u32>"
    );
    let interface = component
        .get_export_index(None, INTERFACE)
        .context("missing interface index")?;
    component
        .get_export_index(Some(&interface), "double")
        .context("missing double index")
}

type Double = TypedFunc<(u32,), (std::result::Result<u32, u32>,)>;
struct Session(Option<(Store<StoreLimits>, Double)>);

impl Session {
    fn invoke(&mut self, value: u32) -> Result<Outcome> {
        let (store, func) = self.0.as_mut().context("session disposed")?;
        let (result,) = func.call(store, (value,)).map_err(runtime)?;
        Ok(match result {
            Ok(x) => Outcome::Ok(x),
            Err(x) => Outcome::Err(x),
        })
    }
    fn dispose(&mut self) {
        drop(self.0.take());
    }
}

fn runtime(error: wasmtime::Error) -> anyhow::Error {
    anyhow!("{error:#}")
}
fn ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}

fn main() -> Result<()> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let [artifact, pin] = args.as_slice() else {
        bail!("usage: measure_provider <artifact.wasm> <sha256:...> < vectors.json")
    };
    let bytes = read(artifact, 32 << 20)?;
    let actual = format!("sha256:{:x}", Sha256::digest(&bytes));
    ensure!(
        pin.to_str() == Some(actual.as_str()),
        "artifact pin mismatch"
    );
    let mut corpus = Vec::new();
    std::io::stdin()
        .lock()
        .take((64 << 10) + 1)
        .read_to_end(&mut corpus)?;
    ensure!(corpus.len() <= 64 << 10, "vector file exceeds 64 KiB");
    let vectors: Vectors = serde_json::from_slice(&corpus)?;
    ensure!(
        vectors.version == 1
            && (2..=256).contains(&vectors.cases.len())
            && vectors
                .cases
                .iter()
                .any(|c| matches!(c.expected, Outcome::Ok(_)))
            && vectors
                .cases
                .iter()
                .any(|c| matches!(c.expected, Outcome::Err(_))),
        "expected version 1 and 2..=256 cases covering both outcomes"
    );
    let first = &vectors.cases[0];

    let mut config = Config::new();
    config
        .wasm_component_model(true)
        .consume_fuel(true)
        .cranelift_opt_level(wasmtime::OptLevel::None);
    let engine = Engine::new(&config).map_err(runtime)?;
    let start = Instant::now();
    let component = Component::from_binary(&engine, &bytes).map_err(runtime)?;
    let compile_ms = ms(start);
    let index = validate(&engine, &component)?;
    let limits = StoreLimitsBuilder::new()
        .memory_size(MEMORY)
        .memories(4)
        .table_elements(100_000)
        .tables(8)
        .instances(32)
        .trap_on_grow_failure(true)
        .build();
    let mut store = Store::new(&engine, limits);
    store.limiter(|limits| limits);
    store.set_fuel(FUEL).map_err(runtime)?;
    let linker = Linker::new(&engine);
    let cold = Instant::now();
    let instance = linker
        .instantiate(&mut store, &component)
        .map_err(runtime)?;
    let double: Double = instance
        .get_typed_func(&mut store, &index)
        .map_err(runtime)?;
    let mut session = Session(Some((store, double)));
    let instantiate_ms = ms(cold);
    let call = Instant::now();
    let initial = session.invoke(first.input)?;
    let first_call_ms = ms(call);
    let cold_ms = ms(cold);
    ensure!(
        initial == first.expected,
        "cold result mismatch: {initial:?}"
    );

    let mut results = Vec::with_capacity(vectors.cases.len());
    let warm = Instant::now();
    for case in &vectors.cases {
        results.push(session.invoke(case.input)?);
    }
    let warm_ms = ms(warm);
    for (case, outcome) in vectors.cases.iter().zip(&results) {
        ensure!(
            outcome == &case.expected,
            "warm result mismatch for {}: {outcome:?}",
            case.input
        );
    }
    session.dispose();
    ensure!(
        matches!(session.invoke(first.input), Err(e) if e.to_string() == "session disposed"),
        "expected refusal after disposal"
    );
    println!(
        "{}",
        json!({
            "sha256": actual, "interface": INTERFACE, "initial": initial, "results": results,
            "compileMs": compile_ms, "instantiateMs": instantiate_ms, "firstCallMs": first_call_ms,
            "coldMs": cold_ms, "warmMs": warm_ms, "warmCalls": results.len(),
            "disposed": true, "refusedAfterDispose": true, "fuelBudget": FUEL, "memoryBytesPerMemory": MEMORY
        })
    );
    Ok(())
}
