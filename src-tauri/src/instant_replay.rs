use super::*;

const WINDOW: &str = "instant-replay";
static OPENING: Mutex<()> = Mutex::new(());

pub(crate) fn show(core: &Core) -> Result<(), String> {
    let _opening = OPENING
        .try_lock()
        .map_err(|_| "The replay is already opening.")?;
    if let Some(window) = core.app.get_webview_window(WINDOW) {
        return window.close().map_err(|error| error.to_string());
    }
    let file = core.engine.scratch_file("replay-preview.mp4")?;
    if let Err(error) = core.engine.checkpoint_replay(&file, 10) {
        let _ = fs::remove_file(&file);
        return Err(error);
    }
    let result = (|| {
        core.app
            .asset_protocol_scope()
            .allow_file(&file)
            .map_err(|e| e.to_string())?;
        let key = file.to_str().ok_or("Could not open the replay path.")?;
        let script = format!("window.replayFile = {};", json!(key));
        let window = build_window(&core.app, WINDOW, "replay.html")
            .title("Afterclip · Instant replay")
            .inner_size(480.0, 306.0)
            .always_on_top(true)
            .focused(false)
            .visible(true)
            .content_protected(true)
            .initialization_script(script)
            .build()
            .map_err(|e| e.to_string())?;
        let temporary = file.clone();
        window.on_window_event(move |event| {
            if matches!(event, WindowEvent::Destroyed) {
                let temporary = temporary.clone();
                thread::spawn(move || {
                    for _ in 0..10 {
                        if fs::remove_file(&temporary).is_ok() {
                            break;
                        }
                        thread::sleep(Duration::from_millis(200));
                    }
                });
            }
        });
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(file);
    }
    result
}

#[tauri::command(async)]
pub fn show_replay(core: tauri::State<Shared>) -> Result<(), String> {
    show(&core)
}
