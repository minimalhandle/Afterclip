# Patch notes

Afterclip shows the section for its own version after an update, and the release script puts it in the
update itself. Each version starts with `## ` and its number. Lines that start with `- ` show as a list.

## 1.9.3

- Different versions of the same game now share a folder and a library group. In View all, select a game or device and choose Rename this group to change its library name and the folder used for future saves.
- Group clips by, in Settings > Clips and sharing, groups the library and game folders by Program or Window title. Program is the default: everything from one game goes together, even when its window title changes. Afterclip learns each title a game shows while it runs, so older clips join their program's group once that title has been seen again.
- A frame rate shown in a game's window title, such as 58 fps, [58 FPS], 58fps or FPS: 58, is no longer copied into folder and file names, including when the title has no version number. Reorganize existing files in Tools moves files from such folders into the game's folder.
- A window pinned in Settings > Video as the PC capture target is still found after its title changes, such as a game that shows its frame rate in the title.
- With game folders on, capture-card clips and recordings go in a folder named after the card, such as Elgato 4K X.
- Reorganize existing files in Tools previews moves for clips, recordings and screenshots. Applying the moves updates drafts, bookmarks and queued exports. Name conflicts and interrupted recordings are listed for review.
- Turn on Keep replay when switching sources in Settings > Video to keep up to 30 seconds from the previous source for five minutes. Choose Save previous source replay on the home panel to save it as a clip.
- Batch export keeps its queue and pause settings across restarts. Waiting jobs can resume, and interrupted jobs are flagged for review before retrying.
- Storage cleanup preview in Tools shows the free space on your capture drive, which files your chosen limits would move to the Recycle Bin, and which files are protected.

## 1.9.2

- Afterclip detects fullscreen Veyra again and follows its audio through your mixer. It captures Veyra through Windows Graphics Capture when available, and records the monitor instead if it can't get a picture and Capture privacy allows it.
- Game audio capture now starts when a game is detected and stops when it closes, so Afterclip no longer keeps retrying game audio on the desktop.
- Capture interruption history in Tools includes the Windows exit code when the capture engine closes unexpectedly and Windows reports one.

## 1.9.1

- Discord, Slack, Teams, Zoom, WhatsApp, Telegram, Spotify, Steam, game launchers such as Epic, Battle.net, EA, Ubisoft Connect and GOG Galaxy, OBS, and more video players no longer count as games when they fill the screen, so they don't start a game session or get captured as one. To capture one anyway, add it in Settings > Games with Browse.
- Keep tagged clips in Settings > Clips and sharing is saved as soon as you switch it, not only with your next other change.
- Find overlapping clips shows each clip's own length again, instead of always the whole buffer.
- A long list in Find overlapping clips no longer widens View all and hides the sort and favourites controls.
- The question about sending usage counts appears the first time the panel opens, not only after it next refreshes.
- The level meters in Settings > Audio, the capture card meter in Settings > Video and the Clip loud moments meter in Settings > Controls no longer stay part full after you leave them.
- The Replay memory budget setting in Settings > Video no longer squeezes its description into a narrow column.
- In the editor, Hold last frame no longer covers the Segment speed choice, and the search box fits inside the clip list.
- In Edit and share, the Crop position slider no longer runs under Pin a region, and the Privacy edits controls fit on one line with their note below.
- In Marker highlights, each checkbox sits beside its marker instead of stretching across the row, and the Before and After boxes are narrower.
- The dropdowns in the Tools window show their arrows again.

## 1.9.0

