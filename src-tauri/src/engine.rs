use crate::settings::{estimate_buffer_mb, Settings};
use crate::win32::{ActiveEndpoint, FullscreenApp};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::Threading::WaitForSingleObject;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub const COMPRESS_TARGET_BYTES: u64 = 100_000_000;
pub const PREVIEW_FRAMES: u32 = 10;

const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
const RPC_TIMEOUT: Duration = Duration::from_secs(60);
const START_TIMEOUT: Duration = Duration::from_secs(30);
const STOP_TIMEOUT: Duration = Duration::from_secs(12);
/// With the buffer on disk, RAM keeps only this much, so short clips still save straight from memory.
pub const RAM_WINDOW_SECONDS: i64 = 40;
/// The buffer on disk is written as files of this length. The oldest are deleted as they fall out of the buffer.
const DISK_SEGMENT_SECONDS: i64 = 60;
const DISK_START_TIMEOUT: Duration = Duration::from_secs(5);
const DISK_SPLIT_TIMEOUT: Duration = Duration::from_secs(5);
/// A finished file can take a moment to be readable, while the muxer writes its index.
const DISK_READABLE_TRIES: u32 = 50;

/// One finished file of the buffer on disk, oldest first. `overlap` is how much of its end the next file
/// also has, which only happens to the RAM buffer saved when memory ran low.
#[derive(Clone, Debug)]
struct DiskSegment {
    path: PathBuf,
    overlap: f64,
    ended: Instant,
    duration: Arc<OnceLock<f64>>,
}

impl DiskSegment {
    fn new(path: PathBuf, overlap: f64, ended: Instant) -> Self {
        Self { path, overlap, ended, duration: Arc::new(OnceLock::new()) }
    }
}

#[derive(Default)]
struct DiskBuffer {
    active: bool,
    started_at: Option<Instant>,
    /// The file being written now, which can't be read until it's finished.
    current: Option<PathBuf>,
    finished: Vec<DiskSegment>,
    /// Waiting for the next file, after asking for the current one to finish.
    next_file: Option<Sender<String>>,
    /// Stopped for a privacy pause, so it starts again, empty, when capture resumes.
    paused_for_privacy: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct EngineStatus {
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub buffering: bool,
    /// When the buffer started filling, in milliseconds since 1970, so the UI can show how full it is.
    #[serde(rename = "bufferingSince", skip_serializing_if = "Option::is_none")]
    pub buffering_since: Option<u128>,
    pub recording: bool,
    #[serde(rename = "recordingOnly")]
    pub recording_only: bool,
    #[serde(rename = "privacyPaused")]
    pub privacy_paused: bool,
    #[serde(rename = "recordingPaused")]
    pub recording_paused: bool,
    #[serde(rename = "canPauseRecording")]
    pub can_pause_recording: bool,
    /// Stopped on purpose, because the buffer only runs during games and none is open.
    #[serde(rename = "waitingForGame")]
    pub waiting_for_game: bool,
    /// Paused on purpose, because the capture card shows no picture, such as its NO SIGNAL screen.
    #[serde(rename = "waitingForSignal")]
    pub waiting_for_signal: bool,
    /// The buffer is kept on disk, by choice or because memory ran low.
    #[serde(rename = "bufferOnDisk")]
    pub buffer_on_disk: bool,
    /// Capturing in HDR.
    pub hdr: bool,
    /// Audio sources whose device is gone, by name, so they aren't recorded.
    #[serde(rename = "missingAudio", skip_serializing_if = "Vec::is_empty")]
    pub missing_audio: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipResult {
    pub file: String,
    pub requested_seconds: i64,
    pub actual_seconds: f64,
    #[serde(skip)]
    pub generation: Option<u64>,
}

/// What a capture card is sending.
#[derive(Clone, Copy, Debug)]
pub struct CardSignal {
    /// Any picture at all. A card that another app holds never sends one.
    pub picture: bool,
    /// The picture is plain and still, such as the card's own NO SIGNAL screen. None until it's first judged.
    pub blank: Option<bool>,
    /// How long the picture has been moving since the card opened, and the brightest it got meanwhile, out of
    /// 255. HDR read as SDR never gets near white.
    pub moving_seconds: f64,
    pub brightest: i64,
}

pub enum EngineEvent {
    Status(EngineStatus),
    RecordingSaved(String),
    /// A recording ended, cleanly or not. Recording-only mode turns the replay buffer back on.
    RecordingStopped,
    Warning(String),
}

struct Running {
    child: Child,
    stdin: ChildStdin,
    generation: u64,
}

/// Runs afterclip-engine.exe, a windowless libobs host bundled with the app, and talks to it over private
/// stdin/stdout pipes. It opens no listening socket and needs no OBS install. It exits when the pipes close.
pub struct Engine {
    home: PathBuf,
    root: PathBuf,
    settings: Mutex<Settings>,
    status: Mutex<EngineStatus>,
    running: Mutex<Option<Running>>,
    pending: Mutex<HashMap<u64, Sender<Result<Value, String>>>>,
    clip_lock: Mutex<()>,
    recording_file: Mutex<Option<PathBuf>>,
    pub(crate) recording_journal: crate::recording_recovery::Journal,
    record_control: Mutex<()>,
    game: Mutex<Option<String>>,
    program: Mutex<Option<String>>,
    program_names: Mutex<BTreeMap<String, String>>,
    encoder_in_use: Mutex<Option<String>>,
    /// Capture started on Windows' software renderer, which happens while a graphics driver is being installed.
    software_gpu: AtomicBool,
    marker_count: AtomicU64,
    next_id: AtomicU64,
    generation: AtomicU64,
    stopping: AtomicBool,
    disk: Mutex<DiskBuffer>,
    /// When the RAM buffer last started filling, and how long it keeps, which is shorter with the buffer on disk.
    ram: Mutex<(Instant, i64)>,
    /// When the privacy pause began. The frozen RAM replay holds only what came before it.
    privacy_since: Mutex<Option<Instant>>,
    /// HDR failed to start on this graphics card, so capture uses SDR until the settings change.
    hdr_blocked: AtomicBool,
    on_event: Box<dyn Fn(EngineEvent) + Send + Sync>,
}

impl Engine {
    pub fn new(home: PathBuf, root: PathBuf, settings: Settings, on_event: Box<dyn Fn(EngineEvent) + Send + Sync>) -> Arc<Self> {
        Arc::new(Engine {
            recording_journal: crate::recording_recovery::Journal::load(home.join("recording-recovery.json")),
            home,
            root,
            settings: Mutex::new(settings),
            status: Mutex::new(EngineStatus { state: "stopped", message: None, buffering: false, buffering_since: None, recording: false, recording_only: false, privacy_paused: false, recording_paused: false, can_pause_recording: false, waiting_for_game: false, waiting_for_signal: false, buffer_on_disk: false, hdr: false, missing_audio: Vec::new() }),
            running: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            clip_lock: Mutex::new(()),
            recording_file: Mutex::new(None),
            record_control: Mutex::new(()),
            game: Mutex::new(None),
            program: Mutex::new(None),
            program_names: Mutex::new(BTreeMap::new()),
            encoder_in_use: Mutex::new(None),
            software_gpu: AtomicBool::new(false),
            marker_count: AtomicU64::new(0),
            next_id: AtomicU64::new(1),
            generation: AtomicU64::new(0),
            stopping: AtomicBool::new(false),
            disk: Mutex::new(DiskBuffer::default()),
            ram: Mutex::new((Instant::now(), 0)),
            privacy_since: Mutex::new(None),
            hdr_blocked: AtomicBool::new(false),
            on_event,
        })
    }

    fn disk_dir(&self) -> PathBuf {
        self.staging_dir().join("buffer")
    }

    fn output_dir(&self) -> PathBuf {
        PathBuf::from(&self.settings.lock().unwrap().output_dir)
    }
    fn staging_dir(&self) -> PathBuf {
        self.output_dir().join(".staging")
    }
    pub fn clips_dir(&self) -> PathBuf {
        self.output_dir().join("Clips")
    }
    pub fn recordings_dir(&self) -> PathBuf {
        self.output_dir().join("Recordings")
    }
    pub fn screenshots_dir(&self) -> PathBuf {
        self.output_dir().join("Screenshots")
    }
    pub fn thumbs_dir(&self) -> PathBuf {
        self.home.join("thumbs")
    }
    fn bin_dir(&self) -> PathBuf {
        self.root.join("bin").join("64bit")
    }

    /// Files are named after the window title without a live frame-rate readout. With game folders on, versions of the
    /// same game share a folder, and so do all of a program's titles when grouping by program.
    fn game_destination(&self, base: PathBuf, fallback: &str, settings: &Settings) -> (PathBuf, String) {
        let Some(game) = self.safe_game() else { return (base, fallback.to_string()); };
        let name = file_title(&game);
        if !settings.game_folders {
            return (base, name);
        }
        let program = settings.groups_by_program().then(|| self.program.lock().unwrap().clone()).flatten()
            .and_then(|exe| self.program_names.lock().unwrap().get(&exe).cloned());
        let title = program.unwrap_or_else(|| game_label(&game));
        let folder = base.join(settings.source_name(&title));
        (folder, name)
    }

    /// The program file of the game being captured, in lower case, for grouping by program.
    pub fn set_program(&self, exe: Option<String>) {
        *self.program.lock().unwrap() = exe.map(|exe| exe.to_lowercase());
    }

    /// The group name of each known program, by its lower-case program file.
    pub(crate) fn set_program_names(&self, names: BTreeMap<String, String>) {
        *self.program_names.lock().unwrap() = names;
    }

    /// The file being recorded right now, which isn't playable until it stops.
    pub fn active_recording(&self) -> Option<PathBuf> {
        if self.status().recording {
            self.recording_file.lock().unwrap().clone()
        } else {
            None
        }
    }

    /// The file a recording writes to, set as soon as it's asked to start.
    pub fn recording_file(&self) -> Option<PathBuf> {
        self.recording_file.lock().unwrap().clone()
    }

    pub fn status(&self) -> EngineStatus {
        self.status.lock().unwrap().clone()
    }

    /// Changes on every start, which is how capture detection knows to start over.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    fn update(&self, change: impl FnOnce(&mut EngineStatus)) {
        let snapshot = {
            let mut status = self.status.lock().unwrap();
            change(&mut status);
            status.clone()
        };
        (self.on_event)(EngineEvent::Status(snapshot));
    }

    fn rpc(&self, cmd: &str, args: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = channel();
        let mut message = args;
        message["id"] = json!(id);
        message["cmd"] = json!(cmd);
        {
            let mut running = self.running.lock().unwrap();
            let running = running.as_mut().ok_or("Capture engine is not running")?;
            self.pending.lock().unwrap().insert(id, tx);
            let line = format!("{message}\n");
            if running.stdin.write_all(line.as_bytes()).and_then(|_| running.stdin.flush()).is_err() {
                self.pending.lock().unwrap().remove(&id);
                return Err("Capture engine is not running".into());
            }
        }
        let reply = rx.recv_timeout(RPC_TIMEOUT);
        self.pending.lock().unwrap().remove(&id);
        reply.map_err(|_| format!("Capture engine did not answer {cmd}"))?
    }

    /// When the current privacy pause began, if one is on.
    pub fn privacy_since(&self) -> Option<Instant> {
        *self.privacy_since.lock().unwrap()
    }

    /// Tells the engine a beep at these pitches is about to play for this long, so it's kept out of what's
    /// recorded. It needs no answer and is handled the moment it arrives, even while the engine is saving a clip.
    pub fn hide_own_tone(&self, pitches: &[f64], seconds: f64) {
        if let Some(running) = self.running.lock().unwrap().as_mut() {
            let pitches: Vec<Value> = pitches.iter().map(|pitch| json!({ "pitch": pitch })).collect();
            let line = format!("{}\n", json!({ "cmd": "hideTone", "pitches": pitches, "seconds": seconds }));
            let _ = running.stdin.write_all(line.as_bytes()).and_then(|_| running.stdin.flush());
        }
    }

    fn on_message(&self, line: &str) {
        let Ok(m) = serde_json::from_str::<Value>(line) else { return };
        let active = m["active"].as_bool().unwrap_or(false);
        let code = m["code"].as_i64().unwrap_or(0);
        match m["event"].as_str() {
            Some("replay") => {
                let unexpected = !active && !self.stopping.load(Ordering::SeqCst) && self.status().state == "ready";
                self.update(|s| {
                    s.buffering = active;
                    s.buffering_since = active.then(|| {
                        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis())
                    });
                    if unexpected {
                        s.state = "error";
                        s.message = Some(format!("Replay buffer stopped unexpectedly (code {code})"));
                    }
                });
            }
            Some("record") => {
                self.update(|s| {
                    s.recording = active;
                    s.recording_paused = false;
                    s.can_pause_recording = active && m["canPause"].as_bool().unwrap_or(false);
                });
                if !active && self.status().recording_only {
                    (self.on_event)(EngineEvent::RecordingStopped);
                }
                if !active {
                    if let Some(file) = self.recording_file.lock().unwrap().take() {
                        if code == 0 { self.note_recording_files(Some(&file), None); }
                        if file.exists() {
                            (self.on_event)(EngineEvent::RecordingSaved(file.to_string_lossy().into_owned()));
                        }
                        if code != 0 {
                            (self.on_event)(EngineEvent::Warning(format!("Recording stopped with an error (code {code})")));
                        }
                    }
                }
            }
            // A long recording moved on to its next file, so the last one is finished.
            Some("recordFile") => {
                if let Some(next) = m["path"].as_str() {
                    let next = PathBuf::from(next.replace('/', "\\"));
                    let finished = self.recording_file.lock().unwrap().replace(next.clone());
                    self.note_recording_files(finished.as_deref(), Some(&next));
                    if let Some(file) = finished {
                        (self.on_event)(EngineEvent::RecordingSaved(file.to_string_lossy().into_owned()));
                    }
                }
            }
            Some("disk") => {
                {
                    let mut disk = self.disk.lock().unwrap();
                    disk.active = active;
                    disk.started_at = active.then(Instant::now);
                }
                self.update(|s| s.buffer_on_disk = active);
                if !active && code != 0 && !self.stopping.load(Ordering::SeqCst) {
                    (self.on_event)(EngineEvent::Warning(format!(
                        "The buffer on disk stopped (code {code}), so clips can only reach back {RAM_WINDOW_SECONDS} seconds until capture restarts. Is the drive full?"
                    )));
                }
            }
            // The buffer on disk moved on to its next file, so the last one is finished.
            Some("diskFile") => {
                if let Some(next) = m["path"].as_str() {
                    let next = PathBuf::from(next.replace('/', "\\"));
                    let waiting = {
                        let mut disk = self.disk.lock().unwrap();
                        if let Some(done) = disk.current.replace(next.clone()) {
                            disk.finished.push(DiskSegment::new(done, 0.0, Instant::now()));
                        }
                        disk.next_file.take()
                    };
                    if let Some(tx) = waiting {
                        let _ = tx.send(next.to_string_lossy().into_owned());
                    }
                    self.prune_disk();
                }
            }
            _ => {
                if let Some(id) = m["id"].as_u64() {
                    if let Some(tx) = self.pending.lock().unwrap().remove(&id) {
                        let reply = if m["ok"].as_bool() == Some(true) {
                            Ok(m)
                        } else {
                            Err(m["error"].as_str().unwrap_or("Engine command failed").to_string())
                        };
                        let _ = tx.send(reply);
                    }
                }
            }
        }
    }

