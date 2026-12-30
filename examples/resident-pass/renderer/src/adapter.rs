//! Fixed-topology subset of stream-v1. Keep only draw boundaries on the CPU.
use crate::loopkit::{
    game::{
        stream_v1::{Change, Delta, Placement, Proposal},
        viewport::{Frame, Vertex, Xyz},
    },
    runtime::gpu::{Command, Render, Upload},
};

#[derive(Default)]
pub struct Resident {
    epoch: Option<u64>,
    revision: Option<u64>,
    tick: u64,
    layout: Layout,
}

#[derive(Default)]
struct Layout {
    vertices: u32,
    indices: u32,
    // Exclusive ends of the contiguous index ranges, in material order.
    ends: Vec<u32>,
}

fn dot(a: Xyz, b: Xyz) -> f32 {
    a.0 * b.0 + a.1 * b.1 + a.2 * b.2
}

fn position(v: Xyz) -> bool {
    [v.0, v.1, v.2].into_iter().all(|n| n.abs() <= 1e6)
}

fn color(v: Xyz) -> bool {
    [v.0, v.1, v.2]
        .into_iter()
        .all(|n| (0.0..=1.0).contains(&n))
}

fn unit(v: Xyz) -> bool {
    (0.98..=1.02).contains(&dot(v, v))
}

fn pack(bytes: &mut Vec<u8>, xyz: Xyz, w: f32) {
    bytes.extend(
        [xyz.0, xyz.1, xyz.2, w]
            .into_iter()
            .flat_map(f32::to_le_bytes),
    );
}

fn write(buffer: u32, offset: u32, data: Vec<u8>) -> Command {
    Command::Write(Upload {
        buffer,
        offset: offset.into(),
        data,
    })
}

fn uniform(view: &Frame, aspect: f32, triangles: u32) -> Result<Command, String> {
    let c = &view.camera;
    let x = c.target.0 - c.eye.0;
    let y = c.target.1 - c.eye.1;
    let z = c.target.2 - c.eye.2;
    if !(position(c.eye)
        && position(c.target)
        && x * x + z * z > 1e-8 * (y * y).max(1.)
        && (0.25..=2.6).contains(&c.fov_y)
        && aspect.is_finite()
        && aspect > 0.
        && unit(view.sun)
        && color(view.sky))
    {
        return Err("invalid view or lighting".into());
    }
    let mut bytes = Vec::with_capacity(80);
    for v in [c.eye, c.target, view.sun, view.sky] {
        pack(&mut bytes, v, 0.);
    }
    pack(
        &mut bytes,
        (c.fov_y, aspect, view.tick as f32 / 60.),
        triangles as f32,
    );
    Ok(write(0, 0, bytes))
}

fn vertices(first: u32, values: &[Vertex]) -> Result<Command, String> {
    let mut bytes = Vec::with_capacity(values.len() * 48);
    for v in values {
        if !(position(v.position) && unit(v.normal) && color(v.color)) {
            return Err("invalid vertex".into());
        }
        for xyz in [v.position, v.normal, v.color] {
            pack(&mut bytes, xyz, 0.);
        }
    }
    Ok(write(1, first * 48, bytes))
}

fn placements(first: u32, values: &[Placement]) -> Result<Command, String> {
    let mut bytes = Vec::with_capacity(values.len() * 64);
    for (i, p) in values.iter().enumerate() {
        let (x, y, z) = (p.right, p.up, p.forward);
        let cross = (
            x.1 * y.2 - x.2 * y.1,
            x.2 * y.0 - x.0 * y.2,
            x.0 * y.1 - x.1 * y.0,
        );
        if !(position(p.origin)
            && [x, y, z]
                .into_iter()
                .all(|a| (dot(a, a) - 1.).abs() < 0.001)
            && dot(x, y).abs() < 0.001
            && dot(y, z).abs() < 0.001
            && dot(x, z).abs() < 0.001
            && dot(cross, z) > 0.999)
        {
            return Err("invalid rigid transform".into());
        }
        for axis in [x, y, z] {
            pack(&mut bytes, axis, 0.);
        }
        pack(&mut bytes, p.origin, (first + i as u32) as f32);
    }
    Ok(write(3, first * 64, bytes))
}

// Validate before offset arithmetic. At most one write per element, plus
// uniform and draw, so even a fragmented patch fits in 450 commands.
fn span(previous: &mut u32, first: u32, len: usize, limit: u32) -> Result<(), String> {
    if first < *previous || first > limit || len == 0 || len > (limit - first) as usize {
        return Err("empty, overlapping or oversized span".into());
    }
    *previous = first + len as u32;
    Ok(())
}

