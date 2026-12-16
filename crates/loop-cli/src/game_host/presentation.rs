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
    scene_gpu::SceneGpu,
    window_metrics::Samples,
    workload::{DEPTH, Workload},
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
}

impl Presentation {
    pub(crate) async fn new(
        instance: &gpu::Instance,
        window: Arc<Window>,
        measure: bool,
        with_hud: bool,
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
                required_features: if measure {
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
        config.present_mode = gpu::PresentMode::Fifo;
        let workload = Workload::new(&device, config.format);
        let hud = with_hud.then(|| HudGpu::new(&window, &device, config.format));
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
    pub(crate) fn set_scene(&mut self, frame: &super::scene::Frame) {
        let authored = self
            .authored
            .get_or_insert_with(|| SceneGpu::new(&self.device, self.config.format));
        authored.set_scene(
            &self.device,
            &self.queue,
            frame,
            self.config.width as f32 / self.config.height.max(1) as f32,
        );
    }

    fn configure(&mut self) {
        self.surface.configure(&self.device, &self.config);
        if let Some(authored) = &mut self.authored {
            authored.resize(
                &self.queue,
                self.config.width as f32 / self.config.height.max(1) as f32,
            );
        }
        self.depth = Some(
            self.device
                .create_texture(&gpu::TextureDescriptor {
                    label: Some("viewport depth"),
                    size: gpu::Extent3d {
                        width: self.config.width,
                        height: self.config.height,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: gpu::TextureDimension::D2,
                    format: DEPTH,
                    usage: gpu::TextureUsages::RENDER_ATTACHMENT,
                    view_formats: &[],
                })
                .create_view(&Default::default()),
        );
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
        Ok(Some(samples.report(&self.device, &self.queue)?))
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
            return Ok(Frame::Skipped);
        };
        use gpu::CurrentSurfaceTexture as Acquired;
        let acquire_start = Instant::now();
        let (frame, reconfigure) = match self.surface.get_current_texture() {
            Acquired::Success(frame) => (frame, false),
            Acquired::Suboptimal(frame) => (frame, true),
            Acquired::Timeout | Acquired::Occluded => return Ok(Frame::Skipped),
            Acquired::Outdated => {
                self.configure();
                return Ok(Frame::Skipped);
            }
            Acquired::Lost => bail!("presentation surface lost; restart this viewport"),
            Acquired::Validation => bail!("GPU presentation validation failed"),
        };
        let encode_start = Instant::now();
        let timing = self.samples.as_ref().and_then(|samples| samples.stamp());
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
                    window: &self.window,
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
        self.queue
            .submit(callbacks.into_iter().chain([encoder.finish()]));
        let submitted = Instant::now();
        self.window.pre_present_notify();
        self.queue.present(frame);
        if let Some(samples) = &mut self.samples {
            samples.record(
                scene_work + (submitted - encode_start),
                encode_start - acquire_start,
                submitted.elapsed(),
                submitted,
            );
        }
        if let Some(png_path) = screenshot {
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
                    window: &self.window,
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
        let bytes_per_pixel = 4u32;
        let unpadded = width * bytes_per_pixel;
        let align = gpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        let padded = unpadded.div_ceil(align) * align;
        let readback = self.device.create_buffer(&gpu::BufferDescriptor {
            label: Some("screenshot readback"),
            size: u64::from(padded) * u64::from(height),
            usage: gpu::BufferUsages::MAP_READ | gpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        encoder.copy_texture_to_buffer(
            gpu::TexelCopyTextureInfo {
                texture: &target,
                mip_level: 0,
                origin: gpu::Origin3d::ZERO,
                aspect: gpu::TextureAspect::All,
            },
            gpu::TexelCopyBufferInfo {
                buffer: &readback,
                layout: gpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded),
                    rows_per_image: Some(height),
                },
            },
            gpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        self.queue
            .submit(callbacks.into_iter().chain([encoder.finish()]));
        let slice = readback.slice(..);
        let (tx, rx) = mpsc::channel();
        slice.map_async(gpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        self.device
            .poll(gpu::PollType::Wait {
                submission_index: None,
                timeout: Some(Duration::from_secs(10)),
            })
            .context("wait for screenshot readback")?;
        rx.recv()
            .context("screenshot readback channel closed")?
            .context("map screenshot buffer")?;
        let mapped = slice
            .get_mapped_range()
            .context("get mapped screenshot range")?;
        let is_bgra = matches!(
            self.config.format,
            gpu::TextureFormat::Bgra8Unorm | gpu::TextureFormat::Bgra8UnormSrgb
        );
        let mut rgba = Vec::with_capacity((width * height * 4) as usize);
        for row in 0..height as usize {
            let start = row * padded as usize;
            let row_bytes = &mapped[start..start + unpadded as usize];
            if is_bgra {
                for px in row_bytes.as_chunks::<4>().0 {
                    rgba.extend_from_slice(&[px[2], px[1], px[0], 255]);
                }
            } else {
                for px in row_bytes.as_chunks::<4>().0 {
                    rgba.extend_from_slice(&[px[0], px[1], px[2], 255]);
                }
            }
        }
        drop(mapped);
        readback.unmap();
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
        Ok(())
    }
}
