<p align="center">
  <img src="branding/afterclip-mark.svg" width="96" alt="Afterclip logo">
</p>

<h1 align="center">Afterclip</h1>

<p align="center"><strong>Save the moment after it happens.</strong><br>
A lightweight game clipper for Windows, with hotkeys, Stream Deck keys and full-session recording.</p>

<p align="center"><a href="https://afterclip.app"><strong>afterclip.app</strong></a> · <a href="https://discord.gg/8rfA8De3Ag"><strong>Join the Discord</strong></a></p>

<p align="center">
  <img src="docs/screenshots/home.png" width="32%" alt="The panel, with the buffer and recent clips">
  <img src="docs/screenshots/library.png" width="32%" alt="The library, showing every clip in a grid">
  <img src="docs/screenshots/audio.png" width="32%" alt="Audio settings, with sources, volumes and Clean Mic">
</p>

<p align="center"><sub>The library, audio and games screenshots use sample data and placeholder thumbnails.</sub></p>

## Why Afterclip

- **It's always ready.** A rolling buffer keeps your recent gameplay in RAM, so you can save a clip after the moment happens.
- **It stays out of the way.** It lives in the tray, opens no window at startup, and frees the panel's memory 20 seconds after you close it.
- **Capture runs in a small windowless engine.** The installer includes the capture libraries and offline editing tools.
- **Saves are lossless.** Clips are cut from the buffer without re-encoding, so they keep their full quality.

## Features

### Clip anything, any length

Press a hotkey, click the panel or tap a Stream Deck key. Set your buffer in minutes, then save the last 15 seconds, 30 minutes, the whole buffer, or any custom length up to its size. **Keep recording after you save** can wait a few seconds before saving, so what happens just after you press is in the clip too. With **Press twice for a longer clip** on, a second press reaches back to include the footage from the first press. Afterclip checks that the later save contains the earlier footage and audio before moving the earlier clip to the Recycle Bin and transferring its star and tags. If the buffer has rolled past part of the earlier clip, both clips stay in your library.

**Keep the buffer on disk**, in **Settings > Video**, writes a long buffer to your save drive as it goes, in one-minute files, instead of holding it in memory. A 30-minute buffer at High quality would otherwise take about 9 GB of RAM. The last 40 seconds stay in memory, so short clips still save at once, and longer ones are joined from the files without re-encoding. Older files are deleted as they fall out of the buffer. Even with it off, when memory runs low during a game, Afterclip moves the buffer to disk by itself so the game keeps its memory. Nothing in the buffer is lost, and it goes back into memory when the game closes.

**Replay memory budget**, in **Settings > Video**, limits how much encoded replay footage is held in RAM. Settings estimates how much replay time fits at your current bitrate. Set the budget to 0 for automatic sizing, or combine a smaller RAM budget with disk buffering for longer history.

**Clip loud moments**, in **Settings > Controls**, saves a clip by itself during a game when your mic or the game stays loud for a moment, such as when you shout. Each one ends 3 seconds after the moment, is tagged #auto, and never overlaps the last one. A live meter shows how loud it hears you, so you can set the line just above your normal talking. It reads the levels Windows already measures, so it adds nothing to capture, and it never listens to a mic that's muted in clips.

**Named markers** give a hotkey a name, such as clutch or fail. During a recording, it adds a chapter with that name. Otherwise, it saves a clip tagged with it.

The glass card at the top of the panel shows your buffer. The timer shows how much has filled, and in the thin line along its bottom edge, the white part is what saving would keep. That part turns red while recording, the glass shines when a clip saves, and the card warns you if frames are being lost. A short tone and a popup confirm each save, so you know it worked mid-game. The popup appears on the monitor you're using, which during a game is the game's monitor, in the corner you choose in **Settings > General**.

### Automatic game capture

Afterclip automatically detects exclusive and borderless fullscreen games. A game you add under **Settings > Games** is captured even when it plays in a window. Afterclip tries to hook games directly and uses Windows Graphics Capture for Veyra when available. While direct capture is starting or unavailable, Afterclip records the game's monitor when Capture privacy allows it. Without a game, it records your primary monitor, or with **Only buffer during games** on, it stops the buffer until a game opens, to free memory and GPU on the desktop. New installs have it on, and start at **Medium** quality (1080p at 60 fps, 20 Mbps), which is light on the GPU and needs about half the memory of High.

