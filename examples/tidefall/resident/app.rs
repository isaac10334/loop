wit_bindgen::generate!({ world: "sculptor", path: "../../composed-volume/wit", generate_all });

use exports::loopkit::runtime::application::{Guest, Input};
use loopkit::runtime::gpu::{self, Command, Compute, Render, Upload};
use std::cell::Cell;

const END: u32 = 1440;
const CUT: u32 = 120;

// One scheduled input per 120 Hz step. A fresh instance displays the saved
// step before advancing. Texture contents and pending commands never persist.
#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
struct Flight {
    step: u32,
    cut: bool,
}

impl Flight {
    fn decode(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() == 9 && &bytes[..4] == b"TDF1" {
            let step = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
            if step <= END && bytes[8] <= 1 && (step < CUT || bytes[8] == 1) {
                return Ok(Self {
                    step,
                    cut: bytes[8] == 1,
                });
            }
        }
        Err("invalid Tidefall checkpoint".into())
    }

    fn encode(self) -> Vec<u8> {
        let mut bytes = b"TDF1".to_vec();
        bytes.extend(self.step.to_le_bytes());
        bytes.push(self.cut as u8);
        bytes
    }

    fn plan(previous: Option<Self>, event: &Input) -> Result<(Self, Vec<Command>), String> {
        let mut next = match (previous, event.checkpoint.as_deref()) {
            (Some(_), Some(_)) => return Err("restore only on the first frame".into()),
            (None, Some(bytes)) => Self::decode(bytes)?,
            (None, None) => Self::default(),
            (Some(last), None) => Self {
                step: (last.step + 1).min(END),
                ..last
            },
        };
        next.cut |= next.step >= CUT || event.keys.iter().any(|k| k == "KeyE");

        let mut commands = Vec::new();
        let cut = u32::from(next.cut);
        if previous.is_none() {
            // Each dispatch writes one 4096 x 256 strip. The program binds
            // a different storage texture on pipelines 0 and 1.
            for tile in 0..2 {
                for row in (0..4096).step_by(256) {
                    dispatch(&mut commands, tile, [tile * 4096, row, cut, 0], 512, 32);
                }
            }
            dispatch(&mut commands, 2, [0; 4], 128, 64);
        } else if previous.is_some_and(|p| p.cut != next.cut) {
            // Refresh the edited 8 x 8 block and just its overview texel.
            dispatch(&mut commands, 0, [0, 2048, cut, 0], 1, 1);
            dispatch(&mut commands, 2, [0, 256, 0, 1], 1, 1);
        }
        commands.push(uniform([next.step, event.width, event.height, 0]));
        commands.push(Command::Draw(Render {
            pipeline: 3,
            vertices: 3,
            instances: 1,
        }));
        Ok((next, commands))
    }
}

fn uniform(words: [u32; 4]) -> Command {
    Command::Write(Upload {
        buffer: 0,
        offset: 0,
        data: words.into_iter().flat_map(u32::to_le_bytes).collect(),
    })
}

fn dispatch(batch: &mut Vec<Command>, pipeline: u32, params: [u32; 4], x: u32, y: u32) {
    batch.push(uniform(params));
    batch.push(Command::Dispatch(Compute {
        pipeline,
        x,
        y,
        z: 1,
    }));
}

thread_local! { static CURRENT: Cell<Option<Flight>> = const { Cell::new(None) }; }
struct App;
impl Guest for App {
    fn frame(event: Input) -> Result<Vec<u8>, String> {
        CURRENT.with(|current| {
            let (next, commands) = Flight::plan(current.get(), &event)?;
            gpu::submit(&commands)?;
            current.set(Some(next));
            Ok(next.encode())
        })
    }
}
export!(App);

#[cfg(test)]
mod tests;
