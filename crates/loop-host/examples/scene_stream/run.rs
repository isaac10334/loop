use super::{CHUNK, gpu::Gpu, source::Source};
use anyhow::{Context, Result, ensure};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Mode {
    Fresh,
    Pooled,
    Stream,
}

const LARGE: usize = 150_000;
const SMALL: usize = 3_000;

fn length(vertices: usize) -> Result<usize> {
    ensure!(
        vertices <= LARGE,
        "scene vertex grant exceeded: {vertices} > {LARGE}"
    );
    match vertices {
        LARGE => Ok(5_600_000),
        SMALL => Ok(112_000),
        _ => anyhow::bail!("malformed course vertex count: {vertices}"),
    }
}

fn validate(vertices: usize, offset: usize, data: &[u8]) -> Result<()> {
    let end = length(vertices)?;
    ensure!(
        !data.is_empty()
            && data.len() <= CHUNK
            && (offset | data.len()).is_multiple_of(4)
            && offset
                .checked_add(data.len())
                .is_some_and(|limit| limit <= end),
        "scene byte range"
    );
    let split = (vertices * 32).saturating_sub(offset).min(data.len());
    let (points, indices) = data.split_at(split);
    for word in points.as_chunks::<4>().0 {
        ensure!(
            f32::from_le_bytes(*word).is_finite(),
            "non-finite scene vertex"
        );
    }
    for word in indices.as_chunks::<4>().0 {
        ensure!(
            (u32::from_le_bytes(*word) as usize) < vertices,
            "scene index outside vertex grant"
        );
    }
    Ok(())
}

#[derive(Default)]
struct Totals {
    depth: usize,
    bytes: usize,
    validation: Duration,
    upload: Duration,
    publish: Duration,
}

// A generation exclusively borrows both endpoints. Dropping it cancels the
// outstanding credit and makes its cursor unusable. Every successor starts at
// zero or seeds the complete inactive slot from the last published course.
struct Generation<'a> {
    source: &'a mut Source,
    gpu: &'a mut Gpu,
    totals: &'a mut Totals,
    vertices: usize,
    edit: u32,
    mode: Mode,
    end: usize,
    offset: usize,
    pending: bool,
}

impl<'a> Generation<'a> {
    fn begin(
        source: &'a mut Source,
        gpu: &'a mut Gpu,
        totals: &'a mut Totals,
        vertices: usize,
        edit: u32,
        mode: Mode,
    ) -> Result<Self> {
        let end = length(vertices)?;
        Ok(Self {
            source,
            gpu,
            totals,
            vertices,
            edit,
            mode,
            end,
            offset: 0,
            pending: false,
        })
    }

    // One producer credit. While the consumer is stalled this does no work.
    fn produce(&mut self) -> Result<bool> {
        if self.pending || self.offset == self.end {
            return Ok(false);
        }
        let count = CHUNK.min(self.end - self.offset);
        self.source
            .request(self.vertices, self.offset, count, self.edit, self.mode)?;
        self.pending = true;
        self.totals.depth = self.totals.depth.max(1);
        Ok(true)
    }

    fn consume(&mut self) -> Result<()> {
        ensure!(self.pending, "empty scene queue");
        let bytes = self.source.data();
        let start = Instant::now();
        validate(self.vertices, self.offset, bytes)?;
        self.totals.validation += start.elapsed();
        let start = Instant::now();
        self.gpu.upload(self.offset, bytes)?;
        self.totals.upload += start.elapsed();
        self.totals.bytes += bytes.len();
        self.offset += bytes.len();
        self.pending = false;
        Ok(())
    }

    // A display loop can retain the returned job until its next frame.
    // Consuming self also prevents retrying a failed generation.
    fn frame(mut self) -> Result<Option<Self>> {
        self.produce()?;
        self.consume()?;
        if self.offset < self.end {
            return Ok(Some(self));
        }
        self.source.sample()?;
        let start = Instant::now();
        self.gpu.publish(self.vertices)?;
        self.totals.publish += start.elapsed();
        Ok(None)
    }

    fn finish(self) -> Result<()> {
        let mut job = Some(self);
        while let Some(current) = job {
            job = current.frame()?;
        }
        Ok(())
    }

    fn patch(mut self) -> Result<()> {
        ensure!(
            self.offset == 0 && !self.pending,
            "edit requires a fresh generation"
        );
        self.gpu.seed_edit(self.end)?;
        self.end = 32;
        self.finish()
    }
}

