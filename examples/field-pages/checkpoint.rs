//! Portable logical field edits. Scene state is checkpointed separately by the host.
//!
//! Payload v1: revision (u64 LE), dig (u32 LE), wet (u8), tail (u8),
//! cells (u32 LE). Boolean bytes are exactly 0 or 1; no trailing bytes.
use super::*;

const SCHEMA: &str = "loopkit.field-edits";
const VERSION: u32 = 1;
const LENGTH: usize = 18;
// Reserve one representable successor. Saturated input leaves the state intact.
pub(super) const MAX_REVISION: u64 = u64::MAX - 1;

impl checkpoint::Guest for Game {
    fn save_logical() -> checkpoint::Payload {
        STATE.with(|state| {
            let state = state.borrow();
            let mut bytes = Vec::with_capacity(LENGTH);
            bytes.extend_from_slice(&state.revision.to_le_bytes());
            bytes.extend_from_slice(&state.edits.dig.to_le_bytes());
            bytes.push(u8::from(state.edits.wet));
            bytes.push(u8::from(state.edits.tail));
            bytes.extend_from_slice(&state.edits.cells.to_le_bytes());
            checkpoint::Payload {
                schema: SCHEMA.into(),
                version: VERSION,
                bytes,
            }
        })
    }

    fn load_logical(data: checkpoint::Payload) -> Result<(), String> {
        if data.schema != SCHEMA || data.version != VERSION || data.bytes.len() != LENGTH {
            return Err("unsupported checkpoint schema, version, or length".into());
        }
        let b = &data.bytes;
        let revision = u64::from_le_bytes(b[0..8].try_into().unwrap());
        let dig = u32::from_le_bytes(b[8..12].try_into().unwrap());
        let wet = match b[12] {
            0 => false,
            1 => true,
            _ => return Err("invalid wet flag".into()),
        };
        let tail = match b[13] {
            0 => false,
            1 => true,
            _ => return Err("invalid tail flag".into()),
        };
        let cells = u32::from_le_bytes(b[14..18].try_into().unwrap());
        if revision == 0 || revision > MAX_REVISION || dig > 16 || !matches!(cells, 8 | 16 | 32) {
            return Err("checkpoint field out of bounds".into());
        }
        let edits = Edits {
            dig,
            wet,
            tail,
            cells,
        };
        STATE.with(|state| {
            let mut state = state.borrow_mut();
            state.revision = revision;
            state.edits = edits;
            state.sent = None;
            state.viewport_dirty = true;
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use checkpoint::Guest as _;
    use field::Guest as _;
    use simulation::Guest as _;
    use viewport::Guest as _;

    fn limits() -> field::Limits {
        field::Limits {
            slots: 64,
            max_cells: 32,
        }
    }
    fn reset() {
        STATE.with(|s| {
            let mut s = s.borrow_mut();
            s.scene = initial(2);
            s.edits = Edits::default();
            s.revision = 1;
            s.sent = None;
        });
    }
    fn payload(bytes: Vec<u8>) -> checkpoint::Payload {
        checkpoint::Payload {
            schema: SCHEMA.into(),
            version: VERSION,
            bytes,
        }
    }
    fn encoded(revision: u64, dig: u32, wet: u8, tail: u8, cells: u32) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend_from_slice(&revision.to_le_bytes());
        b.extend_from_slice(&dig.to_le_bytes());
        b.push(wet);
        b.push(tail);
        b.extend_from_slice(&cells.to_le_bytes());
        b
    }

    #[test]
    fn deterministic_nondefault_cold_restore_and_receipts() {
        reset();
        Game::set_input(0, 64 | 16 | 128 | 1, 0.0, 0.0, 0);
        Game::set_input(0, 64, 0.0, 0.0, 0);
        let saved = Game::save_logical();
        assert_eq!(saved.schema, SCHEMA);
        assert_eq!(saved.version, VERSION);
        assert_eq!(saved.bytes, encoded(3, 2, 1, 0, 8));
        assert_eq!(Game::save_logical().bytes, saved.bytes);
        Game::step(Command::Advance(10)).unwrap();
        let scene = Game::snapshot();
        let original = Game::render_field(7, None, limits());
        let expected_pages = match original.update {
            field::Change::Replace(p) => format!("{p:?}"),
            _ => panic!(),
        };
        let expected_mesh = Game::render(None).mesh.unwrap();
        reset(); // simulate a fresh instance; restore simulation before logical state
        Game::restore(scene).unwrap();
        Game::load_logical(saved).unwrap();
        assert_eq!(Game::snapshot().tick, scene.tick);
        assert_eq!(Game::snapshot().phase_milli, scene.phase_milli);
        assert_eq!(Game::save_logical().bytes, encoded(3, 2, 1, 0, 8));
        let first = Game::render_field(7, Some(3), limits());
        assert_eq!(first.view.revision, 3);
        match first.update {
            field::Change::Replace(pages) => {
                assert_eq!(format!("{pages:?}"), expected_pages);
                assert_eq!(pages.len(), 63);
                let edited = pages.iter().find(|p| p.slot == 27).unwrap();
                assert_eq!(edited.data.cells, 8);
                assert_eq!(edited.data.base_height, -0.125);
                assert_eq!(edited.data.moisture, 0.65);
                assert!(!pages.iter().any(|p| p.slot == 63));
            }
            _ => panic!("restore must invalidate field receipt"),
        }
        let restored_mesh = Game::render(Some(3))
            .mesh
            .expect("restore invalidates viewport residency");
        assert_eq!(restored_mesh.indices, expected_mesh.indices);
        assert_eq!(restored_mesh.vertices.len(), expected_mesh.vertices.len());
        for (a, b) in restored_mesh
            .vertices
            .iter()
            .zip(expected_mesh.vertices.iter())
        {
            assert_eq!(
                (a.position, a.normal, a.color),
                (b.position, b.normal, b.color)
            );
        }
        assert!(matches!(
            Game::render_field(7, Some(3), limits()).update,
            field::Change::Reuse
        ));
        Game::set_input(0, 16, 0.0, 0.0, 0);
        let patch = Game::render_field(7, Some(3), limits());
        assert_eq!(patch.view.revision, 4);
        assert!(matches!(patch.update, field::Change::Patch(_)));
        assert!(Game::render(None).mesh.is_some());
    }

    #[test]
    fn invalid_loads_leave_state_and_receipt_untouched() {
        reset();
        Game::set_input(0, 64 | 16, 0.0, 0.0, 0);
        let before = Game::save_logical().bytes;
        let rev = Game::render_field(9, None, limits()).view.revision;
        let scene = Game::snapshot();
        let good = encoded(7, 4, 1, 1, 16);
        let mut cases = vec![
            checkpoint::Payload {
                schema: "other".into(),
                version: VERSION,
                bytes: good.clone(),
            },
            checkpoint::Payload {
                schema: SCHEMA.into(),
                version: VERSION + 1,
                bytes: good.clone(),
            },
            payload(good[..17].to_vec()),
            payload([good.clone(), vec![0]].concat()),
            payload(encoded(0, 4, 1, 1, 16)),
            payload(encoded(MAX_REVISION + 1, 4, 1, 1, 16)),
            payload(encoded(u64::MAX, 4, 1, 1, 16)),
            payload(encoded(7, 17, 1, 1, 16)),
            payload(encoded(7, 4, 2, 1, 16)),
            payload(encoded(7, 4, 1, 2, 16)),
        ];
        for cells in [0, 1, 9, 31, 33, u32::MAX] {
            cases.push(payload(encoded(7, 4, 1, 1, cells)));
        }
        for bad in cases {
            assert!(Game::load_logical(bad).is_err());
            assert_eq!(Game::save_logical().bytes, before);
            assert_eq!(Game::snapshot().tick, scene.tick);
            assert!(matches!(
                Game::render_field(9, Some(rev), limits()).update,
                field::Change::Reuse
            ));
        }
    }

    #[test]
    fn exhausted_revision_never_creates_an_unloadable_save() {
        reset();
        let limit = encoded(MAX_REVISION, 4, 1, 1, 16);
        Game::load_logical(payload(limit.clone())).unwrap();
        Game::set_input(0, 64, 0., 0., 0);
        assert_eq!(Game::save_logical().bytes, limit);
        Game::load_logical(payload(limit)).unwrap();
    }

    #[test]
    fn load_clears_existing_receipt_even_for_same_revision() {
        reset();
        let saved = Game::save_logical();
        let revision = Game::render_field(1, None, limits()).view.revision;
        assert!(matches!(
            Game::render_field(1, Some(revision), limits()).update,
            field::Change::Reuse
        ));
        Game::load_logical(saved).unwrap();
        assert!(matches!(
            Game::render_field(1, Some(revision), limits()).update,
            field::Change::Replace(_)
        ));
    }

    #[test]
    fn boundary_values_round_trip() {
        reset();
        for cells in [8, 16, 32] {
            let bytes = encoded(MAX_REVISION, 16, 0, 1, cells);
            Game::load_logical(payload(bytes.clone())).unwrap();
            assert_eq!(Game::save_logical().bytes, bytes);
        }
    }
}
