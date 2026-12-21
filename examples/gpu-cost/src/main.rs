mod direct;
mod work;

use anyhow::{Result, ensure};
use direct::{Direct, Gpu, Probe};
use loop_host::runtime::graphics::{Budget, Session};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use work::*;

const WARMUP: u32 = 20;
const SAMPLES: u32 = 120;

enum Route {
    Direct(Box<Direct>),
    Loop {
        session: Box<Session>,
        individual: bool,
    },
}
impl Route {
    fn submit(&mut self, gpu: &Gpu, seed: u32, work: Work) -> Result<()> {
        match self {
            Self::Direct(d) => d.submit(gpu, seed, work),
            Self::Loop {
                session,
                individual,
            } => {
                let commands = commands(seed, work);
                for batch in commands.chunks(if *individual { 1 } else { commands.len() }) {
                    session.submit(batch)?;
                }
            }
        }
        Ok(())
    }
    fn read(&mut self, gpu: &Gpu, work: Work) -> Result<Vec<u8>> {
        match self {
            Self::Direct(d) => d.read(gpu, work),
            Self::Loop { session, .. } if work.capture() => session.read_rgba8(),
            Self::Loop { session, .. } => {
                session.request_summary(1, 0, SUMMARY)?;
                let start = Instant::now();
                loop {
                    if let Some(bytes) = session.poll_summary()? {
                        return Ok(bytes);
                    }
                    ensure!(
                        start.elapsed() < Duration::from_secs(10),
                        "summary timed out"
                    );
                }
            }
        }
    }
}

fn us(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1e6
}
fn percentiles(mut values: Vec<f64>) -> Value {
    values.sort_unstable_by(f64::total_cmp);
    let p = |rank: usize| values[(values.len() * rank).div_ceil(100) - 1];
    json!({"p50":p(50),"p95":p(95),"p99":p(99),"max":p(100)})
}

fn measure(
    gpu: &Gpu,
    route: &mut Route,
    work: Work,
    probe: Option<&Probe>,
    warmup: u32,
    n: u32,
) -> Result<Value> {
    let mut submit = vec![];
    let mut round_trip = vec![];
    let mut last = vec![];
    for seed in 0..warmup + n {
        let start = Instant::now();
        route.submit(gpu, seed, work)?;
        let submitted = us(start);
        last = route.read(gpu, work)?;
        let complete = us(start);
        ensure!(
            last == expected(seed, work),
            "{work:?} failed CPU oracle, seed {seed}"
        );
        if seed >= warmup {
            submit.push(submitted);
            round_trip.push(complete);
        }
    }
    // A summary proves compute only. Independently check the *actual color*
    // left by the last draw, outside both timing loops.
    if matches!(work, Work::DrawSummary) {
        ensure!(
            route.read(gpu, Work::DrawCapture)? == expected(warmup + n - 1, Work::DrawCapture),
            "summary-mode depth output mismatch"
        );
    }
    let mut spans = Value::Null;
    if let Some(timer) = probe {
        let mut times = vec![];
        for seed in 0..warmup + n {
            let span = timer.sample(gpu, || route.submit(gpu, seed, work))?;
            if seed >= warmup {
                times.push(span);
            }
        }
        ensure!(
            route.read(gpu, work)? == last,
            "marker replay changed result"
        );
        spans = percentiles(times);
    }
    let batches = if matches!(
        route,
        Route::Loop {
            individual: true,
            ..
        }
    ) {
        commands(0, work).len()
    } else {
        1
    };
    Ok(
        json!({"work":format!("{work:?}"),"submitCalls":batches,"uploadBytes":4,"readBytes":work.bytes(),
        "hostSubmitUs":percentiles(submit),"throughReadUs":percentiles(round_trip),"gpuQueueSpanUs":spans,
        "lastReadSha256":format!("{:x}",Sha256::digest(&last))}),
    )
}

fn run(warmup: u32, n: u32) -> Result<Value> {
    let start = Instant::now();
    let gpu = Gpu::open()?;
    let open = us(start);
    let info = gpu.device.adapter_info();
    let probe = Probe::new(&gpu);
    let p = program();
    let budget = Budget::default();
    let resident = p.validate(budget)?;
    let mut routes = vec![];
    for name in ["direct", "batched", "individual"] {
        let start = Instant::now();
        let mut route = if name == "direct" {
            Route::Direct(Box::new(Direct::new(&gpu)))
        } else {
            Route::Loop {
                session: Box::new(Session::from_device(
                    &p,
                    budget,
                    gpu.device.clone(),
                    gpu.queue.clone(),
                )?),
                individual: name == "individual",
            }
        };
        let setup = us(start);
        let mut cases = vec![];
        for work in [Work::ComputeSummary, Work::DrawSummary, Work::DrawCapture] {
            cases.push(measure(&gpu, &mut route, work, probe.as_ref(), warmup, n)?);
        }
        if let Route::Loop { session, .. } = &route {
            ensure!(
                session.stats().pipeline_builds == 2,
                "unexpected pipeline rebuild"
            );
        }
        let start = Instant::now();
        drop(route);
        gpu.drain()?;
        routes.push(json!({"route":name,"setupUs":setup,"dropAndPollUs":us(start),"cases":cases}));
    }
    let period = probe.as_ref().map(|_| gpu.queue.get_timestamp_period());
    let start = Instant::now();
    drop(probe);
    drop(gpu);
    Ok(
        json!({"adapter":format!("{} ({:?}, {:?})",info.name,info.backend,info.device_type),
        "openDeviceUs":open,"dropDeviceUs":us(start),"width":W,"height":H,"logicalResidentBytes":resident,
        "warmup":warmup,"samples":n,"timestampPeriodNs":period,"routes":routes}),
    )
}

fn main() -> Result<()> {
    println!("{}", serde_json::to_string_pretty(&run(WARMUP, SAMPLES)?)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn oracle_checks_depth_and_coverage() {
        let image = expected(17, Work::DrawCapture);
        assert_eq!(image.len() as u64, BYTES);
        assert_eq!(
            image
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|p| **p != [0, 0, 0, 255])
                .count(),
            384 * 192 / 2
        );
        assert_eq!(expected(17, Work::ComputeSummary)[..4], [17, 17, 17, 255]);
    }
    #[test]
    fn nearest_rank() {
        assert_eq!(
            percentiles((1..=100).rev().map(f64::from).collect()),
            json!({"p50":50.,"p95":95.,"p99":99.,"max":100.})
        );
    }
    #[test]
    #[ignore = "requires a Vulkan device"]
    fn matched_outputs() -> Result<()> {
        let report = run(1, 3)?;
        for case in 0..3 {
            let hash = |i: usize| &report["routes"][i]["cases"][case]["lastReadSha256"];
            assert_eq!(hash(0), hash(1));
            assert_eq!(hash(1), hash(2));
        }
        Ok(())
    }
}