fn faults(component: &wasmtime::component::Component) -> Result<()> {
    let limit = loop_host::runtime::Limits::default().upload_bytes;
    ensure!(
        limit == 4 << 20 && length(LARGE)? as u64 > limit,
        "expected stock 4 MiB upload grant"
    );
    let mut gpu = Gpu::new()?;
    let mut totals = Totals::default();
    let mut src = Source::new(component)?;
    let mode = Mode::Stream;
    let denied = src.request(LARGE, 0, length(LARGE)?, 0, mode).unwrap_err();
    ensure!(
        denied.to_string().contains("chunk byte grant"),
        "wrong grant"
    );
    println!("denied {denied}");
    for vertices in [usize::MAX, 1] {
        let Err(err) = Generation::begin(&mut src, &mut gpu, &mut totals, vertices, 0, mode) else {
            anyhow::bail!("accepted invalid course")
        };
        println!("denied {err}");
    }
    ensure!(
        src.fuel == 0 && src.data().is_empty(),
        "unexpected guest request"
    );
    Generation::begin(&mut src, &mut gpu, &mut totals, SMALL, 0, mode)?.finish()?;
    let good = gpu.pixels()?;
    ensure!(
        Generation::begin(&mut src, &mut gpu, &mut totals, LARGE + 1, 0, mode).is_err()
            && gpu.pixels()? == good,
        "over-budget replacement visible"
    );
    {
        let mut job = Generation::begin(&mut src, &mut gpu, &mut totals, LARGE, 255, mode)?;
        job.produce()?;
        job.consume()?;
        job.produce()?;
        let fuel = job.source.fuel;
        ensure!(
            !job.produce()? && job.source.fuel == fuel,
            "pressure did not stop producer"
        );
        job.consume()?;
        ensure!(job.offset == 2 * CHUNK, "resume cursor");
        job.produce()?; // cancel with both submitted and queued work
    }
    ensure!(gpu.pixels()? == good, "partial replacement visible");
    {
        let mut job = Generation::begin(&mut src, &mut gpu, &mut totals, LARGE, 255, mode)?;
        job.produce()?;
        job.consume()?;
        job.produce()?;
        job.source.data()[..4].copy_from_slice(&f32::NAN.to_le_bytes());
        ensure!(
            job.finish().unwrap_err().to_string().contains("non-finite"),
            "wrong rejection"
        );
    }
    ensure!(gpu.pixels()? == good, "failed replacement visible");
    Generation::begin(&mut src, &mut gpu, &mut totals, LARGE, 255, mode)?.finish()?;
    let edited = gpu.pixels()?;
    ensure!(good != edited, "edit invisible");
    src.report()?;
    let mut src = Source::new(component)?;
    let mut resumed = Generation::begin(&mut src, &mut gpu, &mut totals, LARGE, 255, mode)?;
    ensure!(
        resumed.produce()? && !resumed.produce()?,
        "missing backpressure"
    );
    resumed.finish()?;
    ensure!(gpu.pixels()? == edited, "restart mismatch");
    let sweep_start = totals.bytes;
    // Sweep 20 distinct tiles through two slots, then revisit the evicted first tile.
    for tile in 0..20 {
        Generation::begin(&mut src, &mut gpu, &mut totals, LARGE, tile * 10, mode)?.finish()?;
    }
    Generation::begin(&mut src, &mut gpu, &mut totals, LARGE, 255, mode)?.finish()?;
    ensure!(gpu.pixels()? == edited, "eviction recovery mismatch");
    ensure!(
        totals.bytes - sweep_start == 21 * length(LARGE)?,
        "eviction sweep size"
    );
    let before = totals.bytes;
    for edit in [0, 255, 0, 255] {
        Generation::begin(&mut src, &mut gpu, &mut totals, LARGE, edit, mode)?.patch()?;
        ensure!(
            gpu.pixels()? == if edit == 0 { &good } else { &edited }.as_slice(),
            "patch mismatch"
        );
    }
    ensure!(
        totals.bytes - before == 128,
        "edit uploaded untouched vertices"
    );
    gpu.report();
    src.report()
}

pub fn benchmark() -> Result<()> {
    let path = std::env::args_os()
        .nth(1)
        .context("pass the reviewed scene_source.wasm path")?;
    let component = Source::compile(path.as_ref())?;
    faults(&component)?;
    for mode in [Mode::Fresh, Mode::Pooled, Mode::Stream] {
        let mut gpu = Gpu::new()?;
        let mut src = Source::new(&component)?;
        let mut totals = Totals::default();
        for switches in [false, true] {
            let mut samples = Vec::new();
            for i in 0..100 {
                let vertices = if switches && i % 2 == 0 { SMALL } else { LARGE };
                let start = Instant::now();
                Generation::begin(&mut src, &mut gpu, &mut totals, vertices, i, mode)?.finish()?;
                samples.push(start.elapsed().as_micros());
            }
            println!(
                "first_us={} linear_bytes={} cumulative_fuel={}",
                samples[0], src.peak, src.fuel
            );
            samples.sort_unstable();
            println!(
                "{mode:?} switches={switches} n=100 us p50={} p95={} p99={} max={}",
                samples[49], samples[94], samples[98], samples[99]
            );
        }
        gpu.pixels()?;
        ensure!(
            totals.bytes == 150 * length(LARGE)? + 50 * length(SMALL)? && totals.depth == 1,
            "unexpected queue totals"
        );
        println!(
            "depth={} payload={} validate_us={} upload_us={} publish_us={}",
            totals.depth,
            totals.bytes,
            totals.validation.as_micros(),
            totals.upload.as_micros(),
            totals.publish.as_micros()
        );
        gpu.report();
        src.report()?;
        let start = Instant::now();
        drop(gpu);
        println!("gpu_teardown_us={}", start.elapsed().as_micros());
    }
    Ok(())
}

#[test]
fn rejects_invalid_ranges_and_indices() {
    assert!(length(usize::MAX).is_err());
    assert!(validate(SMALL, usize::MAX - 3, &[0; 4]).is_err());
    assert!(validate(SMALL, 0, &[0; 3]).is_err());
    assert!(validate(SMALL, SMALL * 32, &(SMALL as u32).to_le_bytes()).is_err());
    assert!(validate(SMALL, SMALL * 32, &(SMALL as u32 - 1).to_le_bytes()).is_ok());
}