impl Layout {
    fn new(vertices: usize, indices: usize, draws: &[Placement]) -> Result<Self, String> {
        if !(3..=192).contains(&vertices)
            || !(3..=192).contains(&indices)
            || !(1..=64).contains(&draws.len())
        {
            return Err(
                "scene exceeds gallery limits (192 vertices, 192 indices, 64 draws)".into(),
            );
        }
        let mut ends = Vec::new();
        let mut end = 0;
        for p in draws {
            if p.first != end || !p.count.is_multiple_of(3) {
                return Err("expected contiguous triangle ranges".into());
            }
            span(&mut end, p.first, p.count as usize, indices as u32)?;
            ends.push(end);
        }
        if end != indices as u32 {
            return Err("unassigned triangles".into());
        }
        Ok(Self {
            vertices: vertices as u32,
            indices: end,
            ends,
        })
    }

    fn indices(&self, first: u32, values: &[u32]) -> Result<Command, String> {
        let mut bytes = Vec::with_capacity(values.len() * 8);
        for (i, &index) in values.iter().enumerate() {
            if index >= self.vertices {
                return Err("index outside vertex buffer".into());
            }
            let draw = self.ends.partition_point(|&end| end <= first + i as u32);
            bytes.extend(index.to_le_bytes());
            bytes.extend((draw as u32).to_le_bytes());
        }
        Ok(write(2, first * 8, bytes))
    }

    fn patch(&self, d: Delta, commands: &mut Vec<Command>) -> Result<(), String> {
        if (d.vertex_count, d.index_count, d.placement_count as usize)
            != (self.vertices, self.indices, self.ends.len())
        {
            return Err("resize requires a snapshot".into());
        }
        let mut written = [false; 192];
        let mut end = 0;
        for s in d.vertices {
            span(&mut end, s.first, s.values.len(), self.vertices)?;
            written[s.first as usize..end as usize].fill(true);
            commands.push(vertices(s.first, &s.values)?);
        }
        end = 0;
        for s in d.colors {
            span(&mut end, s.first, s.values.len(), self.vertices)?;
            for (i, rgb) in (s.first..end).zip(s.values) {
                if written[i as usize] || !color(rgb) {
                    return Err("overlapping or invalid color".into());
                }
                let mut bytes = Vec::with_capacity(16);
                pack(&mut bytes, rgb, 0.);
                commands.push(write(1, i * 48 + 32, bytes));
            }
        }
        end = 0;
        for s in d.indices {
            span(&mut end, s.first, s.values.len(), self.indices)?;
            commands.push(self.indices(s.first, &s.values)?);
        }
        end = 0;
        for s in d.placements {
            span(&mut end, s.first, s.values.len(), d.placement_count)?;
            for (i, p) in (s.first as usize..end as usize).zip(&s.values) {
                let start = if i == 0 { 0 } else { self.ends[i - 1] };
                if p.first != start || p.count != self.ends[i] - start {
                    return Err("repartition requires a snapshot".into());
                }
            }
            commands.push(placements(s.first, &s.values)?);
        }
        Ok(())
    }
}

impl Resident {
    pub fn base(&self) -> Option<u64> {
        self.revision
    }

    /// Build the complete batch before committing metadata. Discard this
    /// resident together with the GPU session if submission fails.
    pub fn apply(
        &mut self,
        epoch: u64,
        proposal: Proposal,
        aspect: f32,
    ) -> Result<Vec<Command>, String> {
        let Proposal {
            epoch: echoed,
            base,
            mut view,
            update,
        } = proposal;
        if epoch != echoed
            || self.epoch.is_some_and(|old| old != epoch)
            || base != self.revision
            || view.tick < self.tick
        {
            return Err("stale epoch, base or tick".into());
        }
        let mut commands = Vec::new();
        let revision = Some(view.revision);
        let replacement = match update {
            Change::Replace(draws) if revision > base => {
                let mesh = view.mesh.take().ok_or("snapshot missing mesh")?;
                let layout = Layout::new(mesh.vertices.len(), mesh.indices.len(), &draws)?;
                commands.push(vertices(0, &mesh.vertices)?);
                commands.push(layout.indices(0, &mesh.indices)?);
                commands.push(placements(0, &draws)?);
                Some(layout)
            }
            Change::Patch(delta) if base.is_some() && revision > base && view.mesh.is_none() => {
                self.layout.patch(delta, &mut commands)?;
                None
            }
            Change::Reuse if revision == base && view.mesh.is_none() => None,
            _ => return Err("invalid mesh or revision transition".into()),
        };
        let count = replacement.as_ref().unwrap_or(&self.layout).indices;
        commands.push(uniform(&view, aspect, count / 3)?);
        commands.push(Command::Draw(Render {
            pipeline: 0,
            vertices: count,
            instances: 1,
        }));
        #[cfg(feature = "hdr")]
        commands.push(Command::Draw(Render {
            pipeline: 1,
            vertices: 3,
            instances: 1,
        }));
        if let Some(layout) = replacement {
            self.layout = layout;
        }
        self.epoch = Some(epoch);
        self.revision = revision;
        self.tick = view.tick;
        Ok(commands)
    }
}

#[cfg(test)]
mod tests;
