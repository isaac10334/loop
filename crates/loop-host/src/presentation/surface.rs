use super::{Grants, Instance, Linked, Options};
use anyhow::{Context, Result, bail, ensure};
use pollster::block_on;
use std::{
    sync::{Arc, OnceLock},
    time::Duration,
};
use wgpu::{CurrentSurfaceTexture as Acquired, TextureFormat};
use winit::{dpi::PhysicalSize, event_loop::ActiveEventLoop, window::Window};

pub(super) struct View {
    pub instance: Instance,
    blitter: wgpu::util::TextureBlitter,
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    pub(super) device: wgpu::Device,
    pub(super) queue: wgpu::Queue,
    fault: Arc<OnceLock<String>>,
    #[cfg(test)]
    immediate: bool,
    reconfigure: bool,
    pub window: Arc<Window>,
}

fn surface_format(
    version: u32,
    default: TextureFormat,
    supported: &[TextureFormat],
) -> Result<TextureFormat> {
    if version == 1 {
        // Preserve the original preference and fallback for legacy programs.
        let unorm = default.remove_srgb_suffix();
        return Ok(if supported.contains(&unorm) {
            unorm
        } else {
            default
        });
    }
    // The reviewed resolve shader already encoded the display channels.
    // An sRGB attachment would apply a second transfer during the blit.
    supported
        .iter()
        .copied()
        .find(|format| {
            matches!(
                format,
                TextureFormat::Bgra8Unorm | TextureFormat::Rgba8Unorm
            )
        })
        .context("E_PRESENTATION_FORMAT: resolved display requires BGRA8Unorm or RGBA8Unorm")
}

