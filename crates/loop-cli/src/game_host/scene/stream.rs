//! Transactional stream-v1 residency. One validated CPU shadow outlives any
//! individual GPU device. Capture frames carry a short-lived read-only Arc.
use super::{
    Frame, MAX_INDICES, MAX_VERTICES, Mesh, Placement, Resident, Xyz, color, packed_bytes,
    position,
    stream_v1::{Change, Delta, Proposal},
    unit,
    viewport::Vertex,
};
use anyhow::{Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    ops::Range,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

#[cfg(test)]
mod tests;

const MAX_DRAWS: usize = 256;
const MAX_SPANS: usize = 256;
const BLOCK: usize = 512;

// Fixed-size chunks give a history-independent receipt without walking a
// multi-megabyte mesh after every edit. Index maxima also bound shrink checks.
#[derive(Default)]
struct Blocks {
    vertices: Vec<[u8; 32]>,
    indices: Vec<[u8; 32]>,
    maxima: Vec<u32>,
}
fn xyz(h: &mut Sha256, v: Xyz) {
    for c in [v.0, v.1, v.2] {
        h.update(c.to_le_bytes());
    }
}
fn dirty(old: usize, new: usize, spans: impl Iterator<Item = Range<usize>>) -> Vec<usize> {
    let mut chunks = Vec::new();
    for r in spans {
        chunks.extend(r.start / BLOCK..r.end.div_ceil(BLOCK));
    }
    if new < old && !new.is_multiple_of(BLOCK) {
        chunks.push(new / BLOCK);
    }
    chunks.sort_unstable();
    chunks.dedup();
    chunks
}
impl Blocks {
    fn update(
        &mut self,
        g: &Geometry,
        old: (usize, usize),
        c: &Changes,
        full: bool,
        cost: &mut Payload,
    ) -> String {
        let v = &g.mesh.vertices;
        let i = &g.mesh.indices;
        self.vertices.resize(v.len().div_ceil(BLOCK), [0; 32]);
        self.indices.resize(i.len().div_ceil(BLOCK), [0; 32]);
        self.maxima.resize(self.indices.len(), 0);
        let vs = if full {
            (0..self.vertices.len()).collect()
        } else {
            dirty(old.0, v.len(), c.vertices.iter().chain(&c.colors).cloned())
        };
        let is = if full {
            (0..self.indices.len()).collect()
        } else {
            dirty(old.1, i.len(), c.indices.iter().cloned())
        };
        cost.hashed_chunks = vs.len() + is.len();
        for k in vs {
            let mut h = Sha256::new();
            for vert in &v[k * BLOCK..((k + 1) * BLOCK).min(v.len())] {
                for a in [vert.position, vert.normal, vert.color] {
                    xyz(&mut h, a);
                }
            }
            self.vertices[k] = h.finalize().into();
        }
        for k in is {
            let mut h = Sha256::new();
            let mut max = 0;
            for &idx in &i[k * BLOCK..((k + 1) * BLOCK).min(i.len())] {
                max = max.max(idx);
                h.update(idx.to_le_bytes());
            }
            self.indices[k] = h.finalize().into();
            self.maxima[k] = max;
        }
        let mut root = Sha256::new();
        root.update(b"loop:resident/v1\0");
        for n in [v.len(), i.len(), g.placements.len()] {
            root.update((n as u32).to_le_bytes());
        }
        for digest in self.vertices.iter().chain(&self.indices) {
            root.update(digest);
        }
        for p in &g.placements {
            root.update(p.first.to_le_bytes());
            root.update(p.count.to_le_bytes());
            for a in [p.right, p.up, p.forward, p.origin] {
                xyz(&mut root, a);
            }
        }
        format!("{:x}", root.finalize())
    }
    fn check_shrink(
        &self,
        old: &[u32],
        new_len: usize,
        n: usize,
        writes: &[Range<usize>],
    ) -> Result<()> {
        // New indices are checked separately. Revisit only retained blocks
        // whose old maximum can refer to one of the removed vertices.
        let mut spans = writes.iter().peekable();
        for (k, &max) in self.maxima.iter().enumerate() {
            if k * BLOCK >= new_len {
                break;
            }
            if (max as usize) < n {
                continue;
            }
            for (off, &idx) in old
                .iter()
                .enumerate()
                .take(((k + 1) * BLOCK).min(new_len))
                .skip(k * BLOCK)
            {
                if (idx as usize) < n {
                    continue;
                }
                while spans.peek().is_some_and(|r| r.end <= off) {
                    spans.next();
                }
                ensure!(
                    spans.peek().is_some_and(|r| r.contains(&off)),
                    "E_STREAM_INDEX: retained index outside shrunk mesh"
                );
            }
        }
        Ok(())
    }
}
static EPOCH: AtomicU64 = AtomicU64::new(1);

#[derive(Clone)]
pub(crate) struct Geometry {
    pub mesh: Mesh,
    pub placements: Vec<Placement>,
}
#[derive(Default)]
pub(crate) struct Changes {
    pub vertices: Vec<Range<usize>>,
    pub colors: Vec<Range<usize>>,
    pub indices: Vec<Range<usize>>,
    pub placements: Vec<Range<usize>>,
}
pub(crate) struct StreamFrame {
    pub epoch: u64,
    pub base: Option<u64>,
    pub full: bool,
    pub geometry: Arc<Geometry>,
    pub changes: Changes,
    pub payload: Payload,
}
impl std::ops::Deref for StreamFrame {
    type Target = Changes;
    fn deref(&self) -> &Changes {
        &self.changes
    }
}
#[derive(Default, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Payload {
    pub vertex_bytes: usize,
    pub color_bytes: usize,
    pub index_bytes: usize,
    pub placement_bytes: usize,
    pub span_count: usize,
    pub copied_bytes: usize,
    pub retained_bytes: usize,
    pub hashed_chunks: usize,
}