    fn on_exit(&self, generation: u64) {
        let exit_code = {
            let mut running = self.running.lock().unwrap();
            let Some(engine) = running.as_mut().filter(|r| r.generation == generation) else {
                return;
            };
            // The pipe can close just before Windows records the process's exit status.
            // A broken pipe can also leave a process alive, so keep the wait bounded.
            unsafe { WaitForSingleObject(HANDLE(engine.child.as_raw_handle()), 100) };
            let code = engine.child.try_wait().ok().flatten().and_then(|status| status.code());
            *running = None;
            code
        };
        self.pending.lock().unwrap().clear();
        if !self.stopping.load(Ordering::SeqCst) {
            self.recording_file.lock().unwrap().take();
            self.update(|s| {
                s.state = "error";
                s.message = Some(match exit_code {
                    Some(code) => format!("Capture engine exited unexpectedly (Windows exit code {:#010x})", code as u32),
                    None => "Capture engine disconnected unexpectedly".into(),
                });
                s.buffering = false;
                s.buffering_since = None;
                s.buffer_on_disk = false;
                s.recording = false;
                s.recording_only = false;
                s.recording_paused = false;
                s.can_pause_recording = false;
            });
        }
    }

    pub fn start(self: &Arc<Self>, settings: Option<Settings>) -> Result<(), String> {
        if let Some(settings) = settings {
            let mut current = self.settings.lock().unwrap();
            if current.hdr_capture != settings.hdr_capture || current.codec != settings.codec || current.encoder != settings.encoder {
                self.hdr_blocked.store(false, Ordering::SeqCst);
            }
            *current = settings;
        }
        self.stopping.store(false, Ordering::SeqCst);
        let mut result = self.try_start();
        // A graphics card that can't encode 10-bit still gets a buffer, in SDR.
        if result.is_err() && self.status().hdr {
            self.stop();
            self.stopping.store(false, Ordering::SeqCst);
            self.hdr_blocked.store(true, Ordering::SeqCst);
            result = self.try_start();
            if result.is_ok() {
                (self.on_event)(EngineEvent::Warning("HDR couldn't start on this graphics card, so capture is in SDR. Choose HEVC or AV1 in Settings, under Video, or turn HDR off.".into()));
            }
        }
        if let Err(e) = &result {
            self.stop();
            self.update(|s| {
                s.state = "error";
                s.message = Some(e.clone());
            });
        }
        result
    }

