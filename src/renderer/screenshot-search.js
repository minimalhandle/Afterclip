let screenshotIndexing;
let recognizer;
let idleRecognizer;
let deferredIndex;

function unloadScreenshotRecognizer() {
  clearTimeout(idleRecognizer);
  const worker = recognizer;
  recognizer = undefined;
  if (worker) worker.terminate().catch(() => undefined);
}

async function openScreenshotRecognizer() {
  const runtime = new URL('ocr-runtime/', location.href);
  if (!window.Tesseract) {
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = new URL('tesseract.min.js', runtime).href;
      script.onload = resolve;
      script.onerror = () => reject(new Error('Screenshot text recognition could not load.'));
      document.head.append(script);
    });
  }
  return window.Tesseract.createWorker('eng', 1, {
    workerBlobURL: false,
    workerPath: new URL('worker.min.js', runtime).href,
    corePath: runtime.href,
    langPath: runtime.href.replace(/\/$/, ''),
    cacheMethod: 'none',
  });
}

function indexScreenshotText(active, report) {
  if (screenshotIndexing) return;
  clearTimeout(deferredIndex);
  clearTimeout(idleRecognizer);
  const retry = () => {
    deferredIndex = setTimeout(async () => {
      if (!active()) return;
      if (await api.invoke('screenshot-index-busy').catch(() => false)) retry();
      else indexScreenshotText(active, report);
    }, 4000);
  };
  screenshotIndexing = (async () => {
    const files = await api.invoke('screenshots-to-index');
    if (!files.length || !active()) return;
    if (await api.invoke('screenshot-index-busy')) {
      report('Screenshot indexing will resume when the game or recording ends.');
      retry();
      return;
    }
    report(`Reading text in ${files.length} screenshots…`);
    recognizer ??= await openScreenshotRecognizer();
    const completed = [];
    for (const { file, size, mtime } of files) {
      if (!active() || await api.invoke('screenshot-index-busy')) break;
      try {
        const bytes = await api.invoke('screenshot-image', file);
        const { data } = await recognizer.recognize(new Uint8Array(bytes));
        completed.push({ file, size, mtime, text: data.text });
      } catch {
        // A screenshot may be deleted or unreadable while indexing the rest of the library.
      }
      if (completed.length === 16) await api.invoke('save-screenshot-text', completed.splice(0));
    }
    if (completed.length) await api.invoke('save-screenshot-text', completed);
    if (active()) {
      await loadMedia(0);
      if (await api.invoke('screenshot-index-busy')) {
        report('Screenshot indexing is paused.');
        retry();
      } else report('Screenshot text search is ready.');
    }
  })().catch((error) => { if (active()) report(error.message, 'bad'); })
    .finally(() => {
      screenshotIndexing = undefined;
      idleRecognizer = setTimeout(unloadScreenshotRecognizer, 30000);
    });
}
