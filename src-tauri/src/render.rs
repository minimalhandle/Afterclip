use super::*;
use std::ffi::OsString;
use std::os::windows::process::CommandExt;

#[derive(Deserialize)]
pub struct Export {
    file: String,
    start: f64,
    end: f64,
    blur: Option<Blur>,
    audio: Option<AudioEdit>,
    vertical: bool,
}

#[derive(Deserialize)]
struct Blur {
    rect: [f64; 4],
    from: f64,
    to: f64,
}

#[derive(Deserialize)]
struct AudioEdit {
    track: Option<usize>,
    bleep: bool,
    from: f64,
    to: f64,
}

#[derive(Deserialize, Serialize)]
pub struct AngleCut {
    time: f64,
    angle: u8,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AngleExport {
    file: String,
    start: f64,
    end: f64,
    offset: f64,
    cuts: Vec<AngleCut>,
    continuous_audio: bool,
}

struct WorkDir(PathBuf);

impl WorkDir {
    fn create(core: &Core) -> Result<Self, String> {
        let path = core.engine.scratch_file("render")?;
        fs::create_dir(&path).map_err(|e| e.to_string())?;
        Ok(Self(path))
    }
    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for WorkDir {
    fn drop(&mut self) {
        if let Ok(entries) = fs::read_dir(&self.0) {
            for entry in entries.flatten() {
                let _ = fs::remove_file(entry.path());
            }
        }
        let _ = fs::remove_dir(&self.0);
    }
}

/// Runs the editor's ffmpeg. A hardware encode that fails, such as when other apps hold every encoder session, is
/// tried once more on the CPU.
fn ffmpeg(core: &Core, folder: &WorkDir, args: &[OsString]) -> Result<(), String> {
    match (run_ffmpeg(core, folder, args), software_fallback(args)) {
        (Err(error), Some((at, length, software))) => {
            core.log_ui(&format!("the graphics card's encoder failed, so the export runs on the CPU: {error}"));
            let mut retry = args.to_vec();
            retry.splice(at..at + length, software.iter().map(OsString::from));
            run_ffmpeg(core, folder, &retry)
        }
        (result, _) => result,
    }
}

fn run_ffmpeg(core: &Core, folder: &WorkDir, args: &[OsString]) -> Result<(), String> {
    let local = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../vendor/studio/ffmpeg.exe");
    let binary = core
        .app
        .path()
        .resource_dir()
        .ok()
        .map(|folder| strip_verbatim(folder).join("studio/ffmpeg.exe"))
        .filter(|path| path.is_file())
        .unwrap_or(local);
    let output = Command::new(binary)
        .current_dir(&folder.0)
        .creation_flags(0x0800_4000)
        .args([
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-filter_threads",
            "2",
            "-filter_complex_threads",
            "2",
        ])
        .args(args)
        .output()
        .map_err(|e| format!("Couldn't start the editor export tool: {e}"))?;
    if output.status.success() {
        return Ok(());
    }
    let message = String::from_utf8_lossy(&output.stderr);
    Err(message.lines().take(3).collect::<Vec<_>>().join(" "))
}

fn push(args: &mut Vec<OsString>, values: &[&str]) {
    args.extend(values.iter().map(OsString::from));
}

const X264: &[&str] = &["-c:v", "libx264", "-threads:v", "4", "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p"];
const X265_HDR: &[&str] = &["-c:v", "libx265", "-threads:v", "4", "-x265-params", "pools=4:frame-threads=2", "-preset",
    "fast", "-crf", "19", "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1"];
const GPU_H264: [&[&str]; 3] = [
    &["-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "24", "-b:v", "0", "-spatial-aq", "1", "-pix_fmt", "yuv420p"],
    &["-c:v", "h264_amf", "-quality", "quality", "-rc", "cqp", "-qp_i", "20", "-qp_p", "22", "-qp_b", "24", "-pix_fmt", "yuv420p"],
    &["-c:v", "h264_qsv", "-preset", "medium", "-global_quality", "21", "-pix_fmt", "nv12"],
];
const GPU_HDR: [&[&str]; 1] = [&["-c:v", "hevc_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "21", "-b:v", "0",
    "-profile:v", "main10", "-pix_fmt", "p010le", "-tag:v", "hvc1"]];

/// The first hardware encoder that opens on this PC, found once per run with a tiny encode.
fn working_gpu(core: &Core, hdr: bool) -> Option<&'static [&'static str]> {
    static H264: OnceLock<Option<&'static [&'static str]>> = OnceLock::new();
    static HDR: OnceLock<Option<&'static [&'static str]>> = OnceLock::new();
    let (cell, choices): (_, &[&'static [&'static str]]) = if hdr { (&HDR, &GPU_HDR) } else { (&H264, &GPU_H264) };
    *cell.get_or_init(|| {
        let folder = WorkDir::create(core).ok()?;
        choices.iter().copied().find(|encoder| {
            let mut args = Vec::new();
            push(&mut args, &["-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30", "-frames:v", "3"]);
            push(&mut args, encoder);
            push(&mut args, &["-f", "null", "-"]);
            run_ffmpeg(core, &folder, &args).is_ok()
        })
    })
}

