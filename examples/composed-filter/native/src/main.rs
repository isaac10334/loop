//! Trusted replacement for the Wasm palette provider. Run via verify.py.
use std::io::Read;
use wasmtime::component::{Component, HasSelf, Linker, Resource, ResourceTable};
use wasmtime::{Config, Engine, Result, Store, ensure};

pub struct Preset(String);

mod bindings {
    wasmtime::component::bindgen!({
        path: "../wit",
        world: "consumer",
        imports: { default: trappable },
        with: { "filter:tones/palette.preset": super::Preset },
    });
}

use bindings::Consumer;
use bindings::exports::loopkit::runtime::application::Input;
use bindings::filter::tones::palette::{self, Problem, Tint};
use bindings::loopkit::runtime::gpu::{self, Command};

struct PaletteGrant {
    exposure: u32,
}

#[derive(Default)]
struct State {
    grant: Option<PaletteGrant>,
    table: ResourceTable,
    retired: u32,
    staged: Option<[u8; 3]>,
    committed: Vec<[u8; 3]>,
    discarded: u32,
}

impl palette::Host for State {
    fn retired(&mut self) -> Result<u32> {
        Ok(self.retired)
    }
}

impl palette::HostPreset for State {
    fn new(&mut self, key: String) -> Result<Resource<Preset>> {
        Ok(self.table.push(Preset(key))?)
    }

    fn resolve(&mut self, handle: Resource<Preset>) -> Result<Result<Tint, Problem>> {
        let preset = self.table.get(&handle)?;
        // Check the live grant at use, not construction. The guest cannot set it.
        let Some(grant) = self.grant.as_ref().filter(|_| preset.0 == "exposure") else {
            return Ok(Err(Problem::Unavailable("palette denied".into())));
        };
        Ok(match u8::try_from(grant.exposure) {
            Ok(level) => Ok(Tint {
                red: level / 2,
                green: level,
                blue: 0,
            }),
            Err(_) => Err(Problem::OutOfRange(grant.exposure)),
        })
    }

    fn drop(&mut self, handle: Resource<Preset>) -> Result<()> {
        self.table.delete(handle)?;
        self.retired = self.retired.wrapping_add(1);
        Ok(())
    }
}

// Observe every byte and pass of this fixture's submission; no GPU or device grants.
fn witness(batch: &[Command]) -> Result<[u8; 3]> {
    let [
        Command::Write(settings),
        Command::Write(image),
        Command::Dispatch(blur),
        Command::Draw(draw),
    ] = batch
    else {
        wasmtime::bail!("expected upload, upload, dispatch, draw");
    };
    ensure!((settings.buffer, settings.offset, settings.data.len()) == (0, 0, 16));
    ensure!(settings.data[..8] == [19, 0, 0, 0, 11, 0, 0, 0] && settings.data[11..] == [0; 5]);
    ensure!((image.buffer, image.offset, image.data.len()) == (1, 0, 836));
    for (index, &pixel) in image.data.as_chunks::<4>().0.iter().enumerate() {
        let (x, y) = (index % 19, index / 19);
        ensure!(pixel == [((11 + 3 * y) * x + 23 * y) as u8, 0, 0, 0]);
    }
    ensure!((blur.pipeline, blur.x, blur.y, blur.z) == (0, 3, 2, 1));
    ensure!((draw.pipeline, draw.vertices, draw.instances) == (1, 3, 1));
    Ok(settings.data[8..11].try_into()?)
}

impl gpu::Host for State {
    fn submit(&mut self, commands: Vec<Command>) -> Result<Result<(), String>> {
        ensure!(self.staged.is_none(), "duplicate submission");
        self.staged = Some(witness(&commands)?);
        Ok(Ok(()))
    }
}

struct Instance {
    store: Store<State>,
    guest: Consumer,
}

impl Instance {
    fn new(
        component: &Component,
        linker: &Linker<State>,
        grant: Option<PaletteGrant>,
    ) -> Result<Self> {
        let mut store = Store::new(
            component.engine(),
            State {
                grant,
                ..State::default()
            },
        );
        store.set_fuel(10_000_000)?;
        let guest = Consumer::instantiate(&mut store, component, linker)?;
        ensure!(store.data().staged.is_none() && store.data().table.is_empty());
        Ok(Self { store, guest })
    }