pub(super) struct State {
    pub epoch: u64,
    pub force_full: bool,
    shadow: Option<Arc<Geometry>>,
    hashes: Blocks,
}
impl Default for State {
    fn default() -> Self {
        Self {
            epoch: EPOCH.fetch_add(1, Ordering::Relaxed),
            force_full: std::env::var_os("LOOP_RESIDENT_FULL").is_some_and(|s| s == "1"),
            shadow: None,
            hashes: Blocks::default(),
        }
    }
}

fn lens(n: usize, m: usize, k: usize) -> Result<()> {
    ensure!(
        (3..=MAX_VERTICES).contains(&n)
            && (3..=MAX_INDICES).contains(&m)
            && m.is_multiple_of(3)
            && (1..=MAX_DRAWS).contains(&k),
        "E_STREAM_BUDGET: invalid lengths or placement count"
    );
    Ok(())
}
fn dot(a: Xyz, b: Xyz) -> f32 {
    a.0 * b.0 + a.1 * b.1 + a.2 * b.2
}
fn valid(p: &Placement) -> bool {
    let (x, y, z) = (p.right, p.up, p.forward);
    let cross = (
        x.1 * y.2 - x.2 * y.1,
        x.2 * y.0 - x.0 * y.2,
        x.0 * y.1 - x.1 * y.0,
    );
    position(p.origin)
        && [x, y, z]
            .into_iter()
            .all(|a| (dot(a, a) - 1.).abs() < 0.001)
        && dot(x, y).abs() < 0.001
        && dot(y, z).abs() < 0.001
        && dot(x, z).abs() < 0.001
        && dot(cross, z) > 0.999
}
fn draws(placements: &[Placement], m: usize) -> Result<()> {
    let mut total = 0u64;
    for p in placements {
        total += u64::from(p.count);
        ensure!(
            valid(p)
                && p.first.is_multiple_of(3)
                && p.count > 0
                && p.count.is_multiple_of(3)
                && u64::from(p.first) + u64::from(p.count) <= m as u64
                && total <= MAX_INDICES as u64,
            "E_STREAM_PLACEMENT: invalid transform, draw range or draw budget"
        );
    }
    Ok(())
}
fn vertex_ok(v: &Vertex) -> bool {
    position(v.position) && unit(v.normal) && color(v.color)
}

