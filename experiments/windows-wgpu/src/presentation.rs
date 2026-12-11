//! Trusted fixture ownership root: one window, swapchain, GPU device and workload.
use anyhow::{Context, Result, bail, ensure};
use std::{
    sync::{Arc, mpsc},
    time::Duration,
};
use wgpu as gpu;
use winit::{dpi::PhysicalSize, event::WindowEvent, window::Window};

use crate::{
    hud_gpu::{HudGpu, HudTarget},
    workload::{DEPTH, Workload},
};

pub(crate) enum Frame {
    Presented,
    Skipped,
}

pub(crate) struct Presentation {
    surface: gpu::Surface<'static>,
    depth: Option<gpu::TextureView>,
    workload: Workload,
    hud: HudGpu,
    config: gpu::SurfaceConfiguration,
    queue: gpu::Queue,
    device: gpu::Device,
    lost: mpsc::Receiver<String>,
    pub(crate) adapter: String,
    pub(crate) window: Arc<Window>,
}

impl Presentation {
    pub(crate) async fn new(instance: &gpu::Instance, window: Arc<Window>) -> Result<Self> {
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
            "hardware GPU required"
        );
        let (device, queue) = adapter
            .request_device(&gpu::DeviceDescriptor {
                label: Some("native viewport"),
                ..Default::default()
            })
            .await?;
        let (notify, lost) = mpsc::channel();
        device.set_device_lost_callback(move |reason, message| {
            let _ = notify.send(format!("{reason:?}: {message}"));
        });
        let size = window.inner_size();
        let config = surface
            .get_default_config(&adapter, size.width.max(1), size.height.max(1))
            .context("adapter does not support this surface")?;
        let workload = Workload::new(&device, config.format);
        let hud = HudGpu::new(&window, &device, config.format);
        let mut state = Self {
            surface,
            depth: None,
            workload,
            hud,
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

    fn configure(&mut self) {
        self.surface.configure(&self.device, &self.config);
        // Swapchain and depth resize together. Geometry and shader pipelines stay resident.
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
        self.hud.drew_meshes
    }

    pub(crate) fn hud_event(&mut self, event: &WindowEvent) -> bool {
        self.hud.event(&self.window, event)
    }

    pub(crate) fn draw(&mut self, time: f32, show: impl FnMut(&egui::Context)) -> Result<Frame> {
        if let Ok(lost) = self.lost.try_recv() {
            bail!("GPU unavailable; restart this viewport: {lost}");
        }
        let Some(depth) = self.depth.as_ref() else {
            return Ok(Frame::Skipped);
        };
        use gpu::CurrentSurfaceTexture as Acquired;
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
        self.workload.update_time(&self.queue, time);
        let color = frame.texture.create_view(&Default::default());
        let mut encoder = self.device.create_command_encoder(&Default::default());
        self.workload.encode(&mut encoder, &color, depth, None);
        let callbacks = self.hud.encode(
            HudTarget {
                window: &self.window,
                device: &self.device,
                queue: &self.queue,
                color: &color,
                size: [self.config.width, self.config.height],
            },
            &mut encoder,
            show,
        );
        self.queue
            .submit(callbacks.into_iter().chain([encoder.finish()]));
        self.window.pre_present_notify();
        self.queue.present(frame);
        if reconfigure {
            drop(color);
            self.configure();
        }
        Ok(Frame::Presented)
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
