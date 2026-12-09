# Testing Afterclip

This is the coverage map: which test checks each feature and control, which tests run on GitHub, and which
need your PC and why. `src/test/renderer/inventory.spec.js` fails if a control in the app's pages has no test,
or if a test command or renderer suite is missing from this page.

## Running the tests

| Command | Where it runs | What it checks |
| --- | --- | --- |
| `npm run test:renderer` | GitHub, every push and pull request | Every window, button, setting and screenshot, against a stand-in backend. No build needed. |
| `npm run test:plugin` | GitHub | The Stream Deck plugin against a fake Stream Deck and a fake Afterclip. |
| `npm run test:media` | GitHub | `afterclip-media.exe` against ffmpeg: trims, joins, tracks, thumbnails. |
| `npm run test:e2e` | GitHub | The whole built app on a colour card: hotkeys, the local API, the plugin, clips and recordings. |
| `npm run test:disk` | GitHub | The buffer on disk, and moving the buffer from memory to disk. |
| `npm run test:privacy` | GitHub | Privacy pause with the buffer on disk, and recording-only mode. |
| `cargo test` (in `src-tauri`) | GitHub | Rust unit tests: settings, the media catalogue, capture rules, the API, updates. |
| `node server/usage/worker.test.mjs` | GitHub | The usage count Worker. |
| `npm run test:capture` | Your PC | Real desktop capture, and a fullscreen window that can't be hooked. |
| `npm run test:ui` | Your PC | The real panel and editor, driven with the real mouse and clipboard, and read off the real screen. |
| `npm run test:beeps` | Your PC | Afterclip's own beeps stay out of clips. |
| `npm run test:hardware` | Your PC | GPU encoders, a capture card, a controller, a Stream Deck and a real game. |
| `npm run test:local` | Your PC | All four above, one after another, with a summary. Add `-- --all` to run the GitHub ones too. |

Run the "your PC" tests after `npm run dist`, with your games closed, from a normal (non-administrator)
terminal. `npm run test:local -- --no-prompts` never asks you to do anything, so you can leave it running. The
controller, Stream Deck and game checks are then skipped.

## The renderer suite

`npm run test:renderer` opens each window's real HTML, CSS and scripts in Microsoft Edge, sized as in the app,
with a stand-in for the Rust backend (`src/test/renderer/mock-tauri.js`). The stand-in answers every command
the windows send, the way the backend does, and records each call so tests can check what was asked. Edge is
used because WebView2, which Afterclip's windows run in, is built on it, and because it plays H.264. It's
already on every Windows PC and on GitHub's Windows machines. A test fails on any script error, console error
or missing file, as well as on its own checks.

| Suite | What it covers |
| --- | --- |
| `contract.spec.js` | The renderer and the backend agree: every command a window sends is registered in Rust and answered by the stand-in, every event a window listens for is sent by Rust, every element a script looks up exists, the test settings have every Rust setting, and every page's security policy allows no inline script. |
| `smoke.spec.js` | Each of the five windows opens without errors. |
| `panel.spec.js` | The home panel: the buffer card, Save, length choices, Record, Pause and Resume, mic mute, Clean Mic, privacy pause, screenshots, instant replay, the capture card switch and its save-first choice, Tools, closing, the update, patch notes, Stream Deck and usage offers, and every backend event the panel listens for. |
| `library.spec.js` | Clips, Recordings and Screenshots tabs, View all with search, game filter, sorting, paging, favourites, tags, rename, delete with Undo, the Delete key, drag out, the clip menu, selection, Make a reel, Find overlapping clips, session history and the session card, archived items, and screenshot text search with the real recognition model. |
| `settings.spec.js` | Every setting in all six sections: each box, switch, list and slider saves the right value; every hotkey box; quality presets, the size estimate and memory warning; encoders; the webcam; capture card, its modes, presets and target; audio sources, volumes, meters, Clean Mic and audio presets; marker keys, auto clip and its meter, controllers, Stream Deck and the iPhone Shortcuts details; game profiles; save folder, storage, weekly reel, Discord channels and the file host. |
| `editor.spec.js` | The editor: the clip list, search and pages, adding, ordering and removing clips, trim handles, play, Loudest moment, precise trim, splitting, segment speed and hold, track volumes, drafts, and Merge and save. |
| `share.spec.js` | Edit and share: trimming, tracks, vertical copy and layout, recipes, Send to Discord and channels, upload, compress, angles, timed blur and bleep edits, bookmarks, marker highlights, the phone link, webcam export, drafts and closing. |
| `studio.spec.js` | Tools: batch export, replay recovery, interrupted recordings, import and watched folder, audio setup check, backup and restore, archiving, the capture performance report and baseline, and capture history. |
| `replay.spec.js` | The instant replay window plays the replay and closes. |
| `visual.spec.js` | Screenshots of every panel view, settings section, the editor, every Edit and share option, Tools and instant replay, compared with saved baselines. Before each one, it checks that no control overlaps another or sticks out of the box around it, apart from menus, banners and thumbnail buttons, which sit on top on purpose. |
| `inventory.spec.js` | Every control in the pages is used by a test, and this page lists every suite and test command. |

