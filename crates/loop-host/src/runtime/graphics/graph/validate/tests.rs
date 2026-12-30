use super::super::*;
use crate::runtime::graphics::{Buffer, Texture, TextureUsage, Usage};

fn slice(previous: bool) -> View {
    View::Slice {
        target: 0,
        mip: 1,
        layer: 1,
        previous,
    }
}

fn color(view: View) -> Color {
    Color {
        view,
        load: false,
        blend: false,
    }
}

fn compute(ports: Vec<Port>) -> Node {
    Node {
        shader: 0,
        ports,
        work: Work::Compute {
            entry: "run".into(),
            groups: Count::Direct([2, 1, 1]),
        },
    }
}

// Structural validation precedes shader reflection and never opens a device.
fn graph() -> Graph {
    Graph {
        base: Program {
            version: 1,
            width: 4,
            height: 2,
            shaders: vec!["fixture".into()],
            pipelines: vec![],
            samplers: vec![],
            buffers: vec![
                Buffer {
                    size: 8,
                    usage: vec![Usage::CopyDst, Usage::Storage],
                },
                Buffer {
                    size: 16,
                    usage: vec![Usage::Storage, Usage::Indirect],
                },
            ],
            textures: vec![Texture {
                size: [2, 2, 2],
                usage: vec![TextureUsage::Storage, TextureUsage::Sampled],
            }],
        },
        inputs: vec![0],
        targets: vec![Target {
            size: [8, 4],
            layers: 2,
            mips: 2,
            format: Format::Hdr,
            history: true,
        }],
        passes: vec![
            compute(vec![Port::Read(0), Port::Write(1), Port::Store(0)]),
            Node {
                shader: 0,
                ports: vec![Port::Texture(0), Port::Sample(slice(true))],
                work: Work::Raster {
                    vertex: "vs".into(),
                    fragment: "fs".into(),
                    colors: vec![color(slice(false)), color(View::Output)],
                    depth: None,
                    draw: Count::Indirect {
                        buffer: 1,
                        offset: 0,
                    },
                },
            },
        ],
    }
}

fn denied(edit: impl FnOnce(&mut Graph), reason: &str) {
    let mut g = graph();
    edit(&mut g);
    let error = g
        .validate_for(Budget::default(), &wgpu::Limits::default())
        .unwrap_err();
    assert!(format!("{error:#}").contains(reason), "{error:#}");
}

#[test]
fn requires_prior_producers_and_distinct_bindings() {
    denied(|g| g.passes.swap(0, 1), "missing producer");
    denied(
        |g| g.passes[0].ports[1] = Port::ReadWrite(1),
        "missing producer",
    );
    denied(
        |g| g.passes[0].ports[0] = Port::Write(0),
        "cannot write input",
    );
    denied(|g| g.passes[0].ports.push(Port::Read(1)), "aliased");
    denied(|g| g.passes[1].ports.push(Port::Read(1)), "aliased");
    denied(
        |g| g.base.textures[0].usage = vec![TextureUsage::Storage],
        "usage mismatch",
    );
    denied(
        |g| {
            g.passes[0].ports.remove(1);
        },
        "missing producer",
    );
    denied(|g| g.passes[1].shader = 1, "unknown shader");
}

#[test]
fn a_dependency_cycle_cannot_be_satisfied_by_reordering() {
    let mut g = graph();
    g.base.buffers.push(g.base.buffers[1].clone());
    g.passes[0].ports.push(Port::Read(2));
    g.passes
        .insert(1, compute(vec![Port::Read(1), Port::Write(2)]));
    for _ in 0..2 {
        let err = g
            .validate_for(Budget::default(), &wgpu::Limits::default())
            .unwrap_err();
        assert!(format!("{err:#}").contains("missing producer"));
        g.passes.swap(0, 1);
    }
}

#[test]
fn checks_frame_edges_and_exact_subresources() {
    denied(|g| g.targets[0].history = false, "no history");
    denied(|g| g.targets[0].layers = 1, "invalid target slice");
    denied(|g| g.targets[0].mips = u32::MAX, "invalid mip count");
    denied(|g| g.targets[0].format = Format::Depth, "format mismatch");
    denied(|g| g.targets[0].size[0] = 4, "extent mismatch");
    denied(
        |g| {
            if let Work::Raster { colors, .. } = &mut g.passes[1].work {
                colors[0].view = slice(true);
            }
        },
        "cannot write previous",
    );
    denied(
        |g| {
            if let Work::Raster { colors, .. } = &mut g.passes[1].work {
                colors[0].load = true;
            }
        },
        "missing producer",
    );
    denied(
        |g| {
            if let Work::Raster { colors, .. } = &mut g.passes[1].work {
                colors[0].view = View::Output;
            }
        },
        "aliased",
    );
    denied(
        |g| {
            if let Work::Raster { colors, .. } = &mut g.passes[1].work {
                colors.remove(0);
            }
        },
        "missing history producer",
    );
}

#[test]
fn budgets_the_full_chain_and_both_history_allocations() {
    let g = graph();
    let limits = wgpu::Limits::default();
    let budget = Budget::default();
    let bytes = 4 * 2 * 4 + 8 + 16 + 2 * 2 * 2 * 4 + (8 * 4 + 4 * 2) * 2 * 8 * 2;
    assert_eq!(g.validate_for(budget, &limits).unwrap(), bytes);
    for low in [
        Budget {
            max_resident_bytes: bytes - 1,
            ..budget
        },
        Budget {
            max_commands: 1,
            ..budget
        },
        Budget {
            max_workgroups: 1,
            ..budget
        },
        Budget {
            allow_indirect: false,
            ..budget
        },
    ] {
        assert!(g.validate_for(low, &limits).is_err());
    }
    assert!(
        g.validate_for(
            budget,
            &wgpu::Limits {
                max_color_attachments: 1,
                ..limits
            }
        )
        .is_err()
    );
    denied(|g| g.base.buffers[1].size = 12, "invalid range");
    denied(
        |g| {
            if let Work::Compute { groups, .. } = &mut g.passes[0].work {
                *groups = Count::Direct([u32::MAX; 3]);
            }
        },
        "dispatch axis",
    );
}
