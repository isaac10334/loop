//! Trusted Wasmtime adapter for the palette supplied by Cargo.
use wasmtime::component::{Component, HasSelf, Linker, Resource, ResourceTable};
use wasmtime::{Engine, Result, Store, ensure};
use workshop_palette::Preset;

mod bindings {
    wasmtime::component::bindgen!({
        path: "wit", world: "consumer",
        imports: { default: trappable },
        with: { "filter:tones/palette.preset": workshop_palette::Preset },
    });
}

use bindings::Consumer;
use bindings::exports::loopkit::runtime::application::Input;
use bindings::filter::tones::palette::{self, Problem, Tint};
use bindings::loopkit::runtime::gpu::{self, Command};

#[derive(Default)]
struct Host {
    table: ResourceTable,
    retired: u32,
    upload: Option<[u8; 3]>,
}

impl palette::Host for Host {
    fn retired(&mut self) -> Result<u32> {
        Ok(self.retired)
    }
}

impl palette::HostPreset for Host {
    fn new(&mut self, key: String) -> Result<Resource<Preset>> {
        Ok(self.table.push(Preset(key))?)
    }

    fn resolve(&mut self, handle: Resource<Preset>) -> Result<Result<Tint, Problem>> {
        let colors = self
            .table
            .get(&handle)?
            .resolve(|key| (key == "exposure").then_some(17));
        Ok(colors
            .map(|[red, green, blue]| Tint { red, green, blue })
            .ok_or_else(|| Problem::Unavailable("not granted".into())))
    }

    fn drop(&mut self, handle: Resource<Preset>) -> Result<()> {
        self.table.delete(handle)?;
        self.retired += 1;
        Ok(())
    }
}

// This adapter witnesses a submission. Only the portable profile renders.
impl gpu::Host for Host {
    fn submit(&mut self, commands: Vec<Command>) -> Result<Result<(), String>> {
        let [
            Command::Write(settings),
            Command::Write(_),
            Command::Dispatch(_),
            Command::Draw(_),
        ] = commands.as_slice()
        else {
            wasmtime::bail!("wrong command sequence")
        };
        ensure!(self.upload.is_none() && settings.buffer == 0 && settings.data.len() == 16);
        self.upload = Some(settings.data[8..11].try_into()?);
        Ok(Ok(()))
    }
}

fn main() -> Result<()> {
    let engine = Engine::default();
    let app = Component::from_file(&engine, std::env::args_os().nth(1).expect("app path"))?;
    let mut linker = Linker::new(&engine);
    Consumer::add_to_linker::<_, HasSelf<_>>(&mut linker, |s| s)?;
    linker.define_unknown_imports_as_traps(&app)?;
    let mut store = Store::new(&engine, Host::default());
    let guest = Consumer::instantiate(&mut store, &app, &linker)?;
    let reply = guest
        .loopkit_runtime_application()
        .call_frame(
            &mut store,
            &Input {
                width: 19,
                height: 11,
                sequence: 0,
                elapsed_us: 0,
                keys: vec![],
                pointer: None,
                checkpoint: None,
            },
        )?
        .map_err(wasmtime::Error::msg)?;
    let host = store.data();
    ensure!(host.table.is_empty() && host.retired == 1);
    ensure!(
        reply.len() == 7 && Some(&reply[..3]) == host.upload.as_ref().map(|rgb| rgb.as_slice())
    );
    println!("{reply:?}");
    Ok(())
}