    fn try_start(self: &Arc<Self>) -> Result<(), String> {
        let mut s = self.settings.lock().unwrap().clone();
        // A device that got a new id, such as after a driver reinstall, is found again by its name. The engine would
        // otherwise retry the old id for ever, recording nothing from it.
        let outputs = crate::win32::audio_endpoints(false);
        let inputs = crate::win32::audio_endpoints(true);
        let (_, missing_audio) = s.relink_audio(outputs.as_deref(), inputs.as_deref());
        // HDR follows Windows' Use HDR switch for the main monitor, which is where games run.
        let (monitor_hdr, sdr_white) = crate::win32::primary_hdr().unwrap_or((false, 0.0));
        // A capture card's picture comes from a console or another PC, so this PC's monitor has no say in it.
        let card = s.card();
        let hdr = s.hdr_capture && (monitor_hdr || card.is_some()) && !s.test_pattern && !self.hdr_blocked.load(Ordering::SeqCst);
        self.update(|status| {
            status.state = "starting";
            status.message = Some("Starting capture".into());
            status.buffering = false;
            status.recording = false;
            status.recording_only = false;
            status.recording_paused = false;
            status.can_pause_recording = false;
            status.waiting_for_game = false;
            status.waiting_for_signal = false;
            status.buffer_on_disk = false;
            status.hdr = hdr;
            status.missing_audio = missing_audio;
        });
        *self.disk.lock().unwrap() = DiskBuffer::default();
        let _ = fs::remove_dir_all(self.disk_dir());
        let config = self.home.join("engine");
        for dir in [self.clips_dir(), self.recordings_dir(), self.screenshots_dir(), self.staging_dir(), config.clone()] {
            fs::create_dir_all(&dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
        }
        // It stays beside the clips so a finished file moves in at once, instead of being copied between drives.
        crate::win32::hide_folder(&self.staging_dir());
        // Earlier versions unpacked a full OBS here, and kept thumbnails beside the clips. Nothing uses them any more.
        let (old_obs, old_password, old_thumbs) = (self.home.join("obs"), self.home.join("engine-password.txt"), self.output_dir().join(".thumbs"));
        thread::spawn(move || {
            let _ = fs::remove_dir_all(old_obs);
            let _ = fs::remove_file(old_password);
            crate::data_move::remove_old_thumbnails(&old_thumbs);
        });

        let bin = self.bin_dir();
        let exe = bin.join("afterclip-engine.exe");
        if !exe.exists() {
            return Err(format!("Afterclip's capture engine is missing from {}", bin.display()));
        }
        // The engine starts its log afresh, so the one from the last time Afterclip ran is kept for a problem report.
        static KEEP_LAST_LOG: std::sync::Once = std::sync::Once::new();
        KEEP_LAST_LOG.call_once(|| { let _ = fs::rename(config.join("engine.log"), config.join("engine-previous.log")); });
        let mut child = Command::new(&exe)
            .arg(&self.root)
            .arg(&config)
            .current_dir(&bin)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Could not start the capture engine: {e}"))?;
        let stdin = child.stdin.take().ok_or("No engine stdin")?;
        let stdout = child.stdout.take().ok_or("No engine stdout")?;
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        *self.running.lock().unwrap() = Some(Running { child, stdin, generation });

        let me = Arc::clone(self);
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                me.on_message(&line);
            }
            me.on_exit(generation);
        });

        // On disk, RAM keeps only the last few seconds, for clips that save straight away.
        let ram_seconds = if s.disk_buffer { s.buffer_seconds.min(RAM_WINDOW_SECONDS) } else { s.buffer_seconds };
        let started = self.rpc("start", json!({
            "root": self.root,
            "width": s.canvas().0,
            "height": s.canvas().1,
            "vertical": s.vertical_mode,
            "fps": s.fps,
            "bitrateKbps": s.bitrate_kbps,
            "bufferSeconds": ram_seconds,
            "privacyPaused": self.status().privacy_paused,
            "bufferMaxMb": buffer_max_mb(ram_seconds, s.bitrate_kbps, s.replay_ram_mb),
            "stagingDir": self.staging_dir(),
            "encoder": s.encoder,
            // HDR is 10-bit, and H.264 can't be, so it uses HEVC.
            "codec": if hdr && s.codec == "h264" { "hevc" } else { s.codec.as_str() },
            "hdr": hdr,
            "sdrWhiteNits": if monitor_hdr && card.is_none() { sdr_white } else { 0.0 },
            "trackNames": s.track_names().iter().map(|name| json!({ "name": name })).collect::<Vec<_>>(),
            "preset": s.encoder_preset,
            "multipass": s.multipass,
            "audio": s.audio_sources.iter().map(|a| {
                let mut source = json!(a);
                source["muteKey"] = json!(a.muted_by_key());
                source
            }).collect::<Vec<_>>(),
            "micMuted": s.mic_muted,
            "gameAudio": s.game_audio,
            "gameAudioOwnTrack": s.game_audio_own_track,
            "gameAudioVolume": s.game_audio_volume,
            "cleanMic": s.clean_mic,
            "testPattern": s.test_pattern,
            "manualTarget": s.manual_target.as_ref().map(|target| json!({
                "kind": target.kind, "id": target.id,
                "region": target.region.map(|[x, y, w, h]| json!({ "x": x, "y": y, "width": w, "height": h })),
            })),
            "noMonitorFallback": card.is_none() && s.game_profiles.iter().any(|profile| profile.capture_privacy),
            "card": card.map(|(device, audio)| json!({ "device": device, "audio": audio, "volume": s.card_audio_volume, "ownTrack": s.card_audio_own_track, "hdr": s.card_hdr, "soundDevice": card_sound_device(audio, inputs.as_deref()) })),
            "camera": s.camera_box().map(|(x, y, width, height)| json!({ "device": s.camera_device, "x": x, "y": y, "width": width, "height": height, "on": s.camera_enabled })),
            "isolatedWebcam": s.isolated_webcam,
        }))?;
        *self.encoder_in_use.lock().unwrap() = started["encoder"].as_str().map(str::to_string);
        self.software_gpu.store(started["softwareGpu"].as_bool().unwrap_or(false), Ordering::SeqCst);

        let deadline = Instant::now() + START_TIMEOUT;
        while !self.status().buffering {
            if Instant::now() > deadline {
                return Err("The replay buffer did not start".into());
            }
            thread::sleep(Duration::from_millis(100));
        }
        *self.ram.lock().unwrap() = (Instant::now(), ram_seconds);
        if s.disk_buffer {
            if let Err(e) = self.start_disk() {
                // Without the disk, the buffer goes back into RAM at its full length.
                (self.on_event)(EngineEvent::Warning(format!("The buffer couldn't be kept on disk, so it's in RAM: {e}")));
                self.resize_ram(s.buffer_seconds)?;
            }
        }
        self.update(|s| {
            s.state = "ready";
            s.message = None;
        });
        Ok(())
    }

    /// Starts writing the buffer to disk too, and waits until it's running.
    fn start_disk(&self) -> Result<(), String> {
        let dir = self.disk_dir();
        fs::create_dir_all(&dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
        // Named the way the engine names the files after it.
        let first = unique_path(&dir.join(format!("Buffer {}.mp4", chrono::Local::now().format("%Y-%m-%d %H-%M-%S"))));
        self.disk.lock().unwrap().current = Some(first.clone());
        self.rpc("diskStart", json!({ "path": first, "directory": dir, "segmentSeconds": DISK_SEGMENT_SECONDS }))?;
        let deadline = Instant::now() + DISK_START_TIMEOUT;
        while !self.disk.lock().unwrap().active {
            if Instant::now() > deadline {
                let _ = self.rpc("diskStop", json!({}));
                return Err("the buffer on disk did not start".into());
            }
            thread::sleep(Duration::from_millis(50));
        }
        Ok(())
    }

    /// Restarts the RAM buffer at a new length. What it held is lost, so it must be saved or on disk first.
    fn resize_ram(&self, seconds: i64) -> Result<(), String> {
        let cap = {
            let settings = self.settings.lock().unwrap();
            buffer_max_mb(seconds, settings.bitrate_kbps, settings.replay_ram_mb)
        };
        self.rpc("replayWindow", json!({ "bufferSeconds": seconds, "bufferMaxMb": cap }))?;
        *self.ram.lock().unwrap() = (Instant::now(), seconds);
        Ok(())
    }

    /// Deletes the files on disk that have fallen out of the buffer. A file is deleted once even its newest
    /// moment is older than the buffer, so a clip of the whole buffer always has what it needs.
    pub fn prune_disk(&self) {
        // Never while a clip is saving, which may be joining these files. The next file change tries again.
        let Ok(_no_clip_saving) = self.clip_lock.try_lock() else { return };
        let keep = Duration::from_secs((self.settings.lock().unwrap().buffer_seconds + 10).max(0) as u64);
        let mut disk = self.disk.lock().unwrap();
        disk.finished.retain(|segment| {
            segment.ended.elapsed() <= keep || fs::remove_file(&segment.path).is_err_and(|error| error.kind() != std::io::ErrorKind::NotFound)
        });
    }

    /// Whether the buffer is being kept on disk right now.
    pub fn buffer_on_disk(&self) -> bool {
        self.disk.lock().unwrap().active
    }

    /// Moves the buffer from RAM to disk without losing anything in it, for when memory runs low during a
    /// game. Disk writing starts first, then RAM saves what it holds into the disk buffer and restarts short.
    /// Capture goes back to the normal settings the next time it restarts.
    pub fn move_buffer_to_disk(&self) -> Result<(), String> {
        let _one_at_a_time = self.clip_lock.lock().unwrap();
        if !self.status().buffering {
            return Err("Replay buffer is not running".into());
        }
        if self.buffer_on_disk() {
            return Ok(());
        }
        let (since, ram_seconds) = *self.ram.lock().unwrap();
        if ram_seconds <= RAM_WINDOW_SECONDS {
            return Err("The buffer is already short".into());
        }
        self.start_disk()?;
        // The disk's first file starts at the next keyframe, at most a second away.
        thread::sleep(Duration::from_millis(1500));
        let disk_since = self.disk.lock().unwrap().started_at.unwrap_or_else(Instant::now);
        let asked_at = Instant::now();
        let rescued = unique_path(&self.disk_dir().join(format!("Earlier {}.mp4", timestamp())));
        if let Err(error) = self.save_range(&rescued, 0) {
            let _ = self.rpc("diskStop", json!({}));
            return Err(error);
        }
        // The end of the saved RAM buffer is also at the start of the disk's first file.
        let overlap = asked_at.duration_since(disk_since).as_secs_f64().min(since.elapsed().as_secs_f64());
        self.disk.lock().unwrap().finished.insert(0, DiskSegment::new(rescued, overlap, asked_at));
        self.resize_ram(RAM_WINDOW_SECONDS)
    }

    /// Saves the last `seconds`, or the whole buffer for 0, from the buffer on disk. The file being written is
    /// finished first, so the clip reaches right up to now. Returns None when the disk has nothing yet.
    fn clip_from_disk(&self, seconds: i64, file: &Path) -> Result<Option<()>, String> {
        // Stopped for a privacy pause, every file is already finished.
        if self.buffer_on_disk() {
            let (tx, rx) = channel();
            self.disk.lock().unwrap().next_file = Some(tx);
            let split = self.rpc("diskSplit", json!({})).and_then(|_| rx.recv_timeout(DISK_SPLIT_TIMEOUT).map_err(|_| "The buffer on disk did not answer".to_string()));
            self.disk.lock().unwrap().next_file = None;
            split?;
        }
        let segments = self.disk.lock().unwrap().finished.clone();
        let Some(last) = segments.last() else { return Ok(None) };
        // The muxer finishes the file in its own process, so its index can arrive a moment later.
        for _ in 0..DISK_READABLE_TRIES {
            if self.disk_segment_duration(last).is_some() {
                break;
            }
            thread::sleep(Duration::from_millis(100));
        }
        let wanted = if seconds > 0 { seconds } else { self.settings.lock().unwrap().buffer_seconds } as f64;
        // Newest first, until there's enough.
        let mut chosen: Vec<(PathBuf, f64)> = Vec::new();
        let mut total = 0.0;
        for segment in segments.iter().rev() {
            let Some(length) = self.disk_segment_duration(segment) else { continue };
            let usable = length - segment.overlap;
            if usable <= 0.1 {
                continue;
            }
            chosen.push((segment.path.clone(), usable));
            total += usable;
            if total >= wanted {
                break;
            }
        }
        if chosen.is_empty() {
            return Ok(None);
        }
        chosen.reverse();
        let extra = (total - wanted).max(0.0);
        let mut args: Vec<std::ffi::OsString> = vec!["join".into(), file.into()];
        for (i, (path, usable)) in chosen.iter().enumerate() {
            let start = if i == 0 { extra } else { 0.0 };
            args.push(path.into());
            args.push(start.to_string().into());
            args.push(usable.to_string().into());
        }
        args.push(self.names_arg().into());
        let refs: Vec<&std::ffi::OsStr> = args.iter().map(|a| a.as_os_str()).collect();
        self.media(&refs, false).inspect_err(|_| { let _ = fs::remove_file(file); })?;
        Ok(Some(()))
    }

    fn disk_segment_duration(&self, segment: &DiskSegment) -> Option<f64> {
        if let Some(&seconds) = segment.duration.get() { return Some(seconds); }
        let seconds = self.duration(&segment.path).ok().filter(|value| value.is_finite() && *value > 0.0)?;
        let _ = segment.duration.set(seconds);
        Some(seconds)
    }

    /// The --names option, which names a clip's audio tracks after its sources.
    fn names_arg(&self) -> String {
        format!("--names={}", self.settings.lock().unwrap().track_names().join("|"))
    }

    pub fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        let running = self.running.lock().unwrap().take();
        if let Some(Running { mut child, stdin, .. }) = running {
            // Closing stdin is the shutdown signal. The engine finalizes any recording first.
            drop(stdin);
            let deadline = Instant::now() + STOP_TIMEOUT;
            let mut finished_cleanly = false;
            while Instant::now() < deadline {
                if let Ok(Some(exit)) = child.try_wait() {
                    finished_cleanly = exit.success();
                    break;
                }
                thread::sleep(Duration::from_millis(50));
            }
            let _ = child.kill();
            let _ = child.wait();
            // The engine finalizes a running recording before it exits, so a clean exit means the file is whole even
            // if its stop event wasn't read in time. One killed here stays on the recovery list.
            if finished_cleanly {
                if let Some(file) = self.recording_file.lock().unwrap().take() {
                    self.note_recording_files(Some(&file), None);
                }
            }
        }
        self.pending.lock().unwrap().clear();
        // The buffer on disk goes with the buffer, the same as RAM's does.
        *self.disk.lock().unwrap() = DiskBuffer::default();
        let _ = fs::remove_dir_all(self.disk_dir());
        self.update(|s| {
            s.state = "stopped";
            s.message = None;
            s.buffering = false;
            s.recording = false;
            s.recording_only = false;
            s.recording_paused = false;
            s.can_pause_recording = false;
            s.buffer_on_disk = false;
            s.waiting_for_signal = false;
        });
    }

    /// Adds to what the status says, such as when capture will try again after a problem.
    pub fn set_message(&self, message: String) {
        self.update(|s| s.message = Some(message));
    }

    /// Ends the engine the way a crash would, for the tests.
    pub fn test_crash(&self) {
        if let Some(running) = self.running.lock().unwrap().as_mut() {
            let _ = running.child.kill();
        }
    }

    /// Stops the replay buffer from inside the engine, the way an encoder error does, for the tests.
    pub fn test_stop_replay(&self) -> Result<(), String> {
        self.rpc("testStopReplay", json!({})).map(|_| ())
    }

    /// Says the buffer is off until a game opens, or that it no longer is.

    pub fn set_waiting_for_game(&self, waiting: bool) {
        self.update(|s| s.waiting_for_game = waiting);
    }

    /// Saves a clip of the last `seconds`. 0 keeps the whole buffer. Saves run one at a time.
    pub fn clip(&self, seconds: i64) -> Result<ClipResult, String> {
        let _one_at_a_time = self.clip_lock.lock().unwrap();
        let generation = self.generation();
        if self.status().waiting_for_signal {
            return Err("The capture card has no signal, so the buffer is paused until a picture arrives".into());
        }
        if !self.status().buffering {
            return Err("Replay buffer is not running".into());
        }
        let label = if seconds > 0 { format!("{seconds}s") } else { "full".to_string() };
        let (folder, prefix) = self.video_destination(self.clips_dir(), "Clip");
        fs::create_dir_all(&folder).map_err(|e| format!("Could not create {}: {e}", folder.display()))?;
        let file = unique_path(&folder.join(format!("{prefix}_{}_{label}.mp4", timestamp())));

        // RAM saves at once, so it's used whenever it holds enough. Anything longer comes from the disk.
        let (ram_since, ram_seconds) = *self.ram.lock().unwrap();
        let estimated_ram = {
            let settings = self.settings.lock().unwrap();
            if settings.replay_ram_mb > 0 {
                (settings.replay_ram_mb * 8192 / (settings.bitrate_kbps + 320)).min(ram_seconds)
            } else { ram_seconds }
        };
        // During a privacy pause, RAM stopped filling when the pause began, and the disk keeps its earlier files.
        let privacy_since = *self.privacy_since.lock().unwrap();
        let ram_holds = privacy_since.unwrap_or_else(Instant::now).saturating_duration_since(ram_since).as_secs_f64().min(estimated_ram as f64);
        let disk_has_footage = if privacy_since.is_some() { !self.disk.lock().unwrap().finished.is_empty() } else { self.buffer_on_disk() };
        let from_disk = disk_has_footage && (seconds <= 0 || seconds as f64 > ram_holds - 1.0);
        let saved_from_disk = from_disk && self.clip_from_disk(seconds, &file)?.is_some();
        if !saved_from_disk {
            let temporary = self.scratch_file("direct-replay.mp4")?;
            self.save_range(&temporary, seconds)?;
            crate::win32::move_without_replace(&temporary, &file).map_err(|error| {
                let _ = fs::remove_file(&temporary);
                format!("Could not publish the replay: {error}")
            })?;
        }
        Ok(ClipResult {
            actual_seconds: self.duration(&file)?,
            file: file.to_string_lossy().into_owned(),
            requested_seconds: seconds,
            generation: (self.generation() == generation).then_some(generation),
        })
    }

    pub fn covers(&self, earlier: &Path, later: &Path) -> bool {
        self.media(&["covers".as_ref(), earlier.as_os_str(), later.as_os_str()], true)
            .is_ok_and(|output| output.trim() == "covered")
    }

    /// Mutes or unmutes the marked sources straight away, without restarting capture.
    pub fn set_mic_muted(&self, muted: bool) -> Result<(), String> {
        let source_count = self.rpc("micMute", json!({ "muted": muted }))?["sources"].as_i64().unwrap_or(0);
        if source_count == 0 {
            return Err("No source is set to mute. Tick Mute key on your mic in Settings.".into());
        }
        Ok(())
    }

    /// Takes the settings the UI just saved. A restart reads them.
    pub fn use_settings(&self, settings: Settings) {
        *self.settings.lock().unwrap() = settings;
    }

    pub(crate) fn set_source_names(&self, source_names: BTreeMap<String, String>) {
        self.settings.lock().unwrap().source_names = source_names;
    }

    pub fn current_settings(&self) -> Settings {
        self.settings.lock().unwrap().clone()
    }

    pub fn track_count(&self, file: &Path) -> Result<i64, String> {
        let out = self.media(&["tracks".as_ref(), file.as_os_str()], false)?;
        out.trim().parse().map_err(|_| "Could not read the audio tracks".to_string())
    }

    pub fn video_track_count(&self, file: &Path) -> Result<u32, String> {
        let out = self.media(&["video-tracks".as_ref(), file.as_os_str()], true)?;
        out.trim().parse().map_err(|_| "Could not read the video tracks".into())
    }

    /// Runs a job that writes `output`, which is removed again if the job fails. The audio choices go on the end.
    fn copy_job(&self, mut args: Vec<std::ffi::OsString>, audio: &ShareAudio, output: &Path) -> Result<(), String> {
        args.extend(audio.args().into_iter().map(Into::into));
        let refs: Vec<&std::ffi::OsStr> = args.iter().map(|a| a.as_os_str()).collect();
        self.media(&refs, true).map(|_| ()).inspect_err(|_| { let _ = fs::remove_file(output); })
    }

    /// Makes a smaller copy that fits `megabytes`, beside the original. In the background, so it can't compete with a game.
    pub fn shrink(&self, file: &Path, megabytes: u64, audio: &ShareAudio) -> Result<PathBuf, String> {
        self.shrink_as(file, file, megabytes, audio)
    }

    pub fn shrink_as(&self, file: &Path, named: &Path, megabytes: u64, audio: &ShareAudio) -> Result<PathBuf, String> {
        let stem = named.file_stem().unwrap_or_default().to_string_lossy();
        let output = unique_path(&beside(named, &self.clips_dir()).join(format!("{stem}_{megabytes}MB.mp4")));
        let bytes = (megabytes * 1000 * 1000).to_string();
        self.copy_job(vec!["shrink".into(), file.into(), output.clone().into(), bytes.into()], audio, &output)?;
        Ok(output)
    }

    /// Makes a smaller copy at up to 1080p60. A long clip stops at a good quality instead of reaching the target, so it can end up bigger.
    /// Compresses `file`, naming the copy after `named`, which is the original when `file` is a trimmed copy of it.
    pub fn compress_as(&self, file: &Path, named: &Path, audio: &ShareAudio) -> Result<PathBuf, String> {
        let stem = named.file_stem().unwrap_or_default().to_string_lossy();
        let output = unique_path(&beside(named, &self.clips_dir()).join(format!("{stem}_small.mp4")));
        let bytes = COMPRESS_TARGET_BYTES.to_string();
        self.copy_job(vec!["compress".into(), file.into(), output.clone().into(), bytes.into()], audio, &output)?;
        Ok(output)
    }

    /// Makes a 9:16 copy for phones, beside the original. In the background, so it can't compete with a game.
    /// With a webcam's place given, as fractions of the picture, the webcam goes above the game. The copy is named
    /// after `named`, which is the original when `file` is a trimmed part of it.
    pub fn make_vertical(&self, file: &Path, named: &Path, camera: Option<[f64; 4]>, audio: &ShareAudio) -> Result<PathBuf, String> {
        self.make_vertical_layout(file, named, camera, audio, None)
    }

    pub fn make_vertical_layout(&self, file: &Path, named: &Path, camera: Option<[f64; 4]>, audio: &ShareAudio, layout: Option<&crate::advanced::Layout>) -> Result<PathBuf, String> {
        let stem = named.file_stem().unwrap_or_default().to_string_lossy();
        let output = unique_path(&beside(named, &self.clips_dir()).join(format!("{stem}_vertical.mp4")));
        let mut args: Vec<std::ffi::OsString> = vec!["vertical".into(), file.into(), output.clone().into()];
        if let Some(layout) = layout {
            args.push(format!("--crop={}", layout.crop).into());
            for [x, y, w, h] in &layout.pins {
                args.push(format!("--pin={x},{y},{w},{h}").into());
            }
        } else {
            args.extend(camera.iter().flatten().map(|f| f.to_string().into()));
        }
        self.copy_job(args, audio, &output)?;
        Ok(output)
    }

    pub fn wave(&self, file: &Path, output: &Path, tracks: &[usize]) -> Result<(), String> {
        let tracks = tracks.iter().map(usize::to_string).collect::<Vec<_>>().join(",");
        let option = format!("--tracks={tracks}");
        self.media(&["wave".as_ref(), file.as_os_str(), output.as_os_str(), option.as_ref()], true).map(|_| ())
    }

    /// Copies part of a clip losslessly, from `start` to `end` seconds. The start snaps back to a keyframe.
    /// With no `output`, the copy goes beside the original, named after it.
    pub fn trim_copy(&self, file: &Path, start: f64, end: f64, output: Option<PathBuf>) -> Result<PathBuf, String> {
        let output = match output {
            Some(path) => path,
            None => {
                let stem = file.file_stem().unwrap_or_default().to_string_lossy();
                unique_path(&beside(file, &self.clips_dir()).join(format!("{stem}_trim.mp4")))
            }
        };
        let (start, end) = (start.max(0.0).to_string(), end.to_string());
        let args: Vec<&std::ffi::OsStr> = vec!["join".as_ref(), output.as_os_str(), file.as_os_str(), start.as_ref(), end.as_ref()];
        if let Err(e) = self.media(&args, false) {
            let _ = fs::remove_file(&output);
            return Err(e);
        }
        Ok(output)
    }

    /// A place for a file that's only needed for a moment, such as a trimmed clip on its way to Discord. It's in
    /// the hidden staging folder, so the library never lists it, and keeps the name it's given, which Discord shows.
    pub fn scratch_file(&self, name: &str) -> Result<PathBuf, String> {
        let folder = self.staging_dir();
        fs::create_dir_all(&folder).map_err(|e| format!("Could not create {}: {e}", folder.display()))?;
        static NEXT_SCRATCH: AtomicU64 = AtomicU64::new(0);
        let id = NEXT_SCRATCH.fetch_add(1, Ordering::Relaxed);
        Ok(unique_path(&folder.join(format!("{}-{id}-{name}", std::process::id()))))
    }

    /// Saves what's being captured right now as a PNG. The engine hands over a raw frame, and converting it runs in the background.
    pub fn screenshot(&self) -> Result<PathBuf, String> {
        let status = self.status();
        if status.privacy_paused { return Err("Resume capture before taking a screenshot.".into()); }
        if !status.buffering && !status.recording {
            return Err("Capture is not running".into());
        }
        let stamp = timestamp();
        let raw = unique_path(&self.staging_dir().join(format!("{stamp}.nv12")));
        let base = self.screenshots_dir();
        let (folder, prefix) = self.game_destination(base, "Screenshot", &self.settings.lock().unwrap());
        fs::create_dir_all(&folder).map_err(|e| format!("Could not create {}: {e}", folder.display()))?;
        let output = unique_path(&folder.join(format!("{prefix}_{stamp}.png")));
        let converted = self.rpc("screenshot", json!({ "path": raw })).and_then(|frame| {
            let (width, height) = (frame["width"].to_string(), frame["height"].to_string());
            // An HDR frame comes as 10-bit P010, which the PNG step turns into SDR.
            let format = frame["format"].as_str().unwrap_or("nv12").to_string();
            self.media(&["png".as_ref(), raw.as_os_str(), output.as_os_str(), width.as_ref(), height.as_ref(), format.as_ref()], true)
        });
        let _ = fs::remove_file(&raw);
        if let Err(e) = converted {
            let _ = fs::remove_file(&output);
            return Err(e);
        }
        Ok(output)
    }

    /// Replaces a file with a copy whose audio tracks are at these volumes.
    fn apply_gains(&self, file: &Path, gains: &[f64]) -> Result<(), String> {
        let temporary = unique_path(&file.with_extension("mixing.mp4"));
        let values: Vec<String> = gains.iter().map(|g| g.clamp(0.0, 2.0).to_string()).collect();
        let mut args: Vec<&std::ffi::OsStr> = vec!["retrack".as_ref(), file.as_os_str(), temporary.as_os_str()];
        args.extend(values.iter().map(|v| std::ffi::OsStr::new(v.as_str())));
        if let Err(e) = self.media(&args, false) {
            let _ = fs::remove_file(&temporary);
            return Err(e);
        }
        move_file(&temporary, file)
    }

    /// The encoder that actually started, which can differ from the choice if that one isn't available.
    pub fn encoder_in_use(&self) -> Option<String> {
        self.encoder_in_use.lock().unwrap().clone()
    }

    pub fn on_software_gpu(&self) -> bool {
        self.software_gpu.load(Ordering::SeqCst)
    }

    pub fn game_audio_enabled(&self) -> bool {
        self.settings.lock().unwrap().game_audio
    }

    /// Points game audio at an app, or turns it off for None. `mix` adds it to the main mix.
    pub fn set_game_audio(&self, app: Option<&FullscreenApp>, mix: bool) -> Result<(), String> {
        let window = app.map(window_match).unwrap_or_default();
        self.rpc("gameAudio", json!({ "window": window, "mix": mix })).map(|_| ())
    }

    /// Whether the main mix already records this output device, in which case adding the game would double it.
    pub fn mix_records(&self, endpoint: &ActiveEndpoint) -> bool {
        let device_base = |name: &str| {
            let end = [" Input", " Output"].iter().filter_map(|w| name.find(w)).min().unwrap_or(name.len());
            name[..end].to_string()
        };
        self.settings.lock().unwrap().audio_sources.iter().filter(|s| s.mix).any(|s| match s.kind.as_str() {
            "output" => s.device == endpoint.id || (s.device == "default" && endpoint.is_default),
            // A virtual cable: what plays into "CABLE-C Input" comes out of "CABLE-C Output".
            "input" => device_base(&s.label) == device_base(&endpoint.name) && s.label != endpoint.name,
            _ => false,
        })
    }

    /// Files are named after the game being captured, which is what the clip list shows.
    /// It forgets the game's program, which set_program gives again for a game found on this PC.
    pub fn set_game(&self, game: Option<String>) {
        *self.game.lock().unwrap() = game;
        *self.program.lock().unwrap() = None;
    }

    /// The captured game's name without a live frame-rate readout, made safe for a file or folder name. The readout goes
    /// first, since some are written with a colon, as in "FPS: 144", which a file name can't hold.
    fn safe_game(&self) -> Option<String> {
        let game = self.game.lock().unwrap();
        let safe: String = without_frame_rate(game.as_deref().unwrap_or("")).chars()
            // % too, because split recordings name their files through a date pattern.
            .filter(|c| !r#"<>:"/\|?*%"#.contains(*c) && !c.is_control())
            .collect();
        Some(safe.trim_start().trim_end_matches(|c: char| c == '.' || c.is_whitespace()).to_string()).filter(|s| !s.is_empty())
    }

    pub(crate) fn video_destination(&self, base: PathBuf, fallback: &str) -> (PathBuf, String) {
        let settings = self.settings.lock().unwrap();
        if let Some((device, _)) = settings.card() {
            let name = card_model(device);
            let folder = if settings.game_folders { base.join(settings.source_name(&name)) } else { base };
            return (folder, name);
        }
        self.game_destination(base, fallback, &settings)
    }

    /// The audio devices and running apps that can be recorded right now.
    pub fn audio_choices(&self) -> Result<Value, String> {
        self.choices("audioChoices")
    }

    /// Switches the webcam on or off straight away, without restarting capture.
    pub fn set_camera(&self, on: bool) -> Result<(), String> {
        self.rpc("camera", json!({ "on": on })).map(|_| ())
    }

    /// The webcams that can be shown.

    pub fn camera_choices(&self) -> Result<Value, String> {
        self.choices("cameraChoices").map(|m| m["cameras"].clone())
    }

    pub fn capture_targets(&self) -> Result<Value, String> {
        self.choices("captureTargets")
    }

    /// The capture cards that can be recorded, and the audio devices their sound can come from.
    pub fn card_choices(&self) -> Result<Value, String> {
        self.choices("cardChoices").map(|m| json!({ "cards": m["cards"], "audio": m["audio"] }))
    }

    /// The sizes a capture card sends uncompressed, each with its highest frame rate, as a list of
    /// {width, height, fps}. Reading them takes seconds, so it's always a listing engine of its own, never the one
    /// capturing, which would stall meanwhile, and each card's answer is kept, as a card's sizes don't change.
    pub fn card_modes(&self, device: &str) -> Result<Value, String> {
        static KNOWN: OnceLock<Mutex<HashMap<String, Value>>> = OnceLock::new();
        let known = KNOWN.get_or_init(Default::default);
        if let Some(modes) = known.lock().unwrap().get(device) {
            return Ok(modes.clone());
        }
        let modes = self.list_without_capture("cardModes", json!({ "device": device }))?["modes"].clone();
        // An empty answer may just be a card that's busy starting up, so it's asked again next time.
        if modes.as_array().is_some_and(|m| !m.is_empty()) {
            known.lock().unwrap().insert(device.to_string(), modes.clone());
        }
        Ok(modes)
    }

    /// What the capture card is sending, or None when no card is being recorded.
    pub fn card_signal(&self) -> Option<CardSignal> {
        let reply = self.rpc("cardStatus", json!({})).ok()?;
        reply["card"].as_bool().unwrap_or(false).then(|| CardSignal {
            picture: reply["width"].as_i64().unwrap_or(0) > 0,
            blank: reply["blank"].as_bool(),
            moving_seconds: reply["movingSeconds"].as_f64().unwrap_or(0.0),
            brightest: reply["brightest"].as_i64().unwrap_or(0),
        })
    }

    /// The newest small copy of the card's picture, as {width, height, rgba}, and keeps copies coming for a few
    /// seconds. Has no pixels the first time, or with no card.
    pub fn card_preview(&self) -> Result<Value, String> {
        let reply = self.rpc("cardPreview", json!({}))?;
        Ok(json!({ "width": reply["width"], "height": reply["height"], "rgba": reply["rgba"] }))
    }

    /// Opens the capture card again, looking for the device afresh, for one that has sent no picture.
    pub fn reopen_card(&self) -> Result<(), String> {
        self.rpc("reopenCard", json!({})).map(|_| ())
    }

    /// Pauses the buffer, in RAM and on disk, while the sources keep running, or starts it again. A capture card
    /// with no signal costs no encoding this way, and its picture is still watched for. What the buffer held is lost.
    pub fn set_buffer_paused(&self, paused: bool) -> Result<(), String> {
        self.change_buffer_pause(paused, false)
    }

    fn change_buffer_pause(&self, paused: bool, recording_only: bool) -> Result<(), String> {
        // Never in the middle of saving a clip, which reads the buffer.
        let _one_at_a_time = self.clip_lock.lock().unwrap();
        let status = self.status();
        let already_paused = if recording_only { status.recording_only } else { status.waiting_for_signal };
        if paused == already_paused || status.state != "ready" || (!recording_only && status.recording_only) {
            return Ok(());
        }
        if paused {
            if status.recording && !recording_only {
                return Err("Recording".into());
            }
            if self.buffer_on_disk() {
                self.rpc("diskStop", json!({}))?;
                let deadline = Instant::now() + DISK_START_TIMEOUT;
                while self.buffer_on_disk() && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(50));
                }
                if self.buffer_on_disk() { return Err("The disk buffer did not stop in time".into()); }
            }
            self.rpc("bufferPaused", json!({ "paused": true, "recordingOnly": recording_only }))?;
            *self.disk.lock().unwrap() = DiskBuffer::default();
            let _ = fs::remove_dir_all(self.disk_dir());
            self.update(|s| {
                s.buffering = false;
                s.buffering_since = None;
                s.buffer_on_disk = false;
                s.recording_only = recording_only;
                s.waiting_for_signal = !recording_only;
            });
            return Ok(());
        }
        self.rpc("bufferPaused", json!({ "paused": false }))?;
        let deadline = Instant::now() + START_TIMEOUT;
        while !self.status().buffering {
            if Instant::now() > deadline {
                return Err("The replay buffer did not start".into());
            }
            thread::sleep(Duration::from_millis(100));
        }
        let ram_seconds = {
            let mut ram = self.ram.lock().unwrap();
            ram.0 = Instant::now();
            ram.1
        };
        self.update(|s| { s.waiting_for_signal = false; s.recording_only = false; });
        // The disk carries the rest of a long buffer, whether chosen or moved there when memory ran low.
        let s = self.settings.lock().unwrap().clone();
        if s.disk_buffer || ram_seconds < s.buffer_seconds {
            if self.privacy_since.lock().unwrap().is_some() {
                // Nothing worth writing until the privacy pause ends, which starts the disk.
                self.disk.lock().unwrap().paused_for_privacy = true;
            } else if let Err(e) = self.start_disk() {
                (self.on_event)(EngineEvent::Warning(format!("The buffer couldn't be kept on disk, so it's in RAM: {e}")));
                self.resize_ram(s.buffer_seconds)?;
            }
        }
        Ok(())
    }

    /// Asks the running engine for a list of devices, or a short-lived one when capture is stopped, such as
    /// while waiting for a game, so devices can still be chosen.
    fn choices(&self, cmd: &str) -> Result<Value, String> {
        if self.running.lock().unwrap().is_some() {
            if let Ok(reply) = self.rpc(cmd, json!({})) {
                return Ok(reply);
            }
        }
        self.list_without_capture(cmd, json!({}))
    }

    fn list_without_capture(&self, cmd: &str, args: Value) -> Result<Value, String> {
        // Its own folder, so its log never replaces the capture engine's.
        let config = self.home.join("engine-list");
        fs::create_dir_all(&config).map_err(|e| e.to_string())?;
        let bin = self.bin_dir();
        let mut child = Command::new(bin.join("afterclip-engine.exe"))
            .arg(&self.root)
            .arg(&config)
            .current_dir(&bin)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Could not list devices: {e}"))?;
        let mut stdin = child.stdin.take().ok_or("No engine stdin")?;
        let stdout = child.stdout.take().ok_or("No engine stdout")?;
        let commands = [json!({ "id": 1, "cmd": "listDevices", "root": self.root }), { let mut asked = args; asked["id"] = json!(2); asked["cmd"] = json!(cmd); asked }, json!({ "id": 3, "cmd": "shutdown" })];
        for command in commands {
            let _ = writeln!(stdin, "{command}");
        }
        let _ = stdin.flush();
        let (tx, rx) = channel();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Ok(reply) = serde_json::from_str::<Value>(&line) {
                    if reply["id"] == 2 {
                        let _ = tx.send(reply);
                    }
                }
            }
        });
        let reply = rx.recv_timeout(Duration::from_secs(20));
        drop(stdin);
        if reply.is_err() {
            let _ = child.kill();
        }
        thread::spawn(move || { let _ = child.wait(); });
        let reply = reply.map_err(|_| "Devices couldn't be listed".to_string())?;
        if reply["ok"].as_bool() == Some(false) {
            return Err(reply["error"].as_str().unwrap_or("Devices couldn't be listed").to_string());
        }
        Ok(reply)
    }

    /// Joins ranges of clips into a new file in Clips, losslessly. Originals are never changed.
    /// Any gains other than 100% then re-encode just those audio tracks.
    pub fn export_segments(&self, segments: &[(PathBuf, f64, f64)], gains: &[f64]) -> Result<PathBuf, String> {
        let kind = if segments.len() > 1 { "Merged" } else { "Edit" };
        let file = unique_path(&self.clips_dir().join(format!("{kind}_{}.mp4", timestamp())));
        let mut args: Vec<std::ffi::OsString> = vec!["join".into(), file.clone().into()];
        for (path, start, end) in segments {
            args.push(path.into());
            args.push(start.to_string().into());
            args.push(end.to_string().into());
        }
        let refs: Vec<&std::ffi::OsStr> = args.iter().map(|a| a.as_os_str()).collect();
        if let Err(e) = self.media(&refs, false) {
            let _ = fs::remove_file(&file);
            return Err(e);
        }
        if gains.iter().any(|g| *g != 1.0) {
            if let Err(e) = self.apply_gains(&file, gains) {
                let _ = fs::remove_file(&file);
                return Err(e);
            }
        }
        Ok(file)
    }

    pub fn chapters(&self, file: &Path) -> Result<Vec<crate::studio::Bookmark>, String> {
        let out = self.media(&["chapters".as_ref(), file.as_os_str()], true)?;
        Ok(out.lines().filter_map(|line| {
            let (time, title) = line.split_once('\t')?;
            let time: f64 = time.parse().ok()?;
            time.is_finite().then(|| crate::studio::Bookmark { time, title: title.trim().into() })
        }).collect())
    }

    /// What must match for clips to merge losslessly, and the clip's length in seconds.
    pub fn probe(&self, file: &Path) -> Result<(String, f64), String> {
        let out = self.media(&["probe".as_ref(), file.as_os_str()], true)?;
        let mut lines = out.lines();
        let signature = lines.next().unwrap_or_default().trim().to_string();
        let seconds = lines.next().and_then(|l| l.trim().parse().ok()).ok_or("Could not read the clip")?;
        Ok((signature, seconds))
    }

    /// Joins ranges of clips into `file` losslessly, in the background, so it can't compete with a game.
    pub fn join_in_background(&self, file: &Path, segments: &[(PathBuf, f64, f64)]) -> Result<(), String> {
        let mut args: Vec<std::ffi::OsString> = vec!["join".into(), file.into()];
        for (path, start, end) in segments {
            args.push(path.into());
            args.push(start.to_string().into());
            args.push(end.to_string().into());
        }
        let refs: Vec<&std::ffi::OsStr> = args.iter().map(|a| a.as_os_str()).collect();
        self.media(&refs, true).map(|_| ()).inspect_err(|_| { let _ = fs::remove_file(file); })
    }

    fn save_range(&self, output: &Path, seconds: i64) -> Result<(), String> {
        self.rpc("saveRange", json!({ "path": output, "seconds": seconds.max(0) }))
            .map(|_| ())
            .inspect_err(|_| { let _ = fs::remove_file(output); })
    }

    pub fn checkpoint_replay(&self, output: &Path, seconds: u64) -> Result<(), String> {
        let _saving = self.clip_lock.try_lock().map_err(|_| "A clip is being saved.")?;
        if !self.status().buffering { return Err("Replay buffer is not running.".into()); }
        self.save_range(output, seconds.min(i64::MAX as u64) as i64)
    }

    pub fn duration(&self, file: &Path) -> Result<f64, String> {
        let out = self.media(&["duration".as_ref(), file.as_os_str()], false)?;
        out.trim().parse().map_err(|_| format!("Could not read duration of {}", file.display()))
    }

    pub fn video_is_hdr(&self, file: &Path) -> Result<bool, String> {
        Ok(self.media(&["video-range".as_ref(), file.as_os_str()], true)?.trim() == "hdr")
    }

    /// Where a smart trim can copy instead of encode: the first and last copied keyframe, the frame rate, and how
    /// long after its decode time a keyframe is shown, which is more than 0 with B-frames.
    pub fn smart_trim_bounds(&self, file: &Path, start: f64, end: f64) -> Option<[f64; 4]> {
        let start = start.to_string();
        let end = end.to_string();
        let answer = self.media(&["smart-bounds".as_ref(), file.as_os_str(), start.as_ref(), end.as_ref()], true).ok()?;
        let mut values = answer.split_whitespace().map(|value| value.parse::<f64>().ok());
        Some([values.next()??, values.next()??, values.next()??, values.next()??])
    }

    /// Runs one afterclip-media.exe job. Background work drops in priority, so it can't compete with a game.
    fn media(&self, args: &[&std::ffi::OsStr], background: bool) -> Result<String, String> {
        let flags = CREATE_NO_WINDOW | if background { BELOW_NORMAL_PRIORITY_CLASS } else { 0 };
        let out = Command::new(self.bin_dir().join("afterclip-media.exe"))
            .args(args)
            .current_dir(self.bin_dir())
            .stdin(Stdio::null())
            .creation_flags(flags)
            .output()
            .map_err(|e| format!("Could not run the media tool: {e}"))?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).into_owned())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
        }
    }

    pub fn make_thumbnail(&self, input: &Path, output: &Path) -> Result<(), String> {
        self.media(&["thumb".as_ref(), input.as_os_str(), output.as_os_str()], true).map(|_| ())
    }

    /// A row of small frames from across a video, for scrubbing through it on hover.
    pub fn make_preview_strip(&self, input: &Path, output: &Path) -> Result<(), String> {
        let frames = PREVIEW_FRAMES.to_string();
        self.media(&["strip".as_ref(), input.as_os_str(), output.as_os_str(), frames.as_ref()], true).map(|_| ())
    }

    /// Copies a clip whose HEVC is tagged hev1 into a file beside it tagged hvc1, so Apple devices play it.
    /// Returns that copy, or None when the clip doesn't need it. In the background, so it can't compete with a game.
    pub fn retag(&self, file: &Path) -> Result<Option<PathBuf>, String> {
        let name = file.file_name().unwrap_or_default().to_string_lossy();
        // Not .mp4, so the library never lists a half-written copy.
        let temporary = file.with_file_name(format!("{name}.retagging"));
        let _ = fs::remove_file(&temporary);
        match self.media(&["retag".as_ref(), file.as_os_str(), temporary.as_os_str()], true) {
            Ok(out) if out.trim() == "retagged" => Ok(Some(temporary)),
            result => {
                let _ = fs::remove_file(&temporary);
                result.map(|_| None)
            }
        }
    }

    pub fn toggle_record(&self) -> Result<bool, String> {
        let _record_change = self.record_control.lock().unwrap();
        if self.status().recording {
            self.rpc("recordStop", json!({}))?;
            return Ok(false);
        }
        if self.status().privacy_paused { return Err("Resume privacy pause before starting a recording.".into()); }
        let (folder, prefix) = self.video_destination(self.recordings_dir(), "Recording");
        fs::create_dir_all(&folder).map_err(|e| format!("Could not create {}: {e}", folder.display()))?;
        let file = unique_path(&folder.join(format!("{prefix}_{}.mp4", timestamp())));
        *self.recording_file.lock().unwrap() = Some(file.clone());
        self.note_recording_files(None, Some(&file));
        self.marker_count.store(0, Ordering::SeqCst);
        let (split, pauseable, recording_only) = {
            let settings = self.settings.lock().unwrap();
            (settings.record_split_seconds, settings.pauseable_recording, settings.recording_only)
        };
        let started = self.rpc("recordStart", json!({
            "path": file,
            "splitSeconds": split,
            "pauseable": pauseable,
            "directory": folder,
            "format": format!("{prefix}_%CCYY-%MM-%DD_%hh-%mm-%ss"),
        }));
        if let Err(e) = started {
            *self.recording_file.lock().unwrap() = None;
            if !file.is_file() { self.note_recording_files(Some(&file), None); }
            return Err(e);
        }
        if recording_only {
            if let Err(error) = self.change_buffer_pause(true, true) {
                (self.on_event)(EngineEvent::Warning(format!("Recording started with replay buffering: {error}")));
            }
        }
        Ok(true)
    }

    fn note_recording_files(&self, finished: Option<&Path>, started: Option<&Path>) {
        if let Err(error) = self.recording_journal.change(finished, started) {
            (self.on_event)(EngineEvent::Warning(error));
        }
    }

    pub fn restore_replay_after_recording(&self) -> Result<(), String> {
        let _record_change = self.record_control.lock().unwrap();
        let status = self.status();
        if status.recording_only && !status.recording {
            self.change_buffer_pause(false, true)?;
        }
        Ok(())
    }

    pub fn toggle_privacy(&self) -> Result<bool, String> {
        let _record_change = self.record_control.lock().unwrap();
        let status = self.status();
        if status.state == "starting" { return Err("Wait for capture to finish starting.".into()); }
        let paused = !status.privacy_paused;
        if status.state == "ready" {
            // Picture and sound are blocked first, so the pause takes effect at once.
            self.rpc("capturePrivacy", json!({ "paused": paused }))?;
        }
        *self.privacy_since.lock().unwrap() = paused.then(Instant::now);
        if !paused { self.ram.lock().unwrap().0 = Instant::now(); }
        self.update(|s| {
            s.privacy_paused = paused;
            if !paused && s.buffering { s.buffering_since = Some(crate::now_ms() as u128); }
        });
        if status.state == "ready" {
            if paused { self.stop_disk_for_privacy(); } else { self.restart_disk_after_privacy(); }
        }
        Ok(paused)
    }

    /// The disk stops writing blank footage during a privacy pause. The files it already has stay, so a clip
    /// longer than RAM can still reach back to before the pause.
    fn stop_disk_for_privacy(&self) {
        let _one_at_a_time = self.clip_lock.lock().unwrap();
        if !self.buffer_on_disk() { return; }
        if let Err(error) = self.rpc("diskStop", json!({})) {
            (self.on_event)(EngineEvent::Warning(format!("The buffer on disk kept running during the privacy pause: {error}")));
            return;
        }
        let deadline = Instant::now() + DISK_START_TIMEOUT;
        while self.buffer_on_disk() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(50));
        }
        let mut disk = self.disk.lock().unwrap();
        if disk.active { return; }
        disk.paused_for_privacy = true;
        if let Some(last) = disk.current.take().filter(|path| path.is_file()) {
            disk.finished.push(DiskSegment::new(last, 0.0, Instant::now()));
        }
    }

    /// Like RAM, the disk starts empty after a privacy pause, so no clip joins footage from either side of it.
    fn restart_disk_after_privacy(&self) {
        let _one_at_a_time = self.clip_lock.lock().unwrap();
        {
            let mut disk = self.disk.lock().unwrap();
            if !disk.paused_for_privacy { return; }
            *disk = DiskBuffer::default();
        }
        let _ = fs::remove_dir_all(self.disk_dir());
        if let Err(error) = self.start_disk() {
            let buffer_seconds = self.settings.lock().unwrap().buffer_seconds;
            (self.on_event)(EngineEvent::Warning(format!("The buffer couldn't be kept on disk, so it's in RAM: {error}")));
            if let Err(error) = self.resize_ram(buffer_seconds) {
                (self.on_event)(EngineEvent::Warning(format!("The replay buffer couldn't grow back after the privacy pause: {error}")));
            }
        }
    }

    pub fn pause_recording(&self) -> Result<(), String> {
        let status = self.status();
        if !status.recording || !status.can_pause_recording {
            return Err("Enable recording pause in Video settings before starting a recording.".into());
        }
        let paused = !status.recording_paused;
        self.rpc("recordPause", json!({ "paused": paused }))?;
        self.update(|s| { if s.recording { s.recording_paused = paused; } });
        Ok(())
    }

    /// Drops a chapter into the running recording, named after its number unless it has a label. Returns its number.
    pub fn add_marker(&self, label: Option<&str>) -> Result<u64, String> {
        let number = self.marker_count.load(Ordering::SeqCst) + 1;
        let name = match label.map(str::trim).filter(|l| !l.is_empty()) {
            Some(label) => format!("{label} ({number})"),
            None => format!("Marker {number}"),
        };
        self.rpc("marker", json!({ "name": name }))?;
        self.marker_count.store(number, Ordering::SeqCst);
        Ok(number)
    }

    pub fn set_clean_mic(&self, on: bool) -> Result<(), String> {
        if self.rpc("cleanMic", json!({ "on": on }))?["filters"].as_i64().unwrap_or(0) == 0 {
            return Err("No mic is set. Tick Mute key on your mic in Settings.".into());
        }
        Ok(())
    }

    /// Changes one source's volume straight away. Index -1 is game audio.
    pub fn set_volume(&self, index: i64, volume: f64) -> Result<(), String> {
        self.rpc("volume", json!({ "index": index, "volume": volume })).map(|_| ())
    }

    pub fn set_meters(&self, on: bool) -> Result<(), String> {
        self.rpc("meters", json!({ "on": on })).map(|_| ())
    }

    pub fn levels(&self) -> Result<Value, String> {
        self.rpc("levels", json!({})).map(|m| m["levels"].clone())
    }

    pub fn stats(&self) -> Result<Value, String> {
        self.rpc("stats", json!({}))
    }

    /// Stops trying to hook the game, which goes on recording its monitor. `exe` says which game, for the log.
    pub fn stop_hooking(&self, exe: &str) -> Result<(), String> {
        let reason = format!("{exe} did not produce video, so its monitor is recorded until it opens again");
        self.rpc("gameOff", json!({ "reason": reason })).map(|_| ())
    }

    /// Records the primary monitor, with game capture off.
    pub fn capture_desktop(&self) -> Result<(), String> {
        self.rpc("gameOff", json!({}))?;
        self.rpc("display", json!({ "hasOrigin": false }))?;
        self.set_display_visible(true)
    }

    /// Tries to hook a fullscreen app, recording its monitor underneath until the hook lands or if it never does.
    pub fn capture_app(&self, app: &FullscreenApp) -> Result<(), String> {
        self.rpc("display", json!({ "hasOrigin": true, "x": app.monitor_left, "y": app.monitor_top }))?;
        self.set_display_visible(true)?;
        self.rpc("game", json!({
            "window": window_match(app),
            "pid": app.pid,
            "privacy": self.privacy_for(&app.exe),
            // Veyra presents a processed window. Capture it through Windows without injecting a game hook.
            "preferWindowCapture": app.exe.eq_ignore_ascii_case("veyra_qml_ui.exe"),
        })).map(|_| ())
    }

    pub fn privacy_for(&self, exe: &str) -> bool {
        self.current_settings().game_profiles.iter().any(|profile| profile.capture_privacy && profile.exe.eq_ignore_ascii_case(exe))
    }

    pub fn set_game_privacy(&self, pid: u32, enabled: bool) -> Result<(), String> {
        self.rpc("gamePrivacy", json!({ "pid": pid, "privacy": enabled })).map(|_| ())
    }

    /// Display capture is the costliest source, so it stays off while a hooked game covers it.
    pub fn set_display_visible(&self, visible: bool) -> Result<(), String> {
        self.rpc("displayVisible", json!({ "visible": visible })).map(|_| ())
    }

    pub fn is_app_hooked(&self) -> Result<bool, String> {
        Ok(self.rpc("hooked", json!({}))?["hooked"].as_bool().unwrap_or(false))
    }
}

