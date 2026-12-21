//! The optional pose is validated before accepting any mesh edits. Do the
//! absolute subtraction and Gram-Schmidt in f64, not after narrowing each
//! position. Resident bytes never contain astronomical coordinates.
use super::{Result, camera_v1::Pose, ensure, stream_v1, viewport::Vertex};

type V = [f64; 3];
const GLOBAL: f64 = (1_u64 << 40) as f64;
const LOCAL: f64 = 8192.;

#[derive(Debug, Clone, Copy)]
pub(in crate::game_host) struct Basis {
    pub eye: [f32; 4],
    pub right: [f32; 3],
    pub up: [f32; 4],
    pub forward: [f32; 4],
}

fn dot(a: V, b: V) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn cross(a: V, b: V) -> V {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn bounded(a: V, limit: f64) -> bool {
    a.into_iter().all(|v| v.abs() <= limit)
}
fn unit(v: V) -> Result<V> {
    let length = dot(v, v).sqrt();
    ensure!(
        (1e-12..=1e12).contains(&length),
        "E_SCENE_POSE: invalid axis"
    );
    Ok(v.map(|c| c / length))
}

impl Basis {
    pub(super) fn checked(p: &Pose, tick: u64, revision: u64) -> Result<Self> {
        ensure!(
            (p.tick, p.revision) == (tick, revision),
            "E_SCENE_POSE: stale pose"
        );
        let anchor: V = p.anchor.into();
        let eye: V = p.eye.into();
        ensure!(
            bounded(anchor, GLOBAL) && bounded(eye, GLOBAL),
            "E_SCENE_POSE: absolute position out of range"
        );
        let local = std::array::from_fn(|i| eye[i] - anchor[i]);
        ensure!(
            bounded(local, LOCAL),
            "E_SCENE_POSE: eye too far from anchor"
        );
        ensure!(
            (0.25..=2.6).contains(&p.fov_y)
                && p.near >= 0.01
                && p.far <= LOCAL
                && p.far >= p.near * 1.001
                && p.far <= p.near * 100_000.,
            "E_SCENE_POSE: invalid FOV or depth range"
        );
        let forward = unit(p.direction.into())?;
        let right = cross(unit(p.up.into())?, forward);
        ensure!(dot(right, right) >= 1e-8, "E_SCENE_POSE: parallel axes");
        let right = unit(right)?;
        let up = cross(forward, right);
        let row = |v: V, w: f64| [v[0] as f32, v[1] as f32, v[2] as f32, w as f32];
        Ok(Self {
            eye: row(local, p.near),
            right: right.map(|v| v as f32),
            up: row(up, (p.fov_y / 2.).tan()),
            forward: row(forward, p.far),
        })
    }

    pub(in crate::game_host) fn rows(&self, aspect: f32) -> [[f32; 4]; 4] {
        let [x, y, z] = self.right;
        [
            self.eye,
            [x, y, z, self.up[3] * aspect],
            self.up,
            self.forward,
        ]
    }
}

fn vertex(v: &Vertex) -> bool {
    let (x, y, z) = v.position;
    let xyz = [x, y, z].map(f64::from);
    dot(xyz, xyz) <= 2048. * 2048.
}

/// A vertex of radius <= 2048, even after a validated near-rigid basis and
/// translation <= 4096 per axis, is inside the local envelope. Check new
/// inputs only. The ordinary stream validator still checks all spans and draws.
pub(super) fn check_local(proposal: &stream_v1::Proposal) -> Result<()> {
    fn placement(p: &stream_v1::Placement) -> bool {
        let (x, y, z) = p.origin;
        [x, y, z].into_iter().all(|v| v.abs() <= 4096.)
    }
    use stream_v1::Change;
    let valid = match &proposal.update {
        Change::Replace(rows) => {
            proposal
                .view
                .mesh
                .as_ref()
                .is_some_and(|mesh| mesh.vertices.iter().all(vertex))
                && rows.iter().all(placement)
        }
        Change::Patch(delta) => {
            delta.vertices.iter().all(|s| s.values.iter().all(vertex))
                && delta
                    .placements
                    .iter()
                    .all(|s| s.values.iter().all(placement))
        }
        Change::Reuse => true,
    };
    ensure!(valid, "E_SCENE_POSE: geometry outside local envelope");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn radius_check_does_not_round_down_each_addition() {
        let at = |position| Vertex {
            position,
            normal: (0., 1., 0.),
            color: (0., 0., 0.),
        };
        assert!(vertex(&at((2048., 0., 0.))));
        assert!(!vertex(&at((2048., 0.5, 0.5))));
    }

    fn straight() -> Pose {
        Pose {
            tick: 17,
            revision: 4,
            eye: (0., 0., 0.),
            anchor: (0., 0., 0.),
            direction: (0., 0., 1.),
            up: (0., 1., 0.),
            fov_y: std::f64::consts::FRAC_PI_2,
            near: 0.1,
            far: 100.,
        }
    }
    fn basis(p: Pose) -> Result<Basis> {
        Basis::checked(&p, 17, 4)
    }
    #[test]
    fn right_horizon_and_depth_match_the_shader_convention() {
        let [eye, r, u, f] = basis(straight()).unwrap().rows(2.);
        assert_eq!(r, [1., 0., 0., 2.]);
        assert_eq!(u, [0., 1., 0., 1.]);
        assert_eq!(f, [0., 0., 1., 100.]);
        let (n, far) = (eye[3], f[3]);
        let z = |d: f32| (far * d - n * far) / ((far - n) * d);
        assert!(z(n).abs() < 1e-6 && (z(far) - 1.).abs() < 1e-6);
        let roll = basis(Pose {
            up: (-1., 0., 0.),
            ..straight()
        })
        .unwrap();
        assert_eq!(roll.right, [0., 1., 0.]);
        assert_eq!(roll.up, [-1., 0., 0., 1.]);
    }
    #[test]
    fn crosses_pole_without_guessing_an_up_axis() {
        for t in [-0.1, 0., 0.1] {
            let view = basis(Pose {
                direction: (0., 1., t),
                up: (0., t, -1.),
                ..straight()
            })
            .unwrap();
            assert_eq!(view.right, [1., 0., 0.]);
            assert!(view.up[2] < -0.99);
        }
    }
    #[test]
    fn local_cell_survives_large_positive_and_negative_rebases() {
        for a in [GLOBAL - 1., -GLOBAL + 1.] {
            let v = basis(Pose {
                anchor: (a, a, a),
                eye: (a + 0.0625, a - 0.0625, a + 0.125),
                ..straight()
            })
            .unwrap();
            assert_eq!(v.eye, [0.0625, -0.0625, 0.125, 0.1]);
            // Negative control: narrowing first erases the entire edit.
            assert_eq!((a + 0.0625) as f32 - a as f32, 0.);
        }
    }
    #[test]
    fn degenerate_stale_nonfinite_and_unrepresentable_are_not_repaired() {
        for p in [
            Pose {
                tick: 16,
                ..straight()
            },
            Pose {
                revision: 3,
                ..straight()
            },
            Pose {
                up: (0., 0., 1.),
                ..straight()
            },
            Pose {
                up: (0., 1e-7, 1.),
                ..straight()
            },
            Pose {
                direction: (0., 0., 0.),
                ..straight()
            },
            Pose {
                eye: (0., 0., 8193.),
                ..straight()
            },
            Pose {
                anchor: (GLOBAL + 1., 0., 0.),
                ..straight()
            },
            Pose {
                near: 1.,
                far: 1.00000001,
                ..straight()
            },
            Pose {
                near: 0.01,
                far: 1001.,
                ..straight()
            },
            Pose {
                far: 8193.,
                ..straight()
            },
        ] {
            assert!(basis(p).is_err());
        }
        for v in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            for p in [
                Pose {
                    anchor: (v, 0., 0.),
                    ..straight()
                },
                Pose {
                    eye: (0., v, 0.),
                    ..straight()
                },
                Pose {
                    up: (v, 1., 0.),
                    ..straight()
                },
                Pose {
                    direction: (0., 0., v),
                    ..straight()
                },
                Pose {
                    near: v,
                    ..straight()
                },
                Pose {
                    far: v,
                    ..straight()
                },
                Pose {
                    fov_y: v,
                    ..straight()
                },
            ] {
                assert!(basis(p).is_err());
            }
        }
    }
}
