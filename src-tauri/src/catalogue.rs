use super::*;
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::{BTreeMap, HashSet};

const KINDS: [&str; 3] = ["clip", "recording", "screenshot"];
const MAX_PENDING_CHANGES: usize = 256;

#[derive(Clone)]
pub(crate) struct FileEntry {
    pub path: PathBuf,
    pub name: String,
    pub size: u64,
    pub modified: f64,
    pub kind: &'static str,
}

#[derive(Default)]
struct Changes {
    rescan: bool,
    paths: HashSet<PathBuf>,
}

#[derive(Default)]
pub(crate) struct Catalogue {
    folders: Vec<PathBuf>,
    watchers: BTreeMap<PathBuf, RecommendedWatcher>,
    dirty: Arc<Mutex<Changes>>,
    scanned: Option<Instant>,
    entries: BTreeMap<PathBuf, FileEntry>,
}

fn extension_kind(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("screenshot"),
        "mp4" | "mkv" | "mov" => Some("video"),
        _ => None,
    }
}

fn file_info(path: PathBuf, kind: &'static str) -> Option<FileEntry> {
    let metadata = fs::symlink_metadata(&path).ok()?;
    entry_info(path, &metadata, kind)
}

fn entry_info(path: PathBuf, metadata: &fs::Metadata, kind: &'static str) -> Option<FileEntry> {
    let extension = extension_kind(&path)?;
    if (kind == "screenshot") != (extension == "screenshot") {
        return None;
    }
    if !metadata.file_type().is_file() {
        return None;
    }
    let name = path.file_name()?.to_string_lossy().into_owned();
    Some(FileEntry {
        path,
        name,
        size: metadata.len(),
        modified: modified_ms(metadata),
        kind,
    })
}

impl Catalogue {
    pub(crate) fn invalidate(&self) {
        self.dirty.lock().unwrap().rescan = true;
    }

    pub(crate) fn file_changed(&self, path: &Path) {
        let mut changes = self.dirty.lock().unwrap();
        if !changes.rescan {
            changes.paths.insert(path.to_path_buf());
            if changes.paths.len() > MAX_PENDING_CHANGES {
                changes.rescan = true;
                changes.paths.clear();
            }
        }
    }

    pub(crate) fn entries(&mut self, engine: &Engine) -> impl Iterator<Item = &FileEntry> {
        let folders = vec![
            engine.clips_dir(),
            engine.recordings_dir(),
            engine.screenshots_dir(),
        ];
        if self.folders != folders {
            self.folders = folders;
            self.watchers.clear();
            self.scanned = None;
        }
        let changes = std::mem::take(&mut *self.dirty.lock().unwrap());
        // Poll occasionally too, covering network filesystems that can't deliver notifications.
        if changes.rescan
            || self
                .scanned
                .is_none_or(|when| when.elapsed() >= Duration::from_secs(30))
        {
            self.rescan();
        } else {
            for path in changes.paths {
                self.entries.remove(&path);
                for (root, kind) in self.folders.iter().zip(KINDS) {
                    let Ok(relative) = path.strip_prefix(root) else {
                        continue;
                    };
                    let components: Vec<_> = relative.components().collect();
                    if (1..=2).contains(&components.len())
                        && !(components.len() == 2
                            && components[0].as_os_str().to_string_lossy().starts_with('.'))
                    {
                        if let Some(entry) = file_info(path.clone(), kind) {
                            self.entries.insert(path, entry);
                        }
                    }
                    break;
                }
            }
        }
        self.entries.values()
    }

    fn rescan(&mut self) {
        for folder in &self.folders {
            if self.watchers.contains_key(folder) {
                continue;
            }
            let dirty = Arc::clone(&self.dirty);
            let watched =
                notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
                    let mut changes = dirty.lock().unwrap();
                    let Ok(event) = result else {
                        changes.rescan = true;
                        return;
                    };
                    if matches!(event.kind, EventKind::Access(_)) {
                        return;
                    }
                    if event.need_rescan()
                        || event.paths.is_empty()
                        || event
                            .paths
                            .iter()
                            .any(|path| extension_kind(path).is_none())
                        || changes.paths.len() > MAX_PENDING_CHANGES
                    {
                        changes.rescan = true;
                    } else {
                        changes.paths.extend(event.paths);
                    }
                })
                .and_then(|mut watcher| {
                    watcher.watch(folder, RecursiveMode::Recursive)?;
                    Ok(watcher)
                });
            if let Ok(watcher) = watched {
                self.watchers.insert(folder.clone(), watcher);
            }
        }
        self.entries.clear();
        // Windows lists each file's size and date with its name, so a folder of thousands of clips is read in a
        // few calls rather than by opening every file.
        for (folder, kind) in self.folders.iter().zip(KINDS) {
            self.entries.extend(
                files_in(folder)
                    .into_iter()
                    .filter_map(|entry| entry_info(entry.path(), &entry.metadata().ok()?, kind))
                    .map(|entry| (entry.path.clone(), entry)),
            );
        }
        self.scanned = Some(Instant::now());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_file_updates_without_rescanning_the_library() {
        let output = std::env::temp_dir().join(format!("afterclip-catalogue-{}", std::process::id()));
        let mut settings = Settings::defaults(&output, 1280, 720);
        settings.output_dir = output.to_string_lossy().into_owned();
        let engine = Engine::new(output.clone(), output.clone(), settings, Box::new(|_| {}));
        let clips = engine.clips_dir();
        fs::create_dir_all(&clips).unwrap();
        let saved = clips.join("saved.mp4");
        let unrelated = clips.join("unrelated.mp4");
        fs::write(&saved, b"saved").unwrap();
        fs::write(&unrelated, b"unrelated").unwrap();
        // A warm catalogue without a watcher models a folder where change notifications are unavailable.
        let mut catalogue = Catalogue {
            folders: vec![clips, engine.recordings_dir(), engine.screenshots_dir()],
            scanned: Some(Instant::now()),
            ..Catalogue::default()
        };
        catalogue.file_changed(&saved);
        let files: Vec<_> = catalogue.entries(&engine).map(|entry| entry.path.clone()).collect();
        fs::remove_file(saved.clone()).unwrap();
        fs::remove_file(unrelated).unwrap();
        fs::remove_dir(engine.clips_dir()).unwrap();
        fs::remove_dir(output).unwrap();
        assert_eq!(files, [saved]);
    }
}