pub(crate) fn game_label(title: &str) -> String {
    let short = unversioned_game_title(title).split_whitespace().collect::<Vec<_>>().join(" ");
    if short == title {
        return short;
    }
    crate::library::clean_file_stem(&short).unwrap_or_else(|_| title.to_string())
}

/// A file name for a window title: the title without a live frame-rate readout, and with single spaces.
/// Versions stay, since they tell files apart when game folders are off.
fn file_title(title: &str) -> String {
    let short = without_frame_rate(title).split_whitespace().collect::<Vec<_>>().join(" ");
    crate::library::clean_file_stem(&short).unwrap_or_else(|_| title.to_string())
}

/// The title before `index`, without the separators that came before a version or readout.
fn name_before(title: &str, index: usize) -> Option<&str> {
    let name = title[..index].trim_end_matches(|c: char| c.is_whitespace() || matches!(c, '.' | '-' | '–' | '—' | '|' | ',' | ':' | '(' | '['));
    (!name.is_empty()).then_some(name)
}

pub(crate) fn without_frame_rate(title: &str) -> &str {
    title.match_indices(char::is_whitespace)
        .find_map(|(index, _)| starts_frame_rate(title[index..].split_whitespace()).then(|| name_before(title, index)).flatten())
        .unwrap_or(title)
}

