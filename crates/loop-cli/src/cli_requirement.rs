//! Inert, opt-in compatibility guard for config-mode dev; never grants config trust.
use std::{io::Read, path::Path};

const FILE: &str = ".loop-cli-version";
const MAX_BYTES: u64 = 128;

fn parse(bytes: &[u8]) -> Result<&str, &'static str> {
    let text = std::str::from_utf8(bytes).map_err(|_| "expected UTF-8")?;
    // Permit one final LF/CRLF for editors, but no whitespace, ranges or comments.
    let version = text.strip_suffix('\n').unwrap_or(text);
    let version = if text.ends_with('\n') {
        version.strip_suffix('\r').unwrap_or(version)
    } else {
        version
    };
    let parts: Vec<_> = version.split('.').collect();
    if parts.len() != 3
        || parts.iter().any(|part| {
            part.is_empty()
                || !part.bytes().all(|b| b.is_ascii_digit())
                || (part.len() > 1 && part.starts_with('0'))
        })
    {
        return Err("expected one exact numeric X.Y.Z (no ranges, prefixes, comments or spaces)");
    }
    Ok(version)
}

fn read(root: &Path) -> Result<Option<String>, String> {
    let path = root.join(FILE);
    let metadata = match std::fs::symlink_metadata(&path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("cannot inspect {}: {error}", path.display())),
    };
    #[cfg(windows)]
    let reparse = {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    };
    #[cfg(not(windows))]
    let reparse = false;
    if !metadata.is_file() || metadata.file_type().is_symlink() || reparse {
        return Err(format!(
            "{} must be a regular non-link file",
            path.display()
        ));
    }
    let mut bytes = Vec::new();
    std::fs::File::open(&path)
        .and_then(|file| file.take(MAX_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|error| format!("cannot read {}: {error}", path.display()))?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(format!("{} exceeds {MAX_BYTES} bytes", path.display()));
    }
    parse(&bytes)
        .map(|s| Some(s.to_owned()))
        .map_err(|error| format!("{}: {error}", path.display()))
}

pub fn check_dev(root: &Path) -> Result<(), String> {
    let actual = env!("CARGO_PKG_VERSION");
    let executable = std::env::current_exe().map_err(|error| {
        format!("E_CLI_REQUIREMENT: cannot identify current executable: {error}")
    })?;
    let context = format!("actual {actual}; executable {}", executable.display());
    let required = read(root).map_err(|error| format!(
        "E_CLI_REQUIREMENT: {error}; required <invalid>; {context}. Write an exact X.Y.Z to {FILE}, or remove it to opt out. Config was not evaluated."
    ))?;
    let Some(required) = required else {
        return Ok(());
    };
    if required != actual {
        return Err(format!(
            "E_CLI_VERSION: required {required}; {context}. Invoke a CLI reporting {required} via its explicit path or correct PATH; only update {FILE} after reviewing compatibility. Config was not evaluated."
        ));
    }
    // Keep established machine stdout untouched, including later trust errors.
    eprintln!("Loop CLI requirement matched: required {required}; {context}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_numeric_grammar() {
        for valid in ["0.1.1", "0.1.1\n", "0.1.1\r\n", "12.34.56"] {
            assert!(parse(valid.as_bytes()).is_ok(), "{valid:?}");
        }
        for invalid in [
            "",
            "v0.1.1",
            "=0.1.1",
            "^0.1.1",
            "0.1",
            "0.1.1 ",
            " 0.1.1",
            "0.1.1\n\n",
            "0.1.1\r",
            "00.1.1",
            "0.1.1-beta",
            "0.1.1+hash",
            "0.1.1 # comment",
            "0.1.*",
        ] {
            assert!(parse(invalid.as_bytes()).is_err(), "{invalid:?}");
        }
        assert!(parse(&[0xff]).is_err());
    }

    #[test]
    fn explicit_root_only_optional_and_bounded() {
        let parent = tempfile::tempdir().unwrap();
        let child = parent.path().join("child");
        std::fs::create_dir(&child).unwrap();
        std::fs::write(parent.path().join(FILE), "9.9.9").unwrap();
        assert_eq!(read(&child).unwrap(), None);
        assert!(check_dev(&child).is_ok());
        let path = child.join(FILE);
        std::fs::write(&path, env!("CARGO_PKG_VERSION")).unwrap();
        assert!(check_dev(&child).is_ok());
        std::fs::write(&path, "9.9.9").unwrap();
        assert!(check_dev(&child).unwrap_err().starts_with("E_CLI_VERSION:"));
        std::fs::write(&path, "^0.1.1").unwrap();
        assert!(
            check_dev(&child)
                .unwrap_err()
                .starts_with("E_CLI_REQUIREMENT:")
        );
        std::fs::write(&path, [b'1'; 129]).unwrap();
        assert!(read(&child).unwrap_err().contains("exceeds"));
    }

    #[test]
    fn directory_is_not_absence() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join(FILE)).unwrap();
        assert!(read(root.path()).unwrap_err().contains("regular non-link"));
    }

    #[cfg(unix)]
    #[test]
    fn dangling_link_is_not_absence() {
        let root = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(root.path().join("missing"), root.path().join(FILE)).unwrap();
        assert!(read(root.path()).is_err());
    }
}
