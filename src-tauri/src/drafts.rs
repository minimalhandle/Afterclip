use super::*;
use std::collections::BTreeMap;

static EDIT_DRAFTS: Mutex<()> = Mutex::new(());

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
struct Drafts {
    timeline: Option<ExportArgs>,
    shares: BTreeMap<PathBuf, ShareDraft>,
}

#[derive(Deserialize, Serialize)]
struct ShareDraft {
    edit: ShareState,
    second_angle: Option<PathBuf>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareState {
    start: f64,
    end: f64,
    precise: bool,
    tracks: Vec<usize>,
    channel: Option<String>,
    layout: Option<advanced::Layout>,
    blur_region: Option<[f64; 4]>,
    redact_from: String,
    redact_to: String,
    redact_audio: String,
    redact_track: String,
    cuts: Vec<render::AngleCut>,
    angle_offset: String,
    angle_audio: bool,
}

fn file() -> PathBuf { home_dir().join("edit-drafts.json") }

fn read() -> Drafts {
    json_file::read(&file(), |bytes| serde_json::from_slice(bytes).ok()).unwrap_or_default()
}

fn write(drafts: &Drafts) -> Result<(), String> {
    json_file::write(&file(), drafts, |bytes| serde_json::from_slice::<Drafts>(bytes).is_ok())
        .map_err(|error| format!("Couldn't save the draft: {error}"))
}

pub(crate) fn backup() -> Value {
    let _lock = EDIT_DRAFTS.lock().unwrap();
    serde_json::to_value(read()).unwrap_or_default()
}

pub(crate) fn merge_backup(data: Value, files: &BTreeMap<PathBuf, PathBuf>) -> Result<(), String> {
    let source: Drafts = serde_json::from_value(data).map_err(|error| error.to_string())?;
    let _lock = EDIT_DRAFTS.lock().unwrap();
    let mut drafts = read();
    if drafts.timeline.is_none() {
        drafts.timeline = source.timeline.and_then(|mut timeline| {
            timeline.segments.retain_mut(|segment| {
                let Some(file) = files.get(Path::new(&segment.file)) else { return false };
                segment.file = file.to_string_lossy().into_owned();
                true
            });
            (!timeline.segments.is_empty()).then_some(timeline)
        });
    }
    for (old, mut draft) in source.shares {
        if let Some(new) = files.get(&old) {
            draft.second_angle = draft.second_angle.and_then(|angle| files.get(&angle).cloned());
            drafts.shares.entry(new.clone()).or_insert(draft);
        }
    }
    write(&drafts)
}

#[tauri::command(async)]
pub fn save_timeline_draft(core: tauri::State<Shared>, payload: ExportArgs) -> Result<(), String> {
    if payload.segments.is_empty() { return Err("Add a clip before saving a draft.".into()); }
    for segment in &payload.segments { own_media(&core, &segment.file)?; }
    let _lock = EDIT_DRAFTS.lock().unwrap();
    let mut drafts = read();
    drafts.timeline = Some(payload);
    write(&drafts)
}

#[tauri::command(async)]
pub fn load_timeline_draft() -> Option<ExportArgs> {
    let _lock = EDIT_DRAFTS.lock().unwrap();
    read().timeline
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareEdit {
    file: String,
    edit: ShareState,
    include_angle: bool,
}

#[tauri::command(async)]
pub fn save_share_draft(window: WebviewWindow, core: tauri::State<Shared>, payload: ShareEdit) -> Result<(), String> {
    if window.label() != SHARE { return Err("Open Edit and share first.".into()); }
    let file = own_media(&core, &payload.file)?;
    let second_angle = {
        let active = core.share_file.lock().unwrap();
        if active.as_ref().is_none_or(|source| !same_path(Path::new(&source.file), &file)) {
            return Err("The share window moved to a different clip.".into());
        }
        if payload.include_angle { core.angle_file.lock().unwrap().clone() } else { None }
    };
    let _lock = EDIT_DRAFTS.lock().unwrap();
    let mut drafts = read();
    drafts.shares.insert(file, ShareDraft { edit: payload.edit, second_angle });
    write(&drafts)
}

#[tauri::command(async)]
pub fn load_share_draft(window: WebviewWindow, core: tauri::State<Shared>, payload: String) -> Result<Option<Value>, String> {
    if window.label() != SHARE { return Err("Open Edit and share first.".into()); }
    let file = own_media(&core, &payload)?;
    let _lock = EDIT_DRAFTS.lock().unwrap();
    let Some(draft) = read().shares.remove(&file) else { return Ok(None) };
    let active = core.share_file.lock().unwrap();
    if active.as_ref().is_none_or(|source| !same_path(Path::new(&source.file), &file)) {
        return Err("The share window moved to a different clip.".into());
    }
    let angle = draft.second_angle.as_ref().filter(|angle| angle.is_file());
    if let Some(angle) = angle { core.app.asset_protocol_scope().allow_file(angle).map_err(|e| e.to_string())?; }
    *core.angle_file.lock().unwrap() = angle.cloned();
    Ok(Some(json!({ "edit": draft.edit, "angle": angle, "missingAngle": angle.is_none() && draft.second_angle.is_some() })))
}

pub(crate) fn rename_media(old: &Path, new: &Path) -> Result<(), String> {
    let _lock = EDIT_DRAFTS.lock().unwrap();
    let mut drafts = read();
    let mut changed = false;
    if let Some(draft) = drafts.shares.remove(old) {
        drafts.shares.insert(new.to_path_buf(), draft);
        changed = true;
    }
    for draft in drafts.shares.values_mut().filter(|draft| draft.second_angle.as_deref() == Some(old)) {
        draft.second_angle = Some(new.to_path_buf());
        changed = true;
    }
    if let Some(timeline) = drafts.timeline.as_mut() {
        for segment in timeline.segments.iter_mut().filter(|segment| Path::new(&segment.file) == old) {
            segment.file = new.to_string_lossy().into_owned();
            changed = true;
        }
    }
    if changed { write(&drafts)?; }
    Ok(())
}
