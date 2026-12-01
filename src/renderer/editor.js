const api = window.afterclip;
const $ = (id) => document.getElementById(id);
const video = $('video');
const MIN_LENGTH = 0.5;
const KEYFRAME_SECONDS = 1;

let segments = []; // { id, file, name, url, duration, start, end }
let currentId = null;
let nextId = 1;
let playingAll = false;
let freezeTimer = null;
const PAGE_SIZE = 40;
let libraryPage = { offset: 0 };
let libraryRequest = 0;
let searchTimer;
let sharingDraft = false;
let exporting = false;
const info = new Map();

const clock = (seconds, tenths = false) => {
  const s = Math.max(0, seconds);
  const whole = Math.floor(s);
  const base = `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
  return tenths ? `${base}.${Math.floor((s - whole) * 10)}` : base;
};
const displayName = (name) => {
  const m = /^(.*?)_\d{4}-\d{2}-\d{2}_/.exec(name);
  return m ? (/^(Clip|Recording)$/.test(m[1]) ? 'Desktop' : m[1]) : name.replace(/\.[^.]+$/, '');
};
const current = () => segments.find((s) => s.id === currentId);
const setMessage = (text, bad) => {
  $('message').textContent = text;
  $('message').classList.toggle('warn', !!bad);
};

async function infoFor(file) {
  if (!info.has(file)) info.set(file, await api.invoke('thumbnail', file));
  return info.get(file);
}

async function readSegment(file) {
  const details = await infoFor(file);
  if (!details || !(details.duration > 0)) return null;
  const name = file.split(/[\\/]/).pop();
  return { id: nextId++, file, name, url: details.url, duration: details.duration, start: 0, end: details.duration };
}

async function addClip(file) {
  const segment = await readSegment(file);
  if (!segment) {
    setMessage(`Couldn't read ${file}.`, true);
    return;
  }
  segments.push(segment);
  select(segment.id);
  renderSegments();
  if (segments.length === 1) loadTracks(file);
}

// One volume per audio track, applied when saving. Tracks left at 100% are copied untouched.
let gains = [];
async function loadTracks(file) {
  const count = await api.invoke('clip-tracks', file).catch(() => 0);
  if (segments[0]?.file !== file || sharingDraft) return;
  gains = Array(count).fill(1);
  renderMixer();
}

function renderMixer() {
  const mixer = $('mixer');
  mixer.hidden = !segments.length || gains.length < 1;
  mixer.replaceChildren(...gains.map((gain, index) => {
    const row = document.createElement('label');
    row.className = 'mixer-track';
    const name = document.createElement('span');
    name.textContent = index === 0 ? 'Main mix' : `Track ${index + 1}`;
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'volume';
    slider.min = 0;
    slider.max = 200;
    slider.step = 5;
    slider.value = Math.round(gain * 100);
    slider.setAttribute('aria-label', `${name.textContent} volume`);
    const value = document.createElement('output');
    const describe = () => { value.textContent = gains[index] === 0 ? 'Off' : `${Math.round(gains[index] * 100)}%`; };
    slider.oninput = () => { gains[index] = Number(slider.value) / 100; describe(); };
    describe();
    row.append(name, slider, value);
    return row;
  }));
}

function select(id, seekTo) {
  const segment = segments.find((s) => s.id === id);
  if (!segment) return;
  clearTimeout(freezeTimer);
  freezeTimer = null;
  const changed = currentId !== id;
  currentId = id;
  $('segment-speed').value = segment.speed ?? 1;
  $('segment-freeze').value = segment.freeze ?? 0;
  video.playbackRate = segment.speed ?? 1;
  const src = api.videoUrl(segment.file);
  if (video.src !== src) {
    video.src = src;
    video.onloadedmetadata = () => { video.currentTime = seekTo ?? segment.start; };
  } else if (changed || seekTo !== undefined) {
    video.currentTime = seekTo ?? segment.start;
  }
  renderSegments();
  renderTrim();
  if (changed) renderWave();
}

