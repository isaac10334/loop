#[cfg(not(feature = "loop-gpu"))]
fn main() {
    eprintln!("enable --features loop-gpu");
}
#[cfg(feature = "loop-gpu")]
mod gpu;
#[cfg(feature = "loop-gpu")]
mod run;
#[cfg(feature = "loop-gpu")]
mod source;
#[cfg(feature = "loop-gpu")]
const CHUNK: usize = 256 * 1024;
#[cfg(feature = "loop-gpu")]
fn main() -> anyhow::Result<()> {
    run::benchmark()
}
