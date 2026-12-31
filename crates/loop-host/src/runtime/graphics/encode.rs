use super::{Command, Samples, Session, checked, resources::Compiled, timing::Slot};
use anyhow::Result;

impl Session {
    fn upload(&self, commands: &[Command], bytes: u64) -> Result<Option<wgpu::Buffer>> {
        if bytes == 0 {
            return Ok(None);
        }
        // One staging buffer per uploading batch. Queue writes would all happen
        // before the first pass, breaking e.g. write -> dispatch -> write -> draw.
        let staging = checked(&self.device, || {
            self.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("ordered writes"),
                size: bytes,
                usage: wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: true,
            })
        })?;
        {
            let mut mapped = staging.get_mapped_range_mut(..)?;
            let mut cursor = 0;
            for command in commands {
                if let Command::Write { data, .. } = command {
                    mapped
                        .slice(cursor..cursor + data.len())
                        .copy_from_slice(data);
                    cursor += data.len();
                }
            }
        }
        staging.unmap();
        Ok(Some(staging))
    }

    pub(super) fn encode_timed(
        &self,
        commands: &[Command],
        bytes: u64,
        slot: Option<&mut Slot>,
        samples: &mut Samples,
    ) -> Result<wgpu::CommandBuffer> {
        let start = std::time::Instant::now();
        let upload = self.upload(commands, bytes)?;
        if bytes > 0 {
            samples.push(start.elapsed());
        }
        self.encode(commands, upload, slot, |_| {})
    }

    pub(super) fn encode_then(
        &self,
        commands: &[Command],
        bytes: u64,
        finish: impl FnOnce(&mut wgpu::CommandEncoder),
    ) -> Result<wgpu::CommandBuffer> {
        self.encode(commands, self.upload(commands, bytes)?, None, finish)
    }

    fn encode(
        &self,
        commands: &[Command],
        upload: Option<wgpu::Buffer>,
        mut slot: Option<&mut Slot>,
        finish: impl FnOnce(&mut wgpu::CommandEncoder),
    ) -> Result<wgpu::CommandBuffer> {
        let buffers = &self.resources.buffers;
        checked(&self.device, || {
            let mut encoder = self.device.create_command_encoder(&Default::default());
            let mut cursor = 0;
            let mut first_color = true;
            let mut first_scene = true;
            let mut first_depth = true;
            for cmd in commands {
                match *cmd {
                    Command::Write {
                        buffer,
                        offset,
                        ref data,
                    } => {
                        let size = data.len() as u64;
                        encoder.copy_buffer_to_buffer(
                            upload.as_ref().expect("validated write"),
                            cursor,
                            &buffers[buffer as usize],
                            offset,
                            size,
                        );
                        cursor += size;
                    }
                    Command::Copy {
                        src,
                        dst,
                        src_offset,
                        dst_offset,
                        size,
                    } => encoder.copy_buffer_to_buffer(
                        &buffers[src as usize],
                        src_offset,
                        &buffers[dst as usize],
                        dst_offset,
                        size,
                    ),
                    Command::Dispatch { pipeline, .. }
                    | Command::DispatchIndirect { pipeline, .. } => {
                        let state = &self.passes[pipeline as usize];
                        let timestamp_writes = slot
                            .as_deref_mut()
                            .and_then(|s| s.stamp(pipeline))
                            .map(|(query_set, i)| wgpu::ComputePassTimestampWrites {
                                query_set,
                                beginning_of_pass_write_index: Some(i),
                                end_of_pass_write_index: Some(i + 1),
                            });
                        let Compiled::Compute(pipeline) = &state.pipeline else {
                            unreachable!("validated compute pipeline")
                        };
                        let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                            timestamp_writes,
                            ..Default::default()
                        });
                        pass.set_pipeline(pipeline);
                        pass.set_bind_group(0, &state.group, &[]);
                        match *cmd {
                            Command::Dispatch {
                                groups: [x, y, z], ..
                            } => pass.dispatch_workgroups(x, y, z),
                            Command::DispatchIndirect { buffer, offset, .. } => {
                                pass.dispatch_workgroups_indirect(&buffers[buffer as usize], offset)
                            }
                            _ => unreachable!(),
                        }
                    }
                    Command::Draw { pipeline, .. } | Command::DrawIndirect { pipeline, .. } => {
                        let state = &self.passes[pipeline as usize];
                        let (view, first) = match self
                            .resources
                            .scene_target(&self.program.pipelines[pipeline as usize])
                        {
                            Some(scene) => (scene, &mut first_scene),
                            None => (&self.resources.color, &mut first_color),
                        };
                        let timestamp_writes = slot
                            .as_deref_mut()
                            .and_then(|s| s.stamp(pipeline))
                            .map(|(query_set, i)| wgpu::RenderPassTimestampWrites {
                                query_set,
                                beginning_of_pass_write_index: Some(i),
                                end_of_pass_write_index: Some(i + 1),
                            });
                        let Compiled::Render(pipeline, depth) = &state.pipeline else {
                            unreachable!("validated render pipeline")
                        };
                        let color = wgpu::RenderPassColorAttachment {
                            view,
                            depth_slice: None,
                            resolve_target: None,
                            ops: operations(first, wgpu::Color::TRANSPARENT),
                        };
                        let depth_stencil_attachment =
                            depth.then(|| wgpu::RenderPassDepthStencilAttachment {
                                view: self.resources.depth.as_ref().expect("allocated depth"),
                                depth_ops: Some(operations(&mut first_depth, 1.)),
                                stencil_ops: None,
                            });
                        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                            color_attachments: &[Some(color)],
                            depth_stencil_attachment,
                            timestamp_writes,
                            ..Default::default()
                        });
                        pass.set_pipeline(pipeline);
                        pass.set_bind_group(0, &state.group, &[]);
                        match *cmd {
                            Command::Draw {
                                vertices,
                                instances,
                                ..
                            } => pass.draw(0..vertices, 0..instances),
                            Command::DrawIndirect { buffer, offset, .. } => {
                                pass.draw_indirect(&buffers[buffer as usize], offset)
                            }
                            _ => unreachable!(),
                        }
                    }
                }
            }
            if let Some(slot) = slot {
                slot.resolve(&mut encoder);
            }
            finish(&mut encoder);
            encoder.finish()
        })
    }
}

fn operations<T>(first: &mut bool, value: T) -> wgpu::Operations<T> {
    let load = if std::mem::take(first) {
        wgpu::LoadOp::Clear(value)
    } else {
        wgpu::LoadOp::Load
    };
    wgpu::Operations {
        load,
        store: wgpu::StoreOp::Store,
    }
}
