// The test backend's starting state: what a running Afterclip would answer, with made-up games, devices and files,
// so screenshots and checks never depend on the machine they run on. Shapes follow the Rust side (main.rs state(),
// media.rs Media, settings.rs Settings); src/test/renderer/contract.spec.js checks the settings keys still match.
const fs = require('node:fs');
const path = require('node:path');

const ASSETS = path.join(__dirname, '.assets');
/** A fixed "now", so "2 hr ago", buffer timers and dates in screenshots never change. 7 Dec 2026, 18:00 UTC. */
const NOW = Date.UTC(2026, 11, 7, 18, 0, 0);
const HOUR = 3600000;
const DIR = 'C:\\Users\\Player\\Videos\\Afterclip';

const dataUrl = (file, type) => `data:${type};base64,${fs.readFileSync(path.join(ASSETS, file)).toString('base64')}`;

function settings() {
  return {
    audioPresetHotkey: '', audioPresets: [],
    audioSources: [
      { device: 'default', kind: 'output', label: 'Desktop audio', mix: true, ownTrack: false, volume: 1 },
      { device: 'default', kind: 'input', label: 'Microphone', mix: true, ownTrack: true, volume: 1 },
    ],
    autoClip: false, autoClipLevelDb: -6, autoClipSeconds: 30, autoClipSource: 'mic', autoUpdate: true,
    beepEnabled: true, bitrateKbps: 20000, bufferOnlyInGames: true, bufferSeconds: 120,
    cameraCorner: 'bottom-right', cameraDevice: '', cameraEnabled: false, cameraSize: 22,
    captureCard: false, captureCardAudio: '', captureCardDevice: '', captureMic: true, capturePresets: [],
    cardAudioOwnTrack: false, cardAudioVolume: 1, cardBitrateKbps: 60000, cardFps: 60, cardHdr: false, cardHotkey: '',
    cardPauseWithoutSignal: true, cardResolution: '2160', cleanMic: false, clipAfterSeconds: 0, closeToTray: true,
    codec: 'h264', controllerClip: 'r3', controllerClipSeconds: 30, controllerEnabled: false, controllerMarker: '',
    controllerMic: '', controllerRecord: '', controllerScreenshot: '', deleteAfterDays: 0, discordWebhooks: [],
    diskBuffer: false, encoder: 'auto', encoderPreset: 'p3', evenAudio: true, extendOnDoublePress: true, fps: 60,
    frameRate: '60', freeMemoryInGames: true, gameAudio: true, gameAudioOwnTrack: false, gameAudioVolume: 1,
    gameFolders: false, groupBy: 'program',
    sourceNames: {},
    keepSwitchReplay: false,
    gameProfiles: [{ exe: 'skylinedrift.exe', name: 'Skyline Drift', autoRecord: true }],
    hdrCapture: false, height: 1080, isolatedWebcam: false, keepTagged: false, launchOnStartup: true, lowSpaceWarnGb: 10,
    manualTarget: null, markerClipSeconds: 30, markerHotkey: 'Alt+Shift+K', markerKeys: [], micHotkey: 'Alt+Shift+M',
    micMuted: false, multipass: false, outputDir: DIR, pauseableRecording: false,
    presets: [{ hotkey: 'Alt+Shift+1', seconds: 15 }, { hotkey: 'Alt+Shift+2', seconds: 30 }, { hotkey: 'Alt+Shift+3', seconds: 60 }, { hotkey: 'Alt+Shift+4', seconds: 0 }],
    privacyHotkey: '', pushToTalk: false, pushToTalkKey: 'Mouse4', quality: 'medium', recordHotkey: 'Alt+Shift+R',
    recordSplitSeconds: 0, recordThisPc: false, recordingOnly: false, remotePort: 4468, remoteStreamDeck: false,
    replayHotkey: '', replayRamMb: 0, resolution: '1080', runAsAdmin: false, screenshotHotkey: 'Alt+Shift+S',
    seenVersion: '1.9.1', shareRecipes: [{ name: 'Discord small', action: 'compress', tracks: [0], even: true, maxMb: 10 }],
    skippedUpdate: '', starClipHotkey: 'Alt+Shift+F', starClipSeconds: 30, startMinimized: true, storageLimitGb: 0,
    streamDeckOfferSeen: '', testPattern: false, toastCorner: 'top-right', toastEnabled: true, uploadField: 'file',
    uploadToken: '', uploadUrl: '', usagePing: false, verticalFaceCam: true, verticalLayouts: {}, verticalMode: false,
    weeklyReel: false, weeklyReelTag: '', width: 1920,
  };
}

