use std::fs::File;
use std::io::{self, BufWriter, Write};

// Periodic longitude, with three octaves of bilinearly interpolated relief.
fn noise(x: u32, y: u32, scale: u32) -> i32 {
    let corner = |i: u32, j: u32| {
        let mut h =
            (i % (8192 / scale)).wrapping_mul(0x9e3779b9) ^ j.wrapping_mul(0x85ebca6b) ^ 521;
        h = (h ^ (h >> 16)).wrapping_mul(0x7feb352d);
        (h >> 24) as i32 - 128
    };
    let mix = |a: i32, b: i32, t: u32| a + (b - a) * (t % scale) as i32 / scale as i32;
    let row = |j| mix(corner(x / scale, j), corner(x / scale + 1, j), x);
    mix(row(y / scale), row(y / scale + 1), y)
}
fn main() -> io::Result<()> {
    let mut raw = BufWriter::new(File::create_new("terrain.raw")?);
    let mut out = BufWriter::new(File::create_new("component/src/atlas.rs")?);
    writeln!(out, "pub static ATLAS: [(i16,u16);8192] = [")?;
    for row in 0..64 {
        let mut blocks = [(0i32, 0u32); 128];
        for y in row * 64..row * 64 + 64 {
            for x in 0..8192 {
                let h = (8 * noise(x, y, 512) + 4 * noise(x, y, 128) + noise(x, y, 16)) as i16;
                let wet = (noise(x + 2048, y, 256) + 128) as u16;
                raw.write_all(&h.to_le_bytes())?;
                raw.write_all(&wet.to_le_bytes())?;
                let block = &mut blocks[(x / 64) as usize];
                block.0 += i32::from(h);
                block.1 += u32::from(wet);
            }
        }
        for (height, moisture) in blocks {
            writeln!(out, "({},{}),", height / 4096, moisture / 4096)?;
        }
    }
    writeln!(out, "];")?;
    raw.flush()?;
    out.flush()
}
