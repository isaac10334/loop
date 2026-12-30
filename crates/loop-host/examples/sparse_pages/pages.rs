use anyhow::{Result, ensure};
use loop_host::runtime::graphics::{Budget, Command, Program};
use serde_json::json;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Page(pub u32, pub u32); // cells per side, color seed

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Scene {
    pub revision: u64,
    pub pages: [Page; 4],
}

impl Scene {
    // Validate the whole transaction before encoding any work. A page has one writer.
    pub fn edit(self, base: u64, changes: &[(usize, Page)]) -> Result<Self> {
        ensure!(base == self.revision, "stale revision");
        ensure!((1..=4).contains(&changes.len()), "invalid edit count");
        let mut next = self;
        let mut seen = [false; 4];
        for &(slot, page) in changes {
            ensure!(slot < 4 && !seen[slot], "invalid or duplicate page");
            seen[slot] = true;
            next.pages[slot] = page;
        }
        next.revision = base
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("revision exhausted"))?;
        next.vertices()?;
        Ok(next)
    }

    fn vertices(self) -> Result<u32> {
        let mut total = 0;
        for Page(n, seed) in self.pages {
            ensure!(
                n.is_power_of_two() && n <= 32 && seed <= 255,
                "invalid page"
            );
            total += n * n * 6;
        }
        Ok(total)
    }

    pub fn indirect(self, resident: Option<Self>, budget: Budget) -> Result<Vec<Command>> {
        ensure!(budget.allow_indirect, "indirect denied");
        if let Some(old) = resident {
            ensure!(
                self == old || old.revision.checked_add(1) == Some(self.revision),
                "stale or skipped revision"
            );
        }
        // Program v1 cannot meter shader-produced arguments. Bound the producer here.
        ensure!(
            u64::from(self.vertices()?) <= budget.max_vertices,
            "vertex quota"
        );
        let mut commands = vec![];
        for (slot, Page(n, seed)) in self.pages.into_iter().enumerate() {
            if resident.is_some_and(|old| old.pages[slot] == self.pages[slot]) {
                continue;
            }
            commands.push(write(0, words([slot as u32, n, seed, 0]).collect()));
            commands.push(Command::Dispatch {
                pipeline: 0,
                groups: [(n * n).div_ceil(64), 1, 1],
            });
        }
        for slot in 0..4 {
            commands.push(Command::DrawIndirect {
                pipeline: 1,
                buffer: 2,
                offset: 16 * slot,
            });
        }
        Ok(commands)
    }

    // Full CPU replacement packs only live cells and uses one direct draw.
    pub fn direct(self) -> Result<Vec<Command>> {
        let vertices = self.vertices()?;
        let mut data = Vec::with_capacity(vertices as usize / 6 * 16);
        for (slot, Page(n, seed)) in self.pages.into_iter().enumerate() {
            let side = 32 / n;
            for y in 0..n {
                for x in 0..n {
                    let color = u32::from_le_bytes([
                        32 + 48 * slot as u8,
                        (8 + 7 * x) as u8,
                        (seed + 5 * y) as u8,
                        255,
                    ]);
                    data.extend(words([32 * slot as u32 + x * side, y * side, side, color]));
                }
            }
        }
        Ok(vec![
            write(0, data),
            Command::Draw {
                pipeline: 0,
                vertices,
                instances: 1,
            },
        ])
    }

    pub fn summary(self) -> Vec<u8> {
        self.pages
            .into_iter()
            .enumerate()
            .flat_map(|(i, Page(n, _))| words([6 * n * n, 1, i as u32 * 6144, 0]))
            .collect()
    }
}

fn words(values: [u32; 4]) -> impl Iterator<Item = u8> {
    values.into_iter().flat_map(u32::to_le_bytes)
}

fn write(buffer: u32, data: Vec<u8>) -> Command {
    Command::Write {
        buffer,
        offset: 0,
        data,
    }
}

pub fn program(indirect: bool) -> Result<Program> {
    let mut buffers = vec![];
    let mut shaders = vec![];
    let mut pipelines = vec![];
    if indirect {
        buffers.extend([
            json!({"size":16,"usage":["uniform","copy-dst"]}),
            json!({"size":65536,"usage":["storage"]}),
            json!({"size":64,"usage":["storage","indirect","copy-src"]}),
        ]);
        shaders.push(include_str!("generate.wgsl"));
        pipelines.push(
            json!({"kind":"compute","shader":0,"entry":"generate","bindings":[
                {"binding":0,"type":"uniform","buffer":0},
                {"binding":1,"type":"storage","buffer":1},
                {"binding":2,"type":"storage","buffer":2}
            ]}),
        );
    } else {
        buffers.push(json!({"size":65536,"usage":["storage","copy-dst"]}));
    }
    shaders.push(include_str!("draw.wgsl"));
    pipelines.push(
        json!({"kind":"render","shader":u32::from(indirect),"vertex":"vs","fragment":"fs",
        "bindings":[{"binding":0,"type":"read-only-storage","buffer":u32::from(indirect)}]}),
    );
    Ok(serde_json::from_value(
        json!({"version":1,"width":128,"height":32,
        "buffers":buffers,"shaders":shaders,"pipelines":pipelines}),
    )?)
}