/// Window titles can end with a version, a live frame-rate readout, or both.
fn unversioned_game_title(title: &str) -> &str {
    for (index, _) in title.match_indices(char::is_whitespace) {
        if starts_frame_rate(title[index..].split_whitespace()) {
            if let Some(name) = name_before(title, index) {
                return name;
            }
        }
        let mut suffix = title[index..].split_whitespace();
        let Some(word) = suffix.next() else { break; };
        let word = word.strip_prefix('(').and_then(|rest| rest.strip_suffix(')')).unwrap_or(word);
        // A bare number or two-part decimal can be part of the game's name, as in DiRT Rally 2.0.
        let (version, min_parts) = match word.strip_prefix(['v', 'V']) {
            Some(version) => (version, 2),
            None => (word, 3),
        };
        let core = version.split(['-', '+']).next().unwrap_or_default();
        let mut parts = core.split('.');
        if parts.clone().count() < min_parts || !parts.all(|part| {
            !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit())
        }) {
            continue;
        }

        if suffix.clone().next().is_none() || starts_frame_rate(suffix) {
            if let Some(name) = name_before(title, index) {
                return name;
            }
        }
    }
    title
}

/// Whether these words begin a live readout: "58 fps 17.2 ms/frame", "58fps", "[58 FPS]", "| 58 FPS" or "FPS: 58".
fn starts_frame_rate<'a>(words: impl Iterator<Item = &'a str>) -> bool {
    let words: Vec<&str> = words.take(4)
        .map(|word| word.trim_matches(|c: char| matches!(c, '[' | ']' | '(' | ')' | '{' | '}' | '|' | ',')))
        .filter(|word| !word.is_empty())
        .take(2)
        .collect();
    let rate = |word: &str| word.parse::<f32>().is_ok_and(|rate| rate.is_finite() && rate >= 0.0);
    let fps = |word: &str| word.eq_ignore_ascii_case("fps");
    let glued = |word: &str| word.len() > 3 && word.is_char_boundary(word.len() - 3)
        && fps(&word[word.len() - 3..]) && rate(&word[..word.len() - 3]);
    let Some(first) = words.first().copied() else { return false; };
    let second = words.get(1).copied().unwrap_or_default();
    (rate(first) && fps(second))
        || glued(first)
        // A label only with a colon or equals sign, so a name like "Retro FPS 2" is left alone.
        || (first.strip_suffix([':', '=']).is_some_and(fps) && rate(second))
        || first.split_once([':', '=']).is_some_and(|(unit, number)| fps(unit) && rate(number))
}

