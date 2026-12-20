//! CPU counterpart of the trusted page kernel, including its independent skirts.
use super::{Basin, Mesh, Vertex, tile};

pub(super) fn mesh(e: Basin) -> Mesh {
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
