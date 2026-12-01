use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

static WRITING: Mutex<()> = Mutex::new(());
static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

fn backup(file: &Path) -> PathBuf {
    let mut name = file.as_os_str().to_os_string();
    name.push(".bak");
    name.into()
}

pub fn read<T>(file: &Path, parse: impl Fn(&[u8]) -> Option<T>) -> Option<T> {
    [file.to_path_buf(), backup(file)].into_iter()
        .find_map(|path| parse(&fs::read(path).ok()?))
}

pub fn exists(file: &Path) -> bool { file.is_file() || backup(file).is_file() }

pub fn write<T: Serialize>(file: &Path, value: &T, valid: impl Fn(&[u8]) -> bool) -> io::Result<()> {
    let bytes = serde_json::to_vec_pretty(value)?;
    let _write = WRITING.lock().unwrap();
    let folder = file.parent().ok_or_else(|| io::Error::other("Missing JSON folder"))?;
    fs::create_dir_all(folder)?;
    let previous = backup(file);
    if let Some(old) = fs::read(file).ok().filter(|old| valid(old)) {
        replace(&previous, &old)?;
    } else if !fs::read(&previous).is_ok_and(|old| valid(&old)) {
        replace(&previous, &bytes)?;
    }
    replace(file, &bytes)
}

fn replace(file: &Path, bytes: &[u8]) -> io::Result<()> {
    let id = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
    let temp = file.with_file_name(format!(".afterclip-json-{}-{stamp}-{id}.tmp", std::process::id()));
    let mut writer = OpenOptions::new().write(true).create_new(true).open(&temp)?;
    let written = writer.write_all(bytes).and_then(|()| writer.sync_all());
    drop(writer);
    let result = written.and_then(|()| fs::rename(&temp, file));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(bytes: &[u8]) -> Option<Vec<u8>> { serde_json::from_slice(bytes).ok() }

    #[test]
    fn a_corrupt_primary_never_replaces_a_readable_backup() {
        let root = std::env::temp_dir().join(format!("afterclip-json-test-{}", std::process::id()));
        let file = root.join("settings.json");
        let valid = |bytes: &[u8]| parse(bytes).is_some();
        write(&file, &vec![1u8], valid).unwrap();
        write(&file, &vec![2u8], valid).unwrap();
        assert_eq!(read(&file, parse), Some(vec![2]));
        fs::write(&file, "{").unwrap();
        assert_eq!(read(&file, parse), Some(vec![1]));
        write(&file, &vec![3u8], valid).unwrap();
        assert_eq!(read(&file, parse), Some(vec![3]));
        fs::remove_file(&file).unwrap();
        assert_eq!(read(&file, parse), Some(vec![1]));
        fs::remove_dir_all(root).unwrap();
    }
}