/// Exports use the graphics card's encoder when nothing else needs it, which is several times faster than the CPU
/// and leaves the processor free. During a game or a recording the card is busy, so the CPU encodes instead.
fn video_encoder(core: &Core, args: &mut Vec<OsString>, hdr: bool) {
    let software = if hdr { X265_HDR } else { X264 };
    let gpu = if on_game_or_recording(core) { None } else { working_gpu(core, hdr) };
    let chosen = gpu.unwrap_or(software);
    core.log_ui(&format!("export encodes with {}", chosen[1]));
    push(args, chosen);
}

/// Where these arguments name a hardware encoder: its position, length and the software encoder to use instead.
fn software_fallback(args: &[OsString]) -> Option<(usize, usize, &'static [&'static str])> {
    let choices = GPU_H264.iter().map(|gpu| (*gpu, X264)).chain(GPU_HDR.iter().map(|gpu| (*gpu, X265_HDR)));
    choices.into_iter().find_map(|(gpu, software)| {
        let at = args.windows(gpu.len()).position(|window| window.iter().zip(gpu).all(|(a, b)| a == b))?;
        Some((at, gpu.len(), software))
    })
}

pub(crate) fn recover_recording_file(core: &Core, source: &Path) -> Result<PathBuf, String> {
    let folder = WorkDir::create(core)?;
    let mut args = Vec::new();
    push(&mut args, &["-fflags", "+discardcorrupt+genpts", "-i"]);
    args.push(source.into());
    push(&mut args, &["-map", "0:v", "-map", "0:a?", "-c", "copy", "-map_metadata", "0", "-map_chapters", "0",
        "-abort_on", "empty_output_stream", "-movflags", "+faststart", "recovered.mp4"]);
    ffmpeg(core, &folder, &args).map_err(|error| format!("Couldn't recover this recording: {error}"))?;
    let output = folder.path("recovered.mp4");
    if !core.engine.duration(&output).is_ok_and(|duration| duration.is_finite() && duration > 0.0) {
        return Err("The recording did not contain playable video.".into());
    }
    let recordings = core.engine.recordings_dir();
    fs::create_dir_all(&recordings).map_err(|error| error.to_string())?;
    let stem = source.file_stem().unwrap_or_default().to_string_lossy();
    let saved = engine::unique_path(&recordings.join(format!("{}_recovered.mp4", stem.chars().take(90).collect::<String>())));
    win32::move_without_replace(&output, &saved).map_err(|error| error.to_string())?;
    Ok(saved)
}

fn finish(core: &Shared, source: &Path, label: &str, rendered: &Path) -> Result<String, String> {
    let output = publish(core, source, label, rendered)?;
    let _ = core.app.emit("studio-import", 1);
    Ok(output.to_string_lossy().into_owned())
}

