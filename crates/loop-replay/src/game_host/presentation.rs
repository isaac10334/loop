//! Native Windows wgpu + winit viewport ownership root.
use anyhow::{Context, Result, bail, ensure};
use std::{
    path::Path,
    sync::{Arc, mpsc},
    time::{Duration, Instant},
};
use wgpu as gpu;
use winit::{dpi::PhysicalSize, event::WindowEvent, window::Window};

use super::{
    SceneState,
    hud_gpu::{HudGpu, HudTarget},
    readback,
    scene_gpu::SceneGpu,
    window_metrics::Samples,
    workload::{Profile, Workload},
    write_png_rgba,
};

pub(crate) enum Frame {
    Presented,
    Skipped,
}

pub(crate) struct Presentation {
    surface: gpu::Surface<'static>,
    depth: Option<gpu::TextureView>,
    workload: Workload,
    authored: Option<SceneGpu>,
    hud: Option<HudGpu>,
    samples: Option<Samples>,
    config: gpu::SurfaceConfiguration,
    queue: gpu::Queue,
    device: gpu::Device,
    lost: mpsc::Receiver<String>,
    pub(crate) adapter: String,
    pub(crate) window: Arc<Window>,
    recording: bool,
    queries: Option<gpu::QuerySet>,
    profile_frames: u32,
    compute_queries: Option<gpu::QuerySet>,
    dispatch_count: u32,
    pub(super) submit_ns: u64,
    pub(super) last_timing: Option<(super::interaction::Timing, Instant)>,
}

impl Presentation {
    pub(crate) async fn new(
        instance: &gpu::Instance,
        window: Arc<Window>,
        measure: bool,
        with_hud: bool,
        capture: bool,
        recording: bool,
        profile: bool,
    ) -> Result<Self> {
        let surface = instance.create_surface(Arc::clone(&window))?;
        let adapter = instance
            .request_adapter(&gpu::RequestAdapterOptions {
                power_preference: gpu::PowerPreference::HighPerformance,
                compatible_surface: Some(&surface),
                ..Default::default()
            })
            .await
            .context("no compatible Vulkan window adapter")?;
        let info = adapter.get_info();
        ensure!(
            matches!(
                info.device_type,
                gpu::DeviceType::DiscreteGpu | gpu::DeviceType::IntegratedGpu
            ),
            "hardware GPU required (found {:?}: {})",
            info.device_type,
            info.name
        );
        let (device, queue) = adapter
            .request_device(&gpu::DeviceDescriptor {
                label: Some("loop native game viewport"),
                required_features: if measure || profile {
                    adapter.features() & gpu::Features::TIMESTAMP_QUERY
                } else {
                    gpu::Features::empty()
                },
                ..Default::default()
            })
            .await?;
        let (notify, lost) = mpsc::channel();
        device.set_device_lost_callback(move |reason, message| {
            let _ = notify.send(format!("{reason:?}: {message}"));
        });
        let size = window.inner_size();
        let mut config = surface
            .get_default_config(&adapter, size.width.max(1), size.height.max(1))
            .context("adapter does not support this surface")?;
        if recording {
            ensure!(
                surface
                    .get_capabilities(&adapter)
                    .formats
                    .contains(&gpu::TextureFormat::Bgra8UnormSrgb),
                "E_INTERACTION_SURFACE: no BGRA sRGB format"
            );
            config.format = gpu::TextureFormat::Bgra8UnormSrgb;
        }
        if capture
            && surface
                .get_capabilities(&adapter)
                .usages
                .contains(gpu::TextureUsages::COPY_SRC)
        {
            config.usage |= gpu::TextureUsages::COPY_SRC;
        }
        config.present_mode = gpu::PresentMode::Fifo;
        let workload = Workload::new(
            &device,
            config.format,
            Profile {
                shader: include_str!("workload.wgsl"),
                marker_uniform: true,
                clear: gpu::Color {
                    r: 0.04,
                    g: 0.05,
                    b: 0.08,
                    a: 1.0,
                },
            },
        );
        let hud = with_hud.then(|| HudGpu::new(Some(&window), &device, config.format));
        let samples = measure.then(|| Samples::new(&device, with_hud));
        let mut state = Self {
            surface,
            depth: None,
            workload,
            authored: None,
            hud,
            samples,
            config,
            queue,
            device,
            lost,
            adapter: info.name,
            window,
            recording,
            queries: None,
            profile_frames: 0,
            compute_queries: None,
            dispatch_count: 0,
            submit_ns: 0,
            last_timing: None,
        };
        state.resize(size);
        Ok(state)
    }

