use anyhow::{Result, ensure};
use loop_host::{runtime::Limits, transfer::TRANSFER_BYTES};
use std::{cell::RefCell, time::Instant};
use wasmtime::{
    Config, Engine, Store, StoreLimits, StoreLimitsBuilder,
    component::{Component, Linker, TypedFunc, WasmList},
};

use super::CHUNK;

struct State {
    limits: StoreLimits,
    expected: usize,
    marks: Vec<Instant>,
    slot: RefCell<Vec<u8>>,
}

type ReadRange = TypedFunc<(u32, u32, u32, u32, bool, bool), ()>;

pub struct Source {
    store: Store<State>,
    read: ReadRange,
    pages: TypedFunc<(), (u32,)>,
    reset: TypedFunc<(), ()>,
    pub stages: [u128; 7],
    pub fuel: u64,
    pub max_call: u64,
    pub peak: usize,
}

impl Source {
    pub fn compile(path: &std::path::Path) -> Result<Component> {
        let engine = Engine::new(Config::new().consume_fuel(true).wasm_component_model(true))?;
        Ok(Component::from_file(&engine, path)?)
    }

    pub fn new(component: &Component) -> Result<Self> {
        let limits = Limits::default();
        let mut linker = Linker::<State>::new(component.engine());
        linker
            .root()
            .func_wrap("mark", |mut ctx, (stage,): (u32,)| {
                let marks = &mut ctx.data_mut().marks;
                wasmtime::ensure!(
                    marks.len() == stage as usize && stage <= 3,
                    "unexpected guest marker"
                );
                marks.push(Instant::now());
                Ok(())
            })?;
        linker
            .root()
            .func_wrap("push", |mut ctx, (data,): (WasmList<u8>,)| {
                let entered = Instant::now();
                let state = ctx.data();
                wasmtime::ensure!(
                    state.marks.len() == 4 && data.len() == state.expected && state.expected != 0,
                    "unexpected scene list length or sequence"
                );
                let bytes = data.as_le_slice(&ctx);
                let lifted = Instant::now();
                state.slot.borrow_mut().extend_from_slice(bytes);
                ctx.data_mut()
                    .marks
                    .extend([entered, lifted, Instant::now()]);
                Ok(())
            })?;
        linker.define_unknown_imports_as_traps(component)?;
        let mut store = Store::new(
            component.engine(),
            State {
                limits: StoreLimitsBuilder::new()
                    .memory_size(limits.memory_bytes)
                    .memories(4)
                    .instances(32)
                    .tables(8)
                    .table_elements(65536)
                    .build(),
                expected: 0,
                marks: Vec::with_capacity(8),
                slot: RefCell::default(),
            },
        );
        store.limiter(|s| &mut s.limits);
        store.set_hostcall_fuel(TRANSFER_BYTES);
        store.set_fuel(limits.fuel)?;
        let instance = linker.instantiate(&mut store, component)?;
        Ok(Self {
            read: instance.get_typed_func(&mut store, "read-range")?,
            pages: instance.get_typed_func(&mut store, "pages")?,
            reset: instance.get_typed_func(&mut store, "reset")?,
            store,
            stages: [0; 7],
            fuel: 0,
            max_call: 0,
            peak: 0,
        })
    }

    pub fn request(
        &mut self,
        vertices: usize,
        offset: usize,
        count: usize,
        edit: u32,
        mode: super::run::Mode,
    ) -> Result<()> {
        ensure!(
            (1..=CHUNK).contains(&count) && count <= TRANSFER_BYTES,
            "scene chunk byte grant: {count} > {CHUNK} or empty"
        );
        let fuel = Limits::default().fuel;
        self.store.set_fuel(fuel)?;
        let state = self.store.data_mut();
        state.slot.get_mut().clear();
        state.expected = count;
        state.marks.clear();
        state.marks.push(Instant::now());
        self.read.call(
            &mut self.store,
            (
                vertices as u32,
                offset as u32,
                count as u32,
                edit,
                mode != super::run::Mode::Fresh,
                mode != super::run::Mode::Stream,
            ),
        )?;
        let state = self.store.data_mut();
        state.expected = 0;
        ensure!(state.marks.len() == 7, "missing scene list");
        state.marks.push(Instant::now());
        for (total, pair) in self.stages.iter_mut().zip(state.marks.windows(2)) {
            *total += (pair[1] - pair[0]).as_nanos();
        }
        let used = fuel - self.store.get_fuel()?;
        self.fuel += used;
        self.max_call = self.max_call.max(used);
        Ok(())
    }

    pub fn data(&mut self) -> &mut [u8] {
        self.store.data_mut().slot.get_mut()
    }
    pub fn sample(&mut self) -> Result<()> {
        self.store.set_fuel(Limits::default().fuel)?;
        self.peak = self
            .peak
            .max(self.pages.call(&mut self.store, ())?.0 as usize * 65536);
        Ok(())
    }

    pub fn report(mut self) -> Result<()> {
        println!(
            "guest_linear_peak={} slot_capacity={} read_fuel={} max_call_fuel={} stages_ns={:?}",
            self.peak,
            self.store.data_mut().slot.get_mut().capacity(),
            self.fuel,
            self.max_call,
            self.stages
        );
        let start = Instant::now();
        self.reset.call(&mut self.store, ())?;
        drop(self);
        println!("source_teardown_us={}", start.elapsed().as_micros());
        Ok(())
    }
}