fn publish(core: &Core, source: &Path, label: &str, rendered: &Path) -> Result<PathBuf, String> {
    let clips = core.engine.clips_dir();
    fs::create_dir_all(&clips).map_err(|e| e.to_string())?;
    let stem = source.file_stem().unwrap_or_default().to_string_lossy();
    let stem: String = stem.chars().take(90).collect();
    let scratch = core.engine.scratch_file("edit")?;
    let id = scratch.file_name().unwrap_or_default().to_string_lossy();
    let output = clips.join(format!("{stem}_{label}_{id}.mp4"));
    fs::rename(rendered, &output).map_err(|e| e.to_string())?;
    Ok(output)
}

/// Splices closed H.264 GOPs with re-encoded boundary frames and one continuous audio encode.
fn smart_trim(core: &Core, folder: &WorkDir, file: &Path, start: f64, end: f64, tracks: usize) -> Option<PathBuf> {
    let [middle_start, middle_end, fps, delay] = core.engine.smart_trim_bounds(file, start, end)?;
    if !fps.is_finite() || !(1.0..=240.0).contains(&fps) { return None; }
    // A keyframe with B-frames is decoded a few frames before it's shown. The encoded ends have no B-frames, so
    // their decode times move back by the same amount, or decode times would go backwards where pieces meet.
    let delay_frames = (delay * fps).round();
    if !delay.is_finite() || delay < 0.0 || (delay * fps - delay_frames).abs() > 0.01 || delay_frames > 16.0 { return None; }
    let first_frame = (start * fps - 1e-6).ceil();
    let end_frame = (end * fps - 1e-6).ceil();
    let left_frames = (middle_start * fps).round() - first_frame;
    let right_frames = end_frame - (middle_end * fps).round();
    if left_frames < 1.0 || right_frames < 1.0 { return None; }
    let start = first_frame / fps;
    let duration = (end_frame - first_frame) / fps;
    let timing = |value: f64| format!("{value:.9}");
    for (name, from, frames) in [("first.ts", start, left_frames), ("last.ts", middle_end, right_frames)] {
        let mut args = Vec::new();
        push(&mut args, &["-xerror", "-ss", &timing(from), "-i"]);
        args.push(file.into());
        push(&mut args, &["-map", "0:v:0", "-frames:v", &frames.to_string(), "-an"]);
        push(&mut args, X264);
        push(&mut args, &["-bf", "0", "-x264-params", "repeat-headers=1:sps-id=31"]);
        if delay_frames > 0.0 {
            push(&mut args, &["-bsf:v", &format!("setts=dts=DTS-round({}/TB)", timing(delay))]);
        }
        push(&mut args, &["-f", "mpegts", name]);
        ffmpeg(core, folder, &args).ok()?;
    }
    // Counted in frames, not time: from an IDR frame, the next this many samples are exactly the frames shown
    // before the last keyframe, B-frames or not. The seek lands a moment after the keyframe so rounding can't
    // move it back a whole GOP.
    let middle_frames = ((middle_end - middle_start) * fps).round();
    let middle_duration = middle_frames / fps;
    let mut args = Vec::new();
    push(&mut args, &["-xerror", "-ss", &timing(middle_start + 0.25 / fps), "-i"]);
    args.push(file.into());
    push(&mut args, &["-frames:v", &middle_frames.to_string(), "-map", "0:v:0", "-c:v", "copy", "-an",
        "-bsf:v", "h264_mp4toannexb", "-f", "mpegts", "middle.ts"]);
    ffmpeg(core, folder, &args).ok()?;
    let pieces = format!("ffconcat version 1.0\nfile first.ts\nduration {}\nfile middle.ts\nduration {}\nfile last.ts\n",
        timing(left_frames / fps), timing(middle_duration));
    fs::write(folder.path("smart.ffconcat"), pieces).ok()?;
    let mut args = Vec::new();
    push(&mut args, &["-xerror", "-f", "concat", "-safe", "1", "-i", "smart.ffconcat", "-ss", &timing(start), "-i"]);
    args.push(file.into());
    push(&mut args, &["-map", "0:v:0", "-map", "1:a?", "-map_chapters", "-1", "-c:v", "copy", "-tag:v", "avc3",
        "-c:a", "aac", "-b:a", "192k", "-t", &timing(duration)]);
    for track in 0..tracks {
        push(&mut args, &[&format!("-map_metadata:s:a:{track}"), &format!("1:s:a:{track}")]);
    }
    push(&mut args, &["-abort_on", "empty_output_stream", "-movflags", "+faststart", "smart.mp4"]);
    ffmpeg(core, folder, &args).ok()?;
    let output = folder.path("smart.mp4");
    let actual = core.engine.duration(&output).ok()?;
    ((actual - duration).abs() < 2.0 / fps + 0.025).then_some(output)
}