function renderTotal() {
  const total = segments.reduce((sum, s) => sum + (s.end - s.start) / (s.speed ?? 1) + (s.freeze ?? 0), 0);
  $('total').textContent = clock(total);
  const none = segments.length === 0;
  $('segment-speed').disabled = $('segment-freeze').disabled = none;
  $('export').disabled = none || exporting || sharingDraft;
  $('export').textContent = exporting ? 'Saving' : segments.length > 1 ? 'Merge and save' : 'Save video';
  $('save-draft').disabled = none || sharingDraft || exporting;
  $('load-draft').disabled = sharingDraft || exporting;
  for (const id of ['play', 'set-start', 'set-end', 'split-segment']) $(id).disabled = none;
  $('play-all').disabled = segments.length < 2;
  $('player-empty').hidden = !none;
  $('trim').hidden = none;
  $('precise-times').hidden = none || !$('precise').checked;
  $('mixer').hidden = none || gains.length < 1;
}

function move(from, to) {
  if (to < 0 || to >= segments.length) return;
  const [segment] = segments.splice(from, 1);
  segments.splice(to, 0, segment);
  renderSegments();
}

function renderSegments() {
  const list = $('segments');
  if (!segments.length) {
    const empty = document.createElement('div');
    empty.className = 'segments-empty';
    empty.textContent = 'Clips you add appear here, in the order they\'ll play.';
    list.replaceChildren(empty);
    renderTotal();
    return;
  }
  list.replaceChildren(...segments.map((s, index) => {
    const card = document.createElement('div');
    card.className = 'segment';
    card.classList.toggle('current', s.id === currentId);
    card.draggable = true;
    card.title = s.name;
    card.onclick = () => select(s.id);
    card.ondragstart = (e) => { e.dataTransfer.setData('text/plain', String(index)); card.classList.add('dragging'); };
    card.ondragend = () => card.classList.remove('dragging');
    card.ondragover = (e) => e.preventDefault();
    card.ondrop = (e) => { e.preventDefault(); move(Number(e.dataTransfer.getData('text/plain')), index); };
    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    const img = document.createElement('img');
    img.alt = '';
    img.src = s.url;
    thumb.append(img);
    const foot = document.createElement('div');
    foot.className = 'segment-foot';
    const length = document.createElement('span');
    length.textContent = clock(s.end - s.start, true);
    const button = (label, aria, fn) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.setAttribute('aria-label', `${aria} ${s.name}`);
      b.title = aria;
      b.onclick = (e) => { e.stopPropagation(); fn(); };
      return b;
    };
    foot.append(
      length,
      button('‹', 'Move earlier', () => move(index, index - 1)),
      button('›', 'Move later', () => move(index, index + 1)),
      button('×', 'Remove', () => {
        segments.splice(index, 1);
        if (s.id === currentId) {
          currentId = null;
          video.removeAttribute('src');
          video.load();
          const next = segments[Math.min(index, segments.length - 1)];
          if (next) { select(next.id); return; }
        }
        renderSegments();
        renderTrim();
      }),
    );
    card.append(thumb, foot);
    return card;
  }));
  renderTotal();
}

// The main mix's loudness for each clip, drawn under the trim handles so a moment is easy to find.
const waves = new Map();
function waveFor(file) {
  if (!waves.has(file)) waves.set(file, api.invoke('clip-loudness', file).catch(() => null));
  return waves.get(file);
}

async function renderWave() {
  const s = current();
  const canvas = $('wave');
  const wave = s ? await waveFor(s.file) : null;
  // Another clip may have been chosen while this one was being worked out.
  if (current() !== s) return;
  $('loudest').disabled = !wave?.levels?.length;
  const box = canvas.getBoundingClientRect();
  const scale = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(box.width * scale));
  canvas.height = Math.max(1, Math.round(box.height * scale));
  const draw = canvas.getContext('2d');
  draw.clearRect(0, 0, canvas.width, canvas.height);
  if (!s || !wave?.levels?.length) return;
  // The extract stops after 10 minutes, so a longer recording only has its start drawn.
  const covered = Math.min(1, wave.seconds / s.duration);
  const step = (canvas.width * covered) / wave.levels.length;
  draw.fillStyle = getComputedStyle(canvas).color;
  wave.levels.forEach((level, i) => {
    const height = Math.max(scale, level * canvas.height * 0.9);
    draw.fillRect(i * step, (canvas.height - height) / 2, Math.max(scale, step - scale * 0.5), height);
  });
}
new ResizeObserver(() => renderWave()).observe($('trim'));

