use super::*;

const LIMIT: usize = 32;

pub(crate) struct Journal {
    path: PathBuf,
    files: Mutex<Vec<PathBuf>>,
}

impl Journal {
    pub(crate) fn load(path: PathBuf) -> Self {
        let files = json_file::read(&path, |bytes| serde_json::from_slice(bytes).ok()).unwrap_or_default();
        Self { path, files: Mutex::new(files) }
    }

    pub(crate) fn change(&self, finished: Option<&Path>, started: Option<&Path>) -> Result<(), String> {
        let mut files = self.files.lock().unwrap();
        let mut next = files.clone();
        next.retain(|path| Some(path.as_path()) != finished && Some(path.as_path()) != started);
        if let Some(path) = started { next.insert(0, path.to_path_buf()); }
        next.truncate(LIMIT);
        if next != *files {
            json_file::write(&self.path, &next, |bytes| serde_json::from_slice::<Vec<PathBuf>>(bytes).is_ok())
                .map_err(|error| format!("Couldn't update the recording recovery list: {error}"))?;
            *files = next;
        }
        Ok(())
    }

    pub(crate) fn files(&self, in_progress: Option<&Path>) -> Vec<PathBuf> {
        self.files.lock().unwrap().iter().filter(|path| Some(path.as_path()) != in_progress && path.is_file()).cloned().collect()
    }
}

#[tauri::command(async)]
pub fn interrupted_recordings(core: tauri::State<Shared>) -> Vec<PathBuf> {
    core.engine.recording_journal.files(core.engine.recording_file().as_deref())
}

#[tauri::command(async)]
pub fn recover_recording(core: tauri::State<Shared>, payload: PathBuf) -> Result<String, String> {
    let _slot = heavy_work::enter();
    let journal = &core.engine.recording_journal;
    if !journal.files(core.engine.recording_file().as_deref()).contains(&payload) {
        return Err("Choose an interrupted recording from the recovery list.".into());
    }
    let saved = render::recover_recording_file(&core, &payload)?;
    journal.change(Some(&payload), None)?;
    core.catalogue.lock().unwrap().file_changed(&saved);
    let _ = core.app.emit("studio-import", 1);
    Ok(saved.to_string_lossy().into_owned())
}

#[tauri::command(async)]
pub fn dismiss_interrupted_recording(core: tauri::State<Shared>, payload: PathBuf) -> Result<(), String> {
    let _slot = heavy_work::enter();
    let journal = &core.engine.recording_journal;
    if journal.files(core.engine.recording_file().as_deref()).contains(&payload) {
        journal.change(Some(&payload), None)?;
    }
    Ok(())
}
