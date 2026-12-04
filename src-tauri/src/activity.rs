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

#[tauri::command]
pub fn session_history(core: tauri::State<Shared>) -> Value {
    json!(core.activity.history.lock().unwrap().sessions)
}