$('loudest').onclick = async () => {
  const s = current();
  const wave = s && await waveFor(s.file);
  if (!wave?.levels?.length) return;
  let loudest = 0;
  wave.levels.forEach((level, i) => { if (level > wave.levels[loudest]) loudest = i; });
  // A couple of seconds before, so what leads up to it plays too.
  video.currentTime = Math.max(0, ((loudest + 0.5) / wave.levels.length) * wave.seconds - 2);
  renderPlayhead();
};

function renderTrim() {
  const s = current();
  if (!s) return;
  $('exact-start').value = Number(s.start.toFixed(3));
  $('exact-end').value = Number(s.end.toFixed(3));
  $('exact-start').max = $('exact-end').max = s.duration;
  const pct = (t) => `${(t / s.duration) * 100}%`;
  $('kept').style.left = pct(s.start);
  $('kept').style.width = `${((s.end - s.start) / s.duration) * 100}%`;
  $('handle-start').style.left = pct(s.start);
  $('handle-end').style.left = pct(s.end);
  renderPlayhead();
}

function renderPlayhead() {
  const s = current();
  if (!s) return;
  $('playhead').style.left = `${(video.currentTime / s.duration) * 100}%`;
  $('time').textContent = `${clock(video.currentTime, true)} / ${clock(s.duration, true)}`;
}

function setTrim(which, time) {
  const s = current();
  if (!s || !Number.isFinite(time)) return;
  const minimum = Math.min(s.duration, $('precise').checked ? 0.001 : MIN_LENGTH);
  if (which === 'start') s.start = Math.min(Math.max(0, time), Math.max(0, s.end - minimum));
  else s.end = Math.min(s.duration, Math.max(time, s.start + minimum));
  renderTrim();
  renderSegments();
}

