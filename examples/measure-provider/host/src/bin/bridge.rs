//! One synchronous service edge. Only the host can stage or publish a binding.
use anyhow::{Context, Result, anyhow, bail, ensure};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env,
    fs::File,
    io::Read,
    path::Path,
    sync::{Arc, Weak},
};
use wasmtime::component::{
    Component, Linker, TypedFunc,
    types::{ComponentItem, Type},
};
use wasmtime::{Config, Engine, Store, StoreLimits, StoreLimitsBuilder};

const SCALE: &str = "sample:measure/scale@1.0.0";
type Outcome = Result<u32, u32>;
type Call = TypedFunc<(u32,), (Outcome,)>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    pins: BTreeMap<String, String>,
    inputs: Vec<u32>,
}

fn runtime(error: wasmtime::Error) -> anyhow::Error {
    anyhow!("{error:#}")
}

fn read(reader: impl Read, max: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader.take(max + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= max, "input too large");
    Ok(bytes)
}

fn load(engine: &Engine, dir: &Path, name: &str, pin: &str) -> Result<Component> {
    let bytes = read(File::open(dir.join(format!("{name}.wasm")))?, 32 << 20)?;
    ensure!(
        format!("sha256:{:x}", Sha256::digest(&bytes)) == pin,
        "artifact pin mismatch"
    );
    Component::from_binary(engine, &bytes).map_err(runtime)
}

fn signature(item: ComponentItem) -> Result<()> {
    let ComponentItem::ComponentFunc(f) = item else {
        bail!("expected function")
    };
    let mut results = f.results();
    ensure!(
        !f.async_()
            && f.params().eq([("value", Type::U32)])
            && results.len() == 1
            && matches!(results.next(), Some(Type::Result(r)) if r.ok() == Some(Type::U32) && r.err() == Some(Type::U32)),
        "unexpected signature"
    );
    Ok(())
}

// Wasmtime lookup alone can accept a semver-compatible name.
fn scale(engine: &Engine, name: &str, item: ComponentItem) -> Result<()> {
    ensure!(name == SCALE, "wrong service");
    let ComponentItem::ComponentInstance(interface) = item else {
        bail!("expected interface")
    };
    let mut members = interface.exports(engine);
    ensure!(members.len() == 1, "expected only double");
    let Some(("double", f)) = members.next() else {
        bail!("expected double")
    };
    signature(f.ty)
}

fn limits() -> StoreLimits {
    StoreLimitsBuilder::new()
        .memory_size(512 << 20)
        .memories(4)
        .table_elements(100_000)
        .tables(8)
        .instances(32)
        .trap_on_grow_failure(true)
        .build()
}

enum Service {
    Guest(Store<StoreLimits>, Call),
    Trusted,
}

fn start(engine: &Engine, component: &Component) -> Result<Service> {
    let ty = component.component_type();
    ensure!(ty.imports(engine).len() == 0, "imports denied");
    let mut exports = ty.exports(engine);
    ensure!(exports.len() == 1, "expected one export");
    let (name, export) = exports.next().context("missing interface")?;
    scale(engine, name, export.ty)?;
    let interface = component
        .get_export_index(None, SCALE)
        .context("missing scale")?;
    let index = component
        .get_export_index(Some(&interface), "double")
        .context("missing double")?;
    let mut store = Store::new(engine, limits());
    store.limiter(|limits| limits);
    store.set_fuel(2_000_000_000).map_err(runtime)?;
    // No provider inherits the consumer's linker, store, or dependency grant.
    let instance = Linker::new(engine)
        .instantiate(&mut store, component)
        .map_err(|e| {
            if matches!(
                e.downcast_ref::<wasmtime::Trap>(),
                Some(wasmtime::Trap::UnreachableCodeReached)
            ) {
                anyhow!("startup trap")
            } else {
                runtime(e)
            }
        })?;
    let double = instance
        .get_typed_func(&mut store, index)
        .map_err(runtime)?;
    Ok(Service::Guest(store, double))
}

struct Binding {
    name: &'static str,
    identity: Arc<()>,
    service: Service,
    invoked: bool,
}