function media() {
  const item = (name, kind, hoursAgo, extra = {}) => ({
    file: `${DIR}\\${kind === 'clip' ? 'Clips' : kind === 'recording' ? 'Recordings' : 'Screenshots'}\\${name}`,
    name, size: kind === 'screenshot' ? 2 * 1048576 : kind === 'recording' ? 1.6 * 1073741824 : 48 * 1048576,
    mtime: NOW - hoursAgo * HOUR, kind, favourite: false, archived: false, available: true, ...extra,
  });
  return [
    item('Skyline Drift_2026-12-07_17-41-12_30s.mp4', 'clip', 0.3, { favourite: true, tags: ['funny'] }),
    item('Skyline Drift_2026-12-07_17-20-45_15s.mp4', 'clip', 0.7),
    item('Harbor Siege_2026-12-07_15-02-03_30s.mp4', 'clip', 3, { tags: ['clutch'] }),
    item('Harbor Siege_2026-12-06_21-14-50_60s.mp4', 'clip', 21),
    item('Clip_2026-12-05_19-00-00_full.mp4', 'clip', 47),
    item('Moonlit Kart_2026-11-20_20-30-00_30s.mp4', 'clip', 430, { archived: true, available: true }),
    item('Skyline Drift_2026-12-07_16-00-00.mp4', 'recording', 2),
    item('Skyline Drift_2026-12-07_17-45-30.png', 'screenshot', 0.25),
  ];
}

