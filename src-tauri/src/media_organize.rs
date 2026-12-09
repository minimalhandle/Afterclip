use super::*;
use std::collections::HashSet;

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FolderMove {
    from: PathBuf,
    to: PathBuf,
    blocked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

fn base_for(core: &Core, file: &Path) -> Option<PathBuf> {
    let folder = file.parent()?;
    [core.engine.clips_dir(), core.engine.recordings_dir(), core.engine.screenshots_dir()]
        .into_iter().find(|base| folder == base || folder.parent() == Some(base.as_path()))
}

fn plan(core: &Core) -> Vec<FolderMove> {
    let library = core.library.lock().unwrap().clone();
    let interrupted: HashSet<_> = core.engine.recording_journal.files(None).into_iter().collect();
    let mut items = media::list_media_with(core, false);
    items.sort_by(|a, b| a.file.cmp(&b.file));
    let mut targets = HashSet::new();
    items.into_iter().filter_map(|item| {
        let from = PathBuf::from(&item.file);
        let base = base_for(core, &from)?;
        let source = media::original_source(&from, &item.name, library.games.get(&item.name).map(String::as_str))?;
        if matches!(source, "Desktop" | "Merged clip" | "Edit clip") { return None; }
        let folder = clean_file_stem(item.game.as_deref()?).ok()?;
        let to = base.join(folder).join(&item.name);
        if media::same_path(&from, &to) { return None; }
        let reason = if interrupted.contains(&from) { Some("interrupted recording") }
            else if to.exists() || studio::bookmark_file(&to).exists() || !targets.insert(to.to_string_lossy().to_lowercase()) {
                Some("name already in use")
            } else { None };
        Some(FolderMove { from, to, blocked: reason.is_some(), reason: reason.map(str::to_owned) })
    }).collect()
}

#[tauri::command(async)]
pub fn preview_folder_moves(core: tauri::State<Shared>) -> Vec<FolderMove> {
    let _settings = core.restart_lock.lock().unwrap();
    let _storage = core.storage_lock.lock().unwrap();
    plan(&core)
}

fn checked_folder(base: &Path, folder: &Path, create: bool) -> Result<(), String> {
    let root = fs::canonicalize(base).map_err(|error| error.to_string())?;
    if folder == base { return Ok(()); }
    if folder.parent() != Some(base) { return Err("The folder is outside the media library.".into()); }
    if create && !folder.exists() { fs::create_dir(folder).map_err(|error| error.to_string())?; }
    let actual = fs::canonicalize(folder).map_err(|error| error.to_string())?;
    if !actual.is_dir() || !media::same_path(&actual, &root.join(folder.file_name().unwrap_or_default())) {
        return Err("The folder points to a different location.".into());
    }
    Ok(())
}

fn move_local(core: &Core, item: &FolderMove) -> Result<(), String> {
    let base = base_for(core, &item.from).ok_or("The clip is outside the media library.")?;
    let (from, to) = (&item.from, &item.to);
    let parent = from.parent().ok_or("Could not find the original folder.")?;
    checked_folder(&base, parent, false)?;
    checked_folder(&base, to.parent().ok_or("Could not find the destination folder.")?, true)?;
    if !fs::symlink_metadata(from).is_ok_and(|meta| meta.file_type().is_file()) {
        return Err("The original isn't a regular media file.".into());
    }
    let _thumbnail = core.thumbnails.exclusive();
    let _strip = core.strips.exclusive();
    let source_marks = studio::bookmark_file(from);
    let target_marks = studio::bookmark_file(to);
    let has_bookmarks = fs::symlink_metadata(&source_marks).is_ok_and(|meta| meta.file_type().is_file());
    win32::move_without_replace(from, to).map_err(|error| error.to_string())?;
    let mut marks_moved = false;
    let mut drafts_moved = false;
    let mut queue_moved = false;
    let references = (|| -> Result<(), String> {
        if has_bookmarks {
            win32::move_without_replace(&source_marks, &target_marks).map_err(|error| error.to_string())?;
            marks_moved = true;
        }
        drafts::rename_media(from, to)?;
        drafts_moved = true;
        core.studio.rename_batch_file(from, to)?;
        queue_moved = true;
        core.studio.rename_kept_local(from, to)?;
        Ok(())
    })();
    if let Err(error) = references {
        let mut rolled_back = win32::move_without_replace(to, from).is_ok();
        if rolled_back {
            if marks_moved { rolled_back &= win32::move_without_replace(&target_marks, &source_marks).is_ok(); }
            if drafts_moved { rolled_back &= drafts::rename_media(to, from).is_ok(); }
            if queue_moved { rolled_back &= core.studio.rename_batch_file(to, from).is_ok(); }
        }
        return Err(if rolled_back { error } else { format!("{error}. Check both folders before retrying.") });
    }
    if let Err(error) = screenshot_ocr::rename_media(from, to) { core.log_ui(&error); }
    if parent != base { let _ = fs::remove_dir(parent); }
    Ok(())
}

#[tauri::command(async)]
pub fn apply_folder_moves(core: tauri::State<Shared>, payload: Vec<FolderMove>) -> Result<Value, String> {
    let _work = heavy_work::enter();
    let _settings = core.restart_lock.lock().unwrap();
    let _storage = core.storage_lock.lock().unwrap();
    let moves = plan(&core);
    if moves != payload { return Err("The library changed. Refresh the preview before moving files.".into()); }
    let mut moved = 0;
    let mut skipped = 0;
    let mut errors = Vec::new();
    for item in moves {
        if item.blocked { skipped += 1; continue; }
        match move_local(&core, &item) {
            Ok(()) => moved += 1,
            Err(error) => errors.push(format!("{}: {error}", item.from.display())),
        }
    }
    core.catalogue.lock().unwrap().invalidate();
    let _ = core.app.emit("library-moved", ());
    Ok(json!({ "moved": moved, "skipped": skipped, "errors": errors }))
}
