//! One live Wasmtime instance per diagnostic contribution. EOF revokes the instance.
use super::*;
use std::{
    io::BufRead,
    sync::{
        Arc,
        atomic::{AtomicU8, Ordering},
    },
};
use wasmtime::component::{Resource, ResourceType};

struct Extensions;
const GRANTS: &str = "loop:task-inspector/grants@1.0.0";

pub(super) fn contract(name: &str) -> Result<String> {
    let starter: Value = serde_json::from_str(include_str!("../../assets/moonbit.json"))?;
    Ok(starter[format!("{name}.wit")]
        .as_str()
        .context("missing panel WIT")?
        .to_owned())
}

pub(super) fn verify(bytes: &[u8], parent: bool) -> Result<()> {
    let wit_component::DecodedWasm::Component(actual, world) = wit_component::decode(bytes)? else {
        bail!("E_PANEL_WORLD: expected Component");
    };
    let declared = &actual.worlds[world];
    ensure!(
        parent || declared.imports.is_empty(),
        "E_PANEL_GRANTS: no host imports"
    );
    ensure!(
        declared.exports.len() == 1,
        "E_PANEL_WORLD: expected one export"
    );
    let name = if parent { "parent" } else { "panel" };
    let mut expected = Resolve::default();
    let package = expected.push_str("contract.wit", &contract(name)?)?;
    wit_component::targets(&expected, expected.packages[package].worlds[name], bytes)
        .context("E_PANEL_WORLD: incompatible panel")?;
    Ok(())
}

pub(crate) fn serve_panel(path: &Path, sha256: &str, children: Option<u32>) -> Result<()> {
    const FUEL: u64 = 30_000_000;
    let bytes = read(path, 4 << 20)?;
    ensure!(
        sha256_bytes(&bytes) == sha256,
        "E_PANEL_PIN: unexpected component bytes"
    );
    verify(&bytes, children.is_some())?;
    let (engine, component) = compile(&bytes)?;
    let _interrupt = Interrupt::start(&engine)?;
    let mut store = limited_store(&engine, FUEL)?;
    let mut linker = Linker::new(&engine);
    // One-shot admission: 0 unused, 1 opened, 2 permanently denied.
    let opened = Arc::new(AtomicU8::new(0));
    if let Some(limit) = children {
        let mut grants = linker.instance(GRANTS)?;
        grants.resource("extensions", ResourceType::host::<Extensions>(), |_, _| {
            Err(wasmtime::Error::msg("E_PANEL_GRANTS: borrow only"))
        })?;
        let claimed = opened.clone();
        grants.func_wrap(
            "[method]extensions.open",
            move |_, (slot, capacity): (Resource<Extensions>, u32)| {
                if slot.owned()
                    || slot.rep() != 1
                    || capacity != limit
                    || claimed.swap(1, Ordering::Relaxed) != 0
                {
                    claimed.store(2, Ordering::Relaxed);
                    return Ok((false,));
                }
                Ok((true,))
            },
        )?;
    }
    let instance = linker.instantiate(&mut store, &component).map_err(trap)?;
    let mut input = std::io::stdin().lock();
    let mut output = std::io::stdout().lock();
    let mut heading = None;
    loop {
        let mut line = Vec::new();
        if input.by_ref().take(129).read_until(b'\n', &mut line)? == 0 {
            return Ok(());
        }
        ensure!(line.len() <= 128, "E_PANEL_INPUT: frame too long");
        let [tasks, unavailable, requested]: [u32; 3] = serde_json::from_slice(&line)?;
        ensure!(unavailable <= tasks, "E_PANEL_INPUT: invalid counts");
        active()?;
        store.set_fuel(FUEL)?;
        store.set_hostcall_fuel(4096);
        let text = if children.is_some() {
            if heading.is_none() {
                let mount = instance.get_typed_func::<(Resource<Extensions>, u32), (String,)>(
                    &mut store, "mount",
                )?;
                let (title,) = mount
                    .call(&mut store, (Resource::new_borrow(1), tasks))
                    .map_err(trap)?;
                ensure!(
                    opened.load(Ordering::Relaxed) == 1,
                    "E_PANEL_GRANTS: missing, excessive or repeated slot request"
                );
                heading = Some(title);
            }
            heading.as_ref().unwrap().clone()
        } else {
            let diagnose =
                instance.get_typed_func::<(u32, u32, u32), (String,)>(&mut store, "diagnose")?;
            diagnose
                .call(&mut store, (tasks, unavailable, requested))
                .map_err(trap)?
                .0
        };
        ensure!(
            !text.is_empty() && text.len() <= 512 && !text.chars().any(char::is_control),
            "E_PANEL_OUTPUT: expected one short line"
        );
        writeln!(output, "{}", json!(text))?;
        output.flush()?;
    }
}