In **Settings > Video**, **PC capture target** pins Afterclip to a monitor, window, or region of a monitor. Region coordinates are pixels from that monitor’s top-left corner. Use **Watch instant replay** on the home panel or assign its hotkey under **Controls** to open a temporary ten-second replay in a floating window.

Use **Privacy pause** on the home panel, from the tray, or with a hotkey in **Settings > Controls** to block video and audio from capture. A running recording contains blank video and silence during the pause. You can save the pre-pause replay while paused, including footage from the disk buffer. The disk buffer stops writing during the pause, and the replay starts fresh when capture resumes.

### Vertical mode

Turn on **Vertical mode** in **Settings > Video**, or for one game in **Settings > Games**, to capture in 9:16 for phones. Clips, recordings and screenshots then save vertical, straight away and without re-encoding. The picture is the middle of the game at your resolution's height, such as 810×1440 on a 1440p monitor. With your webcam on, it goes across the top and the game fills the space below. While it's on, the sides of the game aren't captured, and switching it on or off restarts capture, which clears the buffer.

### Capture cards

Turn on **Record a capture card** in **Settings > Video** to clip and record a console or a second PC through a capture card, such as an Elgato 4K X, instead of this PC's screen. Clips, recordings, screenshots and markers work as usual, with your mic and other sources mixed in. Close the card in other apps, such as OBS, first.

- **Its own video settings:** **Card resolution** (4K, 1440p, 1080p or 720p), **Card frame rate** (30, 60 or 120 fps) and **Card visual quality** are used only while the card is recorded, and aren't limited by your monitor, so your settings for PC games stay as they are.
- **Its own sound:** **Card audio** goes in the main mix, with its own **Card volume** and level meter. Turn on **Card audio on its own track** to also get a track named Capture card. Afterclip warns if a mic source is really the card, which would record it twice.
- **Switch in a press:** while **Record a capture card** is on, the home panel lets you switch between this PC and the card. The tray menu, the **Switch to the capture card** hotkey in **Settings > Controls**, and the **Capture Card** Stream Deck key can switch sources too. Switching clears the replay buffer.
- **Save before switching:** choose **Save last 30s** or **Save whole buffer** in the home panel. Afterclip saves the replay before it changes sources.
- **Keep a replay for later:** turn on **Keep replay when switching sources** under **Settings > Video**. A regular source switch keeps up to 30 seconds of the previous source for five minutes. Use **Save previous source replay** on the home panel to make it a clip.
- **Capture presets:** under **Settings > Video**, name and save a card's video and audio settings, then apply them again when you change consoles or inputs.
- **Pause when there's no signal:** after a minute of the card's NO SIGNAL screen, such as with the console off, the buffer pauses so your graphics card isn't encoding a blank screen. It starts again within a few seconds of a picture arriving. Otherwise the buffer runs all the time, even with **Only buffer during games** on.
- **Signal monitoring:** a steady picture needs fewer GPU readbacks. Afterclip checks more often while looking for a signal or showing the card preview.
- **Named for the card:** clips and recordings start with the card's model name, such as `Elgato 4K X`. With game folders on, those videos go in a folder with the same model name. The panel says when the card sends no picture, usually because another app has it open.

### Your webcam

**Settings > Video** can put your webcam in any corner of every clip and recording, at three sizes. Turn on **Face cam in vertical copies** in **Settings > Clips and sharing** to put it above the game in a vertical copy, ready for TikTok or Shorts.

**Record webcam separately** keeps the gameplay picture clean and saves the enabled webcam as a synchronized second video track at up to 30 FPS. Open the recording in **Edit and share** and choose **Export webcam video** for a separate webcam file.

### Full-session recording

Record whole sessions while the clip buffer keeps running, with no extra encode. Long recordings can split into a new file on a timer, and markers become chapters in the file.

**Recording-only mode**, in **Settings > Video**, turns off replay buffering during a full recording to free replay memory and avoid disk buffer writes. The buffer starts fresh when the recording stops. Recordings start silently, and the stop beep follows the **Beeps** setting in **Settings > General > Notifications**.