impl State {
    // No mutation until every retained dependency and proposed write is valid.
    fn patch(&mut self, d: Delta, payload: &mut Payload) -> Result<(Changes, String)> {
        let shadow = self
            .shadow
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("E_STREAM_BASE: no shadow"))?;
        let (n, m, k) = (
            d.vertex_count as usize,
            d.index_count as usize,
            d.placement_count as usize,
        );
        lens(n, m, k)?;
        let mesh = &shadow.mesh;
        let old = (mesh.vertices.len(), mesh.indices.len());
        payload.span_count =
            d.vertices.len() + d.colors.len() + d.indices.len() + d.placements.len();
        ensure!(
            payload.span_count <= MAX_SPANS,
            "E_STREAM_BUDGET: too many spans"
        );
        let c = Changes {
            vertices: ranges(
                old.0,
                n,
                d.vertices.iter().map(|s| (s.first, s.values.len())),
            )?,
            colors: ranges(n, n, d.colors.iter().map(|s| (s.first, s.values.len())))?,
            indices: ranges(
                old.1,
                m,
                d.indices.iter().map(|s| (s.first, s.values.len())),
            )?,
            placements: ranges(
                shadow.placements.len(),
                k,
                d.placements.iter().map(|s| (s.first, s.values.len())),
            )?,
        };
        for r in &c.colors {
            let i = c.vertices.partition_point(|v| v.end <= r.start);
            ensure!(
                c.vertices.get(i).is_none_or(|v| v.start >= r.end),
                "E_STREAM_RANGE: duplicate color write"
            );
        }
        ensure!(
            d.vertices.iter().flat_map(|s| &s.values).all(vertex_ok)
                && d.colors.iter().flat_map(|s| &s.values).all(|&x| color(x)),
            "E_STREAM_VERTEX: invalid vertex or color"
        );
        ensure!(
            d.indices
                .iter()
                .flat_map(|s| &s.values)
                .all(|&i| (i as usize) < n),
            "E_STREAM_INDEX: invalid index"
        );
        if n < old.0 {
            self.hashes.check_shrink(&mesh.indices, m, n, &c.indices)?;
        }
        // At most 256 placements. Validate total draw cost including reused rows.
        let mut table = shadow.placements.clone();
        payload.copied_bytes += std::mem::size_of_val(table.as_slice());
        payload.copied_bytes += apply(
            &mut table,
            k,
            d.placements.into_iter().map(|s| (s.first, s.values)),
        );
        draws(&table, m)?;
        let size = |r: &[Range<usize>]| r.iter().map(|r| r.len()).sum::<usize>();
        payload.vertex_bytes = size(&c.vertices) * 36;
        payload.color_bytes = size(&c.colors) * 12;
        payload.index_bytes = size(&c.indices) * 4;
        payload.placement_bytes = size(&c.placements) * 56;
        // No long-lived GPU reference to the shadow. A retained prior frame is
        // exceptional, so make and account for its private copy only then.
        if Arc::strong_count(shadow) > 1 {
            payload.copied_bytes += packed_bytes(mesh) + shadow.placements.len() * 56;
        }
        let g = Arc::make_mut(shadow);
        g.placements = table;
        payload.copied_bytes += apply(
            &mut g.mesh.vertices,
            n,
            d.vertices.into_iter().map(|s| (s.first, s.values)),
        );
        for s in d.colors {
            for (v, x) in g.mesh.vertices[s.first as usize..].iter_mut().zip(s.values) {
                v.color = x;
            }
        }
        payload.copied_bytes += payload.color_bytes;
        payload.copied_bytes += apply(
            &mut g.mesh.indices,
            m,
            d.indices.into_iter().map(|s| (s.first, s.values)),
        );
        let hash = self.hashes.update(g, old, &c, false, payload);
        Ok((c, hash))
    }
}
impl Resident {
    pub(super) fn accept_stream(
        &mut self,
        proposal: Proposal,
        tick: u64,
        requested: Option<u64>,
    ) -> Result<Frame> {
        let Proposal {
            epoch,
            base,
            mut view,
            update,
        } = proposal;
        ensure!(
            epoch == self.stream.epoch
                && base == requested
                && (base.is_none() || base == self.revision),
            "E_STREAM_BASE: wrong epoch or revision"
        );
        self.validate_view(&view, tick)?;
        let mut payload = Payload::default();
        let full = matches!(update, Change::Replace(_));
        ensure!(
            view.mesh.is_some() == full && (full || base.is_some()),
            "E_STREAM_MESH: expected snapshot or exact base"
        );
        let changes = match update {
            Change::Replace(placements) => {
                let mesh = view.mesh.take().unwrap();
                let (n, m) = (mesh.vertices.len(), mesh.indices.len());
                lens(n, m, placements.len())?;
                ensure!(
                    mesh.vertices.iter().all(vertex_ok),
                    "E_STREAM_VERTEX: invalid snapshot vertex"
                );
                ensure!(
                    mesh.indices.iter().all(|&i| (i as usize) < n),
                    "E_STREAM_INDEX: invalid snapshot index"
                );
                draws(&placements, m)?;
                payload.vertex_bytes = n * 36;
                payload.index_bytes = m * 4;
                payload.placement_bytes = placements.len() * 56;
                let g = Geometry { mesh, placements };
                let mut hashes = Blocks::default();
                let digest = hashes.update(&g, (0, 0), &Changes::default(), true, &mut payload);
                ensure!(
                    Some(view.revision) != self.revision || digest == self.mesh_hash,
                    "E_STREAM_REVISION: changed snapshot at same revision"
                );
                self.mesh_hash = digest;
                self.stream.hashes = hashes;
                self.stream.shadow = Some(Arc::new(g));
                Changes::default()
            }
            Change::Patch(d) => {
                ensure!(
                    Some(view.revision) > self.revision,
                    "E_STREAM_REVISION: patch must advance"
                );
                let (c, hash) = self.stream.patch(d, &mut payload)?;
                self.mesh_hash = hash;
                c
            }
            Change::Reuse => {
                ensure!(
                    Some(view.revision) == self.revision,
                    "E_STREAM_REVISION: reuse mismatch"
                );
                Changes::default()
            }
        };
        let geometry = Arc::clone(self.stream.shadow.as_ref().unwrap());
        self.mesh_bytes = packed_bytes(&geometry.mesh);
        payload.retained_bytes = geometry.mesh.vertices.capacity() * 36
            + geometry.mesh.indices.capacity() * 4
            + geometry.placements.capacity() * 56;
        self.publish(&view);
        self.receipt["placements"] = geometry.placements.len().into();
        self.receipt["contract"] = "stream-v1".into();
        Ok(Frame {
            view,
            basis: None,
            field: None,
            stream: Some(StreamFrame {
                epoch,
                base,
                geometry,
                full,
                changes,
                payload,
            }),
        })
    }
}

