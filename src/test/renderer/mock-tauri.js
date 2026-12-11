// A stand-in for Afterclip's Rust backend, injected into each renderer page before its own scripts, in place of
// window.__TAURI__. It answers every command the renderer sends with believable data, keeps enough state for the
// pages to behave as they do in the app (saving settings, starring, tagging, deleting and putting back clips), and
// records every call so tests can check what a button asked for.
//
// Tests talk to it through window.__mock:
//   __mock.calls                 every { channel, payload } so far, channel spelled as the renderer spells it
//   __mock.respond(channel, fn)  replaces one command's answer; fn(payload, state) can return or throw
//   __mock.emit(event, payload)  sends a backend event, such as 'status' or 'feedback'
//   __mock.state                 the backend's state, such as state.settings, state.status and state.media
// Never runs in the app: only the Playwright suite in src/test/renderer loads it.
/* eslint-env browser */
function installAfterclipMock(config) {
  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const state = clone(config.state);
  const listeners = new Map();
  const overrides = new Map();
  const calls = [];
  const media = state.media;
  const trashed = [];

  const emit = (name, payload) => {
    for (const fn of listeners.get(name) ?? []) fn({ event: name, id: 0, payload: clone(payload) });
  };
  const fail = (message) => { throw message; }; // The backend's errors are plain strings.
  // As media.rs game_name does.
  const gameOf = (m) => {
    if (m.game) return m.game;
    const found = /^(.*?)_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}/.exec(m.name)?.[1];
    if (!found) return m.name.replace(/\.[^.]+$/, '');
    return { Clip: 'Desktop', Recording: 'Desktop', Screenshot: 'Desktop', Merged: 'Merged clip', Edit: 'Edit clip' }[found] ?? found;
  };
  const byFile = (file) => media.find((m) => m.file === file) ?? fail(`${file} isn't in the library.`);
  const statusChanged = () => emit('status', state.status);

  const mediaPage = (q = {}) => {
    const wanted = (m) => (q.kind === 'video' ? m.kind !== 'screenshot' : !q.kind || m.kind === q.kind);
    let items = media.filter(wanted);
    const kindTotal = items.length;
    const facets = items;
    const search = (q.search ?? '').trim().toLowerCase();
    if (search) items = items.filter((m) => m.name.toLowerCase().includes(search) || (m.tags ?? []).some((t) => `#${t}`.includes(search) || t.includes(search)));
    if (q.game) items = items.filter((m) => gameOf(m) === q.game);
    if (q.tag) items = items.filter((m) => (m.tags ?? []).includes(q.tag));
    if (q.favourites) items = items.filter((m) => m.favourite);
    if (q.session) items = items.filter((m) => m.mtime >= q.session[0] && m.mtime <= q.session[1]);
    const sorts = { oldest: (a, b) => a.mtime - b.mtime, largest: (a, b) => b.size - a.size, name: (a, b) => a.name.localeCompare(b.name) };
    items = [...items].sort(sorts[q.sort] ?? ((a, b) => b.mtime - a.mtime));
    const offset = Math.min(q.offset ?? 0, Math.max(0, items.length - 1));
    return {
      items: clone(items.slice(offset, offset + (q.limit || 40))), total: items.length, kindTotal, offset: q.offset ?? 0,
      games: [...new Set(facets.map(gameOf))], tags: [...new Set(facets.flatMap((m) => m.tags ?? []))],
      missingSelection: (q.selected ?? []).filter((file) => !media.some((m) => m.file === file)),
    };
  };

  const handlers = {
    'window-ready': () => { window.__mock.ready = true; },
    state: () => ({ ...clone(state), media: clone([...media].sort((a, b) => b.mtime - a.mtime).slice(0, 30)), storageUsedBytes: media.reduce((n, m) => n + m.size, 0) }),
    'save-settings': (s) => {
      const restarted = ['width', 'height', 'fps', 'encoder', 'codec', 'verticalMode', 'captureCard', 'hdrCapture', 'diskBuffer']
        .some((key) => JSON.stringify(s[key]) !== JSON.stringify(state.settings[key]));
      state.settings = clone(s);
      return { hotkeyFailures: state.saveHotkeyFailures ?? [], restarted, width: s.width, height: s.height, fps: s.fps };
    },
    estimate: (p) => Math.round(((p.bufferSeconds ?? 0) * (p.bitrateKbps ?? 0)) / 8000),
    'installed-memory-mb': () => 32768,
    'display-info': () => state.display,
    stats: () => state.stats,
    levels: () => state.levels,
    'loud-level': () => -18,
    'set-meters': () => null,
    'set-volume': () => null,
    clip: (seconds) => {
      const file = `C:\\Afterclip test\\Clips\\Desktop_2026-12-07_12-00-0${media.length % 10}.mp4`;
      media.push({ file, name: file.split('\\').pop(), size: 48 * 1048576, mtime: Date.now(), kind: 'clip', favourite: false, archived: false, available: true });
      emit('feedback', { kind: 'clip', ok: true, actualSeconds: seconds || state.settings.bufferSeconds, requestedSeconds: seconds });
      return { file, seconds };
    },
    'share-clip': (p) => (p.action === 'upload' ? 'https://files.example/clip.mp4' : `C:\\Afterclip test\\Clips\\Shared_${p.action}.mp4`),
    'toggle-record': () => {
      state.status = { ...state.status, recording: !state.status.recording, recordingPaused: false, canPauseRecording: !!state.settings.pauseableRecording };
      statusChanged();
      return { recording: state.status.recording };
    },
    'pause-recording': () => { state.status = { ...state.status, recordingPaused: !state.status.recordingPaused }; statusChanged(); },
    'toggle-privacy': () => { state.status = { ...state.status, privacyPaused: !state.status.privacyPaused }; statusChanged(); },
    'toggle-mic': () => { state.settings.micMuted = !state.settings.micMuted; emit('feedback', { kind: 'mic', ok: true, micMuted: state.settings.micMuted }); },
    'toggle-clean-mic': () => { state.settings.cleanMic = !state.settings.cleanMic; emit('feedback', { kind: 'clean-mic', ok: true, cleanMic: state.settings.cleanMic }); },
    'add-marker': () => emit('feedback', { kind: 'marker', ok: true, number: 1 }),
    screenshot: () => emit('feedback', { kind: 'screenshot', ok: true }),
    'show-replay': () => null,
    'switch-capture-source': (p) => {
      state.settings.recordThisPc = !state.settings.recordThisPc;
      if (p == null && state.settings.keepSwitchReplay && state.status.buffering) state.previousSwitchReplay = true;
      return { cardOn: !state.settings.recordThisPc, replaySaved: p?.replaySeconds != null };
    },
    'save-previous-replay': () => {
      state.previousSwitchReplay = false;
      return 'C:\\Afterclip test\\Clips\\Replay.mp4';
    },
    'card-preview': () => null,
    'close-panel': () => null,
    'quit-app': () => null,
    open: () => null,
    reveal: () => null,
    'start-drag': () => null,
    trash: (file) => {
      const index = media.indexOf(byFile(file));
      trashed.push(...media.splice(index, 1));
      return null;
    },
    restore: (files) => {
      let count = 0;
      for (const file of files) {
        const index = trashed.findIndex((m) => m.file === file);
        if (index >= 0) { media.push(...trashed.splice(index, 1)); count += 1; }
      }
      return count;
    },
    'dismiss-session': () => { state.lastSession = null; },
    'set-favourite': ({ file, on }) => { byFile(file).favourite = on; },
    'set-tags': ({ file, tags }) => { byFile(file).tags = tags; },
    'rename-clip': ({ file, name }) => {
      const item = byFile(file);
      item.game = item.game ?? gameOf(item);
      item.name = `${name}.mp4`;
      item.file = file.replace(/[^\\]+$/, item.name);
    },
    'clip-tracks': () => state.clipTracks ?? 2,
    'check-update': () => { state.update = { status: 'checking' }; emit('update', state.update); },
    'install-update': () => null,
    'skip-update': () => { state.settings.skippedUpdate = state.update.version; state.update = { status: 'idle' }; },
    'dismiss-patch-notes': () => { state.settings.seenVersion = state.version.replace(/-dev$/, ''); },
    'install-stream-deck-plugin': () => true,
    'dismiss-stream-deck-plugin': () => { state.streamDeck = { ...state.streamDeck, offer: null }; },
    thumbnail: (file) => (file.endsWith('.png') ? { url: state.assets.thumbnail, duration: 0 } : { url: state.assets.thumbnail, duration: 6 }),
    'preview-strip': () => ({ url: state.assets.strip, frames: 8 }),
    'find-overlaps': () => state.overlaps ?? [],
    'keep-overlap': () => null,
    'clip-loudness': () => ({ seconds: 6, levels: Array.from({ length: 60 }, (_, i) => 0.2 + 0.6 * Math.abs(Math.sin(i / 5))), loudest: 2.4 }),
    'pick-folder': () => 'D:\\Clips',
    'pick-game': () => 'C:\\Games\\Harbor Siege\\HarborSiege.exe',
    'save-diagnostics': () => true,
    'new-api-key': () => { state.remote = { ...state.remote, address: 'http://192.168.1.20:4468/?k=newkey' }; return state.remote; },
    'export-settings': () => true,
    'import-settings': () => false,
    'capture-incidents': () => state.incidents ?? [],
    'session-history': () => state.sessionHistory ?? [],
    'interrupted-recordings': () => state.interrupted ?? [],
    'recover-recording': () => 'C:\\Afterclip test\\Recordings\\Recovered.mp4',
    'dismiss-interrupted-recording': (file) => { state.interrupted = (state.interrupted ?? []).filter((f) => f !== file); },
    'media-page': mediaPage,
    'rename-source': ({ source, name }) => {
      name = name.replace(/[:/\\<>"|?*%]/g, '').trim();
      for (const item of state.media.filter((item) => gameOf(item) === source)) item.game = name;
      return name;
    },
    'audio-choices': () => state.audioChoices,
    'camera-choices': () => state.cameraChoices,
    'card-choices': () => state.cardChoices,
    'card-modes': () => state.cardModes,
    'capture-targets': () => state.captureTargets,
    'running-apps': () => state.runningApps,
    'make-weekly-reel': () => null,
    'restart-admin': () => null,
    'editor-files': () => { const files = state.editorFiles ?? []; state.editorFiles = []; return files; },
    'export-edit': () => 'C:\\Afterclip test\\Clips\\Edit_2026-12-07_12-30-00.mp4',
    'save-timeline-draft': (draft) => { state.timelineDraft = clone(draft); },
    'load-timeline-draft': () => clone(state.timelineDraft) ?? fail('There is no saved timeline draft.'),
    'share-source': () => clone(state.shareSource),
    'share-duration': () => 6,
    'share-video-tracks': () => state.shareVideoTracks ?? 1,
    'save-share-recipe': (recipe) => {
      state.settings.shareRecipes = [...state.settings.shareRecipes.filter((r) => r.name !== recipe.name), recipe];
      state.shareSource.recipes = clone(state.settings.shareRecipes);
    },
    'delete-share-recipe': (name) => {
      state.settings.shareRecipes = state.settings.shareRecipes.filter((r) => r.name !== name);
      state.shareSource.recipes = clone(state.settings.shareRecipes);
    },
    'save-game-layout': () => null,
    'pick-angle': () => null,
    'sync-angle': () => ({ offset: 0.25, confidence: 0.9 }),
    'save-share-draft': (draft) => { state.shareDraft = clone(draft); },
    'load-share-draft': () => clone(state.shareDraft) ?? null,
    'clip-bookmarks': () => state.bookmarks ?? [],
    'recording-markers': () => state.markers ?? [],
    'export-highlights': (p) => p.markers.map((marker) => ({ marker, file: `C:\\Afterclip test\\Clips\\Marker ${marker + 1}.mp4` })),
    'render-clip': () => 'C:\\Afterclip test\\Clips\\Redacted.mp4',
    'export-angles': () => 'C:\\Afterclip test\\Clips\\Angles.mp4',
    'export-webcam': () => 'C:\\Afterclip test\\Clips\\Webcam.mp4',
    'phone-share': () => 'http://192.168.1.20:4469/share/abc',
    'stop-phone-share': () => null,
    'open-share': () => null,
    'open-editor': () => null,
    'open-studio': () => null,
    'studio-state': () => clone(state.studio),
    'preview-folder-moves': () => clone(state.folderMoves ?? []),
    'apply-folder-moves': (moves) => ({ moved: moves.filter((move) => !move.blocked).length, skipped: moves.filter((move) => move.blocked).length, errors: [] }),
    'preview-storage-cleanup': () => clone(state.cleanupPreview ?? { folder: state.settings.outputDir, freeBytes: 0, scheduledBytes: 0, scheduled: [], protected: [] }),
    'choose-archive-folder': () => 'E:\\Archive',
    'configure-media-archive': ({ folder, days }) => { state.studio.prefs.archiveFolder = folder; state.studio.prefs.archiveDays = days; },
    'run-media-archive': () => 3,
    'bring-media-back': (file) => { Object.assign(byFile(file), { archived: false, available: true }); },
    'capture-performance-report': () => state.performanceReport,
    'save-capture-baseline': () => state.performanceReport,
    'capture-baseline': () => null,
    'backup-library': () => 12,
    'restore-library': () => 12,
    'enqueue-batch': ({ files, recipe }) => { state.studio.jobs.push(...files.map((file, i) => ({ id: i + 1, file, recipe, status: 'queued' }))); },
    'control-batch': ([paused, pauseInGame]) => { Object.assign(state.studio, { paused, pauseInGame }); },
    'configure-recovery': ([seconds, mb]) => { Object.assign(state.studio.prefs, { recoverySeconds: seconds, recoveryMb: mb }); },
    'restore-replay': () => 'C:\\Afterclip test\\Clips\\Recovered replay.mp4',
    'checkpoint-now': () => { state.studio.recovery = Date.now(); },
    'import-clips': () => ({ count: 2, errors: [] }),
    'set-watch-folder': ([on]) => { state.studio.prefs.watchFolder = on ? 'D:\\Incoming' : null; },
    'audio-setup': () => state.audioSetup,
    'apply-audio-roles': () => null,
    'test-audio-tracks': () => [{ track: 1, db: -12.5, silent: false }, { track: 2, db: null, silent: true }],
    'screenshot-index-busy': () => false,
    'screenshots-to-index': () => [],
    'screenshot-image': () => [],
    'save-screenshot-text': () => null,
  };

  window.__mock = {
    state, calls, ready: false,
    emit,
    respond(channel, fn) { overrides.set(channel, fn); },
    callsTo(channel) { return calls.filter((c) => c.channel === channel).map((c) => c.payload); },
    unknown: [],
  };

  const invoke = async (command, args) => {
    const channel = command.replace(/_/g, '-');
    const payload = clone(args?.payload);
    calls.push({ channel, payload });
    const handler = overrides.get(channel) ?? handlers[channel];
    if (!handler) {
      window.__mock.unknown.push(channel);
      throw `The test backend has no answer for ${channel}.`;
    }
    // A tick later, as the real IPC is, so a page never relies on an answer arriving at once.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return clone(await handler(payload, state));
  };

  window.__TAURI__ = {
    core: {
      invoke,
      // As on Windows: the asset protocol, served by the test's routes from a generated video.
      convertFileSrc: (file) => `http://asset.localhost/${encodeURIComponent(file)}`,
    },
    event: {
      listen: async (name, fn) => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(fn);
        return () => listeners.get(name).delete(fn);
      },
    },
  };
}
