//! Typed, instance-local presentation. A guest never receives a GPU handle.
use super::{GameComponentRuntime, Result, Value, ensure, json};
use sha2::{Digest, Sha256};

wasmtime::component::bindgen!({
   path: "assets/game.wit",
   // Generate one set of shared viewport types without requiring any one
   // guest to implement all the mutually exclusive presentation paths.
   inline: "package loopkit:internal;
        world host-bindings {
            export loopkit:game/viewport@0.1.0;
            export loopkit:game/stream-v1@0.1.0;
            export loopkit:game/field-v1@0.1.0;
            export loopkit:game/checkpoint-v1@0.1.0;
            export loopkit:game/replica-v1@0.1.0;
            export loopkit:game/camera-v1@0.1.0;
        }",
   world: "host-bindings",
});
pub(super) use exports::loopkit::game::{
    camera_v1, checkpoint_v1, field_v1, replica_v1, stream_v1, viewport,
};
mod field;
#[cfg(all(test, windows))]
mod gpu_test;
mod pose;
pub(super) use field::FieldFrame;
pub(super) use viewport::Mesh;
use viewport::{Frame as View, Xyz};
mod stream;
pub(super) use stream::{Geometry, Payload, StreamFrame};
pub(super) use stream_v1::Placement;

/// Only validated frames may leave the instance. A transient shared snapshot
/// permits cold GPU rebuild and skipped captures without replaying old deltas.
pub(crate) struct Frame {
    view: View,
    pub(super) basis: Option<pose::Basis>,
    pub(super) stream: Option<StreamFrame>,
    pub(super) field: Option<FieldFrame>,
}
impl std::ops::Deref for Frame {
    type Target = View;
    fn deref(&self) -> &View {
        &self.view
    }
}
impl std::ops::DerefMut for Frame {
    fn deref_mut(&mut self) -> &mut View {
        &mut self.view
    }
}

const MAX_VERTICES: usize = 200_000;
const MAX_INDICES: usize = 600_000;
// Exactly the packed GPU representation: xyz, normal, color and u32 indices.
const MAX_MESH_BYTES: usize = 9_600_000;

pub(super) fn packed_bytes(mesh: &Mesh) -> usize {
    mesh.vertices
        .len()
        .saturating_mul(size_of::<[f32; 9]>())
        .saturating_add(mesh.indices.len().saturating_mul(size_of::<u32>()))
}

fn components(v: Xyz) -> [f32; 3] {
    [v.0, v.1, v.2]
}
fn position(v: Xyz) -> bool {
    components(v).iter().all(|c| c.abs() <= 1_000_000.)
}
fn unit(v: Xyz) -> bool {
    (0.98..=1.02).contains(&(v.0 * v.0 + v.1 * v.1 + v.2 * v.2))
}
fn color(v: Xyz) -> bool {
    components(v).iter().all(|c| (0.0..=1.0).contains(c))
}

fn validate_mesh(mesh: &Mesh) -> Result<String> {
    let n = mesh.vertices.len();
    let count = mesh.indices.len();
    ensure!(
        (3..=MAX_VERTICES).contains(&n)
            && (3..=MAX_INDICES).contains(&count)
            && count.is_multiple_of(3)
            && packed_bytes(mesh) <= MAX_MESH_BYTES,
        "E_SCENE_BUDGET: invalid mesh size ({n} vertices, {count} indices)"
    );
    let mut hash = Sha256::new();
    hash.update((n as u32).to_le_bytes());
    hash.update((count as u32).to_le_bytes());
    for vertex in &mesh.vertices {
        ensure!(
            position(vertex.position) && unit(vertex.normal) && color(vertex.color),
            "E_SCENE_VERTEX: invalid position, unit normal or color"
        );
        for v in [vertex.position, vertex.normal, vertex.color] {
            for c in components(v) {
                hash.update(c.to_le_bytes());
            }
        }
    }
    for &index in &mesh.indices {
        ensure!(
            (index as usize) < n,
            "E_SCENE_INDEX: index {index} outside {n} vertices"
        );
        hash.update(index.to_le_bytes());
    }
    Ok(format!("{:x}", hash.finalize()))
}

#[derive(Default)]
pub(super) struct Resident {
    revision: Option<u64>,
    tick: u64,
    mesh_hash: String,
    mesh_bytes: usize,
    receipt: Value,
    stream: stream::State,
    pages: std::sync::Arc<[field_v1::Page]>,
}

