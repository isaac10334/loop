//! Portable display only: the operator keeps all source and independently
//! checks the selected operation before explicitly accepting any review.
use super::*;
use selection::Refusal;
use serde::Deserialize;
use std::collections::BTreeSet;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Choice {
    format: String,
    set: String,
    mask: usize,
    pub(super) selection: String,
    pub(super) generation: String,
}

pub(super) fn load(path: &Path) -> Result<Choice> {
    ensure!(path.is_file(), "expected a choice file");
    let mut bytes = Vec::new();
    std::fs::File::open(path)?
        .take(4097)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 4096, "choice exceeds 4 KiB");
    let choice: Choice = serde_json::from_value(decode_strict_json(&bytes)?)?;
    ensure!(
        choice.format == "loop-choice-v1"
            && is_valid_digest(&choice.generation)
            && is_valid_digest(&choice.selection),
        "invalid choice"
    );
    Ok(choice)
}

struct Menu {
    set: String,
    proposals: Vec<Value>,
}
impl Menu {
    fn new(state: &Head, bytes: &[u8]) -> Result<Self> {
        let mut op = decode_strict_json(bytes)?;
        ensure!(
            op["op"] == "preview" && op.as_object().is_some_and(|m| m.len() == 2),
            "expected a preview operation"
        );
        let Value::Array(proposals) = op["proposals"].take() else {
            anyhow::bail!("expected proposals")
        };
        ensure!(
            (1..=3).contains(&proposals.len()),
            "choose between one and three proposals"
        );
        let mut ids = BTreeSet::new();
        for proposal in &proposals {
            let id = proposal["id"].as_str().context("missing proposal ID")?;
            ensure!(
                is_valid_digest(id) && ids.insert(id),
                "expected distinct proposal IDs"
            );
        }
        let set = bytes_digest(&serde_json::to_vec(&(
            "loop-choice-set-v1",
            &state.instance,
            &state.generation,
            state.epoch,
            &proposals,
        ))?);
        Ok(Self { set, proposals })
    }
    fn subset(&self, mask: usize) -> Result<Value> {
        ensure!(
            (1..1 << self.proposals.len()).contains(&mask),
            "invalid choice mask"
        );
        let selected: Vec<_> = self
            .proposals
            .iter()
            .enumerate()
            .filter_map(|(i, p)| (mask & (1 << i) != 0).then_some(p))
            .collect();
        Ok(json!({"op":"preview","proposals":selected}))
    }
}

pub(super) fn selected(state: &Head, bytes: &[u8], choice: &Choice) -> Result<Vec<u8>> {
    let menu = Menu::new(state, bytes)?;
    ensure!(
        menu.set == choice.set,
        "choice set changed; export again from the current store"
    );
    Ok(serde_json::to_vec(&menu.subset(choice.mask)?)?)
}

pub(super) fn report(db: &Connection, state: &Head, bytes: &[u8]) -> Result<Value> {
    let menu = Menu::new(state, bytes)?;
    let snapshot = snapshot_bytes(db, &state.generation)?;
    let base = decode_strict_json(&snapshot)?;
    let mut options = Vec::new();
    for mask in 1..1 << menu.proposals.len() {
        let operation = serde_json::to_vec(&menu.subset(mask)?)?;
        let row = match selection::evaluate_stored(&snapshot, &operation) {
            Ok(result) => {
                let preview: Value = serde_json::from_slice(&result)?;
                ensure!(preview["status"] == "preview", "expected preview");
                json!({"mask":mask,"selection":preview["selection"],"generation":preview["generation"],"bytes":preview["bytes"],"affected":preview["affected"]})
            }
            Err(
                finding @ (Refusal::Budget { .. }
                | Refusal::Collision { .. }
                | Refusal::Hazard { .. }),
            ) => json!({"mask":mask,"finding":finding}),
            Err(other) => return Err(other.into()),
        };
        options.push(row);
    }
    let proposals: Vec<_> = menu
        .proposals
        .iter()
        .map(|p| json!({"id":p["id"],"object":p["object"]}))
        .collect();
    let report = json!({"status":"choices","base":state.generation,"set":menu.set,"limit":base["byte_limit"],"proposals":proposals,"options":options});
    ensure!(
        serde_json::to_vec(&report)?.len() + 2 <= 256 * 1024,
        "report too large; reduce the proposal set"
    );
    Ok(report)
}