    pub(crate) fn resize(&mut self, size: PhysicalSize<u32>) {
        if size.width == 0 || size.height == 0 {
            self.depth = None;
            return;
        }
        if self.depth.is_some()
            && self.config.width == size.width
            && self.config.height == size.height
        {
            return;
        }
        self.config.width = size.width;
        self.config.height = size.height;
        self.configure();
    }

    /// Select authored rendering for this viewport; legacy callers never call this.
    /// Geometry stays resident until its revision changes; other values update each frame.
    pub(super) fn set_scene(&mut self, frame: &super::scene::Frame) -> super::scene_gpu::Upload {
        let authored = self
            .authored
            .get_or_insert_with(|| SceneGpu::new(&self.device, self.config.format));
        // Count only submitted work. Resolving unwritten timestamp pairs is
        // not portable; a camera-only or retire-only frame has no compute pass.
        if frame.field.is_some()
            && self.compute_queries.is_none()
            && let Some(draw) = &self.queries
        {
            self.compute_queries = Some(self.device.create_query_set(&gpu::QuerySetDescriptor {
                label: Some("field dispatches"),
                ty: gpu::QueryType::Timestamp,
                count: draw.count(),
            }));
        }
        let stamp = self
            .compute_queries
            .as_ref()
            .map(|q| (q, 2 * self.dispatch_count));
        let upload = authored.upload(
            &self.device,
            &self.queue,
            frame,
            self.config.width as f32 / self.config.height.max(1) as f32,
            stamp,
        );
        if stamp.is_some() && upload.field.is_some_and(|b| b.changed_pages > 0) {
            self.dispatch_count += 1;
        }
        upload
    }

    // Arm only after the initial resident frame. Resolve all pairs in one
    // submission after the last present, never inside the measured loop.
    pub(super) fn start_profile(&mut self, frames: usize) {
        if self
            .device
            .features()
            .contains(gpu::Features::TIMESTAMP_QUERY)
        {
            self.queries = Some(self.device.create_query_set(&gpu::QuerySetDescriptor {
                label: Some("authored scene pass"),
                ty: gpu::QueryType::Timestamp,
                count: frames as u32 * 2,
            }));
        }
    }
    pub(super) fn profile_times(&self, frames: usize) -> Result<Option<Vec<Option<f64>>>> {
        let Some(queries) = &self.queries else {
            return Ok(None);
        };
        ensure!(
            self.profile_frames as usize == frames,
            "E_PROFILE_GPU: missing submitted frame"
        );
        let (timestamps, period) = super::window_metrics::resolve(
            &self.device,
            &self.queue,
            queries,
            self.profile_frames * 2,
        )?;
        Ok(Some(
            timestamps
                .as_chunks::<2>()
                .0
                .iter()
                .map(|[start, end]| super::window_metrics::delta(*start, *end, period))
                .collect(),
        ))
    }

    pub(super) fn resolve_fields(
        &self,
        series: &mut super::interaction::profile::Series,
    ) -> Result<()> {
        if let Some(authored) = &self.authored {
            series.field_summary = authored.field_summary(&self.device, &self.queue)?;
        }
        if let Some(queries) = &self.compute_queries
            && self.dispatch_count != 0
        {
            let (ticks, period) = super::window_metrics::resolve(
                &self.device,
                &self.queue,
                queries,
                self.dispatch_count * 2,
            )?;
            let mut pairs = ticks.as_chunks::<2>().0.iter();
            for work in &mut series.work {
                if work.upload.field.is_some_and(|b| b.changed_pages > 0) {
                    let [a, b] = pairs.next().context("E_FIELD_PROFILE: missing dispatch")?;
                    work.gpu_compute_ms = super::window_metrics::delta(*a, *b, period);
                }
            }
            ensure!(
                pairs.next().is_none(),
                "E_FIELD_PROFILE: unmatched dispatch"
            );
        }
        Ok(())
    }
    fn configure(&mut self) {
        self.surface.configure(&self.device, &self.config);
        if let Some(authored) = &mut self.authored {
            authored.resize(
                &self.queue,
                self.config.width as f32 / self.config.height.max(1) as f32,
            );
        }
        self.depth = Some(readback::depth(
            &self.device,
            [self.config.width, self.config.height],
        ));
    }

