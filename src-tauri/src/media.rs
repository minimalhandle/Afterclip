//! The clips, recordings and screenshots on disk: listing them, the storage rules, deleting and restoring, and
//! the previews made from them (thumbnails, scrub strips, loudness) and overlapping clips.

use super::*;

#[derive(Serialize)]
pub(crate) struct Media {
    pub(crate) file: String,
    pub(crate) name: String,
    pub(crate) size: u64,
    pub(crate) mtime: f64,
    pub(crate) kind: &'static str,
    pub(crate) favourite: bool,
    pub(crate) archived: bool,
    pub(crate) available: bool,
    /// The library group, including any name the user assigned to the source.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) game: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) tags: Vec<String>,
}

pub(crate) const RECENT_MEDIA: usize = 30;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MediaQuery {
    kind: String,
    search: String,
    game: String,
    tag: String,
    favourites: bool,
    session: Option<[f64; 2]>,
    sort: String,
    offset: usize,
    limit: usize,
    newest_reel: bool,
    facets: bool,
    selected: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaPage {
    items: Vec<Media>,
    total: usize,
    kind_total: usize,
    offset: usize,
    games: Vec<String>,
    tags: Vec<String>,
    missing_selection: Vec<String>,
}

impl Media {
    pub(crate) fn game_name(&self) -> &str {
        game_name(&self.name, self.game.as_deref())
    }
}

fn game_name<'a>(name: &'a str, game: Option<&'a str>) -> &'a str {
    game.or_else(|| recorded_source(name)).unwrap_or_else(|| name.rsplit_once('.').map_or(name, |(stem, _)| stem))
}

fn recorded_source(name: &str) -> Option<&str> {
    for (index, _) in name.match_indices('_') {
        let tail = &name.as_bytes()[index + 1..];
        let format = b"0000-00-00_00-00";
        if tail.len() >= format.len() && tail.iter().zip(format).all(|(actual, expected)| {
            if *expected == b'0' { actual.is_ascii_digit() } else { actual == expected }
        }) {
            return Some(match &name[..index] {
                "Clip" | "Recording" | "Screenshot" => "Desktop",
                "Merged" => "Merged clip",
                "Edit" => "Edit clip",
                game => game,
            });
        }
    }
    None
}

pub(crate) fn original_source<'a>(path: &'a Path, name: &'a str, remembered: Option<&'a str>) -> Option<&'a str> {
    let folder = path.parent().filter(|parent| parent.parent().and_then(Path::file_name)
        .and_then(|dir| dir.to_str()).is_some_and(|dir| matches!(dir, "Clips" | "Recordings" | "Screenshots")))
        .and_then(Path::file_name).and_then(|dir| dir.to_str());
    match remembered.or_else(|| recorded_source(name)) {
        Some(crate::capture::CARD_NAME | "Desktop" | "Merged clip" | "Edit clip") if folder.is_some() => folder,
        source => source.or(folder),
    }
}

pub(crate) fn source_group(settings: &Settings, library: &LibraryData, source: &str) -> String {
    if let Some(name) = settings.source_names.get(&source.to_lowercase()) { return name.clone(); }
    let stripped = engine::game_label(source);
    if settings.groups_by_program() {
        if let Some(program) = library.program_name(&stripped) {
            return settings.source_name(program).to_string();
        }
    }
    let source = if stripped != source && settings.knows_card_name(source) { source } else { &stripped };
    settings.source_name(source).to_string()
}

/// Remembers a window title a game's program showed, so grouping by program can put its clips together.
pub(crate) fn learn_program(core: &Core, exe: &str, title: &str) {
    let Ok(title) = clean_file_stem(engine::without_frame_rate(title)) else { return; };
    let label = engine::game_label(&title);
    let mut library = core.library.lock().unwrap();
    if !library.learn_program(exe, &label) {
        return;
    }
    if let Err(error) = library.save(&core.library_file) {
        core.log_ui(&format!("Could not save the game's window title: {error}"));
    }
    core.engine.set_program_names(library.program_names());
    drop(library);
    let _ = core.app.emit("library-moved", ());
}

#[derive(Deserialize)]
pub struct SourceName {
    source: String,
    name: String,
}

#[tauri::command(async)]
pub fn rename_source(core: tauri::State<Shared>, payload: SourceName) -> Result<String, String> {
    let source = payload.source.trim();
    if source.is_empty() { return Err("Choose a library group first.".into()); }
    let name = clean_file_stem(&payload.name)?;
    let _updating = core.restart_lock.lock().unwrap();
    let mut settings = core.settings.lock().unwrap();
    let mut updated = settings.clone();
    for existing in updated.source_names.values_mut().filter(|existing| existing.eq_ignore_ascii_case(source)) {
        *existing = name.clone();
    }
    updated.source_names.insert(source.to_lowercase(), name.clone());
    updated.save(&core.settings_file).map_err(|error| format!("Could not save the group name: {error}"))?;
    core.engine.set_source_names(updated.source_names.clone());
    *settings = updated;
    Ok(name)
}

struct MediaView<'a> {
    path: &'a Path,
    name: &'a str,
    size: u64,
    mtime: f64,
    kind: &'static str,
    favourite: bool,
    archived: bool,
    available: bool,
    game: Option<String>,
    tags: &'a [String],
}