Turn on **Enable recording pause** in **Settings > Video** before starting. The home panel then offers **Pause** and **Resume**. This mode uses independent recording encoders so the clip buffer keeps filling during a pause.

Open a saved recording in **Edit and share**, then choose **Marker highlights**. Select the markers and how much to keep before and after each one. Afterclip saves a clip for every selected marker and can run a saved share recipe on each clip.

<p align="center">
  <img src="docs/screenshots/video.png" width="32%" alt="Video settings, with quality and encoder options">
  <img src="docs/screenshots/settings.png" width="32%" alt="The six settings sections">
</p>

### Audio that stays separate

- **Game audio** starts when Afterclip detects a game and stops when it closes. It follows the game to whichever device or mixer channel it plays through, including Voicemeeter and Sleekmeeter.
- **Any source** can be an output, an input, or a single app such as Discord.
- **Separate tracks:** put each source in the main mix, on its own track (up to 5), or both. Own tracks survive trimming and merging, and are named after their sources, such as Discord, so video editors show the names instead of Track 2.
- **Live control:** every source has a volume slider up to 200% that applies straight away, plus a level meter.
- **Clean Mic** removes background noise and keyboard sound with one click.
- **Mic mute** silences your mic in clips and recordings only, so calls aren't affected.
- **Push to talk** only puts your mic in clips while you hold a key or a mouse side button. Your game still gets the press.
- **Audio routing presets** save selected devices and apps, main mix and track assignments, volumes, and push-to-talk together. Save and apply a named setup in **Settings > Audio**, for example when switching between PC with Discord and a console setup.

### Share anywhere

Drag a clip straight into Discord or any other app, the same way you would from File Explorer.

Choose **Edit and share** from a clip's menu to pick a range, choose recorded audio tracks, make a **vertical copy** for phones, or **Send to Discord**. **Vertical layout** moves the 9:16 crop or pins a region, such as a scoreboard, and **Share recipes** save a combination, such as a vertical copy under 50 MB with even volume, to run again in one click or from the **Share Recipe** Stream Deck key. Add named channels under **Settings > Clips and sharing**, then pick where to send each clip. A clip over Discord's 10 MB limit is sent as a smaller copy. **Even out volume** levels the audio in share copies. With your own file host set up under **Settings > Clips and sharing**, **Upload and copy link** sends the clip there and copies the link it answers with. It needs an HTTPS address, and can send a token.

**Screenshots** are saved as PNGs by a hotkey, a controller combination, a Stream Deck key or the camera button. **Settings > Clips and sharing** can move anything older than a set age to the Recycle Bin, leaving your favourites alone. Turn on **Keep tagged clips** to protect the clips you've tagged too.

Clips this good are big, so **Compress** re-encodes a smaller H.264 copy, using your GPU where it can, with the main audio mix. It aims for 100 MB at up to 1080p and 60 FPS. A clip too long to look good at that size (over about 3 minutes) keeps its 1080p60 and goes over, and Afterclip tells you the size it reached. Your original stays as it is.

### A library that stays tidy

Open **View all**, choose **Screenshots**, and type text visible in a screenshot. Afterclip reads screenshot text locally with the bundled English recognition model and caches it for later searches. Bulk indexing waits until you finish a PC game or a full recording, and the recognition worker closes after 30 seconds of inactivity.

**View all** shows every clip and recording, with search, a game filter and sorting. Star your favourites, rename clips to something you'll recognise, and tag them, such as #funny, to find them by tag later. Move the mouse across a video's thumbnail to scrub through it without opening it. Afterclip can also save into a folder for each game. **Make a reel** opens everything the filters show, such as your favourites or one tag, in the editor, oldest first, ready to trim and merge into one video. **Weekly reel**, in **Settings > Clips and sharing**, does this by itself once a week: it joins the last 30 seconds of each of the week's favourites, or clips with a tag you choose, into one video tagged #reel, without re-encoding and only while no game is open. **Find overlapping clips** finds clips saved so close together that they show the same moment, such as pressing the clip key twice, and offers to move the shorter one to the Recycle Bin. Favourites are never suggested. Right-click a clip, or use its ⋯ button, for its menu. Deleting moves files to the Recycle Bin, with an **Undo** that puts them back, favourite star and tags included, and the Delete key deletes whatever you've selected. After a game closes, the home page says how many clips that **session** saved, and Review shows just those. A **storage limit** keeps things under control: above it, your oldest clips go to the Recycle Bin, and favourites are never touched. When your drive runs low, Afterclip warns you, and a recording stops safely before the drive fills.

