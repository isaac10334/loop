#[cfg(not(feature = "loop-gpu"))]
fn main() {
    eprintln!("enable --features loop-gpu");
}

#[cfg(feature = "loop-gpu")]
mod pages;
#[cfg(feature = "loop-gpu")]
mod proof;

#[cfg(feature = "loop-gpu")]
fn main() -> anyhow::Result<()> {
    proof::run()
}
