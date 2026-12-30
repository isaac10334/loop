use std::sync::OnceLock;
use wasmtime::{
    Engine, Store,
    component::{Component, HasSelf, Linker, Resource, ResourceTable},
};

mod bindings {
    wasmtime::component::bindgen!({
        inline: "
            package loopkit:fixture@0.1.0;
            interface counters {
                resource counter {
                    read: func() -> u32;
                    add: func(delta: u32) -> option<u32>;
                }
                open: func() -> own<counter>;
            }
            world application {
                import counters;
                export run: func() -> tuple<u32, option<u32>, u32>;
            }
        ",
        imports: { default: trappable },
        with: { "loopkit:fixture/counters.counter": super::Handle },
    });
}
use bindings::loopkit::fixture::counters;

pub(super) trait Counter {
    fn read(&mut self) -> u32;
    fn add(&mut self, delta: u32) -> Option<u32>;
    fn release(&mut self);
}

pub struct Handle;
struct State<C> {
    counter: C,
    table: ResourceTable,
    opened: bool,
}

impl<C: Counter> counters::Host for State<C> {
    fn open(&mut self) -> wasmtime::Result<Resource<Handle>> {
        assert!(!self.opened);
        self.opened = true;
        Ok(self.table.push(Handle)?)
    }
}
impl<C: Counter> counters::HostCounter for State<C> {
    fn read(&mut self, handle: Resource<Handle>) -> wasmtime::Result<u32> {
        assert!(!handle.owned());
        self.table.get(&handle)?;
        Ok(self.counter.read())
    }
    fn add(&mut self, handle: Resource<Handle>, delta: u32) -> wasmtime::Result<Option<u32>> {
        assert!(!handle.owned());
        self.table.get(&handle)?;
        Ok(self.counter.add(delta))
    }
    fn drop(&mut self, handle: Resource<Handle>) -> wasmtime::Result<()> {
        assert!(handle.owned());
        self.table.delete(handle)?;
        self.counter.release();
        Ok(())
    }
}

pub(super) fn run(counter: impl Counter + 'static) -> (u32, Option<u32>, u32) {
    // Reuse the same compiled Component, changing only the store's provider.
    static APP: OnceLock<Component> = OnceLock::new();
    let app = APP
        .get_or_init(|| Component::new(&Engine::default(), include_str!("consumer.wat")).unwrap());
    let mut linker = Linker::new(app.engine());
    counters::add_to_linker::<_, HasSelf<_>>(&mut linker, |state| state).unwrap();
    let mut store = Store::new(
        app.engine(),
        State {
            counter,
            table: ResourceTable::new(),
            opened: false,
        },
    );
    let guest = bindings::Application::instantiate(&mut store, app, &linker).unwrap();
    let result = guest.call_run(&mut store).unwrap();
    assert!(store.data().opened && store.data().table.is_empty());
    result
}