- Privacy pause: a new eye button beside the mic on the home panel, Pause capture for privacy in the tray menu, or a hotkey you set in Settings > Controls blocks picture and sound until you resume. A running recording gets blank video and silence for that time. The button lights up while capture is paused, and the tray tooltip shows Privacy paused.
- While privacy pause is on, you can still save the replay from before the pause, including footage from Keep the buffer on disk. The disk buffer stops writing during the pause, and the replay starts fresh when you resume.
- A reminder appears when privacy pause has been on for 15 minutes, and every 15 minutes after that. You can't start a recording, take a screenshot or change settings that restart capture until you resume.
- Afterclip's own beeps are filtered out of the microphone and desktop audio it records, so they no longer show up in clips and recordings. You still hear them.
- Starting a recording no longer beeps, so the start beep stays out of recordings and replay clips. The stop beep still plays, and the Beeps setting in Settings > General now describes this.
- Precise trims, edits and shares encode on your graphics card when no game or recording is running. This is several times faster and leaves your CPU free. If the card's encoder is busy or missing, Afterclip uses the CPU instead.
- Faster precise trims: most H.264 clips, including ones with B-frames, now copy the middle of the clip and only re-encode the frames at each cut.
- If a recording was cut off by a crash or power cut, Afterclip offers to recover it the next time it starts. Choose Recover to save a playable copy in your recordings. The original file is left as it is.
- Interrupted recordings, in Tools: choose Check for recordings, then Recover copy to save a playable copy, or Dismiss to take a recording off the list.
- Audio presets, in Settings > Audio: Save current audio setup saves your sources, track settings, volumes, game audio and push-to-talk under a name. Choose a preset and Apply to switch back to it, or Remove to delete it.
- Game profiles in Settings > Games can switch to one of your audio presets while that game runs.
- Next audio preset, a new hotkey in Settings > Controls, switches to your next saved audio preset and shows its name. Presets can't be switched during a recording.
- Replay memory budget, in Settings > Video, limits how much RAM the replay buffer uses. Leave it at 0 for automatic sizing. Settings shows how much replay time fits in your budget at your current bitrate. Changing the budget restarts capture, which clears the buffer.
- Recording-only mode, in Settings > Video under Recordings, turns off the replay buffer while you record to save memory and disk writes. The buffer starts fresh when the recording stops.
- Session history in View all lets you go back to earlier sessions. Each entry shows its game, when it started and how many clips it saved, and the filter chip shows which session you're looking at. Recordings made outside a game now count as sessions too.
- Capture interruption history, in Tools: Show capture history lists times when the capture card lost its signal, a game fell back to monitor capture, the encoder changed, or capture stopped with an error and came back.
- Capture performance report: Save latest as baseline keeps a result so you can compare later runs with it, even after a restart. The report now shows the build version and when each test ran, and marks each change from the baseline in green when it improved or red when it got worse.
- Performance in Settings shows a new Replay in memory line: how much memory the replay buffer is using and how many minutes of play it holds.
- The library opens faster with large clip folders, and saving a clip, screenshot or recording no longer makes Afterclip scan every media folder again. Stream Deck actions that use your latest clip find it faster.
- Exports, shares, backups and archiving now take turns instead of running at the same time, so they put less pressure on capture. Thumbnails and previews in the library keep loading during an export, one at a time.
- Capture cards: Afterclip checks a steady picture less often, which means less work for your graphics card. It checks more often while waiting for a signal or showing the preview.
- Afterclip does less work in the background: game audio reuses its device connections and updates them when Windows reports a device change, the batch export queue sleeps when it has nothing to do, free-space checks are skipped when low-space warnings are off and nothing is recording, and the game picker only refreshes while its settings page is open and focused.
- Long clips from the disk buffer should save a little faster, and old buffer files are cleaned up more reliably.
- Watch instant replay now shares a line with the hotkey hint, so five clips fit on the home panel again without scrolling.
- The game picker in Settings > Games fills in as soon as you open it.

## 1.8.0