/// Re-encodes video so the first frame can be chosen independently of keyframes. Each audio track keeps its
/// own channel layout and gain. Reels use a single encode to avoid timestamp gaps at segment boundaries.
pub(crate) fn precise(
    core: &Core,
    segments: &[(PathBuf, f64, f64)],
    gains: &[f64],
    destination: Option<PathBuf>,
) -> Result<PathBuf, String> {
    precise_with_effects(core, segments, gains, destination, &[])
}

pub(crate) fn precise_with_effects(
    core: &Core,
    segments: &[(PathBuf, f64, f64)],
    gains: &[f64],
    destination: Option<PathBuf>,
    effects: &[(f64, f64)],
) -> Result<PathBuf, String> {
    let _job = core.analysis_lock.try_lock().map_err(|_| "Another export or analysis is running.")?;
    let (first, _, _) = segments.first().ok_or("Add a clip first.")?;
    let tracks = core.engine.track_count(first)? as usize;
    let hdr = core.engine.video_is_hdr(first)?;
    let (first_format, first_duration) = core.engine.probe(first)?;
    let audio: Vec<_> = (0..tracks).filter_map(|track| {
        let gain = gains.get(track).copied().unwrap_or(1.0).clamp(0.0, 2.0);
        (gain > 0.0).then_some((track, gain))
    }).collect();
    let folder = WorkDir::create(core)?;
    if let [(file, start, end)] = segments {
        let end = if *end < 0.0 { first_duration } else { end.min(first_duration) };
        if !hdr && start.is_finite() && *start >= 0.0 && end.is_finite() && end > *start
            && gains.iter().all(|gain| *gain == 1.0) && effects.iter().all(|effect| *effect == (1.0, 0.0)) {
            if let Some(output) = smart_trim(core, &folder, file, *start, end, tracks) {
                if let Some(destination) = destination {
                    fs::rename(output, &destination).map_err(|error| error.to_string())?;
                    return Ok(destination);
                }
                return publish(core, first, "precise", &output);
            }
        }
    }
    let mut args = Vec::new();
    let mut filters = String::new();
    let mut inputs = String::new();
    for (index, (file, start, end)) in segments.iter().enumerate() {
        let duration = if index == 0 { first_duration } else {
            let (format, duration) = core.engine.probe(file)?;
            if format != first_format || core.engine.video_is_hdr(file)? != hdr {
                return Err("Choose clips with matching video and audio formats for a precise reel.".into());
            }
            duration
        };
        let end = if *end < 0.0 { duration } else { end.min(duration) };
        if !start.is_finite() || !end.is_finite() || *start < 0.0 || end <= *start {
            return Err("Choose a valid trim range.".into());
        }
        let length = format!("{:.6}", end - start);
        push(&mut args, &["-ss", &start.to_string(), "-t", &length, "-i"]);
        args.push(file.as_os_str().into());
        let (speed, freeze) = effects.get(index).copied().unwrap_or((1.0, 0.0));
        let output_length = (end - start) / speed + freeze;
        let hold = if freeze > 0.0 { format!(",tpad=stop_mode=clone:stop_duration={freeze}") } else { String::new() };
        filters.push_str(&format!("[{index}:v:0]setpts=(PTS-STARTPTS)/{speed}{hold}[v{index}];"));
        inputs.push_str(&format!("[v{index}]"));
        for (track, gain) in &audio {
            let tempo = match speed { 0.25 => "atempo=0.5,atempo=0.5,", 0.5 => "atempo=0.5,", 0.75 => "atempo=0.75,", _ => "" };
            filters.push_str(&format!("[{index}:a:{track}]asetpts=PTS-STARTPTS,{tempo}volume={gain},apad=whole_dur={output_length},atrim=duration={output_length}[a{index}_{track}];"));
            inputs.push_str(&format!("[a{index}_{track}]"));
        }
    }
    filters.push_str(&format!("{inputs}concat=n={}:v=1:a={}[video]", segments.len(), audio.len()));
    for (track, _) in &audio { filters.push_str(&format!("[audio{track}]")); }
    fs::write(folder.path("precise.txt"), filters).map_err(|e| e.to_string())?;
    push(&mut args, &["-filter_complex_script", "precise.txt", "-map", "[video]", "-fps_mode", "vfr"]);
    for (index, (track, _)) in audio.iter().enumerate() {
        push(&mut args, &["-map", &format!("[audio{track}]"), &format!("-map_metadata:s:a:{index}"), &format!("0:s:a:{track}")]);
    }
    if hdr {
        video_encoder(core, &mut args, true);
    } else {
        video_encoder(core, &mut args, false);
    }
    push(&mut args, &["-c:a", "aac", "-b:a", "192k", "-map_chapters", "-1", "-abort_on", "empty_output_stream", "-movflags", "+faststart", "precise.mp4"]);
    ffmpeg(core, &folder, &args)?;
    let output = folder.path("precise.mp4");
    if let Some(destination) = destination {
        fs::rename(output, &destination).map_err(|e| e.to_string())?;
        Ok(destination)
    } else {
        publish(core, first, "precise", &output)
    }
}