**Session history** in **View all** lets you review earlier sessions. Select a session and switch between the Clips, Recordings, and Screenshots tabs to see what was saved during it. Open a recording in **Edit and share** to find its markers.

The library groups media by game or capture-device name. **Group clips by**, in **Settings > Clips and sharing**, chooses how a game is recognised: **Program** (the default) puts everything from one game's program together, even when its window title changes between versions or shows a frame rate. **Window title** keeps each title separate, leaving out versions and frame rates. Afterclip learns a game's titles while it runs, so older clips join their program's group once it has seen that title. In **View all**, open the **All games** dropdown, choose the game or device, then click **Rename this group**. The new name applies to library filters and future folders when **A folder for each game** is enabled.

### Tools

**Tools** is available from the home panel.

- **Batch export:** run a share recipe on every clip you selected in the library, one after another. The queue keeps its jobs and pause settings across restarts. Waiting jobs can continue. If a job was interrupted, confirm whether it already made a copy or sent an upload before retrying it.
- **Reorganize existing files:** preview how clips, recordings and screenshots would move into their current group folders. Apply the moves to update their bookmarks, drafts and queued exports. Name conflicts stay in place.
- **Storage cleanup preview:** try an age or size limit and see the files that would go to the Recycle Bin, the files protected by your rules, and the current free space on the capture drive. Previewing leaves your storage settings as they are.
- **Replay recovery:** saves a recoverable copy of the buffer about every 30 seconds, within a disk cap you set, so a crash doesn't lose it. **Restore latest** brings it back.
- **Interrupted recordings:** choose **Check for recordings**, then **Recover copy** to try to save playable footage from a recording interrupted by a crash or power loss. Recovery depends on the data the file contains and keeps the original intact.
- **Import clips:** copies MP4, MKV and MOV files into Afterclip, or watches a folder and imports new clips once they finish writing.
- **Audio setup check:** reads your sources and mixer, maps game, mic and chat, and records four seconds to check them. Voicemeeter channels use the names shown in Sleekmeeter.
- **Library backup:** save a ZIP with media, favourites, tags and drafts to another drive or NAS. Restore it into the configured save location, preserving timestamps and updating draft paths. A restore stops if a destination file already exists.
- **Automatic media archiving** moves older clips, recordings and screenshots to a second drive or network share after the number of days you choose. Older items stay in the library and show whether the archive is online. **Bring back to this PC** returns an item to the active save location and keeps it there. Automatic transfers start while you are out of games and full recordings.
- **Capture performance report** takes a five-second sample of capture CPU, memory, skipped frames and writes, then times a temporary replay save. Choose **Save latest as baseline** to keep a result, including its build version, and compare it side by side with a later run.
- **Capture interruption history** shows signal loss, switches to monitor capture, encoder changes, and capture errors. Unexpected engine exits include the Windows exit code when available.

### Settings for each game

Give any game its own quality, frame rate, buffer length and game audio setting, used while it runs. **Auto-record** starts a full recording when a game opens and stops it when it closes.

<p align="center">
  <img src="docs/screenshots/games.png" width="32%" alt="Per-game settings, with auto-record">
</p>

### A lossless editor

Trim with drag handles, reorder clips, and merge them into one video. The trim bar shows how loud each part of the clip is, and **Loudest moment** jumps to the loudest part. The default export copies the video from a nearby keyframe and keeps separate audio tracks. Turn on **Precise trim** in the editor or **Edit and share** to enter exact cut times. Eligible H.264 trims, including clips with B-frames, copy the middle and encode only the boundary video and audio. Other precise trims use a full encode. Both modes preserve the original files.

Use **Save draft** and **Load draft** to come back to an edit later. The editor saves one timeline with its order, trim points and track volumes. **Edit and share** saves a draft per clip, including its trim, crop, pinned regions and privacy edits.

Use **Split at playhead** to isolate a moment, then set **Segment speed** or **Hold last frame** for that segment. The editor re-encodes exports that use these effects.

### Automatic updates

