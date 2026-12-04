use super::*;
use std::collections::{BTreeMap, HashSet};

#[derive(Deserialize, Serialize)]
struct Entry {
    size: u64,
    modified: f64,
    text: String,
}

type Index = BTreeMap<String, Entry>;
static INDEX: Mutex<Option<Index>> = Mutex::new(None);

fn cache() -> PathBuf {
    home_dir().join("screenshot-text.json")
}

fn load() -> Index {
    json_file::read(&cache(), |data| serde_json::from_slice(data).ok()).unwrap_or_default()
}

pub(crate) fn rename_media(old: &Path, new: &Path) -> Result<(), String> {
    if !old
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("png"))
    {
        return Ok(());
    }
    let mut slot = INDEX.lock().unwrap();
    let index = slot.get_or_insert_with(load);
    let old_key = old.to_string_lossy();
    let Some(mut entry) = index.remove(old_key.as_ref()) else {
        return Ok(());
    };
    let metadata = fs::metadata(new).map_err(|error| error.to_string())?;
    entry.modified = media::modified_ms(&metadata);
    entry.size = metadata.len();
    index.insert(new.to_string_lossy().into_owned(), entry);
    json_file::write(&cache(), index, |data| {
        serde_json::from_slice::<Index>(data).is_ok()
    })
    .map_err(|error| error.to_string())
}

fn current(entry: Option<&Entry>, item: &media::Media) -> bool {
    entry.is_some_and(|entry| entry.size == item.size && entry.modified == item.mtime)
}

pub(crate) fn matches<'a>(media: impl Iterator<Item = (&'a Path, u64, f64)>, search: &str) -> HashSet<String> {
    let mut slot = INDEX.lock().unwrap();
    let index = slot.get_or_insert_with(load);
    media.filter_map(|(path, size, mtime)| {
            let path = path.to_string_lossy();
            let entry = index.get(path.as_ref())?;
            (entry.size == size && entry.modified == mtime && entry.text.contains(search)).then(|| path.into_owned())
        })
        .collect()
}

#[tauri::command(async)]
pub fn screenshots_to_index(core: tauri::State<Shared>) -> Vec<media::Media> {
    let media = list_media(&core);
    let mut slot = INDEX.lock().unwrap();
    let index = slot.get_or_insert_with(load);
    media
        .into_iter()
        .filter(|item| {
            item.kind == "screenshot"
                && item.available
                && !item.archived
                && !current(index.get(&item.file), item)
        })
        .collect()
}

#[tauri::command(async)]
pub fn screenshot_image(
    core: tauri::State<Shared>,
    payload: String,
) -> Result<tauri::ipc::Response, String> {
    let path = own_media(&core, &payload)?;
    if !path.starts_with(core.engine.screenshots_dir())
        || !path
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("png"))
    {
        return Err("Choose an Afterclip screenshot.".into());
    }
    fs::read(path)
        .map(tauri::ipc::Response::new)
        .map_err(|error| error.to_string())
}

#[derive(Deserialize)]
pub struct IndexedScreenshot {
    file: String,
    size: u64,
    mtime: f64,
    text: String,
}

#[tauri::command(async)]
pub fn save_screenshot_text(
    core: tauri::State<Shared>,
    payload: Vec<IndexedScreenshot>,
) -> Result<(), String> {
    let mut slot = INDEX.lock().unwrap();
    let index = slot.get_or_insert_with(load);
    let screenshots = core.engine.screenshots_dir();
    for entry in payload {
        let path = own_media(&core, &entry.file)?;
        if !path.starts_with(&screenshots) {
            continue;
        }
        if fs::metadata(path)
            .is_ok_and(|meta| meta.len() == entry.size && media::modified_ms(&meta) == entry.mtime)
        {
            let text = entry
                .text
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase();
            index.insert(
                entry.file,
                Entry {
                    size: entry.size,
                    modified: entry.mtime,
                    text,
                },
            );
        }
    }
    json_file::write(&cache(), index, |data| {
        serde_json::from_slice::<Index>(data).is_ok()
    })
    .map_err(|error| error.to_string())
}
#[tauri::command]
pub fn screenshot_index_busy(core: tauri::State<Shared>) -> bool {
    on_game_or_recording(&core)
}