/// The title:class:exe string OBS's capture sources use to find a window.
fn window_match(app: &FullscreenApp) -> String {
    let encode = |s: &str| s.replace('#', "#22").replace(':', "#3A");
    format!("{}:{}:{}", encode(&app.title), encode(&app.window_class), encode(&app.exe))
}

/// What a shared copy's audio is made of.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ShareAudio {
    /// Audio tracks to mix, counted from 0, which is the main mix. Empty means the main mix alone.
    pub tracks: Vec<usize>,
    /// Evens out the volume, so a quiet clip comes out as loud as others.
    pub even: bool,
}

impl ShareAudio {
    fn args(&self) -> Vec<String> {
        let mut args = Vec::new();
        if !self.tracks.is_empty() {
            args.push(format!("--tracks={}", self.tracks.iter().map(usize::to_string).collect::<Vec<_>>().join(",")));
        }
        if self.even {
            args.push("--even".into());
        }
        args
    }
}

/// DirectShow device IDs contain the escaped name followed by a colon and the device path.
pub(crate) fn directshow_device_name(id: &str) -> &str {
    id.split_once(':').map_or(id, |(name, _)| name)
}

pub(crate) fn card_model(device: &str) -> String {
    let model = directshow_device_name(device).replace("#3A", ":").replace("#22", "#");
    crate::library::clean_file_stem(&model).ok()
        .filter(|name| !name.ends_with('.'))
        .unwrap_or_else(|| crate::capture::CARD_NAME.into())
}

