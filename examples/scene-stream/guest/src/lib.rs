wit_bindgen::generate!({
    inline: "
        package example:scene-stream@0.1.0;
        world source {
            import mark: func(stage: u32);
            import push: func(data: list<u8>);
            export read-range: func(vertices: u32, offset: u32, count: u32, edit: u32, pooled: bool, full: bool);
            export pages: func() -> u32;
            export reset: func();
        }
    ",
    world: "source",
});

use std::cell::RefCell;

#[derive(Default)]
struct Scratch {
    bytes: Vec<u8>,
    generation: Option<(u32, u32)>,
}

thread_local! {
    static SCRATCH: RefCell<Scratch> = const { RefCell::new(Scratch { bytes: Vec::new(), generation: None }) };
}

const STRIDE: usize = 32;

fn vertex(i: usize, edit: u32) -> [u8; STRIDE] {
    let (x, y, red) = match i {
        0 => (-1., -1., (edit % 256) as f32 / 255.),
        1 => (3., -1., 0.),
        2 => (-1., 3., 0.),
        _ => (2., 2., 0.),
    };
    [x, y, 0.5, 1., red, 0., 0., 1.]
        .map(f32::to_le_bytes)
        .as_flattened()
        .try_into()
        .unwrap()
}

// Generate only the requested range, including cuts inside a vertex and
// ranges spanning the vertex/index boundary. The cursor is entirely caller-owned.
fn fill(vertices: usize, mut offset: usize, edit: u32, mut dst: &mut [u8]) {
    let end = vertices * STRIDE;
    while offset < end && !dst.is_empty() {
        let bytes = vertex(offset / STRIDE, edit);
        let tail = &bytes[offset % STRIDE..];
        let n = dst.len().min(tail.len());
        dst[..n].copy_from_slice(&tail[..n]);
        dst = &mut dst[n..];
        offset += n;
    }
    for word in dst.as_chunks_mut::<4>().0 {
        let index = ((offset - end) / 4 % vertices) as u32;
        word.copy_from_slice(&index.to_le_bytes());
        offset += 4;
    }
}

struct Source;

impl Source {
    fn generate(
        vertices: u32,
        offset: u32,
        count: u32,
        edit: u32,
        pooled: bool,
        full: bool,
    ) -> Vec<u8> {
        let size = match vertices {
            150_000 => 5_600_000,
            3_000 => 112_000,
            _ => return Vec::new(),
        };
        if (offset | count) & 3 != 0
            || count == 0
            || count > 256 * 1024
            || offset > size
            || count > size - offset
        {
            return Vec::new();
        }
        let build = |scratch: &mut Scratch| {
            let continuation = full && offset != 0;
            let key = (vertices, edit);
            if continuation {
                if scratch.generation != Some(key) {
                    return Vec::new();
                }
            } else {
                if !pooled {
                    *scratch = Scratch::default();
                }
                scratch.generation = None;
                scratch
                    .bytes
                    .resize(if full { size } else { count } as usize, 0);
            }
            stamp(1);
            if !continuation {
                fill(
                    vertices as usize,
                    if full { 0 } else { offset as usize },
                    edit,
                    &mut scratch.bytes,
                );
                scratch.generation = full.then_some(key);
            }
            stamp(2);
            // Keep the packed copy alive until the host returns from push.
            let start = if full { offset as usize } else { 0 };
            let result = scratch.bytes[start..start + count as usize].to_vec();
            stamp(3);
            #[cfg(target_arch = "wasm32")]
            push(&result);
            result
        };
        if pooled || full {
            SCRATCH.with_borrow_mut(build)
        } else {
            Source::reset();
            build(&mut Scratch::default())
        }
    }
}
impl Guest for Source {
    fn read_range(vertices: u32, offset: u32, count: u32, edit: u32, pooled: bool, full: bool) {
        Self::generate(vertices, offset, count, edit, pooled, full);
    }

    fn pages() -> u32 {
        #[cfg(target_arch = "wasm32")]
        {
            core::arch::wasm32::memory_size::<0>() as u32
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            0
        }
    }

    fn reset() {
        SCRATCH.with_borrow_mut(|scratch| *scratch = Scratch::default());
    }
}

fn stamp(stage: u32) {
    #[cfg(target_arch = "wasm32")]
    mark(stage);
    #[cfg(not(target_arch = "wasm32"))]
    let _ = stage;
}

export!(Source);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restart_and_switch_match_full_bytes() {
        for (vertices, len) in [(150_000, 5_600_000), (3_000, 112_000)] {
            let mut full = vec![0; len as usize];
            fill(vertices as usize, 0, 255, &mut full);
            assert_eq!(full.len(), len as usize);
            assert_eq!(&full[16..20], &1f32.to_le_bytes());
            for (pooled, whole) in [(false, true), (true, true), (true, false)] {
                for offset in (0..len).step_by(65_532) {
                    let n = 65_532.min(len - offset);
                    assert_eq!(
                        Source::generate(vertices, offset, n, 255, pooled, whole),
                        &full[offset as usize..(offset + n) as usize]
                    );
                }
            }
            Source::reset();
            assert_eq!(SCRATCH.with_borrow(|s| s.bytes.capacity()), 0);
            assert_eq!(
                Source::generate(vertices, 16, 4, 0, true, false),
                0f32.to_le_bytes()
            );
        }
    }

    #[test]
    fn full_generation_requires_a_matching_start_and_reset_releases_it() {
        for pooled in [false, true] {
            Source::reset();
            let read =
                |vertices, offset, edit| Source::generate(vertices, offset, 4, edit, pooled, true);
            assert!(read(3_000, 16, 255).is_empty());
            assert_eq!(read(3_000, 0, 255), (-1f32).to_le_bytes());
            assert_eq!(SCRATCH.with_borrow(|s| s.bytes.len()), 112_000);
            assert!(read(3_000, 16, 0).is_empty());
            assert!(read(150_000, 16, 255).is_empty());
            assert_eq!(read(3_000, 16, 255), 1f32.to_le_bytes());
            assert_eq!(read(3_000, 0, 0), (-1f32).to_le_bytes());
            assert_eq!(read(3_000, 16, 0), 0f32.to_le_bytes());
            Source::reset();
            assert!(read(3_000, 16, 0).is_empty());
            assert_eq!(SCRATCH.with_borrow(|s| s.bytes.capacity()), 0);
        }
    }

    #[test]
    fn invalid_ranges_never_allocate_scratch() {
        Source::reset();
        for (vertices, offset, count) in [
            (3_001, 0, 4),
            (150_000, 0, 256 * 1024 + 4),
            (3_000, 1, 4),
            (3_000, 0, 1),
            (3_000, 112_000, 4),
            (150_000, u32::MAX - 3, 8),
            (150_000, 4, u32::MAX - 3),
        ] {
            assert!(Source::generate(vertices, offset, count, 0, true, false).is_empty());
        }
        assert_eq!(SCRATCH.with_borrow(|s| s.bytes.capacity()), 0);
    }
}