### Screenshots

The visual suite compares each screenshot with a saved one, allowing up to 20 pixels to differ. Videos are hidden in the shots, since a decoded frame can differ slightly between machines. GitHub's Windows
Server machines draw text a little differently from Windows 11, so there are two sets:

- `src/test/renderer/baselines/ci`, saved in the repository and used on GitHub;
- `src/test/renderer/baselines/local`, made on your PC the first time you run the suite and kept out of git.

When a change to the look is intended, the suite fails on GitHub until new screenshots are saved:

1. On GitHub, open **Actions > Tests > Run workflow**, tick **Save new screenshots**, and run it.
2. When it finishes, download its `renderer-baselines` artifact, for example with
   `gh run download <run id> -n renderer-baselines -D src/test/renderer/baselines/ci`.
3. Look through the new screenshots, then commit them.

On your PC, accept a new look with `npm run test:renderer -- visual --update-snapshots`. When a screenshot test
fails, `src/test/renderer/.results` has the expected, actual and difference images, and GitHub keeps them as
the `renderer-results` artifact.

## Features and the tests that cover them

Features follow the README's Features section and the patch notes for 1.7.0 to 1.9.1. "Renderer" means the
window's behaviour with a stand-in backend. The real capture, encoding and files behind it are in the other
column.

| Feature | Renderer | Real app |
| --- | --- | --- |
| Save the last 15 s to the whole buffer, custom lengths | `panel.spec.js` | `test:e2e`, `test:ui` |
| Keep recording after you save | `settings.spec.js` | `cargo test` |
| Press twice for a longer clip | `settings.spec.js` | `test:ui` (quick second press), `cargo test` |
| Keep the buffer on disk, moving to disk when memory runs low | `settings.spec.js` | `test:disk` |
| Replay memory budget and its estimate | `settings.spec.js` | `cargo test` |
| Clip loud moments (auto clip) and its meter | `settings.spec.js` | `cargo test` |
| Named markers and chapters | `settings.spec.js` | `test:e2e`, `test:ui` |
| Buffer card, timer, save shine, lost-frame warning, popup | `panel.spec.js`, `visual.spec.js` | `test:ui` |
| Automatic game capture and fallback | `panel.spec.js` (capture states) | `test:capture`, `test:hardware` (real game) |
| Only buffer during games | `settings.spec.js` | `test:e2e` |
| PC capture target: monitor, window, region | `settings.spec.js` | `test:ui` |
| Watch instant replay | `panel.spec.js`, `replay.spec.js` | `test:ui` |
| Privacy pause, reminder and limits | `panel.spec.js` | `test:privacy`, `test:ui` |
| Vertical mode | `settings.spec.js` | `cargo test` |
| Capture cards: settings, audio, volume, own track, HDR, modes | `settings.spec.js`, `panel.spec.js` | `test:hardware` (a real card), `test:ui` (colour card) |
| Capture card switch, save before switching, presets | `panel.spec.js`, `settings.spec.js` | `test:ui`, `test:hardware` |
| Keep and save the previous source replay | `panel.spec.js`, `settings.spec.js` | Uses the replay checkpoint path tested by instant replay |
| Pause when there's no signal | `settings.spec.js`, `visual.spec.js` | `test:hardware` |
| Webcam in clips, record webcam separately, export webcam video | `settings.spec.js`, `share.spec.js` | `test:ui` |
| Full-session recording, splitting, recording pause | `panel.spec.js`, `settings.spec.js` | `test:e2e`, `test:ui` |
| Recording-only mode | `settings.spec.js` | `test:privacy` |
| Marker highlights | `share.spec.js` | `test:ui` |
| Separate audio tracks, any source, live volume, meters | `settings.spec.js` | `test:ui`, `test:media` |
| Clean Mic, mic mute, push to talk | `panel.spec.js`, `settings.spec.js` | `test:e2e`, `test:plugin` |
| Audio presets and Next audio preset | `settings.spec.js` | `cargo test` |
| Beeps kept out of clips, no start beep | `settings.spec.js` | `test:beeps` |
| Drag clips out | `library.spec.js` | `test:ui` |
| Edit and share: trim, tracks, vertical copy, layout, Discord, channels | `share.spec.js` | `test:ui`, `test:media` |
| Share recipes, Share Recipe key | `share.spec.js` | `test:ui`, `test:plugin` |
| Upload and copy link | `share.spec.js`, `settings.spec.js` | `cargo test` |
| Even out volume, Compress | `share.spec.js`, `library.spec.js` | `test:media` |
| Screenshots and their text search | `library.spec.js` | `test:ui` |
| Auto-delete old clips, Keep tagged clips, storage limit | `settings.spec.js` | `cargo test` |
| View all: search, filters, sorting, paging, favourites, tags, rename | `library.spec.js` | `test:ui` |
| Shared folder and library groups, with editable names | `library.spec.js` | `cargo test` |
| Preview and apply folder moves | `studio.spec.js` | Safe local moves preserve bookmarks, drafts and queued items |
| Storage cleanup preview and protected files | `studio.spec.js` | `cargo test` checks the shared cleanup selection |
| Resume the batch export queue after restarting | `studio.spec.js` | `cargo test` checks waiting, interrupted and finished jobs |
| Make a reel, weekly reel | `library.spec.js`, `settings.spec.js` | `test:ui` |
| Find overlapping clips | `library.spec.js`, `visual.spec.js` | `cargo test` |
| Delete with Undo, Delete key, clip menu | `library.spec.js` | `test:ui` |
| Session card and session history | `library.spec.js` | `test:ui` |
| Low disk warning, recording stops before the drive fills | `panel.spec.js` | `test:e2e` |
| Tools: batch export | `studio.spec.js` | `test:ui` |
| Tools: replay recovery | `studio.spec.js` | `test:ui` |
| Tools: interrupted recordings, recovery offer | `studio.spec.js`, `panel.spec.js` | `test:ui` |
| Tools: import clips and watched folder | `studio.spec.js` | `test:ui` |
| Tools: audio setup check | `studio.spec.js` | `test:ui` |
| Tools: library backup and restore | `studio.spec.js` | `test:ui` |
| Tools: automatic media archiving, Bring back to this PC | `studio.spec.js`, `library.spec.js` | `test:ui` |
| Tools: capture performance report and baseline | `studio.spec.js` | `test:ui` |
| Tools: capture interruption history | `studio.spec.js` | `cargo test` |
| Settings for each game, auto-record | `settings.spec.js` | `test:ui` |
| Editor: trim, reorder, merge, loudest moment | `editor.spec.js` | `test:ui`, `test:media` |
| Precise trim, including on the graphics card | `editor.spec.js`, `share.spec.js` | `test:ui`, `test:media` |
| Drafts in the editor and Edit and share | `editor.spec.js`, `share.spec.js` | `test:ui` |
| Split at playhead, segment speed, hold last frame | `editor.spec.js` | `test:ui` |
| Automatic updates, countdown, Skip this version | `panel.spec.js` | `test:ui` with the updater test build |
| Stream Deck keys and dials | `panel.spec.js` (the offer) | `test:plugin`, `test:e2e`, `test:hardware` |
| Controllers | `settings.spec.js` | `test:hardware`, `cargo test` |
| Quality presets, encoders, codecs, encoder fallback | `settings.spec.js` | `test:hardware` (each GPU encoder), `test:e2e` (CPU) |
| Performance card | `settings.spec.js`, `visual.spec.js` | `test:ui` |
| Usage count question | `panel.spec.js` | `node server/usage/worker.test.mjs` |

