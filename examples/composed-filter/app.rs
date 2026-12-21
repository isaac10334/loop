wit_bindgen::generate!({ world: "consumer", path: "wit", generate_all });

use exports::loopkit::runtime::application::{Guest, Input};
use filter::tones::palette::{self, Preset, Problem, Tint};
use loopkit::runtime::gpu::{self, Command, Compute, Render, Upload};

struct App;

const WIDTH: u32 = 19;
const HEIGHT: u32 = 11;

fn parameters() -> Result<(Tint, u32), String> {
    let before = palette::retired();
    let preset = Preset::new("exposure");
    let result = preset.resolve();
    drop(preset);
    let retired = palette::retired();
    if retired != before.wrapping_add(1) {
        return Err("preset destructor did not run exactly once".into());
    }
    let tint = result.map_err(|problem| match problem {
        Problem::Unavailable(message) => format!("exposure unavailable: {message}"),
        Problem::OutOfRange(value) => format!("exposure {value} exceeds 255"),
    })?;
    Ok((tint, retired))
}

fn commands(tint: Tint) -> [Command; 4] {
    let rgb = u32::from_le_bytes([tint.red, tint.green, tint.blue, 0]);
    let settings = [WIDTH, HEIGHT, rgb, 0];
    let image =
        (0..HEIGHT).flat_map(|y| (0..WIDTH).map(move |x| (11 * x + 23 * y + 3 * x * y) % 256));
    [
        Command::Write(Upload {
            buffer: 0,
            offset: 0,
            data: settings.into_iter().flat_map(u32::to_le_bytes).collect(),
        }),
        Command::Write(Upload {
            buffer: 1,
            offset: 0,
            data: image.flat_map(u32::to_le_bytes).collect(),
        }),
        Command::Dispatch(Compute {
            pipeline: 0,
            x: WIDTH.div_ceil(8),
            y: HEIGHT.div_ceil(8),
            z: 1,
        }),
        Command::Draw(Render {
            pipeline: 1,
            vertices: 3,
            instances: 1,
        }),
    ]
}

impl Guest for App {
    fn frame(event: Input) -> Result<Vec<u8>, String> {
        if (event.width, event.height) != (WIDTH, HEIGHT) {
            return Err("filter requires a 19x11 target".into());
        }
        let (tint, retired) = parameters()?;
        gpu::submit(&commands(tint))?;
        if event.keys.iter().any(|key| key == "fail-after-submit") {
            return Err("discard staged filter batch".into());
        }
        let mut reply = vec![tint.red, tint.green, tint.blue];
        reply.extend(retired.to_le_bytes());
        Ok(reply)
    }
}

export!(App);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_encodes_settings_pixels_and_passes() {
        let batch = commands(Tint {
            red: 17,
            green: 8,
            blue: 0,
        });
        let [
            Command::Write(config),
            Command::Write(image),
            Command::Dispatch(blur),
            Command::Draw(draw),
        ] = batch
        else {
            panic!("expected two writes, compute and draw");
        };
        assert_eq!((config.buffer, config.offset), (0, 0));
        assert_eq!(
            config.data,
            [19, 0, 0, 0, 11, 0, 0, 0, 17, 8, 0, 0, 0, 0, 0, 0]
        );
        assert_eq!((image.buffer, image.offset, image.data.len()), (1, 0, 836));
        assert_eq!(&image.data[76..84], &[23, 0, 0, 0, 37, 0, 0, 0]);
        assert_eq!((blur.pipeline, blur.x, blur.y, blur.z), (0, 3, 2, 1));
        assert_eq!((draw.pipeline, draw.vertices, draw.instances), (1, 3, 1));
    }

    #[test]
    fn wrong_size_fails_before_using_imports() {
        let event = Input {
            sequence: 0,
            width: 19,
            height: 10,
            elapsed_us: 0,
            keys: vec![],
            pointer: None,
            checkpoint: None,
        };
        assert_eq!(
            App::frame(event).unwrap_err(),
            "filter requires a 19x11 target"
        );
    }
}
