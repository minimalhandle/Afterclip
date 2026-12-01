let blurRegion = null;
let cuts = [];
let phoneTimer = null;

$('export-webcam').onclick = () => runEdit('export-webcam', clip.file, 'Exporting webcam video…');

function setupExtras() {
  blurRegion = null;
  pinSelection.hidden = true;
  $('redact-audio').value = '';
  $('redact-from').value = start.toFixed(2);
  $('redact-to').value = end.toFixed(2);
  const tracks = [...$('share-track-list').querySelectorAll('input')];
  $('redact-track').replaceChildren(new Option('All audio tracks', ''),
    ...(tracks.length ? tracks.map((track, index) => new Option(index === 0 ? 'Main mix' : 'Track ' + (index + 1), index))
      : [new Option('Main mix', '0')]));
  $('bookmark-results').replaceChildren();
  $('highlight-markers').replaceChildren();
  $('highlight-recipe').value = '';
  renderActions();
  $('angle-follow').checked = false;
  cuts = [];
  renderCuts();
}

async function editDraft(task) {
  if (busy || !clip) return;
  const source = clip;
  const generation = request;
  busy = true;
  renderActions();
  try {
    await task(source, () => generation === request);
  } catch (error) {
    if (generation === request) note(error.message, true);
  } finally {
    busy = false;
    renderActions();
  }
}

$('share-save-draft').onclick = () => editDraft(async (source, current) => {
  const channel = source.channels.find((item) => item.index === Number($('share-webhook').value));
  const edit = {
    start, end, precise: preciseTrim(), tracks: selectedTracks(), channel: channel?.name,
    layout: activeLayout, blurRegion, redactFrom: $('redact-from').value, redactTo: $('redact-to').value,
    redactAudio: $('redact-audio').value, redactTrack: $('redact-track').value,
    cuts, angleOffset: $('angle-offset').value, angleAudio: $('angle-audio').checked,
  };
  await api.invoke('save-share-draft', { file: source.file, edit, includeAngle: !!angle.getAttribute('src') });
  if (current()) note('Draft saved for this clip.');
});

$('share-load-draft').onclick = () => editDraft(async (source, current) => {
  const draft = await api.invoke('load-share-draft', source.file);
  if (!current()) return;
  if (!draft) return note('There is no saved draft for this clip yet.');
  const { edit } = draft;
  end = Math.min(duration, edit.end);
  start = Math.min(edit.start, end);
  $('share-precise').checked = edit.precise;
  const trackBoxes = [...$('share-track-list').querySelectorAll('input')];
  for (const box of trackBoxes) box.checked = edit.tracks.includes(Number(box.value));
  const channel = source.channels.find((item) => item.name === edit.channel);
  if (channel) $('share-webhook').value = channel.index;
  setLayout(edit.layout);
  blurRegion = edit.blurRegion;
  $('redact-from').value = edit.redactFrom;
  $('redact-to').value = edit.redactTo;
  $('redact-audio').value = edit.redactAudio;
  $('redact-track').value = edit.redactTrack;
  showAngle(false);
  if (draft.angle) angle.src = api.videoUrl(draft.angle);
  else { angle.removeAttribute('src'); angle.load(); }
  $('angle-offset').value = edit.angleOffset;
  $('angle-audio').checked = edit.angleAudio;
  cuts = edit.cuts;
  updateAngleButtons();
  renderCuts();
  renderTrim();
  video.pause();
  seek(start);
  const warning = draft.missingAngle ? ' The second angle is unavailable.' : '';
  note('Draft loaded.' + warning, draft.missingAngle);
});

function setBlurRegion(rect) {
  blurRegion = rect;
  note('Blur region selected. Set the time range and save a redacted copy.');
}

$('redact-region').onclick = () => beginRegion('redaction');
$('redact-clear').onclick = () => { blurRegion = null; pinSelection.hidden = true; note('Blur region cleared.'); };
$('redact-mark-from').onclick = () => { $('redact-from').value = video.currentTime.toFixed(2); };
$('redact-mark-to').onclick = () => { $('redact-to').value = video.currentTime.toFixed(2); };

async function runEdit(command, payload, message) {
  if (busy) return;
  busy = true;
  renderActions();
  const generation = request;
  note(message);
  try {
    const output = await api.invoke(command, payload);
    if (generation === request) note('Saved ' + output.split(/[\\/]/).at(-1));
  } catch (error) {
    if (generation === request) note(error.message, true);
  } finally {
    busy = false;
    renderActions();
  }
}

$('redact-export').onclick = () => {
  const mode = $('redact-audio').value;
  if (!blurRegion && !mode) return note('Draw a blur region or choose an audio edit first.', true);
  const from = Number($('redact-from').value);
  const to = Number($('redact-to').value);
  const track = $('redact-track').value;
  const blur = blurRegion ? { rect: blurRegion, from, to } : null;
  const audio = mode ? { track: track === '' ? null : Number(track), bleep: mode === 'bleep', from, to } : null;
  runEdit('render-clip', { file: clip.file, start, end, blur, audio, vertical: false }, 'Saving redacted copy…');
};

function renderCuts() {
  $('angle-cuts').replaceChildren(...cuts.map((cut, index) => {
    const remove = document.createElement('button');
    remove.className = 'small';
    remove.textContent = clock(cut.time) + ' → Angle ' + cut.angle + ' ×';
    remove.title = 'Remove cut';
    remove.onclick = () => { cuts.splice(index, 1); renderCuts(); };
    return remove;
  }));
}

