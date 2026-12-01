const video = document.getElementById('replay-video');
video.onerror = () => { document.getElementById('replay-error').hidden = false; };
video.src = window.__TAURI__.core.convertFileSrc(window.replayFile);
