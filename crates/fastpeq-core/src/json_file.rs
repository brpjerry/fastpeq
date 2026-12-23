//! The app's own JSON files (settings, UI state, preset sidecars): read and
//! replaced without ever losing one that couldn't be read.

use crate::apo::writer;
use serde::{Serialize, de::DeserializeOwned};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Read `path`. A missing file is the default value, and so is a damaged one,
/// which [`write_json`] will keep a copy of. Any other failure is an error: the
/// data is probably fine and only out of reach (locked by another program), so
/// a caller must not go on to replace it.
pub fn read_json<T: DeserializeOwned + Default>(path: &Path) -> io::Result<T> {
    match fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).unwrap_or_default()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(T::default()),
        Err(e) => Err(e),
    }
}

/// Atomically replace `path` with `value`. A damaged file (one that doesn't
/// parse as a `T`) is first renamed to `<name>.damaged-<n>`, so it can still be
/// recovered by hand; one that can't be read is an error and stays as it is.
pub fn write_json<T: Serialize + DeserializeOwned>(path: &Path, value: &T) -> io::Result<()> {
    write_json_text::<T>(path, &serde_json::to_string_pretty(value)?)
}

/// [`write_json`] for a document that is text already.
pub fn write_json_text<T: DeserializeOwned>(path: &Path, text: &str) -> io::Result<()> {
    match fs::read(path) {
        Ok(bytes) if serde_json::from_slice::<T>(&bytes).is_err() => {
            fs::rename(path, damaged_path(path))?;
        }
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    writer::write_text_atomic(path, text)
}

/// The first free `<name>.damaged-<n>` next to `path`.
fn damaged_path(path: &Path) -> PathBuf {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    (1..)
        .map(|n| path.with_file_name(format!("{name}.damaged-{n}")))
        .find(|copy| !copy.exists())
        .expect("an unused number")
}