    pub(super) fn recordable(&self, requested: [u32; 2]) -> bool {
        self.can_copy_surface()
            && self.config.format == gpu::TextureFormat::Bgra8UnormSrgb
            && [self.config.width, self.config.height] == requested
            && self.window.inner_size() == PhysicalSize::new(requested[0], requested[1])
    }

    pub(crate) fn can_copy_surface(&self) -> bool {
        self.config.usage.contains(gpu::TextureUsages::COPY_SRC)
    }

    pub(crate) fn drew_hud(&self) -> bool {
        self.hud.as_ref().is_some_and(|hud| hud.drew_meshes)
    }

    pub(crate) fn hud_event(&mut self, event: &WindowEvent) -> bool {
        self.hud
            .as_mut()
            .is_some_and(|hud| hud.event(&self.window, event))
    }

    pub(crate) fn report_if_finished(&self) -> Result<Option<serde_json::Value>> {
        let Some(samples) = self.samples.as_ref().filter(|s| s.finished()) else {
            return Ok(None);
        };
        let mut report = samples.report(
            &self.device,
            &self.queue,
            super::interaction::profile::summary,
        )?;
        report["target_budget_ms"] = serde_json::json!(8.33);
        Ok(Some(report))
    }

    // Authored updates stage queue writes before surface acquisition. A skipped
    // redraw must retire those writes too, even with no render pass to submit.
    // Without the wait an occluded window has no presentation backpressure.
    fn skip_draw(&self) -> Result<Frame> {
        if self.authored.is_some() {
            self.queue.submit([]);
            self.join()?;
        }
        Ok(Frame::Skipped)
    }

    pub(crate) fn draw(
        &mut self,
        scene: &SceneState,
        scene_work: Duration,
        mut show: impl FnMut(&egui::Context),
        screenshot: Option<&Path>,
    ) -> Result<Frame> {
        if let Ok(lost) = self.lost.try_recv() {
            bail!("GPU unavailable; restart this viewport: {lost}");
        }
        let Some(depth) = self.depth.as_ref() else {
            return self.skip_draw();
        };
        use gpu::CurrentSurfaceTexture as Acquired;
        let acquire_start = Instant::now();
        let (frame, reconfigure) = match self.surface.get_current_texture() {
            Acquired::Success(frame) => (frame, false),
            Acquired::Suboptimal(frame) => (frame, true),
            Acquired::Timeout | Acquired::Occluded => return self.skip_draw(),
            Acquired::Outdated => {
                self.configure();
                return self.skip_draw();
            }
            Acquired::Lost => bail!("presentation surface lost; restart this viewport"),
            Acquired::Validation => bail!("GPU presentation validation failed"),
        };
        let encode_start = Instant::now();
        let timing = self
            .samples
            .as_ref()
            .and_then(|samples| samples.stamp())
            .or_else(|| self.queries.as_ref().map(|q| (q, 2 * self.profile_frames)));
        if self.authored.is_none() {
            self.workload.update_scene(
                &self.queue,
                scene.phase_seconds(),
                scene.marker_offset_f32(),
                scene.speed_milli as f32 / 15.0,
                scene.paused,
            );
        }
        let color = frame.texture.create_view(&Default::default());
        let mut encoder = self.device.create_command_encoder(&Default::default());
        if let Some(authored) = &self.authored {
            authored.encode(&mut encoder, &color, depth, timing);
        } else {
            self.workload.encode(&mut encoder, &color, depth, timing);
        }
        let callbacks = self.hud.as_mut().map_or_else(Vec::new, |hud| {
            hud.encode(
                HudTarget {
                    window: Some(&self.window),
                    device: &self.device,
                    queue: &self.queue,
                    color: &color,
                    size: [self.config.width, self.config.height],
                },
                &mut encoder,
                &mut show,
                timing,
            )
        });
        let commands = encoder.finish();
        let submitting = Instant::now();
        self.queue.submit(callbacks.into_iter().chain([commands]));
        let submitted = Instant::now();
        self.submit_ns = (submitted - submitting).as_nanos() as u64;
        if self.queries.is_some() {
            self.profile_frames += 1;
        }
        // Prefer the actual submitted back buffer to a second render. Retain
        // the existing re-render route for surfaces without COPY_SRC.
        let copy = self.config.usage.contains(gpu::TextureUsages::COPY_SRC);
        if let Some(path) = screenshot.filter(|_| copy) {
            let pixels = readback::rgba(&self.device, &self.queue, &frame.texture)?;
            if self.recording {
                super::offscreen::validate_pixels(&pixels)?;
            }
            write_png_rgba(path, self.config.width, self.config.height, &pixels)?;
        }
        let before_present = Instant::now();
        self.window.pre_present_notify();
        self.queue.present(frame);
        if self.recording {
            let presented = Instant::now();
            self.last_timing = Some((
                super::interaction::Timing {
                    acquire_us: (encode_start - acquire_start).as_micros() as u64,
                    encode_submit_us: (submitted - encode_start).as_micros() as u64,
                    copy_png_us: if screenshot.is_some() && copy {
                        (before_present - submitted).as_micros() as u64
                    } else {
                        0
                    },
                    present_call_us: (presented - before_present).as_micros() as u64,
                },
                presented,
            ));
        }
        if let Some(samples) = &mut self.samples {
            samples.record(
                scene_work + (submitted - encode_start),
                encode_start - acquire_start,
                submitted.elapsed(),
                submitted,
            );
        }
        if let Some(png_path) = screenshot.filter(|_| !copy) {
            self.capture_png(scene, show, png_path)?;
        }
        if reconfigure {
            drop(color);
            self.configure();
        }
        Ok(Frame::Presented)
    }

