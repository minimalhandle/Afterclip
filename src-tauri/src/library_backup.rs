use super::*;
use std::collections::{BTreeMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::Read;
use std::os::windows::fs::MetadataExt;
use zip::write::SimpleFileOptions;

const MANIFEST: &str = "afterclip-library.json";
static TRANSFER: Mutex<()> = Mutex::new(());

#[derive(Deserialize, Serialize)]
struct Backup {
    version: u8,
    files: Vec<BackupFile>,
    library: LibraryData,
    drafts: Value,
}

#[derive(Deserialize, Serialize)]
struct BackupFile {
    original: PathBuf,
    relative: PathBuf,
    bookmarks: bool,
    #[serde(default)]
    modified_ms: Option<f64>,
}

fn media_root(core: &Core) -> PathBuf {
    core.engine.clips_dir().parent().unwrap().to_path_buf()
}

fn emit_restored(core: &Core, count: usize) {
    core.allow_media_folders();
    let _ = core.app.emit("studio-import", count);
}

#[tauri::command(async)]
pub fn backup_library(
    core: tauri::State<Shared>,
    payload: Option<PathBuf>,
) -> Result<Option<usize>, String> {
    let _transfer = TRANSFER
        .try_lock()
        .map_err(|_| "A library transfer is already running.")?;
    let Some(target) = payload.filter(|_| api::is_test_instance()).or_else(|| {
        ask_save_path(
            &core,
            "Afterclip library.zip".into(),
            "Afterclip library backup",
            "zip",
        )
    }) else {
        return Ok(None);
    };
    let _slot = heavy_work::enter();
    let _storage = core.storage_lock.lock().unwrap();
    let root = media_root(&core);
    let media = list_media(&core);
    let files = media
        .iter()
        .map(|item| {
            let original = PathBuf::from(&item.file);
            let relative = if item.archived {
                if !item.available {
                    return Err(
                        "Connect the archive drive before backing up the whole library.".into(),
                    );
                }
                core.archive
                    .relative(&original)
                    .ok_or("The media archive changed. Try again.")?
            } else {
                original
                    .strip_prefix(&root)
                    .map_err(|_| "The save folder changed. Try again.")?
                    .to_path_buf()
            };
            let bookmarks = studio::bookmark_file(&original).is_file();
            Ok(BackupFile {
                original,
                relative,
                bookmarks,
                modified_ms: Some(item.mtime),
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    let snapshot = Backup {
        version: 1,
        files,
        library: core.library.lock().unwrap().clone(),
        drafts: drafts::backup(),
    };
    let file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&target)
        .map_err(|error| format!("Choose a new backup file: {error}"))?;
    let result = (|| -> Result<usize, Box<dyn std::error::Error>> {
        let mut archive = zip::ZipWriter::new(file);
        let options = SimpleFileOptions::default().large_file(true);
        archive.start_file(MANIFEST, options)?;
        serde_json::to_writer(&mut archive, &snapshot)?;
        for (index, item) in snapshot.files.iter().enumerate() {
            archive.start_file(format!("media/{index}"), options)?;
            std::io::copy(&mut File::open(&item.original)?, &mut archive)?;
            if item.bookmarks {
                archive.start_file(format!("bookmarks/{index}"), options)?;
                std::io::copy(
                    &mut File::open(studio::bookmark_file(&item.original))?,
                    &mut archive,
                )?;
            }
        }
        archive.finish()?.sync_all()?;
        Ok(snapshot.files.len())
    })();
    if result.is_err() {
        let _ = fs::remove_file(target);
    }
    result
        .map(Some)
        .map_err(|error| format!("Could not back up the library: {error}"))
}

fn media_path(path: &Path) -> bool {
    let parts: Option<Vec<_>> = path
        .components()
        .map(|part| match part {
            Component::Normal(name) => name.to_str().filter(|name| {
                !name.starts_with('.')
                    && !name.ends_with(['.', ' '])
                    && !name.contains(['<', '>', ':', '"', '/', '\\', '|', '?', '*'])
                    && !name.chars().any(char::is_control)
            }),
            _ => None,
        })
        .collect();
    let Some(parts) = parts else { return false };
    if !(2..=3).contains(&parts.len()) {
        return false;
    }
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    match parts[0] {
        "Clips" | "Recordings" => matches!(extension.as_str(), "mp4" | "mkv" | "mov"),
        "Screenshots" => extension == "png",
        _ => false,
    }
}

fn verify_subfolders(root: &Path, file: &Path) -> Result<(), String> {
    let parents = file
        .parent()
        .and_then(|parent| parent.strip_prefix(root).ok())
        .ok_or("Invalid backup destination.")?;
    let mut path = root.to_path_buf();
    for folder in parents.components() {
        path.push(folder);
        match fs::symlink_metadata(&path) {
            Ok(meta) if !meta.is_dir() || meta.file_attributes() & 0x400 != 0 => {
                return Err(format!("{} is a link or is not a folder.", path.display()));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

struct Staging(PathBuf);
impl Drop for Staging {
    fn drop(&mut self) {
        if let Ok(entries) = fs::read_dir(&self.0) {
            for entry in entries.flatten() {
                let _ = fs::remove_file(entry.path());
            }
        }
        let _ = fs::remove_dir(&self.0);
    }
}

#[tauri::command(async)]
pub fn restore_library(
    core: tauri::State<Shared>,
    payload: Option<PathBuf>,
) -> Result<Option<usize>, String> {
    let _transfer = TRANSFER
        .try_lock()
        .map_err(|_| "A library transfer is already running.")?;
    let Some(source) = payload.filter(|_| api::is_test_instance()).or_else(|| {
        core.app
            .dialog()
            .file()
            .add_filter("Afterclip library backup", &["zip"])
            .blocking_pick_file()?
            .into_path()
            .ok()
    }) else {
        return Ok(None);
    };
    let _slot = heavy_work::enter();
    let _storage = core.storage_lock.lock().unwrap();
    let restored = restore_archive(&core, &source)
        .map_err(|error| format!("Could not restore the library: {error}"))?;
    emit_restored(&core, restored);
    Ok(Some(restored))
}

fn restore_archive(core: &Core, source: &Path) -> Result<usize, Box<dyn std::error::Error>> {
    let mut archive = zip::ZipArchive::new(File::open(source)?)?;
    let mut manifest = String::new();
    archive
        .by_name(MANIFEST)?
        .take(32 * 1024 * 1024)
        .read_to_string(&mut manifest)?;
    let backup: Backup = serde_json::from_str(&manifest)?;
    if backup.version != 1 {
        return Err("This backup version is unsupported.".into());
    }
    let root = media_root(core);
    let path = core.engine.scratch_file("library-restore")?;
    fs::create_dir(&path)?;
    let stage = Staging(path);
    let mut files = BTreeMap::new();
    let mut targets = HashSet::new();
    let mut staged = Vec::new();
    for (index, item) in backup.files.iter().enumerate() {
        if !media_path(&item.relative) {
            return Err("A backup file path is invalid.".into());
        }
        let target = root.join(&item.relative);
        verify_subfolders(&root, &target)?;
        if files
            .insert(item.original.clone(), target.clone())
            .is_some()
        {
            return Err("The backup contains duplicate file entries.".into());
        }
        for (entry, destination, modified) in
            std::iter::once((format!("media/{index}"), target.clone(), item.modified_ms)).chain(
                item.bookmarks.then(|| {
                    (
                        format!("bookmarks/{index}"),
                        studio::bookmark_file(&target),
                        None,
                    )
                }),
            )
        {
            if destination.exists() || !targets.insert(destination.to_string_lossy().to_lowercase())
            {
                return Err(format!(
                    "A file named {} already exists in this library.",
                    destination.display()
                )
                .into());
            }
            let temporary = stage.0.join(staged.len().to_string());
            let mut output = File::create(&temporary)?;
            std::io::copy(&mut archive.by_name(&entry)?, &mut output)?;
            if let Some(time) = modified
                .and_then(|ms| Duration::try_from_secs_f64(ms / 1000.0).ok())
                .and_then(|duration| std::time::UNIX_EPOCH.checked_add(duration))
            {
                output.set_modified(time)?;
            }
            staged.push((temporary, destination));
        }
    }
    let mut published = Vec::new();
    let result = (|| -> Result<(), Box<dyn std::error::Error>> {
        for (temporary, destination) in staged {
            verify_subfolders(&root, &destination)?;
            fs::create_dir_all(destination.parent().ok_or("Invalid destination")?)?;
            win32::move_without_replace(&temporary, &destination).map_err(|error| {
                if error.kind() == std::io::ErrorKind::AlreadyExists {
                    std::io::Error::new(
                        error.kind(),
                        format!("{} already exists.", destination.display()),
                    )
                } else {
                    error
                }
            })?;
            published.push(destination);
        }
        let mut library = core.library.lock().unwrap();
        let mut merged = library.clone();
        merged.favourites.extend(backup.library.favourites);
        merged.tags.extend(backup.library.tags);
        merged.games.extend(backup.library.games);
        merged.cameras.extend(backup.library.cameras);
        merged.kept_overlaps.extend(backup.library.kept_overlaps);
        merged.merge_programs(backup.library.programs);
        merged.save(&core.library_file)?;
        if let Err(error) = drafts::merge_backup(backup.drafts, &files) {
            let _ = library.save(&core.library_file);
            return Err(error.into());
        }
        *library = merged;
        Ok(())
    })();
    if result.is_err() {
        for path in published {
            let _ = fs::remove_file(path);
        }
    }
    result.map(|_| files.len())
}
