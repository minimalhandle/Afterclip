// Writes this version's patch notes with Claude, from everything that changed since the last release.
//   node scripts/write-changelog.js [--notes-out file.json]
// It reads the version from src-tauri/tauri.conf.json, diffs from the previous v* tag, and asks Claude for:
//   - the "## <version>" section of CHANGELOG.md, which the app shows after updating and puts in latest.json
//   - the GitHub release notes: a one-line summary, What's new in sections, and Fixes (to --notes-out)
// Any notes already in this version's section are kept as hints, so nothing written by hand is lost.
// It runs Claude Code (a dev dependency) with read-only tools, signed in with your Claude subscription:
// CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token` on GitHub, or your existing Claude Code login locally.
// The release workflow runs it before building; it changes CHANGELOG.md only on disk.
//
//   node scripts/write-changelog.js --pull v1.8.0
// copies a published release's patch notes (from its latest.json) into CHANGELOG.md, so the repository
// matches what shipped. Commit that afterwards.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const changelogPath = path.join(root, 'CHANGELOG.md');
const MODEL = 'claude-opus-5-5';
// Not user-facing, or generated: left out of the diff Claude reads.
const EXCLUDE = ['package-lock.json', 'src-tauri/Cargo.lock', 'CHANGELOG.md', 'src-tauri/icons', 'branding', 'docs/screenshots', 'site', '.github'];
// Opus 5.5 reads 1M tokens. A diff past this is better split by hand than cut short silently.
const MAX_DIFF_CHARS = 2_500_000;

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).trim();

function readSections(text) {
  const lines = text.split(/\r?\n/);
  const sections = [];
  let current = null;
  for (const line of lines) {
    const m = line.match(/^## (\S+)\s*$/);
    if (m) sections.push(current = { version: m[1], lines: [] });
    else if (current) current.lines.push(line);
  }
  return sections.map((s) => ({ version: s.version, body: s.lines.join('\n').trim() }));
}

/** Puts `body` under "## version", replacing that section or adding it above the newest one. */
function writeSection(text, version, body) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const block = [`## ${version}`, '', ...body.split('\n'), ''];
  const start = lines.findIndex((l) => l.trim() === `## ${version}`);
  if (start >= 0) {
    let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
    if (end < 0) end = lines.length;
    lines.splice(start, end - start, ...block);
  } else {
    let first = lines.findIndex((l) => l.startsWith('## '));
    if (first < 0) first = lines.length;
    lines.splice(first, 0, ...block);
  }
  return lines.join(eol).replace(/(\r?\n){3,}/g, eol + eol);
}

async function githubApi(url) {
  const headers = { Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${url}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

function repository() {
  const conf = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const repo = conf.plugins.updater.endpoints[0].match(/github\.com\/([^/]+\/[^/]+)\/releases/)[1];
  return { version: conf.version, repo };
}

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'changelog', 'whats_new', 'fixes'],
  properties: {
    summary: { type: 'string', description: 'One sentence for the top of the GitHub release, starting "Afterclip <version>".' },
    changelog: { type: 'array', items: { type: 'string' }, description: 'In-app patch notes, one plain-text item per change, no leading "- ", no Markdown.' },
    whats_new: {
      type: 'array',
      description: 'GitHub release: new features and improvements, grouped into sections.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['heading', 'items'],
        properties: { heading: { type: 'string' }, items: { type: 'array', items: { type: 'string' } } },
      },
    },
    fixes: { type: 'array', items: { type: 'string' }, description: 'GitHub release: bug fixes. Empty if none.' },
  },
};

const INSTRUCTIONS = `You write the patch notes for Afterclip, a Windows app that keeps a replay buffer of games and saves clips with hotkeys or a Stream Deck. Its users are gamers, not developers.

You get the complete diff between the last release and this one, the commit messages, any notes the developer already wrote for this version, and earlier patch notes and release pages as examples of the house style.

Find every change a user could notice: new features, buttons, windows, settings, hotkeys, Stream Deck actions, changed defaults or behaviour, performance they would feel, and fixed bugs. Read the UI files (src/renderer) for the exact names of buttons, settings and pages, and the Rust and engine code for what they do. Look hard for things the developer's notes leave out: those notes are often incomplete. Keep every developer note that the diff supports, reworded to match the style if needed.

Leave out anything a user can't notice: refactors, tests, CI, build scripts, code-only renames, dependency bumps with no visible effect.

Style, as in the examples:
- Plain, direct British English ("colours", "behaviour"). Say what the user can now do or what changed for them, not how the code works.
- Name settings and controls exactly as the UI does, with paths like Settings > Video.
- One change per item, usually one or two sentences. Biggest changes first.
- changelog: plain text only, no Markdown, because the app shows it as plain text. Every change belongs here, features and fixes alike.
- whats_new: group related items under short section headings like those in the examples. An item may start with a short bold lead-in, like "**Press twice for a longer clip:** ...".
- fixes: one item per bug fixed, also allowed a bold lead-in.
- summary: one sentence, "Afterclip <version> ..." naming the two or three biggest changes.

You may open files in the repository (Read, Grep, Glob) to check a name or what a change does; the diff is usually enough. Answer only with the requested JSON.

Don't invent anything the diff doesn't show. When unsure what a change does for a user, describe it modestly rather than guessing.`;

