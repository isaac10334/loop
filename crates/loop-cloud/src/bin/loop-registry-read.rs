//! Standalone curated Registry behind a trusted local TLS proxy. No CLI or SDK bootstrap.
#[tokio::main(worker_threads = 2)]
async fn main() -> std::process::ExitCode {
    if std::env::args_os().len() != 1 {
        eprintln!("loop-registry-read accepts environment configuration only");
        return std::process::ExitCode::FAILURE;
    }
    match loop_cloud::serve_registry().await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("Registry stopped: {error}");
            std::process::ExitCode::FAILURE
        }
    }
}