- Precise trim: turn it on in the editor or in Edit and share to type exact start and end times. The video is re-encoded at those cut points, so the cut no longer jumps to the nearest keyframe. HDR clips stay in HDR. Your originals are never changed.
- Drafts: Save draft and Load draft let you come back to an edit later. The editor keeps one timeline with its order, trims and track volumes. Edit and share keeps a draft for each clip, with its trim, crop, pinned regions, privacy edits and second angle.
- The editor can split a clip with Split at playhead, play a part slower with Segment speed (0.75×, 0.5× or 0.25×), and freeze the end of a part with Hold last frame (up to 10 seconds). Exports that use these are re-encoded.
- View all now searches and filters your whole library, not just the newest clips, and shows 40 at a time with Previous and Next buttons. Make a reel uses the newest 30 that match.
- The editor's Your clips list has a Search videos box and pages too, so every video can be found.
- Search text in screenshots: in View all, choose Screenshots and type words you can see in a screenshot. The text is read on your PC, never uploaded, and reading waits until you finish a game or a full recording.
- Watch instant replay: a button on the home panel, or a hotkey you set in Settings > Controls, opens the last 10 seconds in a small floating window. Nothing is saved to your clips. Press it again to close the window.
- Recording pause: turn on Enable recording pause in Settings > Video before you start a recording, and the home panel shows Pause and Resume. The clip buffer keeps filling while the recording is paused.
- Record webcam separately, in Settings > Video, keeps your webcam off the gameplay and stores it as a second video track in full recordings, at up to 30 FPS. In Edit and share, Export webcam video saves it as its own file.
- Marker highlights: open a saved recording in Edit and share, choose Marker highlights, tick the markers you want and set how many seconds to keep before and after each one. Export selected saves a clip for each marker, and can run a share recipe on every one.
- PC capture target, in Settings > Video, pins capture to one monitor, one window or a region of a monitor instead of following your games. Changing it clears the replay buffer.
- Capture cards: while Record a capture card is on, the home panel has a button to switch between this PC and the card. You can choose Save last 30s or Save whole buffer to save a replay first, because switching clears the buffer.
- Capture presets, in Settings > Video under Capture card: name and save a card's video and audio settings, then apply them again when you change console or input.
- Clips and recordings from a capture card now start with the card's model name, such as Elgato 4K X. With game folders on, they still go in the CaptureCard folder.
- Library backup, in Tools: save your clips, recordings, screenshots, favourites, tags and drafts to a ZIP on another drive or a network share, and restore it later. A restore stops without changing anything if a file with the same name is already there.
- Automatic media archiving, in Tools: after the number of days you choose, older clips, recordings and screenshots move to a second drive or network share. They stay in View all, marked Archived, or Archive offline when the drive isn't connected. Bring back to this PC returns an item and keeps it there. Transfers only run while no game or full recording is running.
- Capture performance report, in Tools: Run capture test samples five seconds of capture CPU, memory, skipped frames and disk writes, then times how long a replay takes to save. Run it again after changing settings to compare the two results.
- Clips held in memory are written straight from the buffer, without saving the whole buffer first and then cutting it. Short clips from a long buffer should save faster.
- Press twice for a longer clip is safer: Afterclip checks that the longer clip contains all the earlier clip's video and audio before moving the earlier one to the Recycle Bin. If the buffer has already moved past part of it, or capture restarted in between, you keep both clips.
- Settings, library details such as favourites and tags, drafts and Tools settings are saved in a way that can't leave a half-written file. If a file is damaged anyway, Afterclip goes back to the last good copy.
- View all notices clips you add, rename or delete in File Explorer without a restart. Folders on a network drive are checked every 30 seconds.
- Changing Card volume now takes effect straight away.
- The tray menu's capture card item now appears and updates as soon as you change the capture card in Settings.

## 1.7.0

