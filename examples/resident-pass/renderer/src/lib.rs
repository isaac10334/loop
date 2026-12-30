wit_bindgen::generate!({
    path: ["../../../contracts/game/wit", "../../../contracts/runtime/wit"],
    inline: "
        package example:gallery@0.1.0;
        world renderer {
            import loopkit:game/simulation@0.1.0;
            import loopkit:game/viewport@0.1.0;
            import loopkit:game/stream-v1@0.1.0;
            import loopkit:runtime/gpu@0.1.0;
            export loopkit:runtime/application@0.1.0;
        }
    ",
    world: "renderer",
    generate_all,
});

mod adapter;

use adapter::Resident;
use exports::loopkit::runtime::application::{Guest, Input};
use loopkit::game::{
    simulation::{self, Command, SceneState},
    stream_v1, viewport,
};
use loopkit::runtime::gpu;
use std::cell::RefCell;

// One renderer instance per launch. Only logical values survive a restart.
thread_local! {
    static SESSION: RefCell<Option<(Resident, bool)>> = const { RefCell::new(None) };
}

fn save(s: SceneState) -> Vec<u8> {
    let mut bytes = b"GAL1".to_vec();
    bytes.extend(s.tick.to_le_bytes());
    for n in [s.phase_milli, s.speed_milli, s.marker_offset_milli, s.gain] {
        bytes.extend(n.to_le_bytes());
    }
    bytes.extend([s.paused as u8, s.show_details as u8]);
    bytes
}

fn load(bytes: &[u8]) -> Result<SceneState, String> {
    if bytes.len() != 30 || &bytes[..4] != b"GAL1" || bytes[28] > 1 || bytes[29] > 1 {
        return Err("invalid gallery checkpoint".into());
    }
    let number = |i: usize| i32::from_le_bytes(bytes[i..i + 4].try_into().unwrap());
    Ok(SceneState {
        tick: u64::from_le_bytes(bytes[4..12].try_into().unwrap()),
        phase_milli: number(12),
        speed_milli: number(16),
        marker_offset_milli: number(20),
        gain: number(24),
        paused: bytes[28] != 0,
        show_details: bytes[29] != 0,
    })
}

struct Renderer;

impl Guest for Renderer {
    fn frame(input: Input) -> Result<Vec<u8>, String> {
        SESSION.with_borrow_mut(|slot| {
            // A failed frame invalidates the local replica. Restart from the
            // last committed checkpoint instead of using an unsubmitted base.
            let held = |key: &str| input.keys.iter().any(|k| k == key);
            let edit = held("KeyE");
            let mut resident = if input.sequence == 0 {
                match input.checkpoint {
                    Some(bytes) => simulation::restore(load(&bytes)?)?,
                    None => simulation::init(2)?,
                };
                Resident::default()
            } else {
                let (resident, was_down) =
                    slot.take().ok_or("restart gallery after failed frame")?;

                let mask = (u32::from(held("KeyA")) << 1) | (u32::from(held("KeyD")) << 3);
                viewport::set_input(mask, 0, 0., 0., 16);
                simulation::step(if edit && !was_down {
                    Command::ToggleDetails
                } else {
                    Command::Advance(1)
                })?;
                resident
            };
            let state = simulation::snapshot();
            // The epoch is local to this fresh pair of linked instances.
            let proposal = stream_v1::render_resident(1, resident.base());
            if proposal.view.tick != state.tick {
                return Err("render tick differs from simulation".into());
            }
            let commands = resident.apply(1, proposal, input.width as f32 / input.height as f32)?;
            gpu::submit(&commands)?;
            *slot = Some((resident, edit));
            Ok(save(state))
        })
    }
}

export!(Renderer);
