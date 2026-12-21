wit_bindgen::generate!({ world: "runner", path: "../../../contracts/runtime/wit", generate_all });

use exports::loopkit::runtime::application::{Guest, Input};
use loopkit::runtime::gpu::{self, Command, Compute, Render, Upload};

struct App;

impl Guest for App {
    fn frame(event: Input) -> Result<Vec<u8>, String> {
        if (event.width, event.height) != (512, 256) {
            return Err("expected a 512 x 256 program".into());
        }
        // Frame zero only computes. Frame one uses a different seed so the
        // displayed triangle cannot pass with the previous frame's storage.
        let seed = if event.sequence == 0 { 13_u32 } else { 71_u32 };
        let mut commands = vec![
            Command::Write(Upload {
                buffer: 0,
                offset: 0,
                data: seed.to_le_bytes().to_vec(),
            }),
            Command::Dispatch(Compute {
                pipeline: 0,
                x: 64,
                y: 32,
                z: 1,
            }),
        ];
        if event.sequence != 0 {
            commands.push(Command::Draw(Render {
                pipeline: 1,
                vertices: 6,
                instances: 1,
            }));
        }
        gpu::submit(&commands)?;
        Ok(seed.to_le_bytes().to_vec())
    }
}

export!(App);