- Press twice for a longer clip: pressing a clip key again within 10 seconds saves one clip from the first press to the second, instead of two that show the same moment. The shorter clip goes to the Recycle Bin, and the longer one keeps its star and tags. Turn it off in Settings > Video.
- Upload and copy link: in Edit and share, send a clip to your own file host and copy the link it answers with. Set the HTTPS address, and a token if it needs one, in Settings > Clips and sharing. Both are left out of exported settings and diagnostics.
- Settings warns when the buffer would take over a quarter of your PC's memory, which can slow games down.
- View all fills in faster: new thumbnails and scrub previews are made a few at a time when no game is running, and one at a time during a game.
- Cached thumbnails of clips you deleted or renamed in File Explorer are cleaned up by themselves.
- Tools no longer rebuilds its list every second, so its buttons don't flicker under the mouse.
- When the browser behind Afterclip's windows crashes again a few seconds after the first time, as a game overlay can cause, the panel still comes back by itself.
- Capture cards: a console sending HDR records in the right colours with Console sends HDR on, in 10-bit where the card sends it, and Afterclip suggests turning it on when the picture looks washed out.
- Capture cards: the card's sound is recorded through Windows' own device for it when there is one, the panel shows a small live preview of the card's picture, and Settings greys out sizes and frame rates the card can't send.
- Capture cards: a card that wasn't ready when capture started, such as one still starting up, is opened again every 30 seconds until its picture arrives.
- Audio sources whose device got a new id, such as after reinstalling Voicemeeter or VB-Cable, are found again by name. One that's really gone shows a warning instead of recording nothing.
- Failed update checks wait longer after each failure instead of retrying every few minutes while offline.

## 1.6.0

- Lighter on games: the game hook now copies frames only at your capture frame rate, so a game running at 144 or 240 fps no longer pays for frames Afterclip never uses.
- New installs start lighter: Medium quality (1080p at 60 fps, 20 Mbps), which needs about half the memory of High, and Only buffer during games on, so nothing is captured on the desktop. Your current settings stay as they are.
- When memory gets tight during a game, the buffer moves to disk sooner, before Windows starts taking memory from the game.
- Full quality now says it uses the most GPU and can lower your frame rate in games.
- Push-to-talk checks its key half as often, with no difference you can hear.
- Optional and off until you say yes: count yourself as an Afterclip user. Once a day it sends afterclip.app a random ID and the version number, nothing else. Change it any time in Settings > General, under Privacy.
- Capture cards: record a console or a second PC through a capture card, such as an Elgato 4K X, instead of this PC. Turn on Record a capture card in Settings > Video.
- The card has its own resolution, frame rate and quality, up to 4K whatever your monitor is, so your settings for PC games stay as they are.
- Switch between this PC and the card from the tray, a hotkey or the new Capture Card Stream Deck key.
- The card's sound has its own volume, level meter and optional track. Afterclip warns if a mic source is really the card, which would record it twice.
- Clips, recordings and screenshots from the card are named CaptureCard, and go in a CaptureCard folder with game folders on.
- The panel and a popup say when the card sends no picture, usually because another app has it open.
- While the card shows NO SIGNAL for a minute, such as with the console off, the buffer pauses so your graphics card isn't encoding a blank screen. It starts again within a few seconds of a picture arriving. Turn it off in Settings > Video, under the card.
- Webcams and capture cards can be chosen while capture is stopped, such as while waiting for a game.
- With the Stream Deck app installed, Afterclip offers to install its plugin, and to update it when a newer one comes with an update. It's in Settings > Controls too.
- Fixed turning the webcam on when Afterclip started with it off, and turning it off now turns its light off.
- Fixed Send to Discord from Edit and share never finishing.

## 1.5.0