impl<'a> MediaView<'a> {
    fn new(entry: &'a catalogue::FileEntry, library: &'a LibraryData, settings: &Settings, archived: bool, available: bool) -> Self {
        let source = original_source(&entry.path, &entry.name, library.games.get(&entry.name).map(String::as_str));
        let game = source.map(|name| source_group(settings, library, name))
            .or_else(|| settings.source_names.get(&game_name(&entry.name, None).to_lowercase()).cloned());
        Self {
            path: &entry.path, name: &entry.name, size: entry.size, mtime: entry.modified, kind: entry.kind,
            favourite: library.favourites.contains(&entry.name), archived, available,
            game,
            tags: library.tags.get(&entry.name).map(Vec::as_slice).unwrap_or_default(),
        }
    }

    fn materialize(&self) -> Media {
        Media {
            file: self.path.to_string_lossy().into_owned(), name: self.name.to_owned(), size: self.size,
            mtime: self.mtime, kind: self.kind, favourite: self.favourite, archived: self.archived, available: self.available,
            game: self.game.clone(), tags: self.tags.to_vec(),
        }
    }
}

fn query_media(mut media: Vec<MediaView<'_>>, query: MediaQuery, text: &std::collections::HashSet<String>) -> MediaPage {
    let missing_selection = if query.selected.is_empty() { Vec::new() } else {
        let mut missing: std::collections::HashSet<_> = query.selected.iter().map(String::as_str).collect();
        for item in &media { missing.remove(item.path.to_string_lossy().as_ref()); }
        query.selected.iter().filter(|file| missing.contains(file.as_str())).cloned().collect()
    };
    media.retain(|item| match query.kind.as_str() {
        "video" => item.kind != "screenshot",
        "" => true,
        kind => item.kind == kind,
    });
    let kind_total = media.len();
    let (games, tags) = if query.facets {
        use std::collections::{BTreeMap, BTreeSet};
        let mut games = BTreeMap::new();
        for item in &media {
            let group = game_name(item.name, item.game.as_deref());
            games.entry(group.to_lowercase()).and_modify(|name: &mut &str| *name = (*name).min(group)).or_insert(group);
        }
        let tags: BTreeSet<_> = media.iter().flat_map(|item| item.tags.iter()).collect();
        (games.into_values().map(str::to_owned).collect(), tags.into_iter().cloned().collect())
    } else { (Vec::new(), Vec::new()) };
    let search = query.search.trim().to_lowercase();
    let game_filter = query.game.to_lowercase();
    media.retain(|item| {
        let game = game_name(item.name, item.game.as_deref());
        (!query.favourites || item.favourite)
            && (game_filter.is_empty() || game.to_lowercase() == game_filter)
            && (query.tag.is_empty() || item.tags.contains(&query.tag))
            && query.session.is_none_or(|[start, end]| (start..=end).contains(&item.mtime))
            && (search.is_empty() || text.contains(item.path.to_string_lossy().as_ref()) || format!("{} {} {}", item.name, game,
                item.tags.iter().map(|tag| format!("#{tag}")).collect::<Vec<_>>().join(" "))
                .to_lowercase().contains(&search))
    });
    let compare = |a: &MediaView<'_>, b: &MediaView<'_>| {
        let order = if query.newest_reel { b.mtime.total_cmp(&a.mtime) } else {
            match query.sort.as_str() {
                "oldest" => a.mtime.total_cmp(&b.mtime),
                "largest" => b.size.cmp(&a.size),
                "name" => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
                _ => b.mtime.total_cmp(&a.mtime),
            }
        };
        order.then_with(|| a.path.to_string_lossy().cmp(&b.path.to_string_lossy()))
    };
    let total = media.len();
    let limit = if query.limit == 0 { 40 } else { query.limit.min(100) };
    let offset = query.offset.min(total.saturating_sub(1) / limit * limit);
    if offset > 0 { media.select_nth_unstable_by(offset, compare); }
    let page = &mut media[offset..];
    if page.len() > limit { page.select_nth_unstable_by(limit, compare); }
    let count = page.len().min(limit);
    let page = &mut page[..count];
    page.sort_unstable_by(compare);
    let mut items: Vec<_> = page.iter().map(MediaView::materialize).collect();
    if query.newest_reel { items.reverse(); }
    MediaPage { items, total, kind_total, offset, games, tags, missing_selection }
}

#[tauri::command(async)]
pub fn media_page(core: tauri::State<Shared>, payload: MediaQuery) -> MediaPage {
    let active = core.engine.active_recording();
    let settings = core.settings.lock().unwrap().clone();
    let archived = core.archive.entries();
    let mut catalogue = core.catalogue.lock().unwrap();
    let library = core.library.lock().unwrap();
    let media: Vec<_> = catalogue.entries(&core.engine).filter(|entry| active.as_deref() != Some(&entry.path))
        .map(|entry| MediaView::new(entry, &library, &settings, false, true))
        .chain(archived.iter().map(|(entry, available)| MediaView::new(entry, &library, &settings, true, *available))).collect();
    let search = payload.search.trim().to_lowercase();
    let text = if payload.kind == "screenshot" && !search.is_empty() {
        screenshot_ocr::matches(media.iter().filter(|item| item.kind == "screenshot").map(|item| (item.path, item.size, item.mtime)), &search)
    } else { Default::default() };
    query_media(media, payload, &text)
}

#[cfg(test)]
mod query_tests {
    use super::*;

    fn query(media: Vec<Media>, settings: MediaQuery) -> MediaPage {
        let views = media.iter().map(|item| MediaView {
            path: Path::new(&item.file), name: &item.name, size: item.size, mtime: item.mtime, kind: item.kind,
            favourite: item.favourite, archived: item.archived, available: item.available,
            game: item.game.clone(), tags: &item.tags,
        }).collect();
        query_media(views, settings, &Default::default())
    }