impl Resident {
    // Validate the complete proposal before changing any resident metadata.
    fn validate_view(&self, frame: &View, tick: u64) -> Result<()> {
        ensure!(
            frame.tick == tick && tick >= self.tick,
            "E_SCENE_TICK: stale or mismatched frame"
        );
        ensure!(
            self.revision.is_none_or(|r| frame.revision >= r),
            "E_SCENE_REVISION: stale mesh revision"
        );
        let c = &frame.camera;
        let (x, y, z) = (
            c.target.0 - c.eye.0,
            c.target.1 - c.eye.1,
            c.target.2 - c.eye.2,
        );
        let horizontal = x * x + z * z;
        ensure!(
            position(c.eye)
                && position(c.target)
                && horizontal > 1e-8
                && horizontal > y * y * 1e-8
                && (0.25..=2.6).contains(&c.fov_y),
            "E_SCENE_CAMERA: invalid view or vertical FOV"
        );
        ensure!(
            unit(frame.sun) && color(frame.sky),
            "E_SCENE_LIGHT: invalid sun direction or sky"
        );
        Ok(())
    }
    fn accept(&mut self, frame: &View, tick: u64) -> Result<()> {
        self.validate_view(frame, tick)?;
        ensure!(
            (self.revision != Some(frame.revision)) == frame.mesh.is_some(),
            "E_SCENE_MESH: supply one mesh per new revision"
        );
        if let Some(mesh) = &frame.mesh {
            self.mesh_hash = validate_mesh(mesh)?;
            self.mesh_bytes = packed_bytes(mesh);
        }
        self.publish(frame);
        Ok(())
    }
    fn publish(&mut self, frame: &View) {
        let tick = frame.tick;
        let c = &frame.camera;
        self.tick = tick;
        self.revision = Some(frame.revision);
        self.receipt = json!({"tick": tick, "revision": frame.revision, "meshSha256": self.mesh_hash,
            "meshBytes": self.mesh_bytes,
            "eye": c.eye, "target": c.target, "fovY": c.fov_y, "sun": frame.sun, "sky": frame.sky});
    }
}

