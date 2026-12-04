use super::*;

fn completed_recording(core: &Core, file: &str) -> Result<PathBuf, String> {
    let path = own_media(core, file)?;
    if !path.starts_with(core.engine.recordings_dir()) {
        return Err("Choose a saved recording.".into());
    }
    if core
        .engine
        .recording_file()
        .is_some_and(|active| same_path(&active, &path))
    {
        return Err("Stop the recording before exporting highlights.".into());
    }
    Ok(path)
}

fn markers(core: &Core, path: &Path) -> Result<Vec<studio::Bookmark>, String> {
    let mut chapters = core.engine.chapters(path)?;
    // The recording muxer adds a Start chapter and a trailing Dummy chapter around the markers.
    if chapters
        .first()
        .is_some_and(|chapter| chapter.time == 0.0 && chapter.title == "Start")
    {
        if chapters
            .last()
            .is_some_and(|chapter| chapter.title == "Dummy")
        {
            chapters.pop();
        }
        chapters.remove(0);
    }
    Ok(chapters)
}

#[tauri::command(async)]
pub fn recording_markers(
    core: tauri::State<Shared>,
    payload: String,
) -> Result<Vec<studio::Bookmark>, String> {
    let path = completed_recording(&core, &payload)?;
    markers(&core, &path)
}

#[derive(Deserialize)]
pub struct HighlightExport {
    file: String,
    markers: Vec<usize>,
    before: f64,
    after: f64,
    precise: bool,
    recipe: Option<String>,
}

#[derive(Serialize)]
pub struct HighlightResult {
    marker: usize,
    file: Option<PathBuf>,
    error: Option<String>,
}

fn highlight_range(time: f64, before: f64, after: f64, duration: f64) -> (f64, f64) {
    let start = (time - before).clamp(0.0, (duration - 0.5).max(0.0));
    let end = (time + after).max(start + 0.5).min(duration);
    (start, end)
}

fn save_highlight(
    core: &Core,
    path: &Path,
    marker: &studio::Bookmark,
    index: usize,
    range: (f64, f64),
    precise: bool,
) -> Result<PathBuf, String> {
    let stem = path.file_stem().unwrap_or_default().to_string_lossy();
    let title = clean_file_stem(&marker.title).unwrap_or_else(|_| format!("Marker {}", index + 1));
    let prefix: String = stem.chars().take(44).collect();
    let folder = core.engine.clips_dir();
    let recording_folder = core.engine.recordings_dir();
    let folder = path
        .parent()
        .and_then(|parent| parent.strip_prefix(recording_folder).ok())
        .map_or_else(|| folder.clone(), |relative| folder.join(relative));
    fs::create_dir_all(&folder)
        .map_err(|error| format!("Could not open the clips folder: {error}"))?;
    let output = engine::unique_path(&folder.join(format!("{prefix} - {title}.mp4")));
    let made = trim_share(core, path, range.0, range.1, Some(output), precise)?;
    core.remember_camera(&made, core.camera_of(path));
    Ok(made)
}

#[tauri::command(async)]
pub fn export_highlights(
    core: tauri::State<Shared>,
    payload: HighlightExport,
) -> Result<Vec<HighlightResult>, String> {
    if payload.markers.is_empty() || payload.markers.len() > 100 {
        return Err("Select between 1 and 100 markers.".into());
    }
    if !(0.0..=120.0).contains(&payload.before)
        || !(0.0..=120.0).contains(&payload.after)
        || payload.before + payload.after < 0.5
    {
        return Err(
            "Choose up to 120 seconds on each side and at least half a second total.".into(),
        );
    }
    if let Some(name) = &payload.recipe {
        if !core
            .settings
            .lock()
            .unwrap()
            .share_recipes
            .iter()
            .any(|recipe| recipe.name == *name && recipe.valid())
        {
            return Err("Choose a saved share recipe.".into());
        }
    }
    let path = completed_recording(&core, &payload.file)?;
    let marks = markers(&core, &path)?;
    let duration = core.engine.duration(&path)?;
    if !duration.is_finite()
        || duration < 0.5
        || payload
            .markers
            .iter()
            .any(|&index| marks.get(index).is_none_or(|mark| mark.time >= duration))
    {
        return Err("A selected marker is outside the recording. Load the markers again.".into());
    }
    let selected: std::collections::BTreeSet<_> = payload.markers.into_iter().collect();
    let mut results: Vec<_> = {
        let _slot = heavy_work::enter(true);
        let _storage = core.storage_lock.lock().unwrap();
        selected
            .into_iter()
            .map(|index| {
                let mark = &marks[index];
                let range = highlight_range(mark.time, payload.before, payload.after, duration);
                match save_highlight(&core, &path, mark, index, range, payload.precise) {
                    Ok(file) => HighlightResult {
                        marker: index,
                        file: Some(file),
                        error: None,
                    },
                    Err(error) => HighlightResult {
                        marker: index,
                        file: None,
                        error: Some(error),
                    },
                }
            })
            .collect()
    };
    if let Some(name) = payload.recipe {
        for result in &mut results {
            if let Some(file) = &result.file {
                result.error = run_share(
                    &core,
                    ShareArgs {
                        file: file.to_string_lossy().into_owned(),
                        action: String::new(),
                        start: None,
                        end: None,
                        tracks: Vec::new(),
                        webhook: 0,
                        even: None,
                        max_mb: None,
                        layout: None,
                        recipe: Some(name.clone()),
                        precise: false,
                    },
                )
                .err();
            }
        }
    }
    let saved = results
        .iter()
        .filter(|result| result.file.is_some())
        .count();
    if saved > 0 {
        let _ = core.app.emit("studio-import", saved);
        core.schedule_storage_rules();
    }
    Ok(results)
}
