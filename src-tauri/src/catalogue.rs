use super::*;
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::{BTreeMap, HashSet};

const KINDS: [&str; 3] = ["clip", "recording", "screenshot"];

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
    let extension = extension_kind(&path)?;
    if (kind == "screenshot") != (extension == "screenshot") {
        return None;
    }
    let metadata = fs::symlink_metadata(&path).ok()?;
    if !metadata.file_type().is_file() {
        return None;
    }
    let name = path.file_name()?.to_string_lossy().into_owned();
    Some(FileEntry {
        path,
        name,
        size: metadata.len(),
        modified: modified_ms(&metadata),
        kind,
    })
}

impl Catalogue {
    pub(crate) fn invalidate(&self) {
        self.dirty.lock().unwrap().rescan = true;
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
                        || changes.paths.len() > 256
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
        for (folder, kind) in self.folders.iter().zip(KINDS) {
            self.entries.extend(
                files_in(folder)
                    .into_iter()
                    .filter_map(|entry| file_info(entry.path(), kind))
                    .map(|entry| (entry.path.clone(), entry)),
            );
        }
        self.scanned = Some(Instant::now());
    }
}