/** Runs Claude Code once, non-interactively, and returns its structured answer. */
function askClaude(system, prompt) {
  const cli = path.join(root, 'node_modules', '@anthropic-ai', 'claude-code', 'cli-wrapper.cjs');
  if (!fs.existsSync(cli)) throw new Error('Claude Code is not installed. Run npm ci first.');
  const args = [
    cli, '-p', 'Write the patch notes from the material on stdin.',
    '--model', MODEL,
    '--output-format', 'json',
    '--json-schema', JSON.stringify(SCHEMA),
    '--append-system-prompt', system,
    // Read-only: it may open repository files to check names and details, nothing else.
    '--tools', 'Read,Grep,Glob',
    '--allowedTools', 'Read', 'Grep', 'Glob',
    '--permission-mode', 'dontAsk',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--max-turns', '40',
  ];
  let out;
  try {
    out = execFileSync(process.execPath, args, { cwd: root, input: prompt, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'inherit'] });
  } catch (err) {
    // Claude Code prints failures such as a missing sign-in as its result.
    const reply = err.stdout ? (() => { try { return JSON.parse(err.stdout).result; } catch { return err.stdout; } })() : '';
    throw new Error(`Claude Code failed: ${String(reply || err.message).slice(0, 500)}`);
  }
  const reply = JSON.parse(out);
  if (reply.is_error || !reply.structured_output) throw new Error(`Claude Code gave no patch notes: ${String(reply.result ?? '').slice(0, 500)}`);
  console.log(`Claude Code finished in ${reply.num_turns ?? '?'} turns`);
  return reply.structured_output;
}

async function write(notesOut) {
  const { version, repo } = repository();
  const tag = `v${version}`;
  const previous = git('describe', '--tags', '--abbrev=0', '--match', 'v*', '--exclude', tag, 'HEAD');
  console.log(`Writing the patch notes for ${version}, from ${previous} to HEAD`);

  const changelog = fs.readFileSync(changelogPath, 'utf8');
  const sections = readSections(changelog);
  const draft = sections.find((s) => s.version === version)?.body ?? '';
  const earlier = sections.filter((s) => s.version !== version).slice(0, 3);

  const commits = git('log', '--format=%h %s%n%b', `${previous}..HEAD`);
  const diff = git('diff', '--no-color', '--find-renames', `${previous}..HEAD`, '--', '.', ...EXCLUDE.map((p) => `:(exclude)${p}`));
  if (diff.length > MAX_DIFF_CHARS) throw new Error(`The diff from ${previous} is ${diff.length} characters, more than fits. Write this version's notes by hand.`);

  const releases = (await githubApi(`https://api.github.com/repos/${repo}/releases?per_page=5`)).filter((r) => !r.draft && r.body).slice(0, 2);

  const parts = [
    `Version: ${version} (previous release: ${previous})`,
    `<earlier_patch_notes>\n${earlier.map((s) => `## ${s.version}\n\n${s.body}`).join('\n\n')}\n</earlier_patch_notes>`,
    `<earlier_release_pages>\n${releases.map((r) => `### ${r.name}\n\n${r.body}`).join('\n\n---\n\n')}\n</earlier_release_pages>`,
    `<developer_notes_for_this_version>\n${draft || '(none)'}\n</developer_notes_for_this_version>`,
    `<commit_messages>\n${commits}\n</commit_messages>`,
    `<diff>\n${diff}\n</diff>`,
    `Write the patch notes for ${version}.`,
  ];

  console.log(`Sending ${diff.length} characters of diff and ${commits.split('\n').length} lines of commit messages`);
  const notes = askClaude(INSTRUCTIONS, parts.join('\n\n'));
  if (!notes.changelog?.length) throw new Error('Claude found no changes to write up. Nothing was written.');

  const body = notes.changelog.map((item) => `- ${item.replace(/^-\s+/, '').replace(/\s*\n\s*/g, ' ').trim()}`).join('\n');
  fs.writeFileSync(changelogPath, writeSection(changelog, version, body));
  console.log(`CHANGELOG.md: ${notes.changelog.length} items for ${version}`);
  if (notesOut) fs.writeFileSync(notesOut, `${JSON.stringify({ version, ...notes }, null, 2)}\n`);
}

async function pull(tag) {
  const { repo } = repository();
  const res = await fetch(`https://github.com/${repo}/releases/download/${tag}/latest.json`);
  if (!res.ok) throw new Error(`No latest.json in release ${tag} (${res.status})`);
  const { version, notes } = await res.json();
  fs.writeFileSync(changelogPath, writeSection(fs.readFileSync(changelogPath, 'utf8'), version, notes.trim()));
  console.log(`CHANGELOG.md now has the ${version} notes as released.`);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  (flag('--pull') ? pull(flag('--pull')) : write(flag('--notes-out'))).catch((err) => {
    console.error(err.message ?? err);
    process.exit(1);
  });
}

module.exports = { readSections, writeSection };
