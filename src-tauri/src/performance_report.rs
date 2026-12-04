use super::*;

static BENCHMARK: Mutex<()> = Mutex::new(());
static LATEST_REPORT: Mutex<Option<Value>> = Mutex::new(None);
static BASELINE_IO: Mutex<()> = Mutex::new(());

fn baseline_path(core: &Core) -> PathBuf {
    core.settings_file.with_file_name("capture-baseline.json")
}

#[tauri::command(async)]
pub fn capture_baseline(core: tauri::State<Shared>) -> Option<Value> {
    let _guard = BASELINE_IO.lock().unwrap();
    json_file::read(&baseline_path(&core), |bytes| serde_json::from_slice(bytes).ok())
}

#[tauri::command(async)]
pub fn save_capture_baseline(core: tauri::State<Shared>) -> Result<Value, String> {
    let report = LATEST_REPORT.lock().unwrap().clone().ok_or("Run a capture test first.")?;
    let _guard = BASELINE_IO.lock().unwrap();
    json_file::write(&baseline_path(&core), &report, |bytes| serde_json::from_slice::<Value>(bytes).is_ok())
        .map_err(|error| format!("Couldn't save the capture baseline: {error}"))?;
    Ok(report)
}

#[tauri::command(async)]
pub fn capture_performance_report(core: tauri::State<Shared>) -> Result<Value, String> {
    let _benchmark = BENCHMARK
        .try_lock()
        .map_err(|_| "A capture test is already running.")?;
    if !core.engine.status().buffering {
        return Err("Start buffering before measuring capture performance.".into());
    }
    let generation = core.engine.generation();
    let settings = core.engine.current_settings();
    let start = Instant::now();
    let first = core.engine.stats()?;
    let mut cpu = 0.0;
    let mut memory = first["memoryMb"].as_u64().unwrap_or(0);
    let mut last = first.clone();
    for _ in 0..5 {
        thread::sleep(Duration::from_secs(1));
        if core.engine.generation() != generation || !core.engine.status().buffering {
            return Err(
                "Capture changed during the test. Run it again once capture has settled.".into(),
            );
        }
        last = core.engine.stats()?;
        cpu += last["cpu"].as_f64().unwrap_or(0.0);
        memory = memory.max(last["memoryMb"].as_u64().unwrap_or(0));
    }
    let seconds = start.elapsed().as_secs_f64();
    let difference = |key: &str| {
        last[key]
            .as_u64()
            .unwrap_or(0)
            .saturating_sub(first[key].as_u64().unwrap_or(0))
    };
    let sample = core.engine.scratch_file("capture-report.mp4")?;
    let saving = Instant::now();
    let saved = core.engine.checkpoint_replay(&sample, 5);
    let save_ms = saving.elapsed().as_millis();
    let clip_bytes = fs::metadata(&sample).map_or(0, |meta| meta.len());
    let _ = fs::remove_file(sample);
    saved?;
    if core.engine.generation() != generation {
        return Err(
            "Capture changed during the test. Run it again once capture has settled.".into(),
        );
    }
    let report = json!({ "version": core.app.package_info().version.to_string(), "measuredAt": now_ms(),
            "seconds": seconds, "cpu": cpu / 5.0, "peakMemoryMb": memory,
            "laggedFrames": difference("renderLagged"), "skippedFrames": difference("encoderSkipped"),
            "processWriteBytes": difference("captureWriteBytes"), "bufferWriteBytes": difference("bufferWriteBytes"),
            "saveMs": save_ms, "clipBytes": clip_bytes, "fps": settings.fps, "width": settings.canvas().0, "height": settings.canvas().1,
            "bufferSeconds": settings.buffer_seconds, "diskBuffer": core.engine.buffer_on_disk(),
            "recording": core.engine.status().recording, "pauseable": core.engine.status().can_pause_recording,
            "separateWebcam": settings.isolated_webcam, "encoder": core.engine.encoder_in_use(),
        });
    *LATEST_REPORT.lock().unwrap() = Some(report.clone());
    Ok(report)
}