Afterclip downloads new versions by itself and shows a countdown before installing, so you can **Skip this version**. It waits while you're in a game or recording, and refuses any update that isn't signed.

<p align="center">
  <img src="docs/screenshots/editor.png" width="80%" alt="The editor, with trim handles and a merge timeline">
</p>

### Stream Deck keys

Keys for 15 and 30 seconds, for 1 to 30 minutes, **Save Full Buffer**, **Save Custom Length**, **Record**, **Mute Mic In Clips**, **Clean Mic**, **Add Marker**, **Take Screenshot**, **Open Afterclip**, **Open Clips Folder**, **Edit Last Clip**, **Copy Last Clip**, **Compress Last Clip**, **Send Last Clip to Discord**, **Vertical Copy of Last Clip**, **Star Last Clip**, **Save and Star**, **Share Recipe**, **Capture Card**, **Show Your Webcam** and **Hold to Talk**, which puts your mic in clips while you hold it, with Push to talk on.
 They show live state, including when recording or when Afterclip isn't running, and a saved clip closes the key's ring into a lit circle.

On a Stream Deck +, the **Mic Volume** dial turns your mic up or down in clips, and pressing it mutes your mic in clips. The **Clip Length Dial** picks a length as you turn it, saves that length when you press it, and shows how full your buffer is.

<p align="center">
  <img src="branding/streamdeck-keys-preview.png" width="60%" alt="Afterclip's Stream Deck keys">
</p>

### Quality your way

Choose Low, Medium, High or Full quality, or set each option yourself: resolution up to native, 60 fps, 120 fps or your monitor's rate, and H.264, HEVC or AV1. Works with NVIDIA, AMD and Intel GPUs, or the CPU. If an encoder can't start, Afterclip falls back to one that can, and shows which it's using. The Performance card under **Settings > Video** shows frame rate, lost frames, CPU, memory and free disk space.

## Install

