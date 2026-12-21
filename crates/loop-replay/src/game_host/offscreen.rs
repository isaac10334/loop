//! One replay, one hardware device. No surface, window, event loop or input adapter.
use super::{
    GameComponentRuntime, InstanceGuard, SceneState,
    hud_gpu::{HudGpu, HudTarget},
    readback,
    scene::Frame,
    scene_gpu::SceneGpu,
    semantic_hud::Hud,
    sha256_bytes, sha256_file, write_png_rgba,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::mpsc,
};
use wgpu as gpu;

const FORMAT: gpu::TextureFormat = gpu::TextureFormat::Bgra8UnormSrgb;
const MAX_FRAMES: usize = 32;
const MAX_PIXELS: u64 = 32 * 1024 * 1024;
#[derive(Debug, Clone, Copy)]
struct Shot {
    tick: u64,
    size: [u32; 2],
}

fn parse(input: &str) -> Result<Vec<Shot>> {
    let mut shots = Vec::<Shot>::new();
    let mut pixels = 0;
    for spec in input.split(',') {
        let (tick, size) = spec.split_once('@').unwrap_or((spec, "960x540"));
        let tick = tick
            .parse()
            .context("E_CAPTURE_TICKS: expected tick or tick@WIDTHxHEIGHT")?;
        ensure!(
            shots.len() < MAX_FRAMES && shots.last().is_none_or(|last| last.tick < tick),
            "E_CAPTURE_TICKS: request 1..={MAX_FRAMES} strictly increasing ticks"
        );
        let (width, height) = size
            .split_once('x')
            .context("E_CAPTURE_SIZE: expected WIDTHxHEIGHT")?;
        let size = [
            width
                .parse::<u32>()
                .context("E_CAPTURE_SIZE: invalid width")?,
            height
                .parse::<u32>()
                .context("E_CAPTURE_SIZE: invalid height")?,
        ];
        ensure!(
            (64..=1920).contains(&size[0]) && (64..=1080).contains(&size[1]),
            "E_CAPTURE_SIZE: use 64x64 through 1920x1080"
        );
        pixels += u64::from(size[0]) * u64::from(size[1]);
        ensure!(
            pixels <= MAX_PIXELS,
            "E_CAPTURE_BUDGET: request at most {MAX_PIXELS} pixels in total"
        );
        shots.push(Shot { tick, size });
    }
    Ok(shots)
}

pub(super) struct Capture {
    destination: PathBuf,
    staging: tempfile::TempDir,
    shots: Vec<Shot>,
    frames: Vec<Value>,
    adapter: gpu::AdapterInfo,
    renderer: SceneGpu,
    pending: Option<super::scene::Mesh>,
    hud: Option<HudGpu>,
    device: gpu::Device,
    queue: gpu::Queue,
    lost: mpsc::Receiver<String>,
}

pub(super) fn stage(destination: &Path) -> Result<(PathBuf, tempfile::TempDir)> {
    ensure!(
        !destination.try_exists()?,
        "E_CAPTURE_EXISTS: output must be a new directory"
    );
    let parent = destination
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let parent = parent
        .canonicalize()
        .context("E_CAPTURE_OUTPUT: expected an existing parent directory")?;
    ensure!(
        !parent
            .components()
            .any(|part| part.as_os_str().eq_ignore_ascii_case(".loop")),
        "E_CAPTURE_OUTPUT: reserved host state directory"
    );
    let destination = parent.join(
        destination
            .file_name()
            .context("E_CAPTURE_OUTPUT: expected new directory name")?,
    );
    let staging = tempfile::Builder::new()
        .prefix(".loop-capture-")
        .tempdir_in(parent)
        .context("E_CAPTURE_OUTPUT: expected an existing parent directory")?;
    Ok((destination, staging))
}

impl Capture {
    pub(super) fn adapter_name(&self) -> &str {
        &self.adapter.name
    }

    pub(super) fn last_png(&self) -> Option<&str> {
        self.frames.last()?["pngSha256"].as_str()
    }

