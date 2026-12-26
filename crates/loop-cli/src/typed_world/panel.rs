//! One live Wasmtime instance per diagnostic contribution. EOF revokes the instance.
use super::*;
use std::io::BufRead;

pub(crate) fn serve_panel(path: &Path, sha256: &str) -> Result<()> {
    const FUEL: u64 = 30_000_000;
    let bytes = read(path, 4 << 20)?;
    ensure!(
        sha256_bytes(&bytes) == sha256,
        "E_PANEL_PIN: unexpected component bytes"
    );
    let wit_component::DecodedWasm::Component(actual, world) = wit_component::decode(&bytes)?
    else {
        bail!("E_PANEL_WORLD: expected Component");
    };
    let declared = &actual.worlds[world];
    ensure!(
        declared.imports.is_empty(),
        "E_PANEL_GRANTS: no host imports"
    );
    ensure!(
        declared.exports.len() == 1,
        "E_PANEL_WORLD: expected only diagnose"
    );
    let mut expected = Resolve::default();
    let starter: Value = serde_json::from_str(include_str!("../../assets/moonbit.json"))?;
    let package = expected.push_str(
        "panel.wit",
        starter["panel.wit"].as_str().context("missing panel WIT")?,
    )?;
    wit_component::targets(
        &expected,
        expected.packages[package].worlds["panel"],
        &bytes,
    )
    .context("E_PANEL_WORLD: incompatible diagnose export")?;
    let (engine, component) = compile(&bytes)?;
    let _interrupt = Interrupt::start(&engine)?;
    let mut store = limited_store(&engine, FUEL)?;
    let instance = Linker::new(&engine)
        .instantiate(&mut store, &component)
        .map_err(trap)?;
    let diagnose = instance.get_typed_func::<(u32, u32, u32), (String,)>(&mut store, "diagnose")?;
    let mut input = std::io::stdin().lock();
    let mut output = std::io::stdout().lock();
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
        let (text,) = diagnose
            .call(&mut store, (tasks, unavailable, requested))
            .map_err(trap)?;
        ensure!(
            text.len() <= 512 && !text.chars().any(char::is_control),
            "E_PANEL_OUTPUT: expected one short line"
        );
        writeln!(output, "{}", json!(text))?;
        output.flush()?;
    }
}