function state() {
  return {
    activeBufferSeconds: 120, activeProfile: null,
    capture: { elevated: false, mode: 'desktop', needsAdmin: false, noPicture: false, noSignal: false, suggestAdmin: false, suggestCardHdr: false },
    controllers: [], encoderInUse: 'obs_nvenc_h264_tex', estimateMb: 300, hotkeyFailures: [], lastSession: null,
    media: media(),
    patchNotes: '- Privacy pause blocks picture and sound until you resume.\n- Discord and game launchers no longer count as games.',
    remote: { address: null, error: null, on: false, port: 4468 },
    settings: settings(),
    status: { bufferOnDisk: false, buffering: true, bufferingSince: NOW - 95000, canPauseRecording: false, hdr: false,
      privacyPaused: false, recording: false, recordingOnly: false, recordingPaused: false, state: 'ready',
      waitingForGame: false, waitingForSignal: false },
    storageUsedBytes: 0, streamDeck: { available: null, offer: null }, update: { status: 'idle' }, version: '1.9.1',

    // The rest isn't part of state(): it's what other commands answer.
    display: { width: 2560, height: 1440, refresh: 144 },
    stats: { ok: true, fps: 60, encoderSkipped: 0, encoderTotal: 7200, renderLagged: 0, renderTotal: 7200, cpu: 2.4,
      memoryMb: 612, diskFreeMb: 512000, replayBytes: 300 * 1048576, replaySeconds: 95, bufferWriteBytes: 0, captureWriteBytes: 0, directReplaySaves: 0 },
    levels: [{ index: -1, db: -14 }, { index: 0, db: -20 }, { index: 1, db: -32 }],
    audioChoices: {
      ok: true,
      outputs: [{ id: 'default', name: 'Default' }, { id: 'speakers', name: 'Speakers (Realtek Audio)' }, { id: 'headset-out', name: 'Headset (USB Audio)' }],
      inputs: [{ id: 'default', name: 'Default' }, { id: 'usb-mic', name: 'Microphone (USB Mic)' }],
      apps: [{ id: 'Voice chat:Chat_Window:voicechat.exe', name: '[voicechat.exe]: Voice chat' }, { id: 'Music:Music_Window:music.exe', name: '[music.exe]: Music' }],
    },
    cameraChoices: [{ id: 'webcam-1', name: 'USB Webcam' }],
    cardChoices: { cards: [{ id: 'capture-card-1', name: 'Game Capture 4K' }, { id: 'webcam-1', name: 'USB Webcam' }], audio: [{ id: 'capture-card-audio', name: 'Game Capture 4K Audio' }], doubled: null },
    cardModes: [{ width: 3840, height: 2160, fps: 60 }, { width: 2560, height: 1440, fps: 120 }, { width: 1920, height: 1080, fps: 120 }, { width: 1280, height: 720, fps: 60 }],
    captureTargets: {
      ok: true,
      monitors: [{ id: 'monitor-1', name: 'Monitor 1: 2560x1440 @ 0,0 (Primary Monitor)' }, { id: 'monitor-2', name: 'Monitor 2: 1920x1080 @ 2560,0' }],
      windows: [{ id: 'Skyline Drift:GameWindow:skylinedrift.exe', name: '[skylinedrift.exe]: Skyline Drift' }],
    },
    runningApps: [
      { exe: 'harborsiege.exe', name: 'Harbor Siege', icon: null, game: true },
      { exe: 'notes.exe', name: 'Notes', icon: null, game: false },
    ],
    sessionHistory: [
      { name: 'Skyline Drift', startMs: NOW - 2 * HOUR, endMs: NOW - 0.2 * HOUR, clips: 2 },
      { name: 'Harbor Siege', startMs: NOW - 22 * HOUR, endMs: NOW - 20 * HOUR, clips: 1 },
    ],
    studio: { jobs: [], pauseInGame: true, paused: false, previousReplay: false, recipes: ['Discord small'], recovery: null, selection: [],
      prefs: { archiveDays: 0, archiveFolder: null, recoveryMb: 0, recoverySeconds: 0, watchFolder: null } },
    audioSetup: {
      sources: [{ index: 0, label: 'Desktop audio', ownTrack: false }, { index: 1, label: 'Microphone', ownTrack: true }],
      mixer: null, mixerError: 'No Voicemeeter mixer found.',
    },
    performanceReport: { version: '1.9.1', measuredAt: NOW, width: 1920, height: 1080, fps: 60, encoder: 'NVENC H.264',
      bufferSeconds: 120, diskBuffer: false, recording: false, pauseable: false, separateWebcam: false, cpu: 2.4,
      peakMemoryMb: 640, laggedFrames: 0, skippedFrames: 0, bufferWriteBytes: 0, processWriteBytes: 1048576, saveMs: 180, clipBytes: 30 * 1048576 },
    shareSource: {
      file: `${DIR}\\Clips\\Skyline Drift_2026-12-07_17-41-12_30s.mp4`, name: 'Skyline Drift_2026-12-07_17-41-12_30s.mp4',
      channels: [{ index: 0, name: 'Discord' }], canUpload: false, game: 'Skyline Drift', at: 0, even: true,
      recipes: [{ name: 'Discord small', action: 'compress', tracks: [0], even: true, maxMb: 10 }], layout: null,
      hasBookmarks: false, isRecording: false,
    },
    editorFiles: [],
    assets: { thumbnail: dataUrl('thumb.jpg', 'image/jpeg'), strip: dataUrl('strip.jpg', 'image/jpeg') },
  };
}

module.exports = { ASSETS, NOW, HOUR, DIR, state, settings };