    pub(super) fn new(destination: PathBuf, ticks: &str, with_hud: bool) -> Result<Self> {
        let shots = parse(ticks)?;
        let (destination, staging) = stage(&destination)?;
        let instance = gpu::Instance::new(gpu::InstanceDescriptor {
            backends: gpu::Backends::VULKAN,
            ..gpu::InstanceDescriptor::new_without_display_handle()
        });
        let adapter = pollster::block_on(instance.request_adapter(&gpu::RequestAdapterOptions {
            power_preference: gpu::PowerPreference::HighPerformance,
            ..Default::default()
        }))
        .context(
            "E_CAPTURE_UNAVAILABLE: no Vulkan adapter; omit --offscreen for state-only replay",
        )?;
        let info = adapter.get_info();
        ensure!(
            matches!(
                info.device_type,
                gpu::DeviceType::DiscreteGpu | gpu::DeviceType::IntegratedGpu
            ),
            "E_CAPTURE_ADAPTER: hardware GPU required; found {:?} {}",
            info.device_type,
            info.name
        );
        let (device, queue) =
            pollster::block_on(adapter.request_device(&gpu::DeviceDescriptor::default()))
                .context("E_CAPTURE_UNAVAILABLE: Vulkan device creation failed")?;
        let (tx, lost) = mpsc::channel();
        device.set_device_lost_callback(move |reason, message| {
            let _ = tx.send(format!("{reason:?}: {message}"));
        });
        let renderer = SceneGpu::new(&device, FORMAT);
        let hud = with_hud.then(|| HudGpu::new(None, &device, FORMAT));
        Ok(Self {
            destination,
            staging,
            shots,
            frames: Vec::new(),
            adapter: info,
            renderer,
            pending: None,
            hud,
            device,
            queue,
            lost,
        })
    }

