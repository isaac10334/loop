//! Offline only. Compile the fixed, trusted fixture as described in the README.
use anyhow::{Result, ensure};
use std::{
    alloc::{GlobalAlloc, Layout, System},
    cell::Cell,
    hint::black_box,
    time::Instant,
};
use wasmtime::{
    Config, Engine, Store, Trap,
    component::{Component, Linker},
};

const FRAMES: usize = 128;
const RUNS: usize = 100_000;
type Block = [f32; FRAMES * 2];
type Event = (u32, f32);

thread_local! {
    static ALLOCS: Cell<usize> = const { Cell::new(0) };
}
#[global_allocator]
static HEAP: Counting = Counting;
struct Counting;

// SAFETY: forward unchanged to System. The counter has no heap storage or destructor.
// Default realloc and alloc_zeroed both go through alloc.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCS.with(|n| n.set(n.get().wrapping_add(1)));
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, p: *mut u8, layout: Layout) {
        unsafe { System.dealloc(p, layout) }
    }
}

// The simulated consumer sees only a complete block or an empty slot.
fn consume(ready: Option<&Block>, out: &mut Block) {
    match ready {
        Some(block) => out.copy_from_slice(block),
        None => out.fill(0.0),
    }
}

fn native(input: &Block, events: [Event; 2], ready: &mut Block) {
    let mut gain = 1.0;
    let mut changes = events.into_iter().peekable();
    for frame in 0..FRAMES {
        if let Some((_, value)) = changes.next_if(|e| e.0 == frame as u32) {
            gain = value;
        }
        for i in [2 * frame, 2 * frame + 1] {
            ready[i] = input[i] * gain;
        }
    }
}

fn measure(
    name: &str,
    copies: usize,
    mut render: impl FnMut(&Block, [Event; 2], &mut Block) -> Result<()>,
) -> Result<()> {
    let mut times = Vec::with_capacity(RUNS);
    let mut allocations = 0;
    let mut out = [0.; FRAMES * 2];
    for n in 0..RUNS + 2000 {
        let input: Block = std::array::from_fn(|i| ((i + n) % 511 + 1) as f32 / 512.);
        let a = n % 64;
        let b = 127 - (n / 64) % 64;
        let events = [(a as u32, 0.5), (b as u32, -0.25)];
        ALLOCS.set(0);
        let start = Instant::now();
        render(black_box(&input), black_box(events), black_box(&mut out))?;
        black_box(&out);
        let ns = start.elapsed().as_nanos() as u64;
        if n >= 2000 {
            allocations += ALLOCS.get();
            times.push(ns);
        }
        for (i, sample) in out.iter().enumerate() {
            let gain = if i / 2 < a {
                1.
            } else if i / 2 < b {
                0.5
            } else {
                -0.25
            };
            ensure!(*sample == input[i] * gain, "{name} block {n} sample {i}");
        }
    }
    times.sort_unstable();
    let misses = times
        .iter()
        .filter(|&&ns| ns * 48000 > FRAMES as u64 * 1_000_000_000)
        .count();
    println!(
        "{name} verified={RUNS} p50/p99/p99.9/max(ns)={}/{}/{}/{} misses={misses} allocations={allocations} copies/block={copies} bytes/block={}",
        times[RUNS / 2 - 1],
        times[RUNS * 99 / 100 - 1],
        times[RUNS * 999 / 1000 - 1],
        times[RUNS - 1],
        copies * size_of::<Block>()
    );
    Ok(())
}

fn published(result: &wasmtime::Result<(Vec<f32>,)>) -> Option<&Block> {
    result.as_ref().ok()?.0.as_slice().try_into().ok()
}

fn main() -> Result<()> {
    let engine = Engine::new(Config::new().consume_fuel(true))?;
    let component = Component::from_file(&engine, std::env::args_os().nth(1).expect("gain.wasm"))?;
    let mut store = Store::new(&engine, ());
    let instance = Linker::new(&engine).instantiate(&mut store, &component)?;
    let process = instance
        .get_typed_func::<(&[f32], Event, Event, bool), (Vec<f32>,)>(&mut store, "process")?;
    let mut ready = [0.; FRAMES * 2];
    measure("native", 1, |input, events, out| {
        native(input, events, &mut ready);
        consume(Some(black_box(&ready)), out);
        Ok(())
    })?;
    measure("component", 3, |input, [a, b], out| {
        store.set_fuel(20_000)?;
        let result = process.call(&mut store, (input, a, b, false));
        consume(black_box(published(&result)), out);
        result?;
        Ok(())
    })?;

    // A real mid-block trap. No result is published, and the store is retired.
    store.set_fuel(20_000)?;
    let start = Instant::now();
    let result = process.call(
        &mut store,
        (&[1.; FRAMES * 2], (0, 0.5), (127, -0.25), true),
    );
    let trap = start.elapsed();
    let slot = published(&result);
    let mut out = [1.; FRAMES * 2];
    ALLOCS.set(0);
    let start = Instant::now();
    consume(black_box(slot), black_box(&mut out));
    black_box(&out);
    let fallback = start.elapsed();
    ensure!(ALLOCS.get() == 0 && out == [0.; FRAMES * 2]);
    let err = result.unwrap_err();
    ensure!(
        matches!(
            err.downcast_ref::<Trap>(),
            Some(Trap::UnreachableCodeReached)
        ),
        "{err}"
    );
    println!("mid-block trap={trap:?} empty slot={fallback:?} verified silence, zero allocations");
    Ok(())
}