#[tauri::command(async)]
pub fn export_webcam(core: tauri::State<Shared>, payload: String) -> Result<String, String> {
    let _slot = heavy_work::enter();
    let path = own_media(&core, &payload)?;
    if core.engine.video_track_count(&path)? < 2 { return Err("This recording has no separate webcam track.".into()); }
    let _job = core.analysis_lock.try_lock().map_err(|_| "Another export or analysis is running.")?;
    let folder = WorkDir::create(&core)?;
    let mut args = vec!["-i".into(), path.as_os_str().into()];
    push(&mut args, &["-map", "0:v:1", "-c", "copy", "-map_chapters", "-1", "webcam.mp4"]);
    ffmpeg(&core, &folder, &args)?;
    let file = publish(&core, &path, "webcam", &folder.path("webcam.mp4"))?;
    let _ = core.app.emit("feedback", json!({ "kind": "exported", "ok": true, "file": file }));
    Ok(file.to_string_lossy().into_owned())
}

fn range(core: &Core, source: &Path, start: f64, end: f64) -> Result<(f64, f64), String> {
    let duration = core.engine.duration(source)?;
    if !start.is_finite()
        || !end.is_finite()
        || start < 0.0
        || end > duration + 0.1
        || end - start < 0.49
    {
        return Err("Choose a valid range of at least half a second.".into());
    }
    Ok((start, end.min(duration)))
}

fn interval(from: f64, to: f64, start: f64, end: f64) -> Result<(f64, f64), String> {
    if !from.is_finite() || !to.is_finite() || from < 0.0 || from >= to {
        return Err("Choose a valid edit start and end time.".into());
    }
    let from = (from - start).max(0.0);
    let to = (to.min(end) - start).max(0.0);
    if from >= to {
        return Err("The edit doesn't overlap your export range.".into());
    }
    Ok((from, to))
}