// Validate sorted ranges and prove there are no holes in an appended suffix.
fn ranges(
    old: usize,
    new: usize,
    spans: impl Iterator<Item = (u32, usize)>,
) -> Result<Vec<Range<usize>>> {
    let mut end = 0;
    let mut result = Vec::new();
    for (first, len) in spans {
        let first = first as usize;
        ensure!(
            len > 0 && first >= end && first <= new && len <= new - first && first <= old.max(end),
            "E_STREAM_RANGE: overlap, gap or out of bounds"
        );
        end = first + len;
        result.push(first..end);
    }
    ensure!(new <= old.max(end), "E_STREAM_RANGE: missing appended data");
    Ok(result)
}
fn apply<T: Copy>(
    dest: &mut Vec<T>,
    len: usize,
    writes: impl Iterator<Item = (u32, Vec<T>)>,
) -> usize {
    let mut copied = 0;
    dest.truncate(len);
    if dest.capacity() < len {
        copied = std::mem::size_of_val(dest.as_slice());
        dest.reserve_exact(len - dest.len());
    }
    for (start, data) in writes {
        let start = start as usize;
        let replace = data.len().min(dest.len() - start);
        dest[start..start + replace].copy_from_slice(&data[..replace]);
        dest.extend_from_slice(&data[replace..]);
        copied += std::mem::size_of_val(data.as_slice());
    }
    debug_assert_eq!(dest.len(), len);
    copied
}
