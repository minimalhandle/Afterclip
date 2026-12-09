use super::*;
use std::collections::{BTreeMap, HashSet};
use std::fs::{File, OpenOptions};

#[derive(Clone, Deserialize, Serialize)]
struct Entry {
    root: PathBuf,
    relative: PathBuf,
    size: u64,
    modified: f64,
}

type Entries = BTreeMap<PathBuf, Entry>;

pub(crate) struct Archive {
    file: PathBuf,
    entries: Mutex<Entries>,
    online: Mutex<HashSet<PathBuf>>,
    operation: Mutex<()>,
}

impl Archive {
    pub fn load(file: PathBuf) -> Self {
        let entries =
            json_file::read(&file, |bytes| serde_json::from_slice(bytes).ok()).unwrap_or_default();
        Self {
            file,
            entries: Mutex::new(entries),
            online: Mutex::new(HashSet::new()),
            operation: Mutex::new(()),
        }
    }

    pub fn contains(&self, path: &Path) -> bool {
        self.entries.lock().unwrap().contains_key(path)
    }

    pub fn relative(&self, path: &Path) -> Option<PathBuf> {
        self.entries
            .lock()
            .unwrap()
            .get(path)
            .map(|entry| entry.relative.clone())
    }

    pub fn entries(&self) -> Vec<(catalogue::FileEntry, bool)> {
        let entries = self.entries.lock().unwrap();
        let online = self.online.lock().unwrap();
        entries
            .iter()
            .filter_map(|(path, entry)| {
                let kind = match entry.relative.components().next()?.as_os_str().to_str()? {
                    "Clips" => "clip",
                    "Recordings" => "recording",
                    "Screenshots" => "screenshot",
                    _ => return None,
                };
                let name = path.file_name()?.to_string_lossy().into_owned();
                Some((
                    catalogue::FileEntry {
                        path: path.clone(),
                        name,
                        size: entry.size,
                        modified: entry.modified,
                        kind,
                    },
                    online.contains(&entry.root),
                ))
            })
            .collect()
    }

    pub fn allow_files(&self, core: &Core) {
        let scope = core.app.asset_protocol_scope();
        for path in self.entries.lock().unwrap().keys() {
            let _ = scope.allow_file(path);
        }
    }

    fn update(&self, change: impl FnOnce(&mut Entries)) -> Result<(), String> {
        let mut entries = self.entries.lock().unwrap();
        let mut updated = entries.clone();
        change(&mut updated);
        json_file::write(&self.file, &updated, |bytes| {
            serde_json::from_slice::<Entries>(bytes).is_ok()
        })
        .map_err(|error| error.to_string())?;
        *entries = updated;
        Ok(())
    }

    fn probe(&self) -> bool {
        let roots: HashSet<_> = self
            .entries
            .lock()
            .unwrap()
            .values()
            .map(|entry| entry.root.clone())
            .collect();
        let online = roots.into_iter().filter(|root| root.is_dir()).collect();
        let mut current = self.online.lock().unwrap();
        let changed = *current != online;
        *current = online;
        changed
    }
}

fn media_root(core: &Core) -> PathBuf {
    core.engine.clips_dir().parent().unwrap().to_path_buf()
}

pub(crate) fn destination(core: &Core, folder: &Path) -> Result<PathBuf, String> {
    let folder = fs::canonicalize(folder)
        .map_err(|error| format!("The archive destination is unavailable: {error}"))?;
    let root = fs::canonicalize(media_root(core))
        .map_err(|error| format!("The save folder is unavailable: {error}"))?;
    let home = fs::canonicalize(home_dir()).unwrap_or_else(|_| home_dir());
    let target = folder.join("Afterclip Archive");
    if target.starts_with(&root) || root.starts_with(&target) || target.starts_with(&home) {
        return Err(
            "Choose a folder outside Afterclip’s save and application data folders.".into(),
        );
    }
    Ok(strip_verbatim(target))
}

struct Temporary(PathBuf);
impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub(crate) fn copy_to(source: &Path, target: &Path) -> Result<fs::Metadata, String> {
    let mut input = File::open(source).map_err(|error| error.to_string())?;
    let original = input.metadata().map_err(|error| error.to_string())?;
    let parent = target.parent().ok_or("Invalid archive path.")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let part = Temporary(engine::unique_path(
        &parent.join(format!(".afterclip-transfer-{}.tmp", std::process::id())),
    ));
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&part.0)
        .map_err(|error| error.to_string())?;
    let copied = std::io::copy(&mut input, &mut output).map_err(|error| error.to_string())?;
    let updated = input.metadata().map_err(|error| error.to_string())?;
    if copied != original.len()
        || updated.len() != original.len()
        || updated.modified().ok() != original.modified().ok()
    {
        return Err(
            "A file changed during the transfer. It will stay in its original folder.".into(),
        );
    }
    if let Ok(modified) = original.modified() {
        output
            .set_modified(modified)
            .map_err(|error| error.to_string())?;
    }
    output.sync_all().map_err(|error| error.to_string())?;
    drop(output);
    win32::move_without_replace(&part.0, target).map_err(|error| error.to_string())?;
    Ok(original)
}