    pub(super) fn observe(
        &mut self,
        runtime: &mut GameComponentRuntime,
        state: &SceneState,
        mut frame: Frame,
        step: usize,
    ) -> Result<()> {
        let index = self.frames.len();
        ensure!(
            index == 0 || self.shots[index - 1].tick != state.tick,
            "E_CAPTURE_AMBIGUOUS: selected tick {} occurs more than once",
            state.tick
        );
        let Some(&Shot {
            tick,
            size: [width, height],
        }) = self.shots.get(index)
        else {
            return Ok(());
        };
        ensure!(
            state.tick <= tick,
            "E_CAPTURE_MISSING: replay skipped requested tick {tick}"
        );
        // The guest sends each full revision only once. Retain at most the
        // newest unseen mesh; do not queue uploads for skipped render ticks.
        if frame.mesh.is_some() {
            self.pending = frame.mesh.take();
        }
        if state.tick != tick {
            return Ok(());
        }
        frame.mesh = self.pending.take();
        self.renderer.set_scene(
            &self.device,
            &self.queue,
            &frame,
            width as f32 / height as f32,
        );
        let target = self.device.create_texture(&gpu::TextureDescriptor {
            label: Some("authored replay"),
            size: gpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: gpu::TextureDimension::D2,
            format: FORMAT,
            usage: gpu::TextureUsages::RENDER_ATTACHMENT | gpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let color = target.create_view(&Default::default());
        let depth = readback::depth(&self.device, [width, height]);
        let mut encoder = self.device.create_command_encoder(&Default::default());
        self.renderer.encode(&mut encoder, &color, &depth, None);
        self.queue.submit([encoder.finish()]);
        // A HUD must not turn an empty render target into passing scene evidence.
        let mut pixels = readback::rgba(&self.device, &self.queue, &target)?;
        validate_pixels(&pixels)?;
        let scene_hash = sha256_bytes(&pixels);
        if let Some(gpu_hud) = &mut self.hud {
            let mut hud = Hud::default();
            hud.update_from_component_json(&runtime.render_hud_json(false)?)?;
            // Settle immediate-mode layout without advancing simulation or
            // blending more than one overlay onto the final scene.
            for _ in 0..3 {
                let mut encoder = self.device.create_command_encoder(&Default::default());
                self.renderer.encode(&mut encoder, &color, &depth, None);
                let callbacks = gpu_hud.encode(
                    HudTarget {
                        window: None,
                        device: &self.device,
                        queue: &self.queue,
                        color: &color,
                        size: [width, height],
                    },
                    &mut encoder,
                    |ctx| hud.show(ctx, true),
                    None,
                );
                self.queue
                    .submit(callbacks.into_iter().chain([encoder.finish()]));
            }
            ensure!(
                gpu_hud.drew_meshes,
                "E_CAPTURE_HUD: requested HUD drew no meshes"
            );
            pixels = readback::rgba(&self.device, &self.queue, &target)?;
            validate_pixels(&pixels)?;
            ensure!(
                sha256_bytes(&pixels) != scene_hash,
                "E_CAPTURE_HUD: requested HUD changed no pixels"
            );
        }
        ensure!(
            &runtime.snapshot()? == state,
            "E_CAPTURE_STATE: rendering changed simulation state"
        );
        if let Ok(reason) = self.lost.try_recv() {
            anyhow::bail!("E_CAPTURE_DEVICE_LOST: {reason}");
        }
        let file = format!("tick-{tick}.png");
        let path = self.staging.path().join(&file);
        write_png_rgba(&path, width, height, &pixels)?;
        self.frames.push(json!({
            "frameId": index, "tick": tick, "step": step,
            "viewport": [width, height], "file": file,
            "stateSha256": sha256_bytes(&serde_json::to_vec(state)?),
            "authoredScene": runtime.scene_receipt(),
            "sceneRgbaSha256": scene_hash,
            "rgbaSha256": sha256_bytes(&pixels),
            "pngSha256": sha256_file(&path)?,
        }));
        Ok(())
    }

    pub(super) fn publish(self, guard: &mut InstanceGuard, identity: Value) -> Result<Value> {
        if let Some(missing) = self.shots.get(self.frames.len()) {
            anyhow::bail!(
                "E_CAPTURE_MISSING: replay ended before tick {}",
                missing.tick
            )
        }
        let receipt = json!({
            "schemaVersion": 1, "mode": "offscreen", "source": identity,
            "adapter": self.adapter.name,
            "deviceType": format!("{:?}", self.adapter.device_type),
            "backend": format!("{:?}", self.adapter.backend),
            "format": format!("{FORMAT:?}"), "colorSpace": "sRGB",
            "hud": self.hud.is_some(), "frames": self.frames,
            "dropped": [], "skipped": [],
        });
        fs::write(
            self.staging.path().join("frames.json"),
            serde_json::to_vec_pretty(&receipt)?,
        )?;
        guard.check_replay()?;
        publish_new(self.staging, &self.destination)
            .context("E_CAPTURE_OUTPUT: cannot publish new capture directory")?;
        Ok(receipt)
    }
}

// std::fs::rename requests replacement on Windows. The output directory
// must still be absent at the instant the same-volume rename takes effect.
pub(super) fn publish_new(staging: tempfile::TempDir, destination: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32;
    }
    fn wide(path: &Path) -> Result<Vec<u16>> {
        let mut name: Vec<_> = path.as_os_str().encode_wide().collect();
        ensure!(!name.contains(&0), "NUL in capture path");
        name.push(0);
        Ok(name)
    }
    let from = wide(staging.path())?;
    let to = wide(destination)?;
    // SAFETY: both buffers are NUL-terminated and live throughout this synchronous call.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    // Do not let TempDir's destructor remove a new occupant of the old name.
    let _ = staging.keep();
    Ok(())
}

pub(super) fn validate_pixels(rgba: &[u8]) -> Result<()> {
    let mut pixels = rgba.as_chunks::<4>().0.iter();
    let first = pixels.next().context("E_CAPTURE_BLANK: no pixels")?;
    ensure!(
        pixels.any(|p| p[..3] != first[..3]),
        "E_CAPTURE_BLANK: uniform scene before HUD"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn publication_never_replaces_a_late_empty_directory() {
        let root = tempfile::tempdir().unwrap();
        let staged = tempfile::tempdir_in(root.path()).unwrap();
        fs::write(staged.path().join("frame"), b"bytes").unwrap();
        let late = root.path().join("late");
        fs::create_dir(&late).unwrap();
        assert!(publish_new(staged, &late).is_err());
        assert_eq!(fs::read_dir(late).unwrap().count(), 0);
    }

    #[test]
    fn selection_is_ordered_and_bounded() {
        let plan = parse("0,2@801x480").unwrap();
        assert_eq!(plan[0].size, [960, 540]);
        assert_eq!(plan[1].size, [801, 480]);
        for invalid in [
            "",
            "1,1",
            "4,2",
            "0@0x64",
            "2@1921x100",
            "0@64x1081",
            "0@1x",
            "0,1,",
        ] {
            assert!(parse(invalid).is_err(), "{invalid}");
        }
        for (n, s) in [(33, "@64x64"), (17, "@1920x1080")] {
            assert!(
                parse(
                    &(0..n)
                        .map(|i| format!("{i}{s}"))
                        .collect::<Vec<_>>()
                        .join(",")
                )
                .is_err()
            );
        }
        assert!(validate_pixels(&[10, 10, 10, 255, 10, 10, 10, 0]).is_err());
        assert!(validate_pixels(&[10, 10, 10, 255, 10, 20, 10, 255]).is_ok());
    }
}
