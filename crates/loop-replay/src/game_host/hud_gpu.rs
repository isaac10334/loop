use winit::{event::WindowEvent, window::Window};

pub(crate) struct HudTarget<'a> {
    pub window: Option<&'a Window>,
    pub device: &'a wgpu::Device,
    pub queue: &'a wgpu::Queue,
    pub color: &'a wgpu::TextureView,
    pub size: [u32; 2],
}

pub(crate) struct HudGpu {
    context: egui::Context,
    state: Option<egui_winit::State>,
    renderer: egui_wgpu::Renderer,
    pub(crate) drew_meshes: bool,
}

impl HudGpu {
    pub fn new(window: Option<&Window>, device: &wgpu::Device, color: wgpu::TextureFormat) -> Self {
        let context = egui::Context::default();
        let state = window.map(|window| {
            egui_winit::State::new(
                context.clone(),
                egui::ViewportId::ROOT,
                window,
                Some(window.scale_factor() as f32),
                window.theme(),
                Some(device.limits().max_texture_dimension_2d as usize),
            )
        });
        let renderer = egui_wgpu::Renderer::new(device, color, Default::default());
        Self {
            context,
            state,
            renderer,
            drew_meshes: false,
        }
    }

    pub fn event(&mut self, window: &Window, event: &WindowEvent) -> bool {
        self.state
            .as_mut()
            .is_some_and(|state| state.on_window_event(window, event).consumed)
    }

    pub fn encode(
        &mut self,
        target: HudTarget<'_>,
        encoder: &mut wgpu::CommandEncoder,
        show: impl FnMut(&egui::Context),
        timing: Option<(&wgpu::QuerySet, u32)>,
    ) -> Vec<wgpu::CommandBuffer> {
        let HudTarget {
            window,
            device,
            queue,
            color,
            size,
        } = target;
        let input = match (self.state.as_mut(), window) {
            (Some(state), Some(window)) => state.take_egui_input(window),
            _ => egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    egui::vec2(size[0] as f32, size[1] as f32),
                )),
                time: Some(0.0),
                ..Default::default()
            },
        };
        let mut output = self.context.run_pass(input, show);
        if let (Some(state), Some(window)) = (self.state.as_mut(), window) {
            state.handle_platform_output(window, output.platform_output);
        }
        let primitives = self
            .context
            .tessellate(output.shapes, output.pixels_per_point);
        self.drew_meshes = !primitives.is_empty();
        let screen = egui_wgpu::ScreenDescriptor {
            size_in_pixels: size,
            pixels_per_point: output.pixels_per_point,
        };
        for (id, deltas) in &output.textures_delta.set {
            for delta in deltas {
                self.renderer.update_texture(device, queue, *id, delta);
            }
        }
        let buffers = self
            .renderer
            .update_buffers(device, queue, encoder, &primitives, &screen);
        {
            let pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("semantic Loop UI HUD"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: color,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Load,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: timing.map(|(query_set, start)| {
                    wgpu::RenderPassTimestampWrites {
                        query_set,
                        beginning_of_pass_write_index: None,
                        end_of_pass_write_index: Some(start + 2),
                    }
                }),
                occlusion_query_set: None,
                multiview_mask: None,
            });
            self.renderer
                .render(&mut pass.forget_lifetime(), &primitives, &screen);
        }
        for id in &output.textures_delta.free {
            self.renderer.free_texture(id);
        }
        output.textures_delta.clear();
        buffers
    }
}
