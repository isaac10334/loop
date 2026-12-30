use crate::View;

// Five columns per glyph, low bit at the top. Each display line occupies
// 64 pairs of u32s so the shader can sample a glyph without walking strings.
fn glyph(c: u8) -> [u8; 5] {
    match c {
        b'A' => [126, 9, 9, 9, 126],
        b'B' => [127, 73, 73, 73, 54],
        b'C' => [62, 65, 65, 65, 34],
        b'D' => [127, 65, 65, 34, 28],
        b'E' => [127, 73, 73, 73, 65],
        b'F' => [127, 9, 9, 9, 1],
        b'G' => [62, 65, 73, 73, 58],
        b'H' => [127, 8, 8, 8, 127],
        b'I' => [65, 65, 127, 65, 65],
        b'J' => [32, 64, 65, 63, 1],
        b'K' => [127, 8, 20, 34, 65],
        b'L' => [127, 64, 64, 64, 64],
        b'M' => [127, 2, 12, 2, 127],
        b'N' => [127, 4, 8, 16, 127],
        b'O' => [62, 65, 65, 65, 62],
        b'P' => [127, 9, 9, 9, 6],
        b'Q' => [62, 65, 81, 33, 94],
        b'R' => [127, 9, 25, 41, 70],
        b'S' => [38, 73, 73, 73, 50],
        b'T' => [1, 1, 127, 1, 1],
        b'U' => [63, 64, 64, 64, 63],
        b'V' => [31, 32, 64, 32, 31],
        b'W' => [127, 32, 24, 32, 127],
        b'X' => [99, 20, 8, 20, 99],
        b'Y' => [3, 4, 120, 4, 3],
        b'Z' => [97, 81, 73, 69, 67],
        b'0' => [62, 81, 73, 69, 62],
        b'1' => [0, 66, 127, 64, 0],
        b'2' => [98, 81, 73, 73, 70],
        b'3' => [34, 65, 73, 73, 54],
        b'4' => [24, 20, 18, 127, 16],
        b'5' => [39, 69, 69, 69, 57],
        b'6' => [62, 73, 73, 73, 50],
        b'7' => [1, 113, 9, 5, 3],
        b'8' => [54, 73, 73, 73, 54],
        b'9' => [38, 73, 73, 73, 62],
        b'+' => [8, 8, 62, 8, 8],
        b'-' => [8; 5],
        b'/' => [64, 48, 8, 6, 1],
        b'.' => [0, 96, 96, 0, 0],
        _ => [0; 5],
    }
}

pub fn draw(view: &View) -> Vec<u8> {
    let mut data = vec![0; 16 + 20 * 512];
    let menu = view.status == "MENU";
    let direction = if view.leg < 2 { 1.0 } else { -1.0 };
    let fraction = (direction * view.progress / 720.0).clamp(0.0, 1.0);
    data[..4].copy_from_slice(&(view.leg as u32).to_le_bytes());
    data[4..8].copy_from_slice(&(fraction as f32).to_le_bytes());
    data[8] = match view.status {
        "GRANTED" => 1,
        "DENIED" => 2,
        "MENU" => 3,
        _ => 0,
    };
    data[12] = u8::from(view.bounds);
    let mut line = |row: usize, text: &str| {
        for (cell, c) in data[16 + row * 512..]
            .as_chunks_mut::<8>()
            .0
            .iter_mut()
            .take(64)
            .zip(text.bytes())
        {
            cell[..5].copy_from_slice(&glyph(c));
        }
    };
    line(0, "POINTER / 0.25 DEG PER COUNT");
    line(1, &format!("{:>7}", view.status));
    if menu {
        line(2, "CAPTURE RELEASED");
        line(3, "CLICK RESUME TO REACQUIRE");
        line(4, "RESUME");
    } else {
        line(2, "UNWRAPPED YAW / DEG");
        line(3, &format!("{:+.2}", view.yaw));
        line(4, "LEG / DEG");
        line(5, &format!("{:+.2}", view.progress));
        line(
            6,
            match view.leg {
                0 | 1 => "TURN RIGHT",
                2 | 3 => "TURN LEFT",
                _ => "COMPLETE",
            },
        );
        for i in 0..4 {
            line(
                7 + i,
                &format!("0{}        {}720", i + 1, if i < 2 { '+' } else { '-' }),
            );
        }
        line(11, "HELD MASK");
        line(12, &format!("{:05b}", view.held));
        line(13, "EDITS");
        line(14, &view.edits.to_string());
        line(15, "WHEEL LINES");
        line(16, &format!("{:+.1}", view.wheel));
    }
    line(
        17,
        match view.status {
            "GRANTED" => "CLICK EDIT    TAB MENU    ESC RELEASE",
            "DENIED" => "CAPTURE DENIED",
            "BLURRED" => "RETURN AND CLICK TO CAPTURE",
            "MENU" => "NO EDITS WHILE IN MENU",
            _ => "CLICK TO CAPTURE",
        },
    );
    line(18, "R RESET");
    data
}