impl Binding {
    fn invoke(&mut self, value: u32) -> wasmtime::Result<(Outcome,)> {
        self.invoked = true;
        match &mut self.service {
            Service::Trusted => Ok((value.checked_mul(2).ok_or(value),)),
            Service::Guest(store, call) => call.call(store, (value,)),
        }
    }
}

#[derive(Default)]
struct Route {
    limits: StoreLimits,
    selected: Option<Binding>,
    pending: Option<Binding>,
    expected_input: Option<u32>,
    closed: bool,
}

impl Route {
    fn select(
        &mut self,
        name: &'static str,
        candidates: &[(&str, &Component)],
        engine: &Engine,
    ) -> Result<Weak<()>> {
        ensure!(!self.closed, "closed");
        let mut matches = candidates.iter().filter(|(id, _)| *id == name);
        let first = matches.next();
        ensure!(matches.next().is_none(), "ambiguous");
        let service = match (name, first) {
            ("trusted", None) => Service::Trusted,
            ("trusted", Some(_)) => bail!("ambiguous"),
            (_, Some((_, component))) => start(engine, component)?,
            (_, None) => bail!("unknown provider"),
        };
        let identity = Arc::new(());
        let ticket = Arc::downgrade(&identity);
        self.selected = Some(Binding {
            name,
            identity,
            service,
            invoked: false,
        });
        Ok(ticket)
    }

    // Admission moves the owner into the only in-flight slot. Publication
    // can replace selected without redirecting that call or queuing more.
    fn admit(&mut self, ticket: &Weak<()>, value: u32) -> Result<()> {
        ensure!(!self.closed, "closed");
        ensure!(self.pending.is_none(), "busy");
        let binding = self.selected.as_ref().context("no selection")?;
        ensure!(
            Weak::ptr_eq(ticket, &Arc::downgrade(&binding.identity)),
            "stale"
        );
        self.pending = self.selected.take();
        self.expected_input = Some(value);
        Ok(())
    }

    fn dispatch(&mut self, value: u32) -> wasmtime::Result<(Outcome,)> {
        if self.closed || self.expected_input != Some(value) {
            return Err(wasmtime::Error::msg("unauthorized call"));
        }
        self.expected_input = None;
        let binding = self
            .pending
            .as_mut()
            .ok_or_else(|| wasmtime::Error::msg("no admission"))?;
        binding.invoke(value)
    }

    fn finish(&mut self) -> Result<&'static str> {
        let mut binding = self.pending.take().context("missing admission")?;
        ensure!(self.expected_input.is_none(), "consumer skipped service");
        ensure!(binding.invoked, "reserved provider did not run");
        binding.invoked = false;
        let name = binding.name;
        if !self.closed && self.selected.is_none() {
            self.selected = Some(binding);
        }
        Ok(name)
    }

    fn close(&mut self) {
        self.closed = true;
        self.expected_input = None;
        self.selected = None;
        self.pending = None;
    }
}

fn consumer(engine: &Engine, component: &Component) -> Result<(Store<Route>, Call)> {
    let ty = component.component_type();
    let mut imports = ty.imports(engine);
    ensure!(imports.len() == 1, "expected one import");
    let (name, import) = imports.next().context("missing scale")?;
    scale(engine, name, import.ty)?;
    let mut exports = ty.exports(engine);
    ensure!(exports.len() == 1, "expected one export");
    let Some(("run", run)) = exports.next() else {
        bail!("expected run")
    };
    signature(run.ty)?;
    let mut linker = Linker::<Route>::new(engine);
    linker
        .instance(SCALE)
        .map_err(runtime)?
        .func_wrap("double", |mut cx, (value,): (u32,)| {
            cx.data_mut().dispatch(value)
        })
        .map_err(runtime)?;
    let mut store = Store::new(
        engine,
        Route {
            limits: limits(),
            ..Route::default()
        },
    );
    store.limiter(|route| &mut route.limits);
    store.set_fuel(1_000_000).map_err(runtime)?;
    let instance = linker.instantiate(&mut store, component).map_err(runtime)?;
    let run = instance
        .get_typed_func(&mut store, "run")
        .map_err(runtime)?;
    Ok((store, run))
}