- Clip loud moments: during a game, Afterclip can save a clip by itself when your mic or the game stays loud for a moment, tagged #auto. Turn it on in Settings > Controls, and set how loud with the live meter.
- Named markers: give a hotkey a name, such as clutch. During a recording it adds a chapter with that name, and otherwise it saves a clip tagged with it.
- Make a reel: in View all, filter to your favourites or a tag, then Make a reel opens them in the editor, oldest first, to trim and merge into one video.
- The editor draws how loud each part of a clip is under the trim handles, and Loudest moment jumps to the loudest part.
- Find overlapping clips: in View all, finds clips saved so close together that they show the same moment, and offers to remove the shorter one. Favourites are never suggested.
- The Clip saved popup appears on the monitor you're using, which during a game is the game's monitor, in the corner you choose in Settings > General.
- Thumbnails you've already seen in View all load straight away, instead of waiting for new ones to be made.
- Delete is back in the clip menu, and right-clicking a clip opens the same menu.
- Undo after deleting puts clips back from the Recycle Bin, with their favourite star, game and tags.
- The Delete key deletes the clips you've selected.
- After a game closes, the home page says how many clips that session saved, and Review shows just those.
- Keep tagged clips, in Settings > Clips and sharing, stops the storage limit and cleanup removing clips you've tagged. Clips tagged #auto still get cleaned up.
- Keep the buffer on disk, in Settings > Video: a long buffer is written to your save drive as it goes, so it uses almost no memory. The last 40 seconds stay in memory, so short clips still save at once.
- When memory runs low during a game, Afterclip moves the buffer to disk so the game keeps its memory. Nothing in the buffer is lost, and it goes back into memory when the game closes. Turn this off in Settings > Video.
- HDR, in Settings > Video: while Windows HDR is on, captures HDR games in HDR, as HEVC or AV1. Thumbnails, screenshots and shared copies are turned into SDR, so they never look washed out. On an HDR monitor, the desktop and SDR games are also captured at the brightness Windows shows them.
- A game whose anti-cheat keeps refusing game capture, such as Call of Duty, is no longer retried every 2 seconds all session, which could make it stutter. After a minute, Afterclip records its monitor instead, until the game opens again.
- Audio tracks are named after their sources, such as Microphone or Discord, so video editors show the names instead of Track 2.
- Weekly reel, in Settings > Clips and sharing: once a week, the last 30 seconds of each of the week's favourites, or clips with a tag you choose, are joined into one video tagged #reel.

## 1.4.0

- The clip menu is down to Edit and share, Rename, Tags and Show in folder. Trimming and every video export live in Edit and share.
- Audio Sources shows matching Sleekmeeter channel names when Sleekmeeter is installed.

- Recover recent gameplay from disk checkpoints, import existing clips or watch a folder, and queue batches with saved share recipes.
- Redact video and audio, and export an edit with synchronized angle cuts.
- Share a clip to your phone on Wi-Fi, check audio track routing alongside Voicemeeter labels, and hide protected games when they lose focus.

- Edit and share opens in its own window with video playback and one-click vertical Discord sharing.
- Save share recipes, reframe vertical clips with pinned regions, and switch between synchronized clip angles.

- Trim a clip from its menu and save or share the selected range.
- Even out audio levels and choose which recorded tracks go into share copies.
- Add named Discord channels and pick a destination when sending.
- Save and star a clip in one press with a hotkey or Stream Deck key.
- Hover over a clip in View all to preview it. Keep recording after you save and the library size limit are already available in Settings.

## 1.3.1

- HEVC clips now play on iPhones and Macs, including in Discord. They used to play on PCs only.
- Clips you saved with HEVC before this update are fixed too, in the background, without re-encoding. It waits while a game is open.
- Settings > Video says which devices can play each codec.

## 1.3.0

- Vertical mode: capture in 9:16 all the time, in Settings > Video or for one game. Clips, recordings and screenshots save vertical straight away, with no re-encoding.
- In vertical mode your webcam goes across the top, with the game below. Turn the webcam off and the game fills the whole picture.
- Hover previews show vertical clips properly instead of squashing them.
- What's new: after each update, Afterclip shows what changed. An update that's ready to install shows its notes too, and they're always in Settings > General.

## 1.2.0

- Keep recording after you save, so what happens just after you press is in the clip too.
- Only buffer during games, to free memory and GPU on the desktop.
- Your webcam in any corner of every clip and recording.
- Push to talk: your mic is only in clips while you hold a key or mouse button.
- Tags, hover to preview, and a folder for each game.
- Capture comes back by itself after an encoder error, a crash or a driver update.
- A warning when disk space is low, export and import of settings, and Save diagnostics.
- A Stream Deck on another PC can control Afterclip, plus new keys and Stream Deck + dials.

## 1.1.0

- A cleaner panel, and settings in six sections.
- Send to Discord, Compress, vertical copies and screenshots.
- Controller support, windowed games and game profiles.
- Search, filters, favourites, renaming and deleting several clips at once.
- Storage rules and automatic updates.
- Stream Deck plugin 0.7, with redesigned keys.
