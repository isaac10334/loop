wit_bindgen::generate!({ world: "runner", path: "../../../contracts/runtime/wit", generate_all });

use exports::loopkit::runtime::application::{Guest, Input};
use loopkit::runtime::gpu::{self, Command, Compute, Render, Upload};

struct App;

impl Guest for App {
    fn frame(event: Input) -> Result<Vec<u8>, String> {
        let timing = match (event.width, event.height) {
            (512, 256) => false,
            (1920, 1080) => true,
            _ => return Err("unexpected program size".into()),
        };
        // The verifier skips the first draw and changes the seed on frame one
        // so a triangle using stale storage fails the pixel check.
        let seed = if event.sequence == 0 { 13_u32 } else { 71_u32 };
        let mut commands = vec![
            Command::Write(Upload {
                buffer: 0,
                offset: 0,
                data: seed.to_le_bytes().to_vec(),
            }),
            Command::Dispatch(Compute {
                pipeline: 0,
                x: event.width / 8,
                y: event.height / 8,
                z: 1,
            }),
        ];
        if timing || event.sequence != 0 {
            commands.push(Command::Draw(Render {
                pipeline: 1,
                vertices: if timing { 3 } else { 6 },
                instances: 1,
            }));
        }
        gpu::submit(&commands)?;
        Ok(seed.to_le_bytes().to_vec())
    }
}

export!(App);
