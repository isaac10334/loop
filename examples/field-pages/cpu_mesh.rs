//! CPU counterpart of the trusted page kernel, including its independent skirts.
use super::{Edits, Mesh, Vertex, tile};

pub(super) fn mesh(e: Edits) -> Mesh {
    let mut vertices = Vec::new();
    let mut indices = Vec::new();
    for slot in 0..64 {
        let Some(t) = tile(slot, e) else { continue };
        let n = t.cells;
        let width = n + 1;
        let start = vertices.len() as u32;
        let w = t.moisture.clamp(0.0, 1.0);
        let color = (
            t.rgb.0 * (1.0 - w) + 0.03 * w,
            t.rgb.1 * (1.0 - w) + 0.23 * w,
            t.rgb.2 * (1.0 - w) + 0.38 * w,
        );
        let sample = |i: u32, j: u32| {
            let x = t.origin.0 + t.extent * i as f32 / n as f32;
            let z = t.origin.1 + t.extent * j as f32 / n as f32;
            let (sx, cx) = (x * 0.1).sin_cos();
            let (sz, cz) = (z * 0.1).sin_cos();
            let dx = t.amplitude * 0.1 * cx * cz;
            let dz = -t.amplitude * 0.1 * sx * sz;
            let len = (dx * dx + 1.0 + dz * dz).sqrt();
            Vertex {
                position: (x, t.base_height + t.amplitude * sx * cz, z),
                normal: (-dx / len, 1.0 / len, -dz / len),
                color,
            }
        };
        for j in 0..width {
            for i in 0..width {
                vertices.push(sample(i, j));
            }
        }
        for side in 0..4 {
            for along in 0..width {
                let (i, j, normal) = match side {
                    0 => (along, 0, (0.0, 0.0, -1.0)),
                    1 => (n, along, (1.0, 0.0, 0.0)),
                    2 => (n - along, n, (0.0, 0.0, 1.0)),
                    _ => (0, n - along, (-1.0, 0.0, 0.0)),
                };
                let mut v = sample(i, j);
                v.normal = normal;
                v.color = (color.0 * 0.65, color.1 * 0.65, color.2 * 0.65);
                let mut bottom = sample(i, j);
                bottom.position.1 = t.base_height - t.amplitude.abs() - 2.0;
                bottom.normal = v.normal;
                bottom.color = v.color;
                vertices.push(v);
                vertices.push(bottom);
            }
        }
        for j in 0..n {
            for i in 0..n {
                let a = start + j * width + i;
                indices.extend_from_slice(&[a, a + width, a + 1, a + 1, a + width, a + width + 1]);
            }
        }
        let sides = start + width * width;
        for side in 0..4 {
            for i in 0..n {
                let a = sides + side * 2 * width + i * 2;
                indices.extend_from_slice(&[a, a + 2, a + 1, a + 2, a + 3, a + 1]);
            }
        }
    }
    Mesh { vertices, indices }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f32, b: f32) {
        assert!((a - b).abs() < 1e-6, "{a} != {b}");
    }
    fn vertex_count(n: u32) -> usize {
        ((n + 1) * (n + 1) + 8 * (n + 1)) as usize
    }
    fn index_count(n: u32) -> usize {
        (6 * n * n + 24 * n) as usize
    }

    // Check every index and every side sample, including boundaries and winding.
    fn check(e: Edits) {
        let m = mesh(e);
        let mut base = 0usize;
        let mut ibase = 0usize;
        for slot in 0..64 {
            let Some(t) = tile(slot, e) else { continue };
            let n = t.cells as usize;
            let w = n + 1;
            let moisture = t.moisture.clamp(0.0, 1.0);
            let rgb = [
                t.rgb.0 * (1.0 - moisture) + 0.03 * moisture,
                t.rgb.1 * (1.0 - moisture) + 0.23 * moisture,
                t.rgb.2 * (1.0 - moisture) + 0.38 * moisture,
            ];
            for j in 0..w {
                for i in 0..w {
                    let v = &m.vertices[base + j * w + i];
                    let x = t.origin.0 + t.extent * i as f32 / n as f32;
                    let z = t.origin.1 + t.extent * j as f32 / n as f32;
                    let dx = t.amplitude * 0.1 * (x * 0.1).cos() * (z * 0.1).cos();
                    let dz = -t.amplitude * 0.1 * (x * 0.1).sin() * (z * 0.1).sin();
                    let len = (dx * dx + 1.0 + dz * dz).sqrt();
                    close(v.position.0, x);
                    close(
                        v.position.1,
                        t.base_height + t.amplitude * (x * 0.1).sin() * (z * 0.1).cos(),
                    );
                    close(v.position.2, z);
                    close(v.normal.0, -dx / len);
                    close(v.normal.1, 1.0 / len);
                    close(v.normal.2, -dz / len);
                    close(v.color.0, rgb[0]);
                    close(v.color.1, rgb[1]);
                    close(v.color.2, rgb[2]);
                }
            }
            for j in 0..n {
                for i in 0..n {
                    let a = (base + j * w + i) as u32;
                    let k = ibase + 6 * (j * n + i);
                    assert_eq!(
                        &m.indices[k..k + 6],
                        &[
                            a,
                            a + w as u32,
                            a + 1,
                            a + 1,
                            a + w as u32,
                            a + w as u32 + 1
                        ]
                    );
                }
            }
            for side in 0..4 {
                for along in 0..w {
                    let (i, j, normal) = match side {
                        0 => (along, 0, (0., 0., -1.)),
                        1 => (n, along, (1., 0., 0.)),
                        2 => (n - along, n, (0., 0., 1.)),
                        _ => (0, n - along, (-1., 0., 0.)),
                    };
                    let top = &m.vertices[base + j * w + i];
                    let a = base + w * w + side * 2 * w + 2 * along;
                    let v = &m.vertices[a];
                    let b = &m.vertices[a + 1];
                    assert_eq!(v.position, top.position);
                    close(b.position.0, v.position.0);
                    close(b.position.2, v.position.2);
                    close(b.position.1, t.base_height - t.amplitude.abs() - 2.0);
                    assert_eq!(v.normal, normal);
                    assert_eq!(b.normal, normal);
                    for c in [v.color, b.color] {
                        close(c.0, rgb[0] * 0.65);
                        close(c.1, rgb[1] * 0.65);
                        close(c.2, rgb[2] * 0.65);
                    }
                    if along < n {
                        let k = ibase + 6 * n * n + 6 * (side * n + along);
                        let a = a as u32;
                        assert_eq!(
                            &m.indices[k..k + 6],
                            &[a, a + 2, a + 1, a + 2, a + 3, a + 1]
                        );
                    }
                }
            }
            base += vertex_count(t.cells);
            ibase += index_count(t.cells);
        }
        assert_eq!(m.vertices.len(), base);
        assert_eq!(m.indices.len(), ibase);
        assert!(m.indices.iter().all(|&i| (i as usize) < m.vertices.len()));
    }

    #[test]
    fn default_geometry() {
        check(Edits::default());
    }
    #[test]
    fn changed_cells_hole_dig_and_wet() {
        for cells in [8, 16, 32] {
            check(Edits {
                cells,
                dig: 128,
                wet: true,
                tail: false,
            });
        }
    }
}
