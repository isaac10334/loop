//! Exclusive ownership and atomic, bounded receipts. No request bodies, bearer
//! tokens, approval strings, progress or handler results are persisted here.
use super::{Status, Summary, valid_id};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};

pub(super) const LIMIT: usize = 512;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipts {
    version: u32,
    epoch: u64,
    jobs: Vec<Summary>,
}

pub(super) struct Journal {
    owner: File,
    dir: PathBuf,
    pub epoch: u64,
}

impl Journal {
    pub fn open(dir: &Path) -> Result<(Self, Vec<Summary>)> {
        fs::create_dir_all(dir)?;
        let dir = dir.canonicalize()?;
        // Never lock the file we replace. Hold this distinct, stable inode until
        // every worker has stopped, including while advancing the epoch.
        let owner = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(dir.join("owner.lock"))?;
        owner
            .try_lock()
            .context("E_RESIDENT_BUSY: journal already owned")?;
        let mut journal = Self {
            owner,
            dir,
            epoch: 1,
        };
        let mut jobs = match File::open(journal.dir.join("receipts.json")) {
            Ok(file) => {
                ensure!(file.metadata()?.len() <= 256 << 10, "E_RESIDENT_JOURNAL");
                let mut bytes = Vec::new();
                file.take((256 << 10) + 1).read_to_end(&mut bytes)?;
                let receipts: Receipts = serde_json::from_slice(&bytes)?;
                ensure!(
                    receipts.version == 1 && receipts.epoch > 0 && receipts.jobs.len() <= LIMIT,
                    "E_RESIDENT_JOURNAL"
                );
                journal.epoch = receipts.epoch.checked_add(1).context("E_RESIDENT_EPOCH")?;
                receipts.jobs
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // Once initialized, losing only the receipt file must not reset
                // the epoch and silently permit every ID to run again.
                ensure!(journal.owner.metadata()?.len() == 0, "E_RESIDENT_JOURNAL");
                Vec::new()
            }
            Err(e) => return Err(e.into()),
        };
        let mut ids = BTreeSet::new();
        for job in &mut jobs {
            ensure!(
                valid_id(&job.id)
                    && ids.insert(job.id.clone())
                    && (1..journal.epoch).contains(&job.epoch)
                    && job.digest.len() == 64
                    && job.digest.bytes().all(|b| b.is_ascii_hexdigit()),
                "E_RESIDENT_JOURNAL"
            );
            if job.status.active() {
                job.status = Status::Unknown;
            }
        }
        journal.save(jobs.clone())?;
        if journal.owner.metadata()?.len() == 0 {
            journal.owner.set_len(1)?;
            journal.owner.sync_all()?;
        }
        Ok((journal, jobs))
    }

    pub fn save(&self, jobs: Vec<Summary>) -> Result<()> {
        let mut temp = tempfile::NamedTempFile::new_in(&self.dir)?;
        temp.write_all(&serde_json::to_vec(&Receipts {
            version: 1,
            epoch: self.epoch,
            jobs,
        })?)?;
        temp.as_file().sync_all()?;
        temp.persist(self.dir.join("receipts.json"))?;
        #[cfg(unix)]
        File::open(&self.dir)?.sync_all()?;
        Ok(())
    }
}