$('angle-cut').onclick = () => {
  if (!angle.getAttribute('src')) return note('Choose and match a second clip first.', true);
  if (cuts.length >= 24) return note('Remove a cut before adding another.', true);
  const time = Math.round(video.currentTime * 100) / 100;
  if (time < start - 0.005 || time >= end) return note('Move the playhead inside the export range.', true);
  const cut = { time: Math.max(start, time), angle: Number($('angle-cut-choice').value) };
  cuts = [...cuts.filter((previous) => Math.abs(previous.time - cut.time) >= 0.09), cut].sort((a, b) => a.time - b.time);
  renderCuts();
};
$('angle-export').onclick = () => {
  if (!cuts.length) return note('Add a cut where you want the video to switch angles.', true);
  runEdit('export-angles', { file: clip.file, start, end, offset: Number($('angle-offset').value), cuts,
    continuousAudio: $('angle-audio').checked }, 'Rendering the angle edit…');
};
function previewCuts() {
  if (!$('angle-follow').checked || $('angles').hidden || !angle.getAttribute('src')) return;
  const cut = cuts.findLast((cut) => cut.time <= video.currentTime);
  const second = cut?.angle === 2;
  if (second !== showingAngle) showAngle(second);
}
video.addEventListener('timeupdate', previewCuts);
video.addEventListener('seeked', previewCuts);
$('angle-follow').onchange = previewCuts;

$('bookmark-load').onclick = withNote(async () => {
  const source = clip;
  const marks = await api.invoke('clip-bookmarks', source.file);
  if (source !== clip) return;
  const rows = marks.map((mark) => {
    const row = document.createElement('div');
    row.className = 'row';
    const preview = document.createElement('button');
    preview.className = 'small';
    preview.textContent = clock(mark.time) + ' · ' + mark.title;
    preview.onclick = () => seek(Math.min(mark.time, duration));
    const range = document.createElement('button');
    range.className = 'small';
    range.textContent = 'Set trim';
    range.onclick = () => {
      const seconds = (id) => Math.min(120, Math.max(0, Number($(id).value) || 0));
      start = Math.max(0, Math.min(mark.time - seconds('bookmark-before'), duration - 0.5));
      end = Math.min(duration, Math.max(start + 0.5, mark.time + seconds('bookmark-after')));
      video.pause();
      seek(start);
      renderTrim();
      note('Bookmark range selected. Save the trimmed copy when ready.');
    };
    row.append(preview, range);
    return row;
  });
  $('bookmark-results').replaceChildren(...rows);
  if (!rows.length) $('bookmark-results').textContent = 'No automatic bookmarks in this recording.';
});

function loadHighlightMarkers() {
  const list = $('highlight-markers');
  if (list.childElementCount || !clip) return;
  const source = clip;
  list.textContent = 'Loading markers…';
  api.invoke('recording-markers', source.file).then((marks) => {
    if (source !== clip) return;
    list.replaceChildren(...marks.map((mark, index) => {
      const row = document.createElement('div');
      row.className = 'row highlight-marker';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = index;
      const title = mark.title || `Marker ${index + 1}`;
      box.setAttribute('aria-label', `Include ${title} at ${clock(mark.time)}`);
      box.onchange = renderActions;
      const preview = document.createElement('button');
      preview.className = 'small';
      preview.textContent = `${clock(mark.time)} · ${title}`;
      preview.onclick = () => seek(Math.min(mark.time, duration));
      const result = document.createElement('span');
      result.className = 'note';
      row.append(box, preview, result);
      return row;
    }));
    if (!marks.length) list.textContent = 'This recording has no markers.';
    renderActions();
  }).catch((error) => {
    if (source === clip) list.textContent = error.message;
  });
}

$('highlight-export').onclick = () => editDraft(async (source, current) => {
  const selected = [...$('highlight-markers').querySelectorAll('input:checked')];
  if (!selected.length) return;
  const recipe = $('highlight-recipe').value || null;
  note(recipe ? 'Exporting highlights and running the share recipe…' : 'Exporting highlights…');
  const results = await api.invoke('export-highlights', { file: source.file, markers: selected.map((box) => Number(box.value)),
    before: $('highlight-before').valueAsNumber, after: $('highlight-after').valueAsNumber, precise: preciseTrim(), recipe });
  if (!current()) return;
  for (const result of results) {
    const box = selected.find((item) => Number(item.value) === result.marker);
    if (result.file) box.checked = false;
    const detail = box.parentElement.querySelector('.note');
    detail.textContent = result.error ? `${result.file ? 'Clip saved. Recipe: ' : ''}${result.error}` : recipe ? 'Saved · recipe finished' : 'Saved';
    detail.classList.toggle('warn', !!result.error);
  }
  const saved = results.filter((result) => result.file).length;
  const failures = results.filter((result) => result.error).length;
  note(`Saved ${saved} of ${results.length} highlights to Clips.${failures ? ` ${failures} with errors. See the marker list.` : ''}`, !!failures);
});

function clearPhoneLink(text) {
  clearTimeout(phoneTimer);
  $('phone-qr').hidden = true;
  $('phone-qr').removeAttribute('src');
  $('phone-link').textContent = text;
}

$('phone-start').onclick = withNote(async () => {
  const url = await api.invoke('phone-share', clip.file);
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  $('phone-qr').src = qr.createDataURL(5, 20);
  $('phone-qr').hidden = false;
  $('phone-link').textContent = url + ' · Expires in 10 minutes.';
  clearTimeout(phoneTimer);
  phoneTimer = setTimeout(() => clearPhoneLink('Phone link expired.'), 600000);
});
$('phone-stop').onclick = withNote(async () => {
  await api.invoke('stop-phone-share');
  clearPhoneLink('Phone sharing stopped.');
});