    fn frame(&mut self, keys: Vec<String>) -> Result<Result<Vec<u8>, String>> {
        let before = self.store.data().retired;
        let input = Input {
            sequence: before.into(),
            width: 19,
            height: 11,
            elapsed_us: 0,
            keys,
            pointer: None,
            checkpoint: None,
        };
        self.store.set_fuel(10_000_000)?;
        let answer = self
            .guest
            .loopkit_runtime_application()
            .call_frame(&mut self.store, &input);
        let state = self.store.data_mut();
        let batch = state.staged.take();
        let answer = answer?;
        ensure!(state.table.is_empty() && state.retired == before.wrapping_add(1));
        match (&answer, batch) {
            (Ok(bytes), Some(tint)) => {
                ensure!(
                    bytes.len() == 7
                        && bytes[..3] == tint
                        && bytes[3..] == state.retired.to_le_bytes()
                );
                state.committed.push(tint);
            }
            (Ok(_), None) => wasmtime::bail!("missing submission"),
            (Err(message), Some(_)) => {
                ensure!(
                    message == "discard staged filter batch",
                    "unexpected submission on denial"
                );
                state.discarded += 1;
            }
            (Err(message), None) => ensure!(message != "discard staged filter batch"),
        }
        println!(
            "{answer:?} retired={} committed={:?} discarded={}",
            state.retired, state.committed, state.discarded
        );
        Ok(answer)
    }
}

fn main() -> Result<()> {
    let mut bytes = Vec::new();
    std::io::stdin().read_to_end(&mut bytes)?;
    let engine = Engine::new(Config::new().consume_fuel(true).wasm_component_model(true))?;
    let component = Component::from_binary(&engine, &bytes)?;
    // Match these author-selected versions exactly, even if other versions link.
    let ty = component.component_type();
    let mut live: Vec<_> = ty
        .imports(&engine)
        .map(|(id, _)| id)
        .filter(|id| !id.starts_with("wasi:"))
        .collect();
    live.sort_unstable();
    ensure!(live == ["filter:tones/palette@1.0.0", "loopkit:runtime/gpu@0.1.0"]);
    ensure!(
        ty.exports(&engine)
            .any(|(id, _)| id == "loopkit:runtime/application@0.1.0")
    );
    let mut linker = Linker::new(&engine);
    Consumer::add_to_linker::<_, HasSelf<_>>(&mut linker, |state| state)?;
    // Only generated palette and GPU bindings are live. No WASI context.
    linker.define_unknown_imports_as_traps(&component)?;

    let make = |grant| Instance::new(&component, &linker, grant);
    let mut a = make(Some(PaletteGrant { exposure: 17 }))?;
    let mut sibling = make(Some(PaletteGrant { exposure: 23 }))?;
    let denied = Err("exposure unavailable: palette denied".into());
    assert_eq!(make(None)?.frame(vec![])?, denied);
    assert_eq!(
        make(Some(PaletteGrant { exposure: 256 }))?.frame(vec![])?,
        Err("exposure 256 exceeds 255".into())
    );
    assert_eq!(a.frame(vec![])?, Ok(vec![8, 17, 0, 1, 0, 0, 0]));
    assert_eq!(
        a.frame(vec!["fail-after-submit".into()])?,
        Err("discard staged filter batch".into())
    );
    assert_eq!(a.store.data().discarded, 1);
    a.store.data_mut().grant = None;
    assert_eq!(a.frame(vec![])?, denied);
    assert_eq!(a.store.data().committed, [[8, 17, 0]]);
    assert_eq!(a.store.data().discarded, 1);
    assert_eq!(sibling.frame(vec![])?, Ok(vec![11, 23, 0, 1, 0, 0, 0]));
    Ok(())
}

#[test]
fn a_live_preset_does_not_capture_its_grant() -> Result<()> {
    use palette::HostPreset;
    let mut state = State {
        grant: Some(PaletteGrant { exposure: 17 }),
        ..State::default()
    };
    let preset = state.new("exposure".into())?;
    let index = preset.rep();
    assert!(
        state
            .table
            .get(&Resource::<String>::new_borrow(index))
            .is_err()
    );
    assert!(state.resolve(Resource::new_borrow(index))?.is_ok());
    state.grant = None;
    assert!(matches!(
        state.resolve(Resource::new_borrow(index))?,
        Err(Problem::Unavailable(_))
    ));
    HostPreset::drop(&mut state, preset)?;
    assert_eq!(state.retired, 1);
    assert!(state.table.is_empty());
    assert!(state.resolve(Resource::new_borrow(index)).is_err());
    Ok(())
}