fn refused<T>(result: Result<T>, reason: &str) -> Result<()> {
    match result {
        Ok(_) => bail!("expected refusal: {reason}"),
        Err(error) => {
            ensure!(
                error.to_string() == reason,
                "expected {reason}, got {error}"
            );
            Ok(())
        }
    }
}

fn main() -> Result<()> {
    let dir = env::args_os().nth(1).context("usage: bridge DIR")?;
    let request: Request = serde_json::from_slice(&read(std::io::stdin().lock(), 64 << 10)?)?;
    ensure!(
        (2..=256).contains(&request.inputs.len()),
        "expected 2..=256 inputs"
    );
    let mut config = Config::new();
    config
        .wasm_component_model(true)
        .consume_fuel(true)
        .cranelift_opt_level(wasmtime::OptLevel::None);
    let engine = Engine::new(&config).map_err(runtime)?;
    let pinned = |name: &str, key: &str| {
        load(
            &engine,
            Path::new(&dir),
            name,
            request.pins.get(key).context("missing pin")?,
        )
    };
    let (mut store, run) = consumer(&engine, &pinned("consumer", "consumer")?)?;
    let rust = pinned("rust", "rust")?;
    let ts = pinned("typescript", "typescript")?;
    let catalog = [("rust", &rust), ("typescript", &ts)];
    let route = store.data_mut();
    let mut ticket = route.select("rust", &catalog, &engine)?;
    refused(pinned("rust", "typescript"), "artifact pin mismatch")?;
    refused(
        route.select("absent", &catalog, &engine),
        "unknown provider",
    )?;
    refused(
        route.select("rust", &[("rust", &rust), ("rust", &ts)], &engine),
        "ambiguous",
    )?;
    for (name, reason) in [
        ("wrong", "wrong service"),
        ("clock", "imports denied"),
        ("shape", "unexpected signature"),
        ("trap", "startup trap"),
    ] {
        let candidate = pinned(name, name)?;
        refused(route.select(name, &[(name, &candidate)], &engine), reason)?;
    }

    let mut receipts = Vec::new();
    let names = ["rust", "typescript", "trusted"];
    for (index, expected) in names.iter().enumerate() {
        let mut results = Vec::new();
        let mut dispatched = None;
        for (i, &input) in request.inputs.iter().enumerate() {
            let route = store.data_mut();
            route.admit(&ticket, input)?;
            refused(
                route.dispatch(input ^ 1).map_err(runtime),
                "unauthorized call",
            )?;
            let mut replacement = None;
            if i + 1 == request.inputs.len()
                && let Some(&next) = names.get(index + 1)
            {
                let fresh = route.select(next, &catalog, &engine)?;
                refused(route.admit(&fresh, input), "busy")?;
                replacement = Some(fresh);
            }
            let (outcome,) = run.call(&mut store, (input,)).map_err(runtime)?;
            let route = store.data_mut();
            refused(route.dispatch(input).map_err(runtime), "unauthorized call")?;
            let name = route.finish()?;
            ensure!(name == *expected, "call redirected");
            dispatched = Some(name);
            results.push(match outcome {
                Ok(v) => json!({"ok":v}),
                Err(v) => json!({"err":v}),
            });
            if let Some(fresh) = replacement {
                refused(route.admit(&ticket, input), "stale")?;
                ensure!(ticket.upgrade().is_none(), "retired owner retained");
                ticket = fresh;
            }
        }
        receipts.push(json!({"name":dispatched,"results":results}));
    }
    let route = store.data_mut();
    route.admit(&ticket, 1)?;
    route.close();
    refused(route.admit(&ticket, 1), "closed")?;
    refused(route.select("rust", &catalog, &engine), "closed")?;
    ensure!(
        ticket.upgrade().is_none() && route.dispatch(1).is_err(),
        "pending edge survived shutdown"
    );
    drop(store);
    println!("{}", serde_json::to_string(&receipts)?);
    Ok(())
}
