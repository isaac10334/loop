use super::*;

fn input() -> Input {
    Input {
        sequence: 0,
        elapsed_us: 0,
        width: 1920,
        height: 1080,
        keys: Vec::new(),
        pointer: None,
        checkpoint: None,
    }
}

fn dispatches(commands: &[Command]) -> Vec<(u32, u32, u32)> {
    commands
        .iter()
        .filter_map(|c| match c {
            Command::Dispatch(d) => Some((d.pipeline, d.x, d.y)),
            _ => None,
        })
        .collect()
}

#[test]
fn one_full_generation_and_one_local_repair_per_flight() {
    let mut last = None;
    for step in 0..=END + 1 {
        let (next, batch) = Flight::plan(last, &input()).unwrap();
        assert_eq!(
            next,
            Flight {
                step: step.min(END),
                cut: step >= CUT
            }
        );
        assert_eq!(Flight::decode(&next.encode()).unwrap(), next);
        match step {
            0 => {
                let mut expected = vec![(0, 512, 32); 16];
                expected.extend([(1, 512, 32); 16]);
                expected.push((2, 128, 64));
                assert_eq!(dispatches(&batch), expected);
            }
            CUT => assert_eq!(dispatches(&batch), [(0, 1, 1), (2, 1, 1)]),
            _ => assert!(matches!(&batch[..], [Command::Write(_), Command::Draw(_)])),
        }
        last = Some(next);
    }
}

#[test]
fn early_cut_is_idempotent_and_restore_rebuilds_at_the_saved_step() {
    let mut event = input();
    event.keys.push("KeyE".into());
    let (first, _) = Flight::plan(None, &event).unwrap();
    assert!(first.cut);
    let (held, batch) = Flight::plan(Some(first), &event).unwrap();
    assert!(dispatches(&batch).is_empty());
    event.keys.clear();
    event.checkpoint = Some(held.encode());
    assert!(Flight::plan(Some(held), &event).is_err());
    let (rebuilt, batch) = Flight::plan(None, &event).unwrap();
    assert_eq!(rebuilt, held);
    assert_eq!(dispatches(&batch).len(), 33);
}

#[test]
fn reject_invalid_or_inconsistent_checkpoints() {
    let valid = Flight::default().encode();
    for len in 0..valid.len() {
        assert!(Flight::decode(&valid[..len]).is_err());
    }
    let mut long = valid.clone();
    long.push(0);
    assert!(Flight::decode(&long).is_err());
    for (index, value) in [(0, 0), (8, 2), (4, CUT as u8), (7, 1)] {
        let mut invalid = valid.clone();
        invalid[index] = value;
        assert!(Flight::decode(&invalid).is_err());
    }
}
