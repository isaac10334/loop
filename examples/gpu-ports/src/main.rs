//! Independent headless verifier for the two GPU ports workloads.
use anyhow::{Context, Result, bail, ensure};
use loop_host::{
    profile::Linked,
    runtime::{Grants, Instance},
};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    path::Path,
    thread,
    time::{Duration, Instant},
};

const WIDTH: usize = 512;
const HEIGHT: usize = 256;
const BYTES: usize = 4 * WIDTH * HEIGHT;
const CHUNK: usize = 64 * 1024;

fn sha(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

// The assembly step reads bytes only; it neither approves nor runs a profile.
fn pack(guest: &Path, out: &Path, mode: &str) -> Result<()> {
    let guest = fs::read(guest)?;
    let (width, height, compute, render) = match mode {
        "pack" => (
            WIDTH,
            HEIGHT,
            include_str!("../../gpu-cost/src/compute.wgsl").to_owned(),
            include_str!("../../gpu-cost/src/triangle.wgsl").to_owned(),
        ),
        "pack-compute" | "pack-render" => {
            let weighted = |source: &str, heavy: bool| {
                let rounds = if heavy { 256 } else { 1 };
                let hash = include_str!("../shaders/hash.wgsl");
                format!("const rounds = {rounds}u;\n{hash}\n{source}")
            };
            (
                1920,
                1080,
                weighted(include_str!("../shaders/fill.wgsl"), mode == "pack-compute"),
                weighted(include_str!("../shaders/draw.wgsl"), mode == "pack-render"),
            )
        }
        _ => bail!("expected pack, pack-compute or pack-render"),
    };
    let program = serde_json::to_vec_pretty(&json!({
        "version":1,"width":width,"height":height,
        "buffers":[{"size":4,"usage":["uniform","copy-dst"]},{"size":4 * width * height,"usage":["storage","copy-src"]}],
        "shaders":[compute,render],
        "pipelines":[
            {"kind":"compute","shader":0,"entry":"fill","bindings":[
                {"binding":0,"buffer":0,"type":"uniform"},
                {"binding":1,"buffer":1,"type":"storage"}]},
            {"kind":"render","shader":1,"vertex":"vertex","fragment":"fragment","depth":true,
                "bindings":[{"binding":0,"buffer":1,"type":"read-only-storage"}]}
        ]
    }))?;
    let mut profile = format!(
        r#"version = 1
root = "app"

[program]
file = "program.json"
sha256 = "{}"

[[component]]
id = "app"
file = "guest.wasm"
sha256 = "{}"
[component.bindings]
"loopkit:runtime/gpu@0.1.0" = "$host"
"#,
        sha(&program),
        sha(&guest)
    );
    // Pin the compiler's actual P2 imports rather than accepting arbitrary names.
    for port in [
        "io/poll",
        "io/error",
        "io/streams",
        "clocks/monotonic-clock",
        "cli/stdout",
        "cli/stderr",
        "cli/stdin",
        "cli/environment",
        "cli/exit",
        "cli/terminal-input",
        "cli/terminal-output",
        "cli/terminal-stdin",
        "cli/terminal-stdout",
        "cli/terminal-stderr",
    ] {
        profile.push_str(&format!("\"wasi:{port}@0.2.9\" = \"$host\"\n"));
    }
    fs::create_dir(out)?;
    fs::write(out.join("guest.wasm"), guest)?;
    fs::write(out.join("program.json"), program)?;
    let plan = out.join("ports.loop.toml");
    fs::write(&plan, profile)?;
    let linked = Linked::load(&plan)?;
    println!(
        "{}",
        json!({"profile":plan,"sha256":linked.sha256(),"executed":false})
    );
    Ok(())
}

// All pixel centers miss the diagonal. Screen-space vertices (64,32),
// (448,32), (64,224) define the half-plane x+2y < 512 at pixel centers.
fn expected(seed: u8, draw: bool) -> Vec<u8> {
    let mut data = Vec::with_capacity(BYTES);
    for y in 0..HEIGHT {
        for x in 0..WIDTH {
            let near = x >= 64 && y >= 32 && 2 * x + 4 * y + 3 < 1024;
            let pixel = if draw && !near {
                [0, 0, 0, 255]
            } else {
                [
                    (x + usize::from(seed)) as u8,
                    (y as u8) ^ seed,
                    (3 * x + 7 * y + usize::from(seed)) as u8,
                    255,
                ]
            };
            data.extend(pixel);
        }
    }
    data
}

fn compare(label: &str, bytes: &[u8], reference: &[u8]) -> Result<()> {
    ensure!(
        bytes.len() == BYTES,
        "{label}: expected {BYTES} bytes, got {}",
        bytes.len()
    );
    if let Some(i) = bytes.iter().zip(reference).position(|(a, b)| a != b) {
        bail!(
            "{label}: mismatch at byte {i}: {} != {}",
            bytes[i],
            reference[i]
        );
    }
    Ok(())
}

fn read_storage(app: &mut Instance) -> Result<Vec<u8>> {
    ensure!(
        app.request_summary(0, 0, 4).is_err(),
        "uniform lacks copy-src"
    );
    ensure!(
        app.request_summary(1, 0, (CHUNK + 4) as u64).is_err(),
        "summary cap missing"
    );
    let mut data = Vec::with_capacity(BYTES);
    let deadline = Instant::now() + Duration::from_secs(15);
    for start in (0..BYTES).step_by(CHUNK) {
        app.request_summary(1, start as u64, CHUNK as u64)?;
        ensure!(
            app.request_summary(1, 0, 4).is_err(),
            "second summary accepted"
        );
        loop {
            if let Some(bytes) = app.poll_summary()? {
                ensure!(bytes.len() == CHUNK, "short summary");
                data.extend(bytes);
                break;
            }
            ensure!(Instant::now() < deadline, "summary deadline");
            thread::yield_now();
        }
    }
    Ok(data)
}

fn check(profile: &Path, approved: &str, cli_rgba: &Path) -> Result<()> {
    let linked = Linked::load(profile)?;
    ensure!(
        Instance::check_grants(&linked, approved, &Grants::default()).is_err(),
        "missing GPU grant accepted"
    );
    let grants = Grants {
        gpu: Some("app".into()),
        ..Grants::default()
    };
    let mut app = Instance::launch(&linked, approved, grants)?;
    ensure!(
        app.frame(&app.input())? == 13u32.to_le_bytes(),
        "compute reply"
    );
    let first = app.graphics().context("no GPU session")?.stats();
    ensure!(
        first.commands == 2 && first.submissions == 1 && first.readback_bytes == 0,
        "expected one upload and one dispatch before the first host read"
    );
    let compute = read_storage(&mut app)?;
    compare("storage", &compute, &expected(13, false))?;
    ensure!(
        app.frame(&app.input())? == 71u32.to_le_bytes(),
        "draw reply"
    );
    let triangles = app.capture()?;
    let reference = expected(71, true);
    compare("embedder RGBA", &triangles, &reference)?;
    compare("CLI RGBA", &fs::read(cli_rgba)?, &reference)?;
    let gpu = app.graphics().context("no GPU session")?;
    let stats = gpu.stats();
    ensure!(
        stats.submissions == 2
            && stats.commands == 5
            && stats.write_bytes == 8
            && stats.readback_bytes == 2 * BYTES as u64,
        "unexpected transfers or command count"
    );
    let report = json!({"profileSha256":linked.sha256(),"componentSha256":linked.component_sha256(),
        "adapter":gpu.adapter(),"storageSha256":sha(&compute),"rgbaSha256":sha(&triangles),
        "bytesComparedPerOutput":BYTES,"cliMatches":true,"statsBeforeRevocation":stats});
    app.request_summary(1, 0, 4)?;
    app.cancellation().revoke();
    ensure!(app.poll_summary().is_err(), "revoked summary escaped");
    println!("{report}");
    Ok(())
}

#[test]
fn oracle_rejects_stale_data_and_a_missing_triangle() {
    let image = expected(71, true);
    let pixels = image.as_chunks::<4>().0;
    assert_eq!(pixels[32 * WIDTH + 64], [135, 103, 231, 255]);
    assert_eq!(pixels[32 * WIDTH + 63], [0, 0, 0, 255]);
    assert_eq!(
        pixels.iter().filter(|p| **p != [0, 0, 0, 255]).count(),
        36_864
    );
    assert!(compare("stale", &expected(13, true), &image).is_err());
    assert!(compare("uncropped", &expected(71, false), &image).is_err());
    assert!(compare("short", &image[4..], &image).is_err());
}

fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    match args.as_slice() {
        [mode, guest, out] => pack(Path::new(guest), Path::new(out), mode),
        [mode, profile, approved, rgba] if mode == "check" => {
            check(Path::new(profile), approved, Path::new(rgba))
        }
        _ => bail!(
            "expected pack|pack-compute|pack-render GUEST.wasm NEW_DIRECTORY or check PROFILE APPROVED_SHA256 CLI.rgba"
        ),
    }
}