fn relocate(
    core: &Core,
    source: &Path,
    target: &Path,
    record: Option<Entry>,
) -> Result<(), String> {
    // Closing Afterclip during transfer leaves at least one complete copy. The original is removed last.
    let copied = copy_to(source, target)?;
    let (source_marks, target_marks) =
        (studio::bookmark_file(source), studio::bookmark_file(target));
    let has_bookmarks = source_marks.is_file();
    if has_bookmarks {
        if let Err(error) = copy_to(&source_marks, &target_marks) {
            let _ = fs::remove_file(target);
            return Err(error);
        }
    }
    let prior = core.archive.entries.lock().unwrap().get(source).cloned();
    let changed = core.archive.update(|entries| {
        if let Some(entry) = record {
            entries.insert(target.to_path_buf(), entry);
        } else {
            entries.remove(source);
        }
    });
    let indexed = changed.is_ok();
    let mut drafts_moved = false;
    let result = changed.and_then(|_| drafts::rename_media(source, target)).and_then(|()| {
        drafts_moved = true;
        let current = fs::metadata(source).map_err(|error| error.to_string())?;
        if current.len() != copied.len() || current.modified().ok() != copied.modified().ok() {
            return Err("The original changed during the transfer. It will stay in its original folder.".into());
        }
        fs::remove_file(source).map_err(|error| error.to_string())
    });
    if let Err(error) = result {
        let drafts_restored = !drafts_moved || drafts::rename_media(target, source).is_ok();
        let index_restored = !indexed
            || core
                .archive
                .update(|entries| {
                    entries.remove(target);
                    if let Some(entry) = prior {
                        entries.insert(source.to_path_buf(), entry);
                    }
                })
                .is_ok();
        if drafts_restored && index_restored {
            let _ = fs::remove_file(target);
            if has_bookmarks {
                let _ = fs::remove_file(target_marks);
            }
        }
        return Err(error);
    }
    if has_bookmarks {
        let _ = fs::remove_file(source_marks);
    }
    if let Err(error) = screenshot_ocr::rename_media(source, target) {
        core.log_ui(&error);
    }
    core.catalogue.lock().unwrap().invalidate();
    let _ = core.app.asset_protocol_scope().allow_file(target);
    Ok(())
}

fn announce(core: &Core, changed: bool) {
    if changed {
        let _ = core.app.emit("studio-import", 0);
    }
}

pub(crate) fn run(core: &Shared) -> Result<usize, String> {
    let _operation = core
        .archive
        .operation
        .try_lock()
        .map_err(|_| "An archive transfer is already running.")?;
    announce(core, core.archive.probe());
    let Some((folder, days)) = core.studio.archive_config() else {
        return Ok(0);
    };
    if on_game_or_recording(core) {
        return Ok(0);
    }
    let root = destination(core, &folder)?;
    let current = media_root(core);
    let cutoff = now_ms() - days as f64 * 86_400_000.0;
    let mut moved = 0;
    let mut failure = None;
    for item in list_media_with(core, false)
        .into_iter()
        .rev()
        .filter(|item| item.mtime <= cutoff && !core.studio.keep_local(Path::new(&item.file)))
    {
        if on_game_or_recording(core) {
            break;
        }
        let source = Path::new(&item.file);
        let Ok(relative) = source.strip_prefix(&current) else {
            continue;
        };
        let target = root.join(relative);
        let Some(_slot) = heavy_work::try_background() else { break };
        let _storage = core.storage_lock.lock().unwrap();
        let Ok(metadata) = fs::metadata(source) else {
            continue;
        };
        let modified = modified_ms(&metadata);
        if modified > cutoff {
            continue;
        }
        let result = relocate(
            core,
            source,
            &target,
            Some(Entry {
                root: root.clone(),
                relative: relative.to_path_buf(),
                size: metadata.len(),
                modified,
            }),
        );
        match result {
            Ok(()) => moved += 1,
            Err(error) => failure = Some(format!("Could not archive {}: {error}", item.name)),
        }
    }
    announce(core, core.archive.probe() || moved > 0);
    if let Some(error) = failure {
        return Err(error);
    }
    Ok(moved)
}

#[tauri::command(async)]
pub fn run_media_archive(core: tauri::State<Shared>) -> Result<usize, String> {
    run(&core)
}

#[tauri::command(async)]
pub fn bring_media_back(core: tauri::State<Shared>, payload: String) -> Result<String, String> {
    let _slot = heavy_work::enter();
    let _operation = core
        .archive
        .operation
        .try_lock()
        .map_err(|_| "An archive transfer is already running.")?;
    let _storage = core.storage_lock.lock().unwrap();
    let source = Path::new(&payload);
    let relative = core
        .archive
        .relative(source)
        .ok_or("Choose an archived item.")?;
    let target = media_root(&core).join(relative);
    if target.exists() {
        return Err("A local file already has that name.".into());
    }
    core.studio.defer_archive(target.clone())?;
    relocate(&core, source, &target, None)?;
    announce(&core, true);
    Ok(target.to_string_lossy().into_owned())
}

#[derive(Deserialize)]
pub struct ArchiveSettings {
    folder: Option<PathBuf>,
    days: u32,
}

#[tauri::command(async)]
pub fn choose_archive_folder(core: tauri::State<Shared>) -> Option<PathBuf> {
    core.app
        .dialog()
        .file()
        .blocking_pick_folder()?
        .into_path()
        .ok()
}

#[tauri::command(async)]
pub fn configure_media_archive(
    core: tauri::State<Shared>,
    payload: ArchiveSettings,
) -> Result<(), String> {
    if let Some(folder) = &payload.folder {
        if !(1..=3650).contains(&payload.days) {
            return Err("Choose an archive age from 1 to 3650 days.".into());
        }
        destination(&core, folder)?;
    }
    core.studio.set_archive(payload.folder, payload.days)
}
