use super::*;

const KEEP_FOR: Duration = Duration::from_secs(300);
const SECONDS: u64 = 30;

pub(crate) struct SwitchReplay {
    temporary: PathBuf,
    folder_name: Option<std::ffi::OsString>,
    filename: String,
    expires: Instant,
}

fn directory() -> PathBuf { home_dir().join("switch-replay") }

pub(crate) fn clear_stale() {
    for entry in fs::read_dir(directory()).into_iter().flatten().flatten() {
        if entry.file_type().is_ok_and(|kind| kind.is_file())
            && entry.file_name().to_string_lossy().starts_with("previous")
            && entry.path().extension().is_some_and(|extension| extension == "mp4") {
            let _ = fs::remove_file(entry.path());
        }
    }
}

impl Drop for SwitchReplay {
    fn drop(&mut self) { let _ = fs::remove_file(&self.temporary); }
}

impl SwitchReplay {
    pub(crate) fn capture(core: &Core) -> Result<Self, String> {
        let cache = directory();
        fs::create_dir_all(&cache).map_err(|error| error.to_string())?;
        let rate = core.engine.current_settings().bitrate_kbps.max(1) as u64 * 125;
        if win32::free_bytes(&cache).is_some_and(|free| free < STOP_RECORDING_BELOW + rate * SECONDS) {
            return Err("There isn't enough free space to keep the previous replay.".into());
        }
        let base = core.engine.clips_dir();
        let (folder, prefix) = core.engine.video_destination(base.clone(), "Clip");
        let replay = Self {
            temporary: engine::unique_path(&cache.join("previous.mp4")),
            folder_name: (folder != base).then(|| folder.file_name().unwrap_or_default().to_os_string()),
            filename: format!("{prefix}_{}_switch.mp4", engine::timestamp()),
            expires: Instant::now() + KEEP_FOR,
        };
        core.engine.checkpoint_replay(&replay.temporary, SECONDS)?;
        Ok(replay)
    }
}

fn discard_expired(replay: &mut Option<SwitchReplay>) -> bool {
    if replay.as_ref().is_some_and(|saved| saved.expires <= Instant::now()) {
        replay.take();
        return true;
    }
    false
}

pub(crate) fn available(core: &Core) -> bool {
    let mut replay = core.switch_replay.lock().unwrap();
    discard_expired(&mut replay);
    replay.is_some()
}

pub(crate) fn expire(core: &Core) {
    if discard_expired(&mut core.switch_replay.lock().unwrap()) {
        let _ = core.app.emit("switch-replay-expired", ());
    }
}

#[tauri::command(async)]
pub fn save_previous_replay(core: tauri::State<Shared>) -> Result<String, String> {
    let mut replay = core.switch_replay.lock().unwrap();
    discard_expired(&mut replay);
    let saved = replay.as_ref().ok_or("There isn't a previous replay to save.")?;
    let mut folder = core.engine.clips_dir();
    if let Some(name) = &saved.folder_name { folder.push(name); }
    let destination = engine::unique_path(&folder.join(&saved.filename));
    media_archive::copy_to(&saved.temporary, &destination)?;
    replay.take();
    drop(replay);
    core.catalogue.lock().unwrap().file_changed(&destination);
    let _ = core.app.emit("studio-import", 1);
    Ok(destination.to_string_lossy().into_owned())
}
