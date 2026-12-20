//! Only typed page descriptions cross this boundary. Validate the complete
//! transaction before replacing the compact, device-independent table.
use super::{
    Frame, Resident, color,
    field_v1::{Change, Page, Proposal, Tile},
};
use anyhow::{Result, ensure};
use sha2::{Digest, Sha256};
use std::sync::Arc;

#[cfg(test)]
mod tests;

pub(crate) const SLOTS: u32 = 64;
#[derive(Clone)]
pub(crate) struct FieldFrame {
    pub epoch: u64,
    pub pages: Arc<[Page]>,
    pub full: bool,
    pub wit_bytes: usize,
}

fn validate(slot: u32, tile: Option<&Tile>, previous: &mut Option<u32>) -> Result<()> {
    ensure!(
        slot < SLOTS && *previous < Some(slot),
        "E_FIELD_SLOT: out-of-order, duplicate or out-of-range slot"
    );
    *previous = Some(slot);
    if let Some(t) = tile {
        ensure!(
            matches!(t.cells, 8 | 16 | 32)
                && (0.125..=1024.).contains(&t.extent)
                && t.origin.0.abs() <= 16384.
                && t.origin.1.abs() <= 16384.
                && t.base_height.abs() <= 16384.
                && t.amplitude.abs() <= 1024.
                && (0.0..=1.).contains(&t.moisture)
                && color(t.rgb),
            "E_FIELD_TILE: invalid field descriptor"
        );
    }
    Ok(())
}

// Canonical packed inputs, not a hash of device-dependent floating-point output.
fn digest(pages: &[Page]) -> String {
    let mut h = Sha256::new();
    h.update(b"loopkit:field-v1\0");
    for p in pages {
        h.update(p.slot.to_le_bytes());
        let t = &p.data;
        h.update(t.cells.to_le_bytes());
        for f in [
            t.origin.0,
            t.origin.1,
            t.extent,
            t.base_height,
            t.amplitude,
            t.moisture,
            t.rgb.0,
            t.rgb.1,
            t.rgb.2,
        ] {
            h.update(f.to_le_bytes());
        }
    }
    format!("{:x}", h.finalize())
}

impl Resident {
    pub(in crate::game_host) fn accept_field(
        &mut self,
        proposal: Proposal,
        tick: u64,
        requested: Option<u64>,
    ) -> Result<Frame> {
        let Proposal {
            epoch,
            base,
            view,
            update,
        } = proposal;
        ensure!(
            self.stream.epoch == epoch
                && requested == base
                && (base.is_none() || base == self.revision),
            "E_FIELD_BASE: stale epoch or revision"
        );
        self.validate_view(&view, tick)?;
        ensure!(
            view.mesh.is_none(),
            "E_FIELD_MESH: a page frame cannot also supply a CPU mesh"
        );
        let full = matches!(update, Change::Replace(_));
        ensure!(
            full || base.is_some(),
            "E_FIELD_BASE: initial table required"
        );
        let mut previous = None;
        let (pages, bytes, hash) = match update {
            Change::Replace(rows) => {
                ensure!(
                    rows.len() <= SLOTS as usize,
                    "E_FIELD_QUOTA: too many pages"
                );
                for row in &rows {
                    validate(row.slot, Some(&row.data), &mut previous)?;
                }
                let hash = digest(&rows);
                ensure!(
                    Some(view.revision) != self.revision || hash == self.mesh_hash,
                    "E_FIELD_REVISION: changed table at same revision"
                );
                let bytes = 44 * rows.len();
                (Arc::from(rows), bytes, hash)
            }
            Change::Patch(rows) => {
                ensure!(
                    Some(view.revision) > self.revision,
                    "E_FIELD_REVISION: patch must advance"
                );
                ensure!(
                    (1..=SLOTS as usize).contains(&rows.len()),
                    "E_FIELD_QUOTA: invalid patch length"
                );
                let mut next = self.pages.to_vec();
                let mut bytes = 0;
                for row in rows {
                    validate(row.slot, row.value.as_ref(), &mut previous)?;
                    let found = next.binary_search_by_key(&row.slot, |p| p.slot);
                    bytes += 4;
                    if let Some(data) = row.value {
                        bytes += 40;
                        let page = Page {
                            slot: row.slot,
                            data,
                        };
                        match found {
                            Ok(i) => next[i] = page,
                            Err(i) => next.insert(i, page),
                        }
                    } else {
                        let i = found.map_err(|_| {
                            anyhow::anyhow!("E_FIELD_SLOT: cannot retire an absent slot")
                        })?;
                        next.remove(i);
                    }
                }
                let hash = digest(&next);
                (Arc::from(next), bytes, hash)
            }
            Change::Reuse => {
                ensure!(
                    Some(view.revision) == self.revision,
                    "E_FIELD_REVISION: reuse mismatch"
                );
                (self.pages.clone(), 0, self.mesh_hash.clone())
            }
        };
        self.pages = pages.clone();
        self.mesh_hash = hash;
        self.mesh_bytes = 0;
        self.publish(&view);
        self.receipt["contract"] = "field-v1".into();
        self.receipt["pages"] = pages.len().into();
        self.receipt["activeVertices"] = pages
            .iter()
            .map(|p| (p.data.cells + 1).pow(2) + 8 * (p.data.cells + 1))
            .sum::<u32>()
            .into();
        Ok(Frame {
            view,
            basis: None,
            stream: None,
            field: Some(FieldFrame {
                epoch,
                pages,
                full,
                wit_bytes: bytes,
            }),
        })
    }
}