#[tauri::command(async)]
pub fn render_clip(core: tauri::State<Shared>, payload: Export) -> Result<String, String> {
    let _slot = heavy_work::enter();
    let _job = core
        .analysis_lock
        .try_lock()
        .map_err(|_| "Another export or analysis is running.")?;
    let source = own_media(&core, &payload.file)?;
    let (start, end) = range(&core, &source, payload.start, payload.end)?;
    let folder = WorkDir::create(&core)?;
    let mut args = vec![
        "-ss".into(),
        start.to_string().into(),
        "-i".into(),
        source.as_os_str().into(),
    ];
    push(&mut args, &["-t", &(end - start).to_string()]);
    let mut graph = String::new();
    let mut input = "[0:v]";
    if let Some(blur) = payload.blur {
        let [x, y, w, h] = blur.rect;
        if !(x >= 0.0
            && y >= 0.0
            && w >= 0.01
            && h >= 0.01
            && x + w <= 1.000001
            && y + h <= 1.000001)
        {
            return Err("Drag a valid area to blur.".into());
        }
        let (from, to) = interval(blur.from, blur.to, start, end)?;
        graph = format!("[0:v]split[main][crop];[crop]crop=w=ceil(iw*{w}/2)*2:h=ceil(ih*{h}/2)*2:x=trunc(iw*{x}/2)*2:y=trunc(ih*{y}/2)*2,boxblur=luma_radius=min(h\\,w)/12:luma_power=3[blur];[main][blur]overlay=x=trunc(main_w*{x}/2)*2:y=trunc(main_h*{y}/2)*2:enable='between(t,{from},{to})'[clean];");
        input = "[clean]";
    }
    let mut filters = Vec::new();
    if payload.vertical {
        filters.push("crop=w='min(iw,trunc(ih*9/32)*2)':h=ih,scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1");
    }
    if !graph.is_empty() || !filters.is_empty() {
        let chain = if filters.is_empty() {
            "null".into()
        } else {
            filters.join(",")
        };
        graph.push_str(&format!("{input}{chain}[edited]"));
        push(&mut args, &["-filter_complex", &graph, "-map", "[edited]"]);
    } else {
        push(&mut args, &["-map", "0:v:0"]);
    }
    push(
        &mut args,
        &[
            "-map",
            "0:a?",
            "-map_metadata",
            "-1",
            "-map_chapters",
            "-1",
            "-c:a",
            "aac",
            "-b:a",
            "160k",
        ],
    );
    if let Some(audio) = payload.audio {
        let count = core.engine.track_count(&source)? as usize;
        if count == 0 || audio.track.is_some_and(|track| track >= count) {
            return Err("Choose an available audio track.".into());
        }
        let (from, to) = interval(audio.from, audio.to, start, end)?;
        let filter = if audio.bleep {
            format!("aeval=exprs='if(between(t,{from},{to}),0.16*sin(2*PI*950*t),val(ch))':c=same")
        } else {
            format!("volume=volume=0:enable='between(t,{from},{to})'")
        };
        let option = audio
            .track
            .map_or_else(|| "-filter:a".into(), |track| format!("-filter:a:{track}"));
        push(&mut args, &[&option, &filter]);
    }
    video_encoder(&core, &mut args, false);
    push(&mut args, &["-movflags", "+faststart", "output.mp4"]);
    ffmpeg(&core, &folder, &args)?;
    finish(&core, &source, "redacted", &folder.path("output.mp4"))
}

