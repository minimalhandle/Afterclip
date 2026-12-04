// Shared helpers for tests that drive the real Afterclip exe from outside, in throwaway folders.
const { execFileSync, spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const exe = process.env.AFTERCLIP_APP_EXE ?? path.join(root, 'src-tauri', 'target', 'release', 'afterclip.exe');
const ffmpeg = require(path.join(root, 'node_modules', 'ffmpeg-static'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TEST_PORT = '4567';
const API_BASE = `http://127.0.0.1:${TEST_PORT}`;

const failures = [];
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${detail}`);
  if (!ok) failures.push(name);
}

function finish() {
  console.log(failures.length ? `\n${failures.length} FAILED: ${failures.join('; ')}` : '\nALL PASSED');
  process.exit(failures.length ? 1 : 0);
}

async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await Promise.resolve().then(fn).catch(() => undefined);
    if (value) return value;
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function powershell(script) {
  // Hidden, because a console window takes focus, which closes the panel being tested.
  return execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true }).trim();
}

/** The tests hook fullscreen apps, take focus and press keys, so they must never run during someone's game. */
function refuseIfFullscreenAppRunning() {
  const script = `Add-Type -AssemblyName System.Windows.Forms;
Add-Type -Name G -Namespace N -MemberDefinition '[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); [DllImport("user32.dll")] public static extern bool GetWindowRect(System.IntPtr h, out RECT r); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p); public struct RECT { public int L, T, R, B; }';
[void][N.G]::SetProcessDPIAware(); $h = [N.G]::GetForegroundWindow(); $r = New-Object N.G+RECT; [void][N.G]::GetWindowRect($h, [ref]$r);
$s = [System.Windows.Forms.Screen]::FromHandle($h).Bounds; $o = [uint32]0; [void][N.G]::GetWindowThreadProcessId($h, [ref]$o); $n = (Get-Process -Id $o).ProcessName;
if ($r.L -le $s.Left -and $r.T -le $s.Top -and $r.R -ge $s.Right -and $r.B -ge $s.Bottom -and $n -ne 'explorer') { $n }`;
  const running = powershell(script);
  if (running) {
    console.error(`Not running: ${running} is fullscreen. These tests hook fullscreen apps and take focus, so close it first.`);
    process.exit(2);
  }
}

/** True when these tests have administrator rights, as on GitHub's test machines. */
function runningAsAdministrator() {
  if (runningAsAdministrator.answer === undefined) {
    try {
      execFileSync('net', ['session'], { stdio: 'ignore', windowsHide: true });
      runningAsAdministrator.answer = true;
    } catch {
      runningAsAdministrator.answer = false;
    }
  }
  return runningAsAdministrator.answer;
}

/** Starts Afterclip with a normal user's rights, because an elevated copy won't run as a test copy. Stands in for
 * the spawned process: it has the app's own process ID and says when it exits, but its output isn't captured. */
function startUnelevated(env) {
  const pid = Number(execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'start-unelevated.ps1'), exe],
    { encoding: 'utf8', windowsHide: true, env }).trim());
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('Could not start Afterclip without administrator rights');
  const app = new EventEmitter();
  app.pid = pid;
  const watch = setInterval(() => {
    try {
      process.kill(pid, 0);
    } catch {
      clearInterval(watch);
      app.emit('exit', null, null);
    }
  }, 500);
  watch.unref();
  return app;
}

/** Prints what a test copy of Afterclip said before it failed to start, which is all there is to go on in CI. */
function explainFailedStart(home, exited, printed) {
  console.error(`Afterclip didn't start. ${exited === null ? 'It was still running.' : `It exited with ${exited}.`}`);
  if (printed.trim()) console.error(`--- its output ---
${printed.trim()}`);
  const logs = [];
  const look = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const where = path.join(folder, entry.name);
      if (entry.isDirectory()) look(where);
      else if (entry.name.endsWith('.log')) logs.push(where);
    }
  };
  look(home);
  // A copy that didn't take itself for a test copy keeps its files where a real install does.
  const real = path.join(process.env.LOCALAPPDATA ?? '', 'Afterclip');
  if (process.env.CI && fs.existsSync(real)) {
    console.error(`--- ${real} holds: ${fs.readdirSync(real).join(', ')}`);
    look(real);
  }
  for (const log of logs) console.error(`--- ${path.relative(home, log)} ---
${fs.readFileSync(log, 'utf8').slice(-4000).trim()}`);
  if (!logs.length) console.error('It wrote no logs.');
}

/** Starts Afterclip hidden with these settings, and resolves when its buffer is running. */
async function startApp(settings) {
  refuseIfFullscreenAppRunning();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'afterclip-home-'));
  const output = path.join(home, 'out');
  const userData = path.join(home, 'userData');
  fs.mkdirSync(userData, { recursive: true });
  // Tests start as if this version's patch notes were already read, unless they say otherwise. New installs only
  // buffer during games, and a test has no game open, so the buffer runs all the time unless a test says otherwise.
  // Tests save clips back to back, which a quick second press would join into one, so that's off unless asked for.
  const { version } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ outputDir: output, screenshotHotkey: '', seenVersion: version, bufferOnlyInGames: false, extendOnDoublePress: false, ...settings }));
  // AFTERCLIP_HOME makes this a separate test copy, with its own folders and port, beside any real running app.
  const env = { ...process.env, AFTERCLIP_HOME: home, AFTERCLIP_API_PORT: TEST_PORT };
  // AFTERCLIP_TEST_UNELEVATED=1 tries the GitHub way of starting it on any PC.
  const app = process.env.AFTERCLIP_TEST_UNELEVATED === '1' || runningAsAdministrator() ? startUnelevated(env) : spawn(exe, [], { stdio: ['ignore', 'pipe', 'pipe'], env });
  let printed = '';
  for (const stream of [app.stdout, app.stderr]) stream?.on('data', (chunk) => { printed = (printed + chunk).slice(-8000); });
  let exited = null;
  app.on('exit', (code, signal) => { exited = signal ?? code; });

  const tokenFile = path.join(userData, 'api-token.txt');
  try {
    await waitFor(() => fs.existsSync(tokenFile) || exited !== null, 20000, 'API token');
    if (!fs.existsSync(tokenFile)) throw new Error('Afterclip exited before it was ready');
  } catch (error) {
    explainFailedStart(home, exited, printed);
    throw error;
  }
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  const call = (route, method = 'GET') => fetch(`${API_BASE}${route}`, { method, headers: { Authorization: `Bearer ${token}` } });
  const api = {
    call,
    status: async () => (await call('/status')).json(),
    clip: async (seconds) => {
      const res = await call(`/clip/${seconds}`, 'POST');
      const body = await res.json();
      if (!res.ok) throw new Error(body.error);
      return body;
    },
    toggleRecord: async () => (await call('/record/toggle', 'POST')).json(),
  };
  await waitFor(async () => (await api.status()).buffering, 30000, 'buffer to start');

  const stop = async () => {
    // A forced kill closes the engine's pipes, which is the case that must never strand it.
    try { execFileSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ }
    await sleep(1500);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  };
  return { app, api, home, output, tokenFile, token, stop };
}

module.exports = { API_BASE, root, exe, ffmpeg, sleep, check, finish, waitFor, powershell, startApp };