    fn clip(index: usize) -> Media {
        let game = if index == 0 { "Older_Game" } else { "Clip" };
        let name = format!("{game}_2026-11-30_00-00-00_{index}.mp4");
        Media {
            file: name.clone(), name, size: index as u64, mtime: index as f64, kind: "clip", archived: false, available: true,
            favourite: index == 0, game: None,
            tags: if index == 0 { vec!["First".into()] } else { Vec::new() },
        }
    }

    #[test]
    fn library_groups_a_programs_titles_together_unless_grouping_by_title() {
        let mut settings = Settings::defaults(Path::new("output"), 1920, 1080);
        let mut library = LibraryData::default();
        library.learn_program("larpcity.exe", "Americas LarpCity");
        library.learn_program("larpcity.exe", "Americas larp");
        let old = "Americas  larp 58 fps 17.2 msframe 11 drawsframe";
        assert_eq!(source_group(&settings, &library, old), "Americas LarpCity");
        assert_eq!(source_group(&settings, &library, "Americas  LarpCity v1.3.0"), "Americas LarpCity");
        assert_eq!(source_group(&settings, &library, "Veyra 2.2.5"), "Veyra", "a program not seen yet");
        settings.source_names.insert("americas larpcity".into(), "Larp".into());
        assert_eq!(source_group(&settings, &library, old), "Larp", "a renamed program group");

        settings.group_by = "title".into();
        settings.source_names.clear();
        assert_eq!(source_group(&settings, &library, old), "Americas larp");
    }

    #[test]
    fn library_groups_old_recordings_and_renamed_sources_with_their_folders() {
        let mut settings = Settings::defaults(Path::new("output"), 1920, 1080);
        settings.capture_card_device = "Elgato 4K X:path".into();
        settings.source_names.insert("veyra".into(), "My Veyra clips".into());
        let group = |file: &str, name: &str, remembered: Option<&str>| {
            let source = original_source(Path::new(file), name, remembered).unwrap();
            source_group(&settings, &LibraryData::default(), source)
        };
        assert_eq!(group("Clips/Veyra 2.2.5/Veyra 2.2.5_2026-12-01_00-00-00.mp4",
            "Veyra 2.2.5_2026-12-01_00-00-00.mp4", None), "My Veyra clips");
        assert_eq!(group("Clips/My Veyra clips/Highlight.mp4", "Highlight.mp4", Some("Veyra 2.2.3")), "My Veyra clips");
        assert_eq!(group("Recordings/Elgato 4K X/CaptureCard_2026-11-23_00-00-00.mp4",
            "CaptureCard_2026-11-23_00-00-00.mp4", None), "Elgato 4K X");
        assert_eq!(group("Clips/LarpCity_2026-12-02_00-00-00.mp4",
            "Americas  LarpCity v1.3.0 51 fps 19.6 msframe 11 drawsframe_2026-12-02_00-00-00.mp4", None), "Americas LarpCity");
    }

    #[test]
    fn cleanup_preview_and_enforcement_use_the_same_protected_candidates() {
        let stored = |name, modified, favourite| StoredClip {
            path: PathBuf::from(name), size: 1_000_000_000, modified, favourite,
        };
        let day = 86_400_000.0;
        let inventory = vec![stored("age", day, false), stored("protected", day, true),
            stored("size", 3.0 * day, false), stored("newest", 4.0 * day, false)];
        let rules = CleanupRules { limit_gb: 2.0, days: 3, keep_tagged: true };
        assert_eq!(cleanup_candidates(inventory, &rules, 5.0 * day), [PathBuf::from("age"), PathBuf::from("size")]);
    }

    #[test]
    fn searches_and_filters_before_paging_the_entire_library() {
        let original = (0..2060).map(clip).collect();
        let page = query(original, MediaQuery {
            kind: "clip".into(), search: "#first".into(), game: "Older_Game".into(),
            favourites: true, session: Some([0.0, 1.0]), facets: true, limit: 40,
            ..Default::default()
        });
        assert_eq!(page.total, 1);
        assert_eq!(page.kind_total, 2060);
        assert_eq!(page.items[0].name, clip(0).name);
        assert_eq!(page.games, ["Desktop", "Older_Game"]);
        assert_eq!(page.tags, ["First"]);
    }

    #[test]
    fn pages_and_reel_order_are_stable() {
        let page = query((0..81).map(clip).collect(), MediaQuery {
            offset: 120, limit: 40, sort: "oldest".into(), ..Default::default()
        });
        assert_eq!(page.offset, 80);
        assert_eq!(page.items[0].mtime, 80.0);
        let reel = query((0..81).map(clip).collect(), MediaQuery {
            limit: 3, newest_reel: true, ..Default::default()
        });
        assert_eq!(reel.items.iter().map(|item| item.mtime).collect::<Vec<_>>(), [78.0, 79.0, 80.0]);
    }

    #[test]
    fn page_boundaries_preserve_tie_order_and_selection_across_kinds() {
        let mut original: Vec<_> = (0..100).rev().map(clip).collect();
        original.iter_mut().for_each(|item| item.mtime = 1.0);
        original[0].kind = "screenshot";
        let selected = original[0].file.clone();
        let mut expected: Vec<_> = original.iter().filter(|item| item.kind == "clip").map(|item| item.file.clone()).collect();
        expected.sort();
        let page = query(original, MediaQuery {
            kind: "clip".into(), offset: 40, limit: 20, selected: vec![selected, "missing.mp4".into()], ..Default::default()
        });
        assert_eq!(page.items.iter().map(|item| &item.file).collect::<Vec<_>>(), expected[40..60].iter().collect::<Vec<_>>());
        assert_eq!(page.missing_selection, ["missing.mp4"]);
    }
}