#[tauri::command(async)]
pub fn export_angles(core: tauri::State<Shared>, payload: AngleExport) -> Result<String, String> {
    let _slot = heavy_work::enter();
    let _job = core
        .analysis_lock
        .try_lock()
        .map_err(|_| "Another export or analysis is running.")?;
    let first = own_media(&core, &payload.file)?;
    let second = core
        .angle_file
        .lock()
        .unwrap()
        .clone()
        .ok_or("Choose a second clip.")?;
    let (start, end) = range(&core, &first, payload.start, payload.end)?;
    if !payload.offset.is_finite() || payload.cuts.is_empty() || payload.cuts.len() > 24 {
        return Err("Add between 1 and 24 angle cuts.".into());
    }
    let folder = WorkDir::create(&core)?;
    let second_end = core.engine.duration(&second)?;
    let first_has_audio = core.engine.track_count(&first)? > 0;
    let second_has_audio = core.engine.track_count(&second)? > 0;
    let mut segments = Vec::new();
    let mut cursor = start;
    let mut angle = 1;
    for cut in payload.cuts {
        if !cut.time.is_finite()
            || cut.time < cursor
            || cut.time >= end
            || !matches!(cut.angle, 1 | 2)
        {
            return Err("Keep the cuts in order and inside the export range.".into());
        }
        if cut.time > cursor {
            segments.push((cursor, cut.time, angle));
        }
        cursor = cut.time;
        angle = cut.angle;
    }
    segments.push((cursor, end, angle));
    let mut list = String::new();
    for (index, (from, to, angle)) in segments.into_iter().enumerate() {
        let second_angle = angle == 2;
        let position = if second_angle {
            from + payload.offset
        } else {
            from
        };
        let length = to - from;
        if length < 0.09
            || position < 0.0
            || (second_angle && position + length > second_end + 0.02)
        {
            return Err("A cut is too close to another cut or outside the second clip.".into());
        }
        let path = if second_angle { &second } else { &first };
        let audio = if second_angle {
            second_has_audio
        } else {
            first_has_audio
        };
        let mut args = vec![
            "-ss".into(),
            position.to_string().into(),
            "-i".into(),
            path.as_os_str().into(),
        ];
        if !audio && !payload.continuous_audio {
            push(
                &mut args,
                &["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"],
            );
        }
        push(&mut args, &["-t", &length.to_string(), "-map", "0:v:0", "-vf",
            "scale=1920:1080:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30"]);
        if payload.continuous_audio {
            push(&mut args, &["-an"]);
        } else {
            let map = if audio { "0:a:0" } else { "1:a:0" };
            push(
                &mut args,
                &[
                    "-map", map, "-af", "apad", "-ar", "48000", "-ac", "2", "-c:a", "aac", "-b:a",
                    "160k",
                ],
            );
        }
        // Pieces are joined without re-encoding, so they all need the same encoder, whatever happens mid-export.
        push(&mut args, X264);
        let segment = format!("angle-{index}.mp4");
        args.push(segment.clone().into());
        ffmpeg(&core, &folder, &args)?;
        list.push_str(&format!("file '{segment}'\n"));
    }
    fs::write(folder.path("angles.txt"), list).map_err(|e| e.to_string())?;
    let mut args = Vec::new();
    push(
        &mut args,
        &["-f", "concat", "-safe", "1", "-i", "angles.txt"],
    );
    if payload.continuous_audio && first_has_audio {
        push(&mut args, &["-ss", &start.to_string(), "-i"]);
        args.push(first.as_os_str().into());
        push(
            &mut args,
            &[
                "-map", "0:v:0", "-map", "1:a:0", "-af", "apad", "-c:a", "aac",
            ],
        );
    } else {
        push(
            &mut args,
            &["-map", "0:v:0", "-map", "0:a?", "-c:a", "copy"],
        );
    }
    push(
        &mut args,
        &[
            "-c:v",
            "copy",
            "-t",
            &(end - start).to_string(),
            "-movflags",
            "+faststart",
            "replay.mp4",
        ],
    );
    ffmpeg(&core, &folder, &args)?;
    finish(&core, &first, "angles", &folder.path("replay.mp4"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn arguments(parts: &[&[&str]]) -> Vec<OsString> {
        parts.iter().flat_map(|part| part.iter().map(OsString::from)).collect()
    }

    #[test]
    fn a_failed_hardware_encode_is_retried_with_the_matching_software_encoder() {
        let input: &[&str] = &["-i", "clip.mp4", "-map", "0:v:0"];
        let output: &[&str] = &["-movflags", "+faststart", "out.mp4"];
        for (gpu, software) in GPU_H264.iter().map(|gpu| (*gpu, X264)).chain(GPU_HDR.iter().map(|gpu| (*gpu, X265_HDR))) {
            let args = arguments(&[input, gpu, output]);
            let (at, length, chosen) = software_fallback(&args).expect("a hardware encoder is found");
            let mut retry = args.clone();
            retry.splice(at..at + length, chosen.iter().map(OsString::from));
            assert_eq!(retry, arguments(&[input, software, output]));
        }
        assert!(software_fallback(&arguments(&[input, X264, output])).is_none(), "a software encode isn't retried");
    }
}
