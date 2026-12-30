struct Panel {
    leg: u32,
    progress: f32,
    status: u32,
    hover: u32,
    lines: array<vec2u>,
}
@group(0) @binding(0) var<storage, read> panel: Panel;

@vertex
fn fullscreen(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
    let corners = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
    return vec4f(corners[index], 0, 1);
}

fn text(p: vec2u, x: u32, y: u32, size: u32, row: u32) -> bool {
    if p.x < x || p.y < y || p.y >= y + 7 * size { return false; }
    let q = (p - vec2u(x, y)) / size;
    let column = q.x % 6;
    if column == 5 || q.x >= 384 { return false; }
    let pair = panel.lines[64 * row + q.x / 6];
    let bit = (column % 4) * 8 + q.y;
    return ((pair[column / 4] >> bit) & 1) != 0;
}

const paper = vec4f(0.93, 0.96, 1, 1);
const label = vec4f(0.61, 0.70, 0.78, 1);
const mint = vec4f(0.36, 0.95, 0.76, 1);
const gold = vec4f(1, 0.75, 0.32, 1);
const ink = vec4f(0.045, 0.078, 0.12, 1);
const rule = vec4f(0.16, 0.22, 0.29, 1);

@fragment
fn present(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let p = vec2u(pos.xy);
    let status = select(gold, mint, panel.status == 1);
    if p.x >= 48 && p.x < 912 {
        if p.y == 76 || p.y == 466 { return rule; }
        if p.y >= 30 && p.y < 48 && p.x < 70 && (p.x - 48) % 8 < 5 { return mint; }
    }
    if text(p, 84, 32, 2, 0) || text(p, 48, 496, 2, 17) { return paper; }
    if text(p, 828, 496, 2, 18) { return mint; }
    if text(p, 828, 32, 2, 1) || distance(pos.xy, vec2f(808, 39)) < 6 { return status; }

    if panel.status == 3 {
        if text(p, 289, 164, 4, 2) { return paper; }
        if text(p, 331, 218, 2, 3) { return label; }
        if p.x >= 320 && p.x < 640 && p.y >= 330 && p.y < 400 {
            if text(p, 428, 355, 3, 4) { return ink; }
            return select(mint, paper, panel.hover != 0);
        }
        return ink;
    }

    if text(p, 48, 114, 2, 2) || text(p, 672, 114, 2, 4) { return label; }
    if p.x < 650 && text(p, 48, 154, 9, 3) { return paper; }
    if text(p, 672, 148, 4, 5) || text(p, 672, 203, 2, 6) { return mint; }
    if p.x >= 48 && p.x < 912 && p.y >= 270 && p.y < 324 {
        let leg = (p.x - 48) / 220;
        let x = (p.x - 48) % 220;
        let leg_color = select(mint, gold, leg == panel.leg);
        if x < 204 && p.y < 280 {
            let filled = leg < panel.leg || (leg == panel.leg && f32(x) < 204 * panel.progress);
            return select(rule, leg_color, filled);
        }
        if text(p, 48 + 220 * leg, 298, 2, 7 + leg) {
            return select(label, leg_color, leg <= panel.leg);
        }
    }
    if p.x >= 48 && p.x < 912 && p.y >= 360 && p.y < 450 {
        let col = (p.x - 48) / 288;
        let x = 48 + col * 288;
        if text(p, x, 367, 2, 11 + col * 2) { return label; }
        if text(p, x, 401, 4, 12 + col * 2) { return paper; }
    }
    return ink;
}