## Controls

Every button, box, switch, list and slider written in the five pages is checked by
`inventory.spec.js`: each must be used by at least one renderer test, so a new control without a test fails.
Controls the scripts make while running, such as clip menu entries, picker rows and audio source rows, are
tested in the suite for their window, as listed above.

## Only on your PC, and why

GitHub's machines are virtual, with no graphics card, no audio device, no screen anyone can see and no USB
devices, so these can't run there:

| What | Test | Why it needs your PC |
| --- | --- | --- |
| Hooking a real game | `test:hardware` (game) | Needs a game. Set `AFTERCLIP_TEST_GAME` to a game's exe, or open one when asked. |
| NVIDIA, AMD and Intel encoders, HEVC and AV1 | `test:hardware` (encoders) | Needs the graphics card. GitHub checks the CPU encoder only, with `AFTERCLIP_TEST_NO_GPU`. |
| Capture cards | `test:hardware` (card) | Needs a card with a console or PC sending a picture. Set `AFTERCLIP_TEST_CARD` to part of the card's name to make a missing card fail rather than skip. |
| Controllers | `test:hardware` (controller) | Needs a controller and someone to press its buttons. `cargo test` and `test:ui` check button reports without one. |
| Stream Deck on the desk | `test:hardware` (streamdeck) | Needs the Stream Deck app and device. `test:plugin` and `test:e2e` check the plugin itself against a fake Stream Deck on GitHub. |
| Real desktop capture | `test:capture` | Records the real screen and opens a fullscreen window. |
| Pixels on the real screen, real mouse and clipboard | `test:ui` | Reads the screen to catch blank windows, which only a real desktop shows. |
| Beeps kept out of recordings | `test:beeps` | Needs an audio output device. |
| Installing an update | `test:ui` with `AFTERCLIP_TEST_UPDATER=1` | Needs a special build that accepts updates over plain HTTP. Never ship it. |

`test:hardware` checks only the hardware it finds, and lists what it skipped and why at the end.