/// The Windows recording device that is the capture card's DirectShow audio device, by name, or "" for none.
/// DirectShow puts an instance number before the device's own name, as "Elgato 4K X (2- Elgato 4K X)", where
/// Windows lists "Elgato 4K X (Elgato 4K X)". Its id is the DirectShow name, a colon and a path.
fn card_sound_device(dshow_id: &str, inputs: Option<&[(String, String)]>) -> String {
    let name = directshow_device_name(dshow_id);
    let windows_name = match name.split_once(" (") {
        Some((before, rest)) => {
            let digits = rest.chars().take_while(char::is_ascii_digit).count();
            match rest[digits..].strip_prefix("- ") {
                Some(own) if digits > 0 => format!("{before} ({own}"),
                _ => name.to_string(),
            }
        }
        None => name.to_string(),
    };
    let found = inputs.unwrap_or_default().iter().filter(|(_, n)| *n == windows_name).collect::<Vec<_>>();
    // Two cards of the same model would have the same name, and which is which can't be told from it.
    match found.as_slice() {
        [(id, _)] if !name.is_empty() => id.clone(),
        _ => String::new(),
    }
}

/// The RAM buffer's size cap, which must not cut it short, so it leaves headroom over the estimate.
fn buffer_max_mb(seconds: i64, bitrate_kbps: i64, budget_mb: i64) -> i64 {
    let automatic = estimate_buffer_mb(seconds, bitrate_kbps) * 3 / 2 + 64;
    if budget_mb == 0 { automatic } else { automatic.min(budget_mb) }
}