    fn capture_png(
        &mut self,
        scene: &SceneState,
        show: impl FnMut(&egui::Context),
        path: &Path,
    ) -> Result<()> {
        let width = self.config.width.max(1);
        let height = self.config.height.max(1);
        let target = self.device.create_texture(&gpu::TextureDescriptor {
            label: Some("screenshot color target"),
            size: gpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: gpu::TextureDimension::D2,
            format: self.config.format,
            usage: gpu::TextureUsages::RENDER_ATTACHMENT | gpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let color = target.create_view(&Default::default());
        let depth = self
            .depth
            .as_ref()
            .context("depth attachment missing for screenshot")?;
        if self.authored.is_none() {
            self.workload.update_scene(
                &self.queue,
                scene.phase_seconds(),
                scene.marker_offset_f32(),
                scene.speed_milli as f32 / 15.0,
                scene.paused,
            );
        }
        let mut encoder = self.device.create_command_encoder(&Default::default());
        if let Some(authored) = &self.authored {
            authored.encode(&mut encoder, &color, depth, None);
        } else {
            self.workload.encode(&mut encoder, &color, depth, None);
        }
        let callbacks = self.hud.as_mut().map_or_else(Vec::new, |hud| {
            hud.encode(
                HudTarget {
                    window: Some(&self.window),
                    device: &self.device,
                    queue: &self.queue,
                    color: &color,
                    size: [width, height],
                },
                &mut encoder,
                show,
                None,
            )
        });
        self.queue
            .submit(callbacks.into_iter().chain([encoder.finish()]));
        let rgba = readback::rgba(&self.device, &self.queue, &target)?;
        write_png_rgba(path, width, height, &rgba)?;
        Ok(())
    }

    pub(crate) fn join(&self) -> Result<()> {
        self.device
            .poll(gpu::PollType::Wait {
                submission_index: None,
                timeout: Some(Duration::from_secs(5)),
            })
            .context("await outstanding viewport GPU work")?;
        // A loss delivered during the last submission has no next draw to
        // observe it. Never publish a recording on that path.
        if let Ok(lost) = self.lost.try_recv() {
            bail!("GPU unavailable while closing viewport: {lost}");
        }
        Ok(())
    }
}