impl GameComponentRuntime {
    pub fn is_authored(&self) -> bool {
        self.authored.is_some()
    }
    pub fn scene_receipt(&self) -> Value {
        self.resident.receipt.clone()
    }
    #[cfg(windows)]
    pub fn set_input(
        &mut self,
        held: u32,
        pressed: u32,
        dx: f32,
        dy: f32,
        elapsed_ms: u32,
    ) -> Result<()> {
        if let Some(app) = &self.authored {
            self.store.set_fuel(super::CALL_FUEL)?;
            app.call_set_input(&mut self.store, held, pressed, dx, dy, elapsed_ms)
                .map_err(|e| anyhow::anyhow!("viewport input: {e:#}"))?;
        }
        Ok(())
    }
    pub fn frame(&mut self, tick: u64) -> Result<Option<Frame>> {
        self.frame_observed(tick, || {})
    }
    // Take a timestamp after the Component call (including WIT lifting),
    // before validation. No unvalidated frame escapes this method.
    pub(super) fn frame_observed(
        &mut self,
        tick: u64,
        extracted: impl FnOnce(),
    ) -> Result<Option<Frame>> {
        let Some(app) = &self.authored else {
            return Ok(None);
        };
        self.store.set_fuel(super::CALL_FUEL)?;
        if let Some(field) = &self.field
            && !self.field_cpu
        {
            let base = if self.resident.stream.force_full {
                None
            } else {
                self.resident.revision
            };
            let limits = field_v1::Limits {
                slots: field::SLOTS,
                max_cells: 32,
            };
            let proposal = field
                .call_render_field(&mut self.store, self.resident.stream.epoch, base, limits)
                .map_err(|e| anyhow::anyhow!("field render: {e:#}"))?;
            extracted();
            return self.resident.accept_field(proposal, tick, base).map(Some);
        }
        if let Some(stream) = &self.stream {
            let base = if self.resident.stream.force_full {
                None
            } else {
                self.resident.revision
            };
            // Only the mesh lift needs the large budget. In the spatial world
            // the same instance also exports a tightly bounded checkpoint.
            if self.camera.is_some() {
                self.store.set_hostcall_fuel(12 * 1024 * 1024);
            }
            let result =
                stream.call_render_resident(&mut self.store, self.resident.stream.epoch, base);
            if self.camera.is_some() {
                self.store.set_hostcall_fuel(64 * 1024);
            }
            let proposal = result.map_err(|e| anyhow::anyhow!("resident render: {e:#}"))?;
            let pose = self
                .camera
                .as_ref()
                .map(|camera| camera.call_view_pose(&mut self.store, tick, proposal.view.revision))
                .transpose()
                .map_err(|e| anyhow::anyhow!("spatial camera: {e:#}"))?;
            extracted();
            let basis = if let Some(pose) = &pose {
                let basis = pose::Basis::checked(pose, tick, proposal.view.revision)?;
                pose::check_local(&proposal)?;
                Some(basis)
            } else {
                None
            };
            let mut frame = self.resident.accept_stream(proposal, tick, base)?;
            frame.basis = basis;
            if let (Some(basis), Some(pose)) = (basis, pose) {
                self.resident.receipt["camera"] = json!({
                    "contract":"camera-v1", "anchor":pose.anchor, "eye":pose.eye,
                    "localEye":&basis.eye[..3], "up":&basis.up[..3], "right":basis.right,
                    "forward":&basis.forward[..3], "near":pose.near,"far":pose.far,"fovY":pose.fov_y
                });
            }
            return Ok(Some(frame));
        }
        // The explicit CPU reference renders the guest's conventional mesh.
        // Only this call needs the larger lift budget, never a checkpoint.
        if self.field_cpu {
            self.store.set_hostcall_fuel(12 * 1024 * 1024);
        }
        let result = app.call_render(&mut self.store, self.resident.revision);
        if self.field_cpu {
            self.store.set_hostcall_fuel(64 * 1024);
        }
        let view = result.map_err(|e| anyhow::anyhow!("viewport render: {e:#}"))?;
        extracted();
        self.resident.accept(&view, tick)?;
        if self.field_cpu {
            self.resident.receipt["contract"] = "field-cpu-v1".into();
        }
        Ok(Some(Frame {
            view,
            basis: None,
            stream: None,
            field: None,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use exports::loopkit::game::viewport::{Camera, Vertex};

    pub(super) fn triangle() -> View {
        View {
            tick: 1,
            revision: 2,
            camera: Camera {
                eye: (0., 0., -2.),
                target: (0., 0., 0.),
                fov_y: 1.,
            },
            sun: (0., 1., 0.),
            sky: (0.3, 0.5, 0.7),
            mesh: Some(Mesh {
                vertices: [(0., 0., 0.), (1., 0., 0.), (1., 1., 0.)]
                    .map(|position| Vertex {
                        position,
                        normal: (0., 0., -1.),
                        color: (1., 0., 0.),
                    })
                    .to_vec(),
                indices: vec![0, 1, 2],
            }),
        }
    }

    #[test]
    fn resources_are_scoped_and_a_rejected_frame_cannot_replace_them() {
        let mut a = Resident::default();
        let mut b = Resident::default();
        let mut frame = triangle();
        a.accept(&frame, 1).unwrap();
        assert!(a.accept(&frame, 1).is_err());
        frame.mesh = None;
        frame.tick = 2;
        a.accept(&frame, 2).unwrap();
        assert!(b.accept(&frame, 2).is_err());
        let good = a.receipt.clone();
        assert_eq!(good["meshBytes"], 3 * 36 + 3 * 4);
        for revision in [1, 3] {
            frame.revision = revision;
            assert!(a.accept(&frame, 2).is_err());
        }
        frame = triangle();
        frame.revision = 3;
        assert!(a.accept(&frame, 1).is_err());
        frame.tick = 2;
        let mesh = frame.mesh.as_mut().unwrap();
        mesh.indices[1] = 3;
        assert!(a.accept(&frame, 2).is_err());
        assert_eq!(a.receipt, good);
        frame.mesh.as_mut().unwrap().indices[1] = 1;
        a.accept(&frame, 2).unwrap();
        assert_eq!(a.receipt["revision"], 3);
    }

    #[test]
    fn deny_invalid_camera_light_material_and_budgets() {
        let mut state = Resident::default();
        let mut frame = triangle();
        frame.camera.target = frame.camera.eye;
        assert!(state.accept(&frame, 1).is_err());
        frame = triangle();
        frame.sun.1 = f32::INFINITY;
        assert!(state.accept(&frame, 1).is_err());
        frame = triangle();
        let mesh = frame.mesh.as_mut().unwrap();
        mesh.vertices[1].color.0 = f32::NAN;
        assert!(validate_mesh(mesh).is_err());
        mesh.vertices[1].color.0 = 0.;
        mesh.indices.resize(MAX_INDICES + 3, 0);
        assert!(
            validate_mesh(mesh)
                .unwrap_err()
                .to_string()
                .contains("E_SCENE_BUDGET")
        );
        assert!(state.revision.is_none());
    }
}