pub(crate) fn modified_ms(meta: &fs::Metadata) -> f64 {
    meta.modified().ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// The files in a folder, and in the game folders inside it. Hidden folders such as .staging are left out.
pub(crate) fn files_in(dir: &Path) -> Vec<fs::DirEntry> {
    let mut found = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else { return found };
    for entry in entries.flatten() {
        let hidden = entry.file_name().to_string_lossy().starts_with('.');
        match entry.file_type() {
            Ok(kind) if kind.is_dir() && !hidden => {
                let inside = fs::read_dir(entry.path()).into_iter().flatten().flatten();
                found.extend(inside.filter(|e| e.file_type().is_ok_and(|t| t.is_file())));
            }
            Ok(kind) if kind.is_file() => found.push(entry),
            _ => {}
        }
    }
    found
}

pub(crate) fn list_media(core: &Core) -> Vec<Media> {
    list_media_with(core, true)
}

pub(crate) fn list_media_with(core: &Core, include_archive: bool) -> Vec<Media> {
    let active = core.engine.active_recording();
    let settings = core.settings.lock().unwrap().clone();
    let library = core.library.lock().unwrap().clone();
    let make = |entry: &catalogue::FileEntry, archived, available| MediaView::new(entry, &library, &settings, archived, available).materialize();
    let mut catalogue = core.catalogue.lock().unwrap();
    let mut media: Vec<_> = catalogue.entries(&core.engine).filter(|entry| active.as_deref() != Some(&entry.path))
        .map(|entry| make(entry, false, true)).collect();
    drop(catalogue);
    if include_archive {
        media.extend(core.archive.entries().into_iter().map(|(entry, available)| make(&entry, true, available)));
    }
    media.sort_by(|a, b| b.mtime.total_cmp(&a.mtime));
    media
}

/// The newest saved clip. Recordings aren't clips, so they don't count.
pub(crate) fn last_clip(core: &Shared) -> Result<String, String> {
    core.catalogue.lock().unwrap().entries(&core.engine)
        .filter(|entry| entry.kind == "clip")
        .max_by(|a, b| a.modified.total_cmp(&b.modified))
        .map(|entry| entry.path.to_string_lossy().into_owned())
        .ok_or_else(|| "No clips yet".to_string())
}

/// Applies the chosen age and size limits. Runs after saves, and regularly for recordings and for clips getting older.
/// Whether storage rules must leave this file alone: favourites always, and clips tagged by you when that's on.
pub(crate) fn kept_by_rules(media: &Media, keep_tagged: bool) -> bool {
    media.favourite || (keep_tagged && media.tags.iter().any(|t| t != AUTO_TAG))
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CleanupRules {
    limit_gb: f64,
    days: i64,
    keep_tagged: bool,
}

impl From<&Settings> for CleanupRules {
    fn from(settings: &Settings) -> Self {
        Self { limit_gb: settings.storage_limit_gb, days: settings.delete_after_days, keep_tagged: settings.keep_tagged }
    }
}

fn cleanup_candidates(clips: Vec<StoredClip>, rules: &CleanupRules, now: f64) -> Vec<PathBuf> {
    let mut chosen = if rules.days > 0 { older_than(&clips, rules.days, now) } else { Vec::new() };
    if rules.limit_gb > 0.0 {
        let left = clips.into_iter().filter(|c| !chosen.contains(&c.path)).collect();
        chosen.extend(over_limit(left, (rules.limit_gb * 1e9) as u64));
    }
    chosen
}

fn cleanup_inventory(core: &Core, rules: &CleanupRules, now: f64) -> Vec<(StoredClip, Option<&'static str>)> {
    let archive_cutoff = core.studio.archive_config().map(|(_, days)| now - days as f64 * 86_400_000.0);
    list_media_with(core, false).into_iter().map(|item| {
        let path = PathBuf::from(&item.file);
        let protected = if item.favourite { Some("Favourite") }
            else if kept_by_rules(&item, rules.keep_tagged) { Some("Tagged") }
            else if core.studio.keep_local(&path) { Some("Keep on this PC") }
            else if archive_cutoff.is_some_and(|cutoff| item.mtime <= cutoff) { Some("Eligible for archiving") }
            else { None };
        (StoredClip { path, size: item.size, modified: item.mtime, favourite: protected.is_some() }, protected)
    }).collect()
}

#[tauri::command(async)]
pub fn preview_storage_cleanup(core: tauri::State<Shared>, payload: CleanupRules) -> Value {
    let _settings = core.restart_lock.lock().unwrap();
    let _storage = core.storage_lock.lock().unwrap();
    let folder = PathBuf::from(&core.settings.lock().unwrap().output_dir);
    let free = folder.ancestors().find(|path| path.exists()).and_then(win32::free_bytes);
    let now = now_ms();
    let inventory = cleanup_inventory(&core, &payload, now);
    let eligible = cleanup_candidates(inventory.iter().map(|(item, _)| item.clone()).collect(), &payload, now);
    let eligible: std::collections::HashSet<_> = eligible.into_iter().collect();
    let mut scheduled = Vec::new();
    let mut protected = Vec::new();
    let mut scheduled_bytes = 0u64;
    for (item, reason) in inventory {
        if let Some(reason) = reason {
            protected.push(json!({ "file": item.path, "bytes": item.size, "reason": reason }));
        } else if eligible.contains(&item.path) {
            scheduled_bytes = scheduled_bytes.saturating_add(item.size);
            scheduled.push(json!({ "file": item.path, "bytes": item.size }));
        }
    }
    json!({ "folder": folder, "freeBytes": free, "scheduledBytes": scheduled_bytes, "scheduled": scheduled, "protected": protected })
}

pub(crate) fn enforce_storage_rules(core: &Shared) {
    let rules = CleanupRules::from(&*core.settings.lock().unwrap());
    if rules.limit_gb <= 0.0 && rules.days <= 0 { return; }
    let _one_at_a_time = core.storage_lock.lock().unwrap();
    let now = now_ms();
    let inventory = cleanup_inventory(core, &rules, now);
    let chosen = cleanup_candidates(inventory.into_iter().map(|(item, _)| item).collect(), &rules, now);
    let mut removed = 0;
    for path in chosen {
        match remove_media(core, &path) {
            Ok(()) => removed += 1,
            Err(e) => core.log_ui(&format!("storage rules could not remove {}: {e}", path.display())),
        }
    }
    if removed > 0 {
        let _ = core.app.emit("feedback", json!({ "kind": "storage", "ok": true, "removed": removed }));
    }
}

// Long enough after start that capture is up and the panel isn't waiting on the media tool.
pub(crate) const RETAG_DELAY: Duration = Duration::from_secs(60);
pub(crate) const RETAG_GAME_POLL: Duration = Duration::from_secs(30);
// Room left on the drive beyond the copy, so this can never be what fills it.
pub(crate) const RETAG_SPARE_BYTES: u64 = 5_000_000_000;

/// HEVC clips saved before 1.3.1 were tagged hev1, which iPhones won't play. This fixes them once, in the background
/// and never while a game is in front. Anything it couldn't do, such as a clip open in a player, is tried at the next start.
pub(crate) fn retag_old_clips(core: &Shared) {
    let done = core.settings_file.with_file_name("hvc1-retagged");
    if done.exists() {
        return;
    }
    thread::sleep(RETAG_DELAY);
    let gaming = || {
        let settings = core.settings.lock().unwrap().clone();
        game_in_front(core, &settings)
    };
    let mut finished = true;
    let (mut fixed, mut checked) = (0, 0);
    for media in list_media(core) {
        let path = PathBuf::from(&media.file);
        // FFmpeg writes this copy as MP4, so only MP4 and MOV files are touched.
        let mp4 = path.extension().and_then(|e| e.to_str()).is_some_and(|e| ["mp4", "mov"].contains(&e.to_lowercase().as_str()));
        if media.kind == "screenshot" || !mp4 {
            continue;
        }
        while gaming() && !core.quitting.load(Ordering::SeqCst) {
            thread::sleep(RETAG_GAME_POLL);
        }
        if core.quitting.load(Ordering::SeqCst) {
            return;
        }
        let Ok(before) = fs::metadata(&path) else { continue };
        if path.parent().and_then(win32::free_bytes).is_some_and(|free| free < before.len() + RETAG_SPARE_BYTES) {
            core.log_ui(&format!("retag skipped {}: not enough free space", path.display()));
            finished = false;
            continue;
        }
        checked += 1;
        match core.engine.retag(&path).and_then(|copy| copy.map_or(Ok(false), |copy| replace_keeping_dates(core, &path, &before, &copy).map(|_| true))) {
            Ok(true) => fixed += 1,
            Ok(false) => {}
            Err(e) => {
                core.log_ui(&format!("retag could not fix {}: {e}", path.display()));
                finished = false;
            }
        }
    }
    core.log_ui(&format!("retag checked {checked} videos and fixed {fixed}"));
    if finished {
        let _ = fs::write(&done, "");
    }
}

/// Puts a fixed copy in place of the original, with the original's dates, so the library order and
/// cached thumbnails stay as they were. If the original changed or went meanwhile, the copy goes instead.
pub(crate) fn replace_keeping_dates(core: &Core, original: &Path, before: &fs::Metadata, copy: &Path) -> Result<(), String> {
    use std::os::windows::fs::FileTimesExt;
    let replaced = (|| {
        let mut times = fs::FileTimes::new().set_modified(before.modified().map_err(|e| e.to_string())?);
        if let Ok(created) = before.created() {
            times = times.set_created(created);
        }
        fs::OpenOptions::new().write(true).open(copy).and_then(|f| f.set_times(times)).map_err(|e| e.to_string())?;
        // The same locks as deleting, in the same order, so a clip can't be deleted or read halfway through this.
        let _no_thumbnail = core.thumbnails.exclusive();
        let _no_preview = core.strips.exclusive();
        let now =fs::metadata(original).map_err(|_| "it was deleted or renamed".to_string())?;
        if now.len() != before.len() || now.modified().ok() != before.modified().ok() {
            return Err("it changed while being fixed".to_string());
        }
        fs::rename(copy, original).map_err(|e| format!("it may be open in another app ({e})"))
    })();
    if replaced.is_err() {
        let _ = fs::remove_file(copy);
    }
    replaced
}

/// Sends a clip to the Recycle Bin, and forgets what was known about it.
/// Moves a file to the Recycle Bin. It runs on a fresh thread, because the Recycle Bin needs COM set up one way,
/// panics if a thread already has it set up another, and a shared thread may have been set up for anything.
pub(crate) fn recycle(path: &Path) -> Result<(), String> {
    let path = path.to_path_buf();
    thread::spawn(move || trash::delete(path).map_err(|e| e.to_string()))
        .join()
        .unwrap_or_else(|_| Err("the Recycle Bin couldn't be reached".into()))
}

pub(crate) fn remove_media(core: &Core, path: &Path) -> Result<(), String> {
    if core.archive.contains(path) { return Err("Bring this item back to this PC before deleting it.".into()); }
    // A thumbnail or preview being made has the file open, which would stop it moving.
    let deleted = {
        let _no_thumbnail = core.thumbnails.exclusive();
        let _no_preview = core.strips.exclusive();
        recycle(path)
    };
    // Something else, such as Explorer's preview, may let go a moment later.
    if deleted.is_err() {
        thread::sleep(Duration::from_millis(500));
        recycle(path).map_err(|e| format!("Couldn't delete this file. It may be open in another app. ({e})"))?;
    }
    let bookmarks = studio::bookmark_file(path);
    core.catalogue.lock().unwrap().invalidate();
    if bookmarks.is_file() { let _ = recycle(&bookmarks); }
    // A game folder goes once it's empty. Removing a folder with anything in it fails, which is what's wanted.
    if let Some(folder) = path.parent().filter(|f| in_media_folders(core, f.parent())) {
        let _ = fs::remove_dir(folder);
    }
    let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    forget_thumbnails(core, &name);
    let mut library = core.library.lock().unwrap();
    let remembered = DeletedMedia {
        path: path.to_path_buf(),
        favourite: library.favourites.contains(&name),
        game: library.games.get(&name).cloned(),
        tags: library.tags.get(&name).cloned(),
        camera: library.cameras.get(&name).copied(),
    };
    {
        let mut deleted = core.deleted.lock().unwrap();
        deleted.retain(|d| d.path != path);
        deleted.push(remembered);
        let extra = deleted.len().saturating_sub(MAX_REMEMBERED_DELETES);
        deleted.drain(..extra);
    }
    library.forget(&name);
    library.save(&core.library_file)
}

pub(crate) fn same_path(a: &Path, b: &Path) -> bool {
    a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
}

/// Puts files deleted from Afterclip back where they were, from the Recycle Bin, with their favourite, game and tags.
pub(crate) fn restore_media(core: &Core, files: &[String]) -> Result<usize, String> {
    let wanted: Vec<DeletedMedia> = {
        let mut deleted = core.deleted.lock().unwrap();
        let (found, rest): (Vec<_>, Vec<_>) = deleted.drain(..).partition(|d| files.iter().any(|f| same_path(&d.path, Path::new(f))));
        *deleted = rest;
        found
    };
    if wanted.is_empty() {
        return Err("That can't be undone anymore. It's still in the Recycle Bin.".into());
    }
    let binned = trash::os_limited::list().map_err(|e| format!("Couldn't read the Recycle Bin. ({e})"))?;
    let mut restored = 0;
    let mut problems = Vec::new();
    for item in &wanted {
        let bookmarks = studio::bookmark_file(&item.path);
        // The newest copy, in case an older file of the same name was deleted before.
        let newest = |path: &Path| binned.iter().filter(|b| same_path(&b.original_path(), path)).max_by_key(|b| b.time_deleted).cloned();
        let Some(file) = newest(&item.path) else {
            problems.push(format!("{} is no longer in the Recycle Bin", item.path.display()));
            continue;
        };
        if item.path.exists() {
            problems.push(format!("{} already exists", item.path.display()));
            continue;
        }
        if let Some(folder) = item.path.parent() {
            let _ = fs::create_dir_all(folder);
        }
        if let Err(e) = trash::os_limited::restore_all([file]) {
            problems.push(format!("{} ({e})", item.path.display()));
            continue;
        }
        if let Some(marks) = newest(&bookmarks).filter(|_| !bookmarks.exists()) {
            let _ = trash::os_limited::restore_all([marks]);
        }
        let name = item.path.file_name().unwrap_or_default().to_string_lossy().into_owned();
        let mut library = core.library.lock().unwrap();
        if item.favourite {
            library.favourites.insert(name.clone());
        }
        if let Some(game) = &item.game {
            library.games.insert(name.clone(), game.clone());
        }
        if let Some(tags) = &item.tags {
            library.tags.insert(name.clone(), tags.clone());
        }
        if let Some(camera) = item.camera {
            library.cameras.insert(name, camera);
        }
        restored += 1;
    }
    core.library.lock().unwrap().save(&core.library_file)?;
    if problems.is_empty() {
        Ok(restored)
    } else {
        Err(format!("Couldn't put back {}: {}", problems.len(), problems.join("; ")))
    }
}

pub(crate) fn forget_thumbnails(core: &Core, name: &str) {
    let prefix = format!("{name}-");
    if let Ok(entries) = fs::read_dir(core.engine.thumbs_dir()) {
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy().starts_with(&prefix) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

/// Whether this is Clips, Recordings or Screenshots itself.
pub(crate) fn in_media_folders(core: &Core, folder: Option<&Path>) -> bool {
    [core.engine.clips_dir(), core.engine.recordings_dir(), core.engine.screenshots_dir()].iter().any(|dir| folder == Some(dir.as_path()))
}

/// The UI only gets to act on files inside our own output folders, or a game folder inside one.
pub(crate) fn own_media(core: &Core, file: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(file);
    let traversal = path.components().any(|c| matches!(c, Component::ParentDir));
    let parent = path.parent();
    let game_folder = parent.filter(|p| !p.file_name().unwrap_or_default().to_string_lossy().starts_with('.'));
    let own_folder = in_media_folders(core, parent) || in_media_folders(core, game_folder.and_then(Path::parent));
    if !traversal && !own_folder && core.archive.contains(&path) {
        return path.is_file().then_some(path).ok_or_else(|| "This archived file is offline. Connect its drive or network share.".into());
    }
    if traversal || !own_folder {
        return Err("Not a Afterclip file".into());
    }
    Ok(path)
}

pub(crate) const SWEEP_THUMBNAILS_AFTER: Duration = Duration::from_secs(120);
pub(crate) const SWEEP_THUMBNAILS_EVERY: Duration = Duration::from_secs(24 * 60 * 60);

/// How many previews of one kind are made at once: a few on the desktop, one during a game.
/// Previews have their own gate, so the library keeps filling in during a long export. They drop to one at a
/// time while a game runs or while heavy work, such as an export or backup, holds the shared slot.
pub(crate) fn previews_at_once(core: &Core) -> usize {
    if heavy_work::busy() || running_game(core).is_some() { 1 } else { previews::AT_ONCE }
}

/// Deletes cached previews of clips that have gone or changed, such as ones deleted in File Explorer.
pub(crate) fn sweep_thumbnails(core: &Core) {
    let current: std::collections::HashSet<String> = list_media(core).iter()
        .map(|m| format!("{}-{}", m.name, m.mtime as u64))
        .collect();
    let _no_thumbnail = core.thumbnails.exclusive();
    let _no_preview = core.strips.exclusive();
    let removed = previews::sweep(&core.engine.thumbs_dir(), &current);
    if removed > 0 {
        core.log_ui(&format!("removed {removed} cached previews of clips that are gone"));
    }
}

/// A cached image, inside the answer itself. Loading it by file link from the asset protocol instead made
/// WebView2's browser crash after rebuilding windows from an earlier crash, so pictures stay inline.
fn jpeg_url(image: &Path) -> Option<String> {
    use base64::Engine as _;
    let bytes = fs::read(image).ok()?;
    Some(format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

/// Returns a cached thumbnail and duration. They're made a few at a time, only for cards on screen, and ones
/// already made are returned straight away rather than waiting.
#[tauri::command(async)]
pub fn thumbnail(core: tauri::State<Shared>, payload: String) -> Option<Value> {
    let path = own_media(&core, &payload).ok()?;
    let mtime = modified_ms(&fs::metadata(&path).ok()?) as u64;
    let name = path.file_name()?.to_string_lossy().into_owned();
    let image = core.engine.thumbs_dir().join(format!("{name}-{mtime}.jpg"));
    let length = core.engine.thumbs_dir().join(format!("{name}-{mtime}.txt"));
    // A picture has no length to show.
    let picture = path.extension().is_some_and(|e| e.eq_ignore_ascii_case("png"));
    let cached_duration = || {
        fs::read_to_string(&length).ok().and_then(|t| t.trim().parse::<f64>().ok())
            .or(picture.then_some(0.0))
    };
    // The media tool writes thumbnails under a temporary name and renames them, so one that exists is whole.
    let ready = |duration: f64| jpeg_url(&image).map(|url| json!({ "url": url, "duration": duration }));
    if image.exists() {
        if let Some(duration) = cached_duration() {
            return ready(duration);
        }
    }
    let _few_at_a_time = core.thumbnails.enter(&image, previews_at_once(&core));
    if !image.exists() {
        fs::create_dir_all(core.engine.thumbs_dir()).ok()?;
        core.engine.make_thumbnail(&path, &image).ok()?;
    }
    let duration = match cached_duration() {
        Some(seconds) => seconds,
        None => {
            let seconds = core.engine.duration(&path).ok()?;
            let _ = fs::write(&length, seconds.to_string());
            seconds
        }
    };
    ready(duration)
}

/// A video's length, from the thumbnail cache when it's there, or read once and kept there.
pub(crate) fn clip_seconds(core: &Core, path: &Path) -> Option<f64> {
    let mtime = modified_ms(&fs::metadata(path).ok()?) as u64;
    let name = path.file_name()?.to_string_lossy().into_owned();
    let length = core.engine.thumbs_dir().join(format!("{name}-{mtime}.txt"));
    if let Some(seconds) = fs::read_to_string(&length).ok().and_then(|t| t.trim().parse::<f64>().ok()) {
        return Some(seconds);
    }
    let seconds = core.engine.duration(path).ok()?;
    let _ = fs::create_dir_all(core.engine.thumbs_dir());
    let _ = fs::write(&length, seconds.to_string());
    Some(seconds)
}

// Levels drawn across the editor's trim bar.
pub(crate) const WAVE_POINTS: usize = 400;
// The media tool's audio extract is 16 kHz mono, and stops after 10 minutes.
pub(crate) const WAVE_RATE: usize = 16000;
pub(crate) const WAVE_FLOOR_DB: f64 = -50.0;

/// How loud each part of 16-bit mono audio is, from 0 (silent or below the floor) to 1 (full scale).
pub(crate) fn loudness_levels(samples: &[i16], points: usize) -> Vec<f32> {
    if samples.is_empty() || points == 0 {
        return Vec::new();
    }
    let per = samples.len().div_ceil(points).max(1);
    samples.chunks(per).map(|chunk| {
        let mean = chunk.iter().map(|&s| (s as f64 / 32768.0).powi(2)).sum::<f64>() / chunk.len() as f64;
        let db = if mean > 0.0 { 10.0 * mean.log10() } else { WAVE_FLOOR_DB };
        (((db - WAVE_FLOOR_DB) / -WAVE_FLOOR_DB).clamp(0.0, 1.0) * 1000.0).round() as f32 / 1000.0
    }).collect()
}

/// The main mix's loudness across a video, for the editor to draw under the trim handles, and how many
/// seconds it covers. Made once in the background, then kept with the thumbnails.
#[tauri::command(async)]
pub fn clip_loudness(core: tauri::State<Shared>, payload: String) -> Result<Value, String> {
    let path = own_media(&core, &payload)?;
    let mtime = modified_ms(&fs::metadata(&path).map_err(|e| e.to_string())?) as u64;
    let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let cached = core.engine.thumbs_dir().join(format!("{name}-{mtime}-wave.json"));
    if let Some(found) = fs::read_to_string(&cached).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
        return Ok(found);
    }
    // Shares the scrub strips' gate: both are previews made in the background.
    let _few_at_a_time = core.strips.enter(&cached, previews_at_once(&core));
    if let Some(found) = fs::read_to_string(&cached).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
        return Ok(found);
    }
    fs::create_dir_all(core.engine.thumbs_dir()).map_err(|e| e.to_string())?;
    let wav = core.engine.thumbs_dir().join(format!("{name}-{mtime}-wave.wav"));
    let made = core.engine.wave(&path, &wav, &[0]).and_then(|()| fs::read(&wav).map_err(|e| e.to_string()));
    let _ = fs::remove_file(&wav);
    let bytes = made?;
    // A plain 44-byte header, as the media tool writes it, then the samples.
    let samples: Vec<i16> = bytes.get(44..).unwrap_or_default().chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect();
    let result = json!({
        "levels": loudness_levels(&samples, WAVE_POINTS),
        "seconds": samples.len() as f64 / WAVE_RATE as f64,
    });
    let _ = fs::write(&cached, result.to_string());
    Ok(result)
}

// The longest a clip can be is the longest buffer, so clips saved further apart than this can't overlap.
pub(crate) const OVERLAP_REACH_SECONDS: f64 = 1800.0 + 60.0;

/// Clips saved so close together that they show the same moment, with the shorter one suggested to go.
#[tauri::command(async)]
pub fn find_overlaps(core: tauri::State<Shared>) -> Vec<Value> {
    let (kept, favourites) = {
        let library = core.library.lock().unwrap();
        (library.kept_overlaps.clone(), library.favourites.clone())
    };
    let mut timed: Vec<(Media, f64)> = list_media(&core).into_iter()
        .filter(|m| m.kind == "clip")
        .filter_map(|m| overlaps::saved_at(&m.name).map(|at| (m, at)))
        .collect();
    timed.sort_by(|a, b| a.1.total_cmp(&b.1));
    // Only clips with a neighbour close enough get their length read, so a tidy library costs nothing.
    let near = |i: usize| {
        let at = timed[i].1;
        (i > 0 && at - timed[i - 1].1 <= OVERLAP_REACH_SECONDS) || timed.get(i + 1).is_some_and(|next| next.1 - at <= OVERLAP_REACH_SECONDS)
    };
    let files: std::collections::HashMap<String, String> = timed.iter().map(|(m, _)| (m.name.clone(), m.file.clone())).collect();
    let clips: Vec<overlaps::SavedClip> = (0..timed.len()).filter(|&i| near(i)).filter_map(|i| {
        let (m, at) = &timed[i];
        Some(overlaps::SavedClip { name: m.name.clone(), ends: *at, seconds: clip_seconds(&core, Path::new(&m.file))?, favourite: favourites.contains(&m.name) })
    }).collect();
    overlaps::find(clips).into_iter()
        .filter(|o| !kept.contains(&overlaps::pair_key(&o.keep, &o.covered)))
        .map(|o| json!({
            "keep": { "name": o.keep, "file": files.get(&o.keep) },
            "covered": { "name": o.covered, "file": files.get(&o.covered) },
            "sharedSeconds": o.shared_seconds.round(),
        }))
        .collect()
}

#[derive(Deserialize)]
pub(crate) struct OverlapArgs {
    pub(crate) keep: String,
    pub(crate) covered: String,
}

/// Remembers that someone wants both clips of a pair, so it isn't suggested again.
#[tauri::command(async)]
pub fn keep_overlap(core: tauri::State<Shared>, payload: OverlapArgs) -> Result<(), String> {
    let mut library = core.library.lock().unwrap();
    library.kept_overlaps.insert(overlaps::pair_key(&payload.keep, &payload.covered));
    library.save(&core.library_file)
}

/// A row of frames across a video, to scrub through on hover. Made once, then kept with the thumbnails.
#[tauri::command(async)]
pub fn preview_strip(core: tauri::State<Shared>, payload: String) -> Option<Value> {
    let path = own_media(&core, &payload).ok()?;
    if path.extension().is_some_and(|e| e.eq_ignore_ascii_case("png")) {
        return None;
    }
    let mtime = modified_ms(&fs::metadata(&path).ok()?) as u64;
    let name = path.file_name()?.to_string_lossy().into_owned();
    let image = core.engine.thumbs_dir().join(format!("{name}-{mtime}-strip.jpg"));
    // One already made doesn't wait behind one being made for another clip.
    if !image.exists() {
        let _few_at_a_time = core.strips.enter(&image, previews_at_once(&core));
        if !image.exists() {
            fs::create_dir_all(core.engine.thumbs_dir()).ok()?;
            core.engine.make_preview_strip(&path, &image).ok()?;
        }
    }
    Some(json!({ "url": jpeg_url(&image)?, "frames": engine::PREVIEW_FRAMES }))
}