function bindHandle(handle, which) {
  handle.onpointerdown = (down) => {
    down.preventDefault();
    handle.setPointerCapture(down.pointerId);
    video.pause();
    const rect = $('trim').getBoundingClientRect();
    handle.onpointermove = (e) => {
      const s = current();
      if (!s) return;
      setTrim(which, ((e.clientX - rect.left) / rect.width) * s.duration);
      video.currentTime = which === 'start' ? s.start : s.end;
    };
    handle.onpointerup = () => { handle.onpointermove = null; handle.onpointerup = null; };
  };
  // Arrow keys nudge a handle, for anyone not using a mouse.
  handle.onkeydown = (e) => {
    const s = current();
    if (!s || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    const step = e.key === 'ArrowLeft' ? -0.1 : 0.1;
    setTrim(which, (which === 'start' ? s.start : s.end) + step);
    video.currentTime = which === 'start' ? s.start : s.end;
  };
}

function playSegment() {
  const s = current();
  if (!s) return;
  if (video.currentTime < s.start || video.currentTime >= s.end - 0.05) video.currentTime = s.start;
  video.play().catch((e) => setMessage(`This video can't be previewed here: ${e.message}`, true));
}

function finishSegment(s) {
  if (!s || freezeTimer) return;
  if (s.freeze) {
    video.pause();
    if (video.currentTime > s.end) video.currentTime = Math.max(s.start, s.end - 0.001);
    freezeTimer = setTimeout(() => {
      freezeTimer = null;
      if (current() === s) advanceSegment(s);
    }, s.freeze * 1000);
    return;
  }
  advanceSegment(s);
}

function advanceSegment(s) {
  if (playingAll) {
    const next = segments[segments.indexOf(s) + 1];
    if (next) {
      select(next.id);
      video.addEventListener('seeked', () => video.play(), { once: true });
      return;
    }
    playingAll = false;
  }
  video.pause();
}
video.ontimeupdate = () => {
  renderPlayhead();
  const s = current();
  if (s && !video.paused && video.currentTime >= s.end) finishSegment(s);
};
video.onended = () => finishSegment(current());
video.onplay = () => { $('play').textContent = 'Pause'; };
video.onpause = () => { $('play').textContent = 'Play'; };
video.onerror = () => {
  if (video.getAttribute('src')) setMessage("This video can't be previewed here, but it can still be trimmed and saved.", true);
};
$('play').onclick = () => {
  playingAll = false;
  clearTimeout(freezeTimer);
  freezeTimer = null;
  if (video.paused) playSegment(); else video.pause();
};
$('play-all').onclick = () => {
  playingAll = true;
  select(segments[0].id, segments[0].start);
  video.addEventListener('seeked', () => video.play(), { once: true });
};
$('set-start').onclick = () => setTrim('start', video.currentTime);
$('set-end').onclick = () => setTrim('end', video.currentTime);
$('split-segment').onclick = () => {
  const s = current();
  const at = video.currentTime;
  if (!s || at - s.start < MIN_LENGTH || s.end - at < MIN_LENGTH) {
    return setMessage('Move the playhead at least half a second from either end.', true);
  }
  video.pause();
  const next = { ...s, id: nextId++, start: at };
  s.end = at;
  s.freeze = 0;
  segments.splice(segments.indexOf(s) + 1, 0, next);
  select(next.id, at);
};
$('trim').onclick = (e) => {
  const s = current();
  if (!s || e.target.classList.contains('trim-handle')) return;
  const rect = $('trim').getBoundingClientRect();
  video.currentTime = ((e.clientX - rect.left) / rect.width) * s.duration;
};
bindHandle($('handle-start'), 'start');
bindHandle($('handle-end'), 'end');

$('precise').onchange = renderTotal;
for (const side of ['start', 'end']) {
  $('exact-' + side).onchange = (event) => {
    setTrim(side, event.target.valueAsNumber);
    if (current()) video.currentTime = current()[side];
  };
}

function editContents(forExport) {
  const precise = $('precise').checked;
  return {
    segments: segments.map((s) => ({ file: s.file, start: s.start,
      end: forExport && !precise && s.duration - s.end < 0.05 ? -1 : s.end,
      speed: s.speed ?? 1, freeze: s.freeze ?? 0 })),
    gains: [...gains], precise,
  };
}

$('segment-speed').onchange = () => {
  const segment = current();
  if (!segment) return;
  segment.speed = video.playbackRate = Number($('segment-speed').value);
  renderTotal();
};
$('segment-freeze').onchange = () => {
  const segment = current();
  if (!segment) return;
  segment.freeze = Math.max(0, Math.min(10, $('segment-freeze').valueAsNumber || 0));
  $('segment-freeze').value = segment.freeze;
  renderTotal();
};

$('save-draft').onclick = async () => {
  sharingDraft = true;
  renderTotal();
  try {
    await api.invoke('save-timeline-draft', editContents(false));
    setMessage('Timeline draft saved.');
  } catch (error) { setMessage(error.message, true); }
  finally { sharingDraft = false; renderTotal(); }
};

$('load-draft').onclick = async () => {
  sharingDraft = true;
  renderTotal();
  try {
    const draft = await api.invoke('load-timeline-draft');
    if (!draft) return setMessage('There is no saved timeline draft yet.');
    const restored = [];
    for (const item of draft.segments) {
      const segment = await readSegment(item.file).catch(() => null);
      if (!segment) continue;
      segment.start = Math.max(0, item.start);
      segment.end = item.end < 0 ? segment.duration : Math.min(item.end, segment.duration);
      segment.speed = item.speed ?? 1;
      segment.freeze = item.freeze ?? 0;
      if (segment.start < segment.end) restored.push(segment);
    }
    if (!restored.length) return setMessage('The clips in this draft are unavailable.', true);
    const count = await api.invoke('clip-tracks', restored[0].file).catch(() => 0);
    gains = Array.from({ length: count }, (_, i) => draft.gains[i] ?? 1);
    segments = restored;
    $('precise').checked = draft.precise;
    video.pause();
    playingAll = false;
    select(segments[0].id);
    renderMixer();
    const missing = draft.segments.length - restored.length;
    setMessage(missing ? `Timeline draft loaded. ${missing} unavailable ${missing === 1 ? 'clip was' : 'clips were'} skipped.` : 'Timeline draft loaded.', missing > 0);
  } catch (error) { setMessage(error.message, true); }
  finally { sharingDraft = false; renderTotal(); }
};

$('export').onclick = async () => {
  exporting = true;
  renderTotal();
  setMessage('Saving your video.');
  try {
    // An end at the very end of a clip keeps everything, including its final partial frame.
    const file = await api.invoke('export-edit', editContents(true));
    setMessage(`Saved ${file.split(/[\\/]/).pop()} to your clips.`);
    loadLibrary();
  } catch (e) {
    setMessage(String(e.message ?? e), true);
  } finally {
    exporting = false;
    renderTotal();
  }
};

async function loadLibrary(offset = libraryPage.offset) {
  clearTimeout(searchTimer);
  const request = ++libraryRequest;
  let page;
  try {
    page = await api.invoke('media-page', { kind: 'video', search: $('editor-search').value, offset, limit: PAGE_SIZE });
  } catch (error) {
    if (request === libraryRequest) setMessage(error.message, true);
    return;
  }
  if (request !== libraryRequest) return;
  const offsetChanged = page.offset !== libraryPage.offset;
  libraryPage = page;
  $('editor-pages').hidden = page.total <= PAGE_SIZE;
  $('editor-prev').disabled = page.offset === 0;
  $('editor-next').disabled = page.offset + page.items.length >= page.total;
  $('editor-range').textContent = `${page.offset + 1}–${page.offset + page.items.length} of ${page.total}`;
  const list = $('library');
  observer.disconnect();
  list.replaceChildren(...page.items.map((m) => {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.className = 'lib-item';
    b.title = `Add ${m.name} to the timeline`;
    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    const img = document.createElement('img');
    img.alt = '';
    const badge = document.createElement('span');
    badge.className = 'length';
    badge.hidden = true;
    thumb.append(img, badge);
    const title = document.createElement('div');
    title.className = 'item-title';
    title.textContent = `${m.favourite ? '★ ' : ''}${displayName(m.name)}`;
    const sub = document.createElement('div');
    sub.className = 'item-sub';
    sub.textContent = new Date(m.mtime).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
    b.append(thumb, title, sub);
    b.onclick = () => addClip(m.file);
    li.append(b);
    b.dataset.file = m.file;
    observer.observe(b);
    return li;
  }));
  if (offsetChanged) list.scrollTop = 0;
}

$('editor-prev').onclick = () => loadLibrary(libraryPage.offset - PAGE_SIZE);
$('editor-next').onclick = () => loadLibrary(libraryPage.offset + PAGE_SIZE);
$('editor-search').oninput = () => {
  ++libraryRequest;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadLibrary(0), 140);
};

const observer = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    observer.unobserve(entry.target);
    infoFor(entry.target.dataset.file).then((details) => {
      if (!details) return;
      entry.target.querySelector('img').src = details.url;
      const badge = entry.target.querySelector('.length');
      badge.textContent = clock(details.duration);
      badge.hidden = false;
    });
  }
});

async function takeFiles() {
  const files = await api.invoke('editor-files');
  for (const file of files) await addClip(file);
}

api.on('editor-files', takeFiles);
api.on('feedback', (f) => { if (f.ok && (f.kind === 'clip' || f.kind === 'recording-saved')) loadLibrary(); });

renderSegments();
Promise.all([loadLibrary(), takeFiles()])
  .catch((e) => setMessage(String(e.message ?? e), true))
  .finally(() => api.ready());
