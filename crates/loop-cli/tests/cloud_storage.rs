//! Exercise clap and the actual service startup rather than constructing only a config.
use std::{
    process::{Command, Stdio},
    time::{Duration, Instant},
};

#[test]
fn invalid_storage_never_binds_or_creates_a_local_store() {
    let root = tempfile::tempdir().unwrap();
    let db = "postgres://user:synthetic-secret@127.0.0.1:1/registry";
    for (database, blobs) in [
        ("mysql://unsupported", "local://blobs"),
        ("sqlite://registry", "local://blobs"), // S3-only settings below imply a broken remote configuration.
        ("", ""),
        ("sqlite://registry", "gcs://unsupported"),
        ("sqlite://", "local://blobs"),
        ("sqlite://registry", "local://"),
        (db, "local://blobs"),
        ("sqlite://registry", "s3://test-bucket"),
        (db, "s3://test-bucket?endpoint=http://bad"),
        (db, "s3://test-bucket/../bad"),
        (db, "s3://test-bucket/path"),
    ] {
        let mut child = Command::new(env!("CARGO_BIN_EXE_loop"))
            .args([
                "cloud",
                "serve",
                "--bind",
                "127.0.0.1:0",
                "--data-dir",
                "must-not-exist",
            ])
            .current_dir(root.path())
            .env("LOOP_CLOUD_ADMIN_TOKEN", "synthetic-admin")
            .env("LOOP_CLOUD_DB_URL", database)
            .env("LOOP_CLOUD_BLOB_STORE", blobs)
            .env("LOOP_CLOUD_S3_ENDPOINT", "http://127.0.0.1:1")
            .env("LOOP_CLOUD_S3_REGION", "us-east-1")
            .env("LOOP_CLOUD_S3_ACCESS_KEY_ID", "synthetic-access")
            .env("LOOP_CLOUD_S3_SECRET_ACCESS_KEY", "synthetic-secret")
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let start = Instant::now();
        while child.try_wait().unwrap().is_none() {
            if start.elapsed() > Duration::from_secs(20) {
                let _ = child.kill();
                let _ = child.wait();
                panic!("invalid storage did not exit");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let out = child.wait_with_output().unwrap();
        assert!(!out.status.success());
        let error = String::from_utf8_lossy(&out.stderr);
        assert!(
            !error.contains("synthetic-")
                && !error.contains("listening on")
                && !error.contains("panicked")
        );
        assert!(
            error.contains("storage")
                || error.contains("S3")
                || error.contains("database URL")
                || error.contains("blob store")
                || error.contains("pair SQLite"),
            "unexpected startup error"
        );
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
    }
}

#[test]
fn serve_help_never_prints_operator_secrets() {
    let output = Command::new(env!("CARGO_BIN_EXE_loop"))
        .args(["cloud", "serve", "--help"])
        .env("LOOP_CLOUD_ADMIN_TOKEN", "synthetic-admin")
        .env(
            "LOOP_CLOUD_DB_URL",
            "postgres://user:synthetic-pg@localhost/db",
        )
        .env("LOOP_CLOUD_GITHUB_WEBHOOK_SECRET", "synthetic-hook")
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(!String::from_utf8_lossy(&output.stdout).contains("synthetic-"));
}