Download the installer from [afterclip.app](https://afterclip.app) or the [latest release](https://github.com/minimalhandle/Afterclip/releases/latest) and run it. It installs to `Program Files`, and Windows asks for permission once. The installer isn't code-signed yet, so Windows may show a SmartScreen warning: choose **More info**, then **Run anyway**.

For Stream Deck keys, Afterclip finds the Stream Deck app and offers to install its plugin, which the installer includes. It's also in **Settings > Controls > Stream Deck**, or download the `.streamDeckPlugin` file from the same release and double-click it.

**Two PCs:** the Stream Deck can control Afterclip on another PC, such as your gaming PC from your streaming PC. On the PC that runs Afterclip, turn on **Allow a Stream Deck on another PC** in **Settings > Controls**, and copy the address it shows. On the PC with the Stream Deck, install the plugin, open any Afterclip key's settings, paste the address into **Address**, and press **Connect**. All the keys then control that PC. Install Afterclip on the PC that runs the game, because it records the game where it runs. To record another PC or a console from this one instead, use a capture card.

### Build from source

You need Node, Rust, and Visual Studio with the C++ tools.

```bash
npm install
```

```bash
npm run dist
```

The installer is written to `src-tauri/target/release/bundle/nsis/`.

To run from source instead:

```bash
npm start
```

To package the Stream Deck plugin yourself, run this, then double-click `streamdeck\dist\com.afterclip.clips.streamDeckPlugin`:

```bash
npm run plugin
```

`cargo test` and debug builds work without the packed plugin, and leave it out. Release builds need it.

## Using it

Click the tray icon to open the panel. It closes when you click away, and frees its memory 20 seconds later. Clips, recordings and screenshots save to `Videos\Afterclip`, and you can change the folder in Settings.

### Default hotkeys

| Keys | Action |
| --- | --- |
| `Alt+Shift+1` | Clip last 15s |
| `Alt+Shift+2` | Clip last 30s |
| `Alt+Shift+3` | Clip last 60s |
| `Alt+Shift+4` | Clip whole buffer |
| `Alt+Shift+R` | Start or stop recording |
| `Alt+Shift+M` | Mute or unmute your mic in clips |
| `Alt+Shift+K` | Add a marker to a recording |
| `Alt+Shift+F` | Save the last 30s and star it |
| `Alt+Shift+S` | Take a screenshot |

You can change these and add more clip lengths in Settings.

### Good to know

- **Run as administrator:** some games, such as Call of Duty, need this for game capture. Turn it on in General. Windows asks once, then Afterclip starts without a prompt through a scheduled task. Turning it off removes the task the next time Afterclip runs elevated, and uninstalling always does.
- **A game that refuses capture:** some anti-cheat blocks game capture every time, even as administrator. After a minute without it, Afterclip stops trying and records the game's monitor instead, because each try reaches into the game and can make it stutter. It tries again the next time the game opens.
- **Buffer size:** the buffer lives in RAM, so a longer one or a higher bitrate uses more memory. Settings shows an estimate, and warns when it's over a quarter of your PC's memory. With **Keep the buffer on disk**, it shows the disk space instead, which is the buffer plus a minute. That writes all the time, at your bitrate, so use an SSD.
- **Buffer moved to disk:** this happens when free memory drops below 2.5 GB, or 12% of your RAM if that's more, during a game, and only for a buffer over 500 MB. Where the memory part meets the disk part, up to a second can repeat.
- **Changing settings:** buffer, audio and video changes restart capture, which clears the buffer. Volume changes don't.
- **Trim accuracy:** keyframes are 1 second apart, so a clip or trim can start up to about 1 second early, but never late. Only clips with matching video settings can merge.
- **Mic mute timing:** it applies from the moment you press it, so anything already in the buffer keeps your mic.
- **Push to talk:** it affects the sources ticked **Mute key**, and the mute key still wins. Afterclip reads whether the key is held without taking the press, so the game and Discord still get it. It hasn't been tried yet in a game that runs as administrator.
- **Webcam:** its light stays on while it's shown and Afterclip is buffering, because the webcam is part of the buffer. Switching it off lets go of the webcam, and switching it on or off doesn't restart capture. Choosing a different webcam, corner or size does. Only its picture is used, never its microphone.
- **Only buffer during games:** the buffer stops 10 minutes after the game closes, so you can still clip its last moments. Record works at any time, and starts the buffer if needed. A windowed game you haven't added under **Settings > Games** doesn't count as a game.
- **Game folders:** only new files go into them. A folder is removed once it's empty.
- **Stream Deck on another PC:** keys act on the PC running Afterclip, so Copy Last Clip, Open Clips Folder, Open Afterclip and Edit Last Clip copy and open things there. The first time it's turned on, Windows Firewall may ask whether Afterclip can use your network: allow it on private networks. Importing settings never turns this on.
- **Moving to another PC:**
 **Export settings** in General saves your settings, hotkeys and game profiles to a file, and **Import settings** loads them. Your Discord webhook is never in the file, and a save location on a drive the PC doesn't have is left as it is.
- **Doubled game audio:** Afterclip avoids this when the main mix already records the game's device. It can't see inside a mixer's routing, so if you record a mixer output that also carries the game, turn **Record the game's audio** off.
- **Not detected:** a windowed game you haven't added under **Settings > Games** isn't detected, so it's only recorded if it's on your primary monitor. Fullscreen browsers and video players count as normal desktop use.
- **Controllers:** turn this on in Settings, Controls. Hold Create, View or −, then press R3 to save a clip. Other actions can be added there. Afterclip only listens, and never sends anything to the controller, so your game also receives these presses. Tested on a DualSense over USB and Bluetooth. Xbox and Switch Pro support hasn't been tried on real controllers yet. Switch Pro needs Bluetooth, unless Steam is running.
- **Adding a game:** open the game, then choose it in Settings, Games. Afterclip lists what's open, with likely games first, and only looks at the list, so it never touches the game. Some games hidden by anti-cheat may not be listed, so use Browse to find their program file.
- **Game profiles:** a profile that changes capture settings restarts capture when the game opens, which clears the buffer. Normal settings return 10 minutes after the game closes, so you can still clip its last moments. Neither happens during a recording.
- **Long clips:** Compress keeps a long clip at 1080p60 and lets it go over 100 MB. Send to Discord can't, so it asks you to trim a clip too long to fit.
- **Track volumes:** a source in the main mix can't be taken back out of it. To remove something like Discord later, record it on its own track and out of the main mix.
- **If capture stops by itself:** an encoder error, a crash or a graphics driver update can stop capture. Afterclip starts it again by itself, waiting a little longer each time, for about seven minutes, which covers a driver install. Whatever was in the buffer is lost, and the panel says when capture is back. If capture had to fall back to the CPU encoder while the driver was being replaced, it tries your graphics card again every minute, but never during a recording.
- **Counting users:** Afterclip asks once whether you'd like to be counted, and sends nothing until you say yes. If you do, once a day it sends `afterclip.app` a random ID and its version number, nothing else. Change it in **Settings > General > Privacy**, and turning it off deletes the ID.
- **Updates:** installing by itself needs Run as administrator, because otherwise Windows would show a UAC prompt out of nowhere. Without it, updates wait for you to click **Update now**. Turn **Automatic updates** off in General to stop Afterclip checking GitHub.
- **Reporting a problem:** in General, **Save diagnostics** saves your logs and settings in one zip file to attach to a GitHub issue. Your Discord webhook and Windows user folder are left out, and nothing is sent anywhere. The logs do show your hardware, monitors, audio devices and game names.
- **HEVC and AV1:** these give smaller files, but not every app can play them, and the editor's preview may not.
- **HDR:** it follows Windows' **Use HDR** switch for your main monitor, checked when capture starts. It needs a graphics card that encodes 10-bit HEVC or AV1. Without one, capture starts in SDR and says so. HDR clips only look right in players and on screens that support HDR, so for sharing, use the copies Afterclip makes, which are SDR.

## How it works

Afterclip has three parts of its own, and never starts the OBS app:

- **`afterclip.exe`:** the app, written in Rust with Tauri. Its windows use Windows' built-in WebView2.
- **`afterclip-engine.exe`:** a windowless capture program built on libobs.
- **`afterclip-media.exe`:** a small helper that trims and compresses clips, and makes thumbnails, previews and screenshots, one job per process.

Some details:

- **Engine link:** the app talks to the engine over private pipes. If the app dies for any reason, the pipes close, and the engine finalizes any recording and exits.
- **Replay buffering.** One encoded packet buffer serves clip saves, replay checkpoints and privacy pause. RAM clips are written directly from the requested range, starting at a keyframe. Longer clips can be joined from disk segments, whose end times are recorded at rotation and durations cached on first read.
- **Background work.** Exports, library backups and archiving take turns in one shared slot. Library previews keep their own limit and make one at a time while that slot is busy. The batch worker sleeps when the queue is empty or paused. Game audio reuses Windows device connections and refreshes them when Windows reports a change. The Games picker polls only when its settings pane is focused, and background free-space checks are skipped when warnings are off and no recording is running.
- **Library queries.** Saving a clip, screenshot or recording updates its own catalogue entry. Library search filters the catalogue and sorts just the requested page before building its rows. Stream Deck actions that use the latest clip find it in one pass.
- **Network:** the engine listens on no ports. OBS's game capture plugin connects out to `obsproject.com` to update its game compatibility list. Automatic updates check this repository's latest release on GitHub. **Send to Discord** only connects when you use it, and only to Discord's own addresses. With **Count me as an Afterclip user** on, it posts a random ID and its version to `afterclip.app/api/ping` once a day. The server keeps one row per ID per day and no IP addresses; its code is in `server/usage`. The Stream Deck plugin uses a token-protected API on `127.0.0.1:4467`. With **Allow a Stream Deck on another PC** on, it also listens on your local network on port 4468, or one you choose, and every request must carry the key from the address. A wrong key is answered slowly, so guessing it is impractical. The connection isn't encrypted, so use it on your own network, not on shared Wi-Fi. **New key** in Settings stops an old address working.
- **Library data:** favourites, tags, where a clip's webcam sat, and which game a renamed clip came from, are kept in `%LOCALAPPDATA%\Afterclip\library.json`. Clips stay ordinary files.
- **Where things live:** the app is in `C:\Program Files\Afterclip`, and your clips, recordings and screenshots are in your save folder, with a hidden `.staging` folder beside them for files being written. Everything else, including settings, thumbnails, previews and logs, is in `%LOCALAPPDATA%\Afterclip`.
- **Security:** a silently elevated task must not point at a folder anything can rewrite, so it's only created for a copy in `Program Files`. An elevated copy also ignores test settings and WebView2 override variables.

`npm run build:engine` downloads the official OBS release and its FFmpeg headers, verifies their checksums, compiles the engine and media helper, and assembles `vendor/engine` with only the files they need (about 57 MB).
 To change version, edit `OBS_VERSION` in `scripts/fetch-obs.js` and `DEPS_VERSION` in `scripts/build-engine.js`.

## Tests

[docs/TESTING.md](docs/TESTING.md) says which test covers each feature, which run on GitHub, and which need your
PC and why. GitHub runs the renderer, Rust, plugin, media and colour-card tests on every push and pull request.

Checks every window, button, setting and screenshot in Microsoft Edge with a stand-in backend. It needs no build
and doesn't touch the desktop, so it's safe to run any time:

```bash
npm run test:renderer
```

Screenshots made on your PC are kept in `src/test/renderer/baselines/local`, out of git. After changing the look
on purpose, accept it with `npm run test:renderer -- visual --update-snapshots`. GitHub uses its own set,
saved in `baselines/ci`; [docs/TESTING.md](docs/TESTING.md#screenshots) says how to renew it.

Everything below needs a build first, with `npm run dist`. Run it from a normal, non-administrator terminal.

Runs every test GitHub can't, one after another, and ends with a summary. Close your games first:

```bash
npm run test:local
```

Add `-- --all` to also run the tests GitHub runs, or `-- --no-prompts` to leave it running unattended, which skips
the checks that ask you to press a controller button or open a game.

Checks the hardware GitHub's machines don't have: each GPU encoder and codec, a capture card, a controller, the
Stream Deck app and its keys, and hooking a real game. It checks only the hardware it finds and lists what it
skipped. Set `AFTERCLIP_TEST_CARD` to part of your card's name, or `AFTERCLIP_TEST_GAME` to a game's exe, to name
them. Add `-- --only=encoders,card` to pick checks:

```bash
npm run test:hardware
```

These two are safe to run during a game:

```bash
npm run test:plugin
```

```bash
npm run test:media
```

The others hook fullscreen apps, take focus, move the mouse or press keys, and refuse to run while a fullscreen app is in the foreground. **Close your game first.**

Checks the buffer on disk, and moving the buffer from memory to disk, on a colour card. It takes about five minutes:

```bash
npm run test:disk
```

Drives the real app on a colour card, so nothing from your screen or microphone is captured:

```bash
npm run test:e2e
```

Records your real desktop to a temp folder, measures only colour, and deletes the clips. It also opens a fullscreen magenta window for about 20 seconds:

```bash
npm run test:capture
```

Drives the real panel and editor with the real mouse and clipboard, and reads pixels off the screen to catch blank windows. It briefly captures desktop audio and one running app, only to count tracks, then deletes the clips. It restores clipboard text afterwards, but not images:

```bash
npm run test:ui
```

Run `node src/test/ui.js --editing-only` for a focused check of precise trims, saved drafts, pagination and quick second presses using a colour card and generated clips.

Normal builds only accept updates over HTTPS, so the updater checks need a special build. Never ship this one. Run these one at a time, then rebuild normally:

```bash
npx tauri build --no-bundle --config src-tauri/tauri.updater-test.conf.json
```

```powershell
$env:AFTERCLIP_TEST_UPDATER = '1'; npm run test:ui
```

Set `AFTERCLIP_APP_EXE` to test a specific `afterclip.exe`.

## Releasing

`npm run release` builds the installer and signs it, and writes the `latest.json` that existing copies read. Upload the installer, its `.sig` and `latest.json` to the GitHub release. It needs the private signing key at `%USERPROFILE%\.afterclip\updater.key`. Keep a backup of that key somewhere safe and never commit it: without it, existing copies won't accept any future update.

## Community

Questions, ideas or clips to show off? Join the [Afterclip Discord](https://discord.gg/8rfA8De3Ag). To report a bug, open a [GitHub issue](https://github.com/minimalhandle/Afterclip/issues) and attach the zip from **Save diagnostics**.

## Licence

Afterclip is free software, licensed under the [GNU General Public License, version 2 or any later version](LICENSE) (GPL-2.0-or-later). It comes with no warranty. If you distribute it or a modified version, you must also offer the source code under the same terms.

It's built on OBS Studio, FFmpeg and other open-source projects. See [THIRD_PARTY.md](THIRD_PARTY.md).
