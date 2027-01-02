// Standalone CPU oracle for the three bands of the diagnostic render.
use std::{env, fs::File, io::Read, path::Path};

const PAGE: usize = 64;
const COLS: usize = 128;
const ROWS: usize = 64;
const STRIDE: usize = COLS * PAGE * 4;

fn word(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

fn reference(page: &[u8], stride: usize, cut: bool) -> [u32; 3] {
    let first = if cut { u32::MAX } else { word(page, 0) };
    let mut hash = 2_166_136_261_u32;
    let (mut height, mut moisture) = (0_i32, 0_u32);
    for y in 0..PAGE {
        for x in 0..PAGE {
            let value = if x == 0 && y == 0 {
                first
            } else {
                word(page, y * stride + x * 4)
            };
            // FNV-1a over packed words, not individual bytes.
            hash = (hash ^ value).wrapping_mul(16_777_619);
            if x < 8 && y < 8 {
                let (h, w) = if value == u32::MAX {
                    (-2048, 255)
                } else {
                    (i32::from(value as i16), value >> 16)
                };
                height += h;
                moisture += w;
            }
        }
    }
    let average = (moisture / 64) << 16 | u32::from((height / 64) as u16);
    [hash, first, average]
}

fn open(path: &Path, expected: usize) -> Result<File, String> {
    let file = File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let size = file.metadata().map_err(|e| e.to_string())?.len();
    if size != expected as u64 {
        return Err(format!(
            "{}: expected {expected} bytes, got {size}",
            path.display()
        ));
    }
    Ok(file)
}

fn main() -> Result<(), String> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let cut = match args.as_slice() {
        [_, _] => false,
        [_, _, option] if option == "--cut" => true,
        _ => return Err("usage: reference TERRAIN_RAW DIAGNOSTIC_RGBA [--cut]".into()),
    };
    let mut raw = open(Path::new(&args[0]), STRIDE * PAGE * ROWS)?;
    let mut rgba = vec![0; COLS * ROWS * 3 * 4];
    open(Path::new(&args[1]), rgba.len())?
        .read_exact(&mut rgba)
        .map_err(|e| e.to_string())?;
    // Stream one row of pages at a time from the original terrain bake.
    let mut strip = vec![0; STRIDE * PAGE];
    for y in 0..ROWS {
        raw.read_exact(&mut strip).map_err(|e| e.to_string())?;
        for x in 0..COLS {
            let expected = reference(&strip[x * PAGE * 4..], STRIDE, cut && (x, y) == (0, 32));
            for (band, label) in ["digest", "sample", "average"].iter().enumerate() {
                let value = word(&rgba, ((band * ROWS + y) * COLS + x) * 4);
                if value != expected[band] {
                    return Err(format!(
                        "page ({x}, {y}) {label}: CPU {:#010x}, GPU {value:#010x}",
                        expected[band]
                    ));
                }
            }
        }
    }
    println!(
        "{} page digests, samples and averages matched (cut={cut})",
        COLS * ROWS
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packed_pages_with_row_padding_and_negative_fractional_heights() {
        let stride = PAGE * 4 + 16;
        let mut data = vec![0; stride * PAGE];
        for y in 0..PAGE {
            for x in 0..PAGE {
                let h = -(x as i16 + 2 * y as i16);
                let w = 200 + x as u16 + y as u16;
                let i = y * stride + x * 4;
                data[i..i + 2].copy_from_slice(&h.to_le_bytes());
                data[i + 2..i + 4].copy_from_slice(&w.to_le_bytes());
            }
        }
        assert_eq!(
            reference(&data, stride, false),
            [0x641d03c5, 0x00c80000, 0x00cffff6]
        );
        assert_eq!(
            reference(&data, stride, true),
            [0x7deb3e3a, u32::MAX, 0x00cfffd6]
        );
    }
}