/// The folder a file is in, for copies made from it.
fn beside(file: &Path, fallback: &Path) -> PathBuf {
    file.parent().map(Path::to_path_buf).unwrap_or_else(|| fallback.to_path_buf())
}

pub(crate) fn timestamp() -> String {
    chrono::Local::now().format("%Y-%m-%d_%H-%M-%S").to_string()
}

pub(crate) fn unique_path(file: &Path) -> PathBuf {
    let dir = file.parent().unwrap_or(Path::new("."));
    let stem = file.file_stem().unwrap_or_default().to_string_lossy().into_owned();
    let ext = file.extension().unwrap_or_default().to_string_lossy().into_owned();
    let mut candidate = file.to_path_buf();
    let mut n = 2;
    while candidate.exists() {
        candidate = dir.join(format!("{stem}_{n}.{ext}"));
        n += 1;
    }
    candidate
}

/// Moves a file, falling back to copy and delete when the rename crosses drives.
fn move_file(from: &Path, to: &Path) -> Result<(), String> {
    if fs::rename(from, to).is_ok() {
        return Ok(());
    }
    fs::copy(from, to).map_err(|e| format!("Could not save clip: {e}"))?;
    let _ = fs::remove_file(from);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn game_folders_ignore_versions_and_live_frame_rates() {
        let root = PathBuf::from("output");
        let mut settings = Settings::defaults(&root, 1920, 1080);
        settings.game_folders = true;
        let engine = Engine::new(root.clone(), root, settings.clone(), Box::new(|_| {}));
        for (title, folder) in [
            ("Veyra 2.2.3", "Veyra"),
            ("Veyra 2.2.5", "Veyra"),
            ("Americas  LarpCity v1.2.6-rc.1 60 fps 16.7 ms/frame 11 draws/frame", "Americas LarpCity"),
            ("Americas  LarpCity v1.2.6-rc.1 60 fps 16.7 ms/frame 90 draws/frame", "Americas LarpCity"),
            ("Americas  LarpCity v1.3.0 15 fps 68.3 ms/frame 1 draws/frame", "Americas LarpCity"),
            ("Americas  LarpCity v1.3.0 51 fps 19.6 ms/frame 11 draws/frame", "Americas LarpCity"),
            ("Americas  LarpCity", "Americas LarpCity"),
            ("Americas larp 58 fps 17.2 ms/frame 11 draws/frame", "Americas larp"),
            ("Americas  LarpCity 60 FPS", "Americas LarpCity"),
            ("Veyra - 144 fps", "Veyra"),
            ("60 fps", "60 fps"),
            ("Veyra 144fps", "Veyra"),
            ("Veyra [144 FPS]", "Veyra"),
            ("Veyra | 144 FPS | 6.9 ms", "Veyra"),
            ("Veyra (FPS: 144)", "Veyra"),
            ("Veyra FPS=144", "Veyra"),
            ("Veyra v2.2 | FPS: 144", "Veyra"),
            ("Retro FPS 2", "Retro FPS 2"),
            ("Ultimate FPS", "Ultimate FPS"),
            ("Example Game - (V1.2+build.5)", "Example Game"),
            ("Half-Life 2", "Half-Life 2"),
            ("DiRT Rally 2.0", "DiRT Rally 2.0"),
            ("Game v1.2 Deluxe Edition", "Game v1.2 Deluxe Edition"),
            ("CaptureCard", "CaptureCard"),
            ("CON v1.2.3", "CON v1.2.3"),
        ] {
            engine.set_game(Some(title.into()));
            for (base, fallback) in [(engine.clips_dir(), "Clip"), (engine.recordings_dir(), "Recording")] {
                let (destination, _) = engine.video_destination(base.clone(), fallback);
                assert_eq!(destination, base.join(folder), "{title}");
            }
        }

        engine.set_game(None);
        assert_eq!(engine.video_destination(engine.clips_dir(), "Clip"), (engine.clips_dir(), "Clip".into()));
        settings.game_folders = false;
        engine.use_settings(settings);
        engine.set_game(Some("Veyra 2.2.5".into()));
        assert_eq!(engine.video_destination(engine.clips_dir(), "Clip"), (engine.clips_dir(), "Veyra 2.2.5".into()));
    }

    #[test]
    fn file_names_keep_versions_but_not_live_frame_rates() {
        let root = PathBuf::from("output");
        let engine = Engine::new(root.clone(), root, Settings::defaults(Path::new("output"), 1920, 1080), Box::new(|_| {}));
        for (title, name) in [
            ("Americas larp 58 fps 17.2 ms/frame 11 draws/frame", "Americas larp"),
            ("Americas  LarpCity v1.3.0 51 fps 19.6 ms/frame 11 draws/frame", "Americas LarpCity v1.3.0"),
            ("Veyra 2.2.5", "Veyra 2.2.5"),
            ("60 fps", "60 fps"),
        ] {
            engine.set_game(Some(title.into()));
            assert_eq!(engine.video_destination(engine.clips_dir(), "Clip").1, name, "{title}");
        }
    }

    #[test]
    fn game_folders_follow_the_program_unless_grouping_by_title() {
        let root = PathBuf::from("output");
        let mut settings = Settings::defaults(&root, 1920, 1080);
        settings.game_folders = true;
        assert!(settings.groups_by_program(), "grouping by program is the default");
        let engine = Engine::new(root.clone(), root, settings.clone(), Box::new(|_| {}));
        engine.set_program_names([("larpcity.exe".to_string(), "Americas LarpCity".to_string())].into());
        let place = |title: &str, exe: Option<&str>| {
            engine.set_game(Some(title.into()));
            engine.set_program(exe.map(str::to_string));
            engine.video_destination(engine.clips_dir(), "Clip")
        };
        let (folder, name) = place("Americas larp 58 fps 17.2 ms/frame", Some("LarpCity.exe"));
        assert_eq!((folder, name.as_str()), (engine.clips_dir().join("Americas LarpCity"), "Americas larp"));
        assert_eq!(place("Americas larp", Some("other.exe")).0, engine.clips_dir().join("Americas larp"), "an unknown program");
        assert_eq!(place("Americas larp", None).0, engine.clips_dir().join("Americas larp"), "no program");

        settings.group_by = "title".into();
        engine.use_settings(settings);
        assert_eq!(place("Americas larp", Some("larpcity.exe")).0, engine.clips_dir().join("Americas larp"));
    }

    #[test]
    fn videos_use_the_active_cards_model_for_the_folder_and_filename() {
        let root = PathBuf::from("output");
        let mut settings = Settings::defaults(&root, 1920, 1080);
        settings.game_folders = true;
        settings.capture_card = true;
        settings.capture_card_device = r"Elgato 4K X:\\?\usb#22vid_0fd9".into();
        let engine = Engine::new(root.clone(), root, settings.clone(), Box::new(|_| {}));
        for (base, fallback) in [(engine.clips_dir(), "Clip"), (engine.recordings_dir(), "Recording")] {
            assert_eq!(engine.video_destination(base.clone(), fallback), (base.join("Elgato 4K X"), "Elgato 4K X".into()));
        }

        settings.capture_card_device = "Card #222#3A 100%:path".into();
        engine.use_settings(settings.clone());
        assert_eq!(engine.video_destination(engine.recordings_dir(), "Recording"),
            (engine.recordings_dir().join("Card #2 100"), "Card #2 100".into()));
        settings.game_folders = false;
        engine.use_settings(settings.clone());
        assert_eq!(engine.video_destination(engine.recordings_dir(), "Recording"), (engine.recordings_dir(), "Card #2 100".into()));

        settings.game_folders = true;
        for device in [" :path", ".. .:path"] {
            settings.capture_card_device = device.into();
            engine.use_settings(settings.clone());
            let card = crate::capture::CARD_NAME;
            assert_eq!(engine.video_destination(engine.clips_dir(), "Clip"), (engine.clips_dir().join(card), card.into()));
        }

        settings.record_this_pc = true;
        engine.use_settings(settings);
        assert_eq!(engine.video_destination(engine.recordings_dir(), "Recording"), (engine.recordings_dir(), "Recording".into()));
        engine.set_game(Some("Example Game".into()));
        assert_eq!(engine.video_destination(engine.clips_dir(), "Clip"), (engine.clips_dir().join("Example Game"), "Example Game".into()));
    }

    #[test]
    fn the_cards_sound_is_found_among_windows_recording_devices() {
        let inputs = vec![
            ("{mic}".to_string(), "Microphone (USB)".to_string()),
            ("{4kx}".to_string(), "Elgato 4K X (Elgato 4K X)".to_string()),
        ];
        assert_eq!(card_sound_device("Elgato 4K X (2- Elgato 4K X):", Some(&inputs)), "{4kx}");
        assert_eq!(card_sound_device("Elgato 4K X (Elgato 4K X):", Some(&inputs)), "{4kx}", "without an instance number");
        assert_eq!(card_sound_device("Other Card (3- Other Card):", Some(&inputs)), "", "not listed: the card's own sound");
        assert_eq!(card_sound_device("", Some(&inputs)), "");
        assert_eq!(card_sound_device("Elgato 4K X (2- Elgato 4K X):", None), "", "Windows not asked");
        let twins = [inputs.clone(), vec![("{4kx2}".to_string(), "Elgato 4K X (Elgato 4K X)".to_string())]].concat();
        assert_eq!(card_sound_device("Elgato 4K X (2- Elgato 4K X):", Some(&twins)), "", "two of the same card can't be told apart");
    }
}