impl View {
    pub fn open(
        event_loop: &ActiveEventLoop,
        linked: &Linked,
        approved: &str,
        grants: Grants,
        options: &Options,
    ) -> Result<Self> {
        let window = Arc::new(
            event_loop.create_window(
                Window::default_attributes()
                    .with_title(&options.title)
                    .with_active(options.schedule.is_none())
                    .with_inner_size(PhysicalSize::<u32>::from(options.size))
                    .with_visible(false),
            )?,
        );
        let api = wgpu::Instance::new(wgpu::InstanceDescriptor {
            backends: wgpu::Backends::VULKAN,
            ..wgpu::InstanceDescriptor::new_without_display_handle()
        });
        let surface = api.create_surface(window.clone())?;
        let adapter = block_on(api.request_adapter(&wgpu::RequestAdapterOptions {
            compatible_surface: Some(&surface),
            ..Default::default()
        }))
        .context("request Vulkan presentation adapter")?;
        let (device, queue) = block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            required_features: crate::runtime::graphics::timing_features(
                &adapter,
                options.gpu_timing,
            ),
            ..Default::default()
        }))
        .context("open presentation device")?;
        // Callbacks may arrive off-thread. Never access the window or guest here.
        let fault = Arc::new(OnceLock::new());
        let lost = fault.clone();
        device.set_device_lost_callback(move |reason, message| {
            let _ = lost.set(format!("device lost ({reason:?}): {message}"));
        });
        let errors = fault.clone();
        device.on_uncaptured_error(Arc::new(move |error: wgpu::Error| {
            let _ = errors.set(error.to_string());
        }));
        let mut instance =
            Instance::launch_on(linked, approved, grants, device.clone(), queue.clone())?;
        if options.gpu_timing {
            instance.graphics_mut()?.start_timing(true)?;
        }
        let size = window.inner_size();
        let mut config = surface
            .get_default_config(&adapter, size.width, size.height)
            .context("incompatible Vulkan surface")?;
        config.present_mode = wgpu::PresentMode::Fifo;
        config.format = surface_format(
            instance
                .graphics()
                .context("missing GPU output")?
                .program_version(),
            config.format,
            &surface.get_capabilities(&adapter).formats,
        )?;
        let blitter = wgpu::util::TextureBlitter::new(&device, config.format);
        #[cfg(test)]
        let surface_modes = surface.get_capabilities(&adapter).present_modes;
        let view = Self {
            instance,
            blitter,
            surface,
            config,
            device,
            queue,
            fault,
            #[cfg(test)]
            immediate: surface_modes.contains(&wgpu::PresentMode::Immediate),
            reconfigure: true,
            window,
        };
        view.check()?;
        view.window.set_visible(true);
        Ok(view)
    }

    pub fn check(&self) -> Result<()> {
        if let Some(fault) = self.fault.get() {
            bail!("E_PRESENTATION_GPU: {fault}; restart this session");
        }
        Ok(())
    }

    // Acquire before advancing guest state. No old back buffer survives a resize.
    pub fn acquire(&mut self, size: PhysicalSize<u32>) -> Result<Option<wgpu::SurfaceTexture>> {
        self.check()?;
        if size.width == 0 || size.height == 0 {
            return Ok(None);
        }
        if self.reconfigure || (size.width, size.height) != (self.config.width, self.config.height)
        {
            ensure!(
                size.width.max(size.height) <= self.device.limits().max_texture_dimension_2d,
                "presentation surface exceeds device limit"
            );
            self.config.width = size.width;
            self.config.height = size.height;
            self.surface.configure(&self.device, &self.config);
            self.check()?;
            self.reconfigure = false;
        }
        match self.surface.get_current_texture() {
            Acquired::Success(frame) => Ok(Some(frame)),
            Acquired::Suboptimal(frame) => {
                self.reconfigure = true;
                Ok(Some(frame))
            }
            Acquired::Timeout | Acquired::Occluded => Ok(None),
            Acquired::Outdated => {
                self.reconfigure = true;
                Ok(None)
            }
            Acquired::Lost => bail!("presentation surface lost; restart this session"),
            Acquired::Validation => bail!("presentation surface validation failed"),
        }
    }

    pub fn present(&mut self, frame: wgpu::SurfaceTexture, measure: bool) -> Result<()> {
        let source = self
            .instance
            .graphics()
            .context("missing GPU output")?
            .output();
        let target = frame.texture.create_view(&Default::default());
        let mut encoder = self.device.create_command_encoder(&Default::default());
        self.blitter
            .copy(&self.device, &mut encoder, source, &target);
        self.queue.submit([encoder.finish()]);
        self.check()?;
        self.window.pre_present_notify();
        let start = measure.then(std::time::Instant::now);
        self.queue.present(frame);
        if let Some(start) = start {
            let elapsed = start.elapsed();
            self.instance.graphics_mut()?.record_present(elapsed);
        }
        self.check()
    }

    pub fn drain(&self) -> Result<()> {
        self.device
            .poll(wgpu::PollType::Wait {
                submission_index: None,
                timeout: Some(Duration::from_secs(10)),
            })
            .context("drain presentation queue")?;
        self.check()
    }
}

#[cfg(test)]
mod tests {
    use super::surface_format;
    use wgpu::TextureFormat::{Bgra8Unorm, Bgra8UnormSrgb, Rgba8Unorm, Rgba16Float};

    #[test]
    fn resolved_display_needs_unorm_even_if_the_default_is_srgb() {
        for target in [Bgra8Unorm, Rgba8Unorm] {
            let formats = [Bgra8UnormSrgb, Rgba16Float, target];
            assert_eq!(surface_format(2, formats[0], &formats).unwrap(), target);
        }
        let unsupported = [Bgra8UnormSrgb, Rgba16Float];
        assert!(surface_format(2, unsupported[0], &unsupported).is_err());
    }

    #[test]
    fn legacy_blit_prefers_the_matching_unorm_and_keeps_its_fallback() {
        let formats = [Bgra8UnormSrgb, Rgba8Unorm, Bgra8Unorm];
        assert_eq!(surface_format(1, formats[0], &formats).unwrap(), Bgra8Unorm);
        assert_eq!(
            surface_format(1, formats[0], &formats[..2]).unwrap(),
            formats[0]
        );
    }
}

#[cfg(test)]
mod replay;
