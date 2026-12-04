use super::*;
use std::collections::VecDeque;

const HISTORY_LIMIT: usize = 100;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Session {
    pub name: String,
    pub start_ms: f64,
    pub end_ms: f64,
}

#[derive(Clone, Deserialize, Serialize)]
struct Incident {
    at: f64,
    message: String,
}

#[derive(Default, Deserialize, Serialize)]
struct History {
    sessions: VecDeque<Session>,
    incidents: VecDeque<Incident>,
}

pub(crate) struct Activity {
    path: PathBuf,
    history: Mutex<History>,
}

impl Activity {
    pub(crate) fn load(path: PathBuf) -> Self {
        let history = json_file::read(&path, |bytes| serde_json::from_slice(bytes).ok()).unwrap_or_default();
        Self { path, history: Mutex::new(history) }
    }

    fn update(&self, edit: impl FnOnce(&mut History)) {
        let mut history = self.history.lock().unwrap();
        edit(&mut history);
        let _ = json_file::write(&self.path, &*history, |bytes| serde_json::from_slice::<History>(bytes).is_ok());
    }

    pub(crate) fn incident(&self, message: String) {
        self.update(|history| {
            history.incidents.push_front(Incident { at: now_ms(), message });
            history.incidents.truncate(HISTORY_LIMIT);
        });
    }

    pub(crate) fn session(&self, name: String, start_ms: f64, end_ms: f64) {
        self.update(|history| {
            history.sessions.push_front(Session { name, start_ms, end_ms });
            history.sessions.truncate(HISTORY_LIMIT);
        });
    }
}

#[tauri::command]
pub fn capture_incidents(core: tauri::State<Shared>) -> Value {
    json!(core.activity.history.lock().unwrap().incidents)
}

/// Past sessions, newest first, each with how many clips are still in the library from it.
#[tauri::command(async)]
pub fn session_history(core: tauri::State<Shared>) -> Value {
    let sessions = core.activity.history.lock().unwrap().sessions.clone();
    let mut times: Vec<f64> = {
        let mut catalogue = core.catalogue.lock().unwrap();
        catalogue.entries(&core.engine).filter(|entry| entry.kind == "clip").map(|entry| entry.modified).collect()
    };
    times.sort_by(f64::total_cmp);
    let counted = |session: &Session| {
        times.partition_point(|t| *t <= session.end_ms) - times.partition_point(|t| *t < session.start_ms)
    };
    sessions.iter().map(|session| json!({ "name": session.name, "startMs": session.start_ms, "endMs": session.end_ms,
        "clips": counted(session) })).collect()
}
