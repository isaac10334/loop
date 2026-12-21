use crate::game_host::{readback, scene_gpu::SceneGpu};
use wgpu as gpu;
const FORMAT: gpu::TextureFormat = gpu::TextureFormat::Bgra8UnormSrgb;
pub(super) fn create() -> (gpu::Device, gpu::Queue, SceneGpu) {
    let instance = gpu::Instance::new(gpu::InstanceDescriptor {
        backends: gpu::Backends::VULKAN,
        ..gpu::InstanceDescriptor::new_without_display_handle()
    });
    let adapter = pollster::block_on(instance.request_adapter(&Default::default())).unwrap();
    assert!(matches!(
        adapter.get_info().device_type,
        gpu::DeviceType::DiscreteGpu | gpu::DeviceType::IntegratedGpu
    ));
    let (device, queue) = pollster::block_on(adapter.request_device(&Default::default())).unwrap();
    let renderer = SceneGpu::new(&device, FORMAT);
    (device, queue, renderer)
}
pub(super) fn pixels(
    d: &gpu::Device,
    q: &gpu::Queue,
    g: &SceneGpu,
    width: u32,
    height: u32,
) -> Vec<u8> {
    let target = d.create_texture(&gpu::TextureDescriptor {
        label: Some("resident pixel comparison"),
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
    let depth = readback::depth(d, [width, height]);
    let mut encoder = d.create_command_encoder(&Default::default());
    g.encode(
        &mut encoder,
        &target.create_view(&Default::default()),
        &depth,
        None,
    );
    q.submit([encoder.finish()]);
    readback::rgba(d, q, &target).unwrap()
}
