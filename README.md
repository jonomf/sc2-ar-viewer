# SC2 Miniature

StarCraft II game state as a 3D tabletop miniature, in the browser and in Quest 3 mixed reality.

`bridge.py` drives StarCraft II through Blizzard's official API (s2client-proto). It streams the terrain and all units as JSON over a WebSocket, and also serves the viewer. `web/` is the Three.js viewer, which includes a WebXR mode for the Quest.

## Run it
Double-click **`run.bat`**. It creates a Python environment, then starts `supervisor.py`. The supervisor keeps the bridge running and restarts it whenever `bridge.py` or `control.json` changes.

The contents of `control.json` set what plays:

| `control.json` | What runs |
|---|---|
| `{"args": []}` | The newest replay in Documents\StarCraft II (default) |
| `{"args": ["C:\\path\\game.SC2Replay"]}` | A specific replay |
| `{"args": ["--demo"]}` | Fake data with units you can command; SC2 isn't needed |
| `{"args": ["--demo", "--demo-replay"]}` | Demo that pretends to be a replay, to try the timeline and replay picker |
| `{"args": ["--live"]}` | A live game vs the built-in AI. **Not working yet** (see below) |

Output goes to `logs/` (one file per run) and `supervisor.log`. You can also run the bridge directly: `python bridge.py --help`.

## Desktop viewer: http://localhost:8080
- **Replays:** drag to orbit, right-drag to pan, scroll to zoom. Use the dropdown to switch replays and the slider to seek (backward seeks restart the replay and fast-forward). Pause and the ½×–8× buttons control playback. Hovering a unit shows its name, owner and health.
- **Commanding** (demo and live games):
  - Selecting: left-drag to box-select, click to select one unit (shift adds), Ctrl+A or F2 to select your army, Esc to clear.
  - Orders: right-click for a smart command (move, attack, follow or gather). Press A then click for attack-move, M then click for move. S stops, H holds position.
  - Camera: hold Space and drag, or middle-drag.

- **Timeline markers** (replays): above the slider, orange diamonds are fights (bigger means more was lost) and dots in a player's colour are expansions. Hover one for details and click to jump there. They're read straight from the replay file when it loads, using Blizzard's `s2protocol`; the bridge installs it itself the first time if it's missing.
- **Fights:** tracers fly from attacker to target, units flash when hit, and deaths leave a burst, a ring and some debris. SC2 only reports targets for player 1's units in a replay, so shots at player 1 are drawn from the nearest enemy that could have fired them.
- **Motion** is drawn about 0.2 s behind the newest frame and blended between frames, so units glide even when frames arrive unevenly.
- **Cameras:** a trapezoid per player, in their colour, shows roughly what each in-game camera is looking at (read from the replay's game events; in a live game, yours). Pro games also have the casters'/observers' cameras: **Cameras: all** shows them in white. The shape is the default view's footprint, approximately. `?cams=players|all|off`.
- **Production at buildings:** what every building is making, rebuilt from the replay's tracker events for every player (SC2 only reports the observed player's orders): units, upgrades, morphs and construction, timed with SC2's own build and research times. **Style:** hologram (fills up as it builds) / icon / stack. **Production:** all / major (no workers, overlords, supply, gas, creep) / selected (hovered, tapped, selected or pinned) / off. `?prodstyle=` and `?prod=`.
- **Stats:** supply, workers, army value and income per player in the panel; army value over the game behind the timeline. The MR panel has both, and the cameras / production / style buttons.
- **Look:** painted miniatures by default. Variants (panel buttons, or `?look=painted|classic&team=panels|trim|full&bases=round&chunky=1&outline=1`; `anim=0` stops the procedural animation). See `prototypes.html` for previews of every variant. `?at=10:26` starts a recording at a time.
- **Unit details:** hover a unit (desktop) for health, shields, energy, current orders and production. In MR, point at a unit for a floating card; in replays the trigger pins it.
- **Hands and controllers (MR):** drawn minimally: a dot per finger joint with thin bones (thumb and index tips turn cyan when pinching), or a thin ring and a pointer dot per controller (it brightens with the trigger).
- **Resizing the PC screen:** grab it with both hands and spread or pinch them; twist to turn it. With one hand, the thumbstick still works.
- **Layout memory (MR):** the board, its size, tilt, the info panel and the PC screen come back where you left them. On Quest this uses a persistent spatial anchor, so the board reappears in the same spot in your room. Left stick click places it somewhere new.
- **Phones and tablets:** the panel folds (▾) and minimizes (–) to a pill with play/pause, the clock and ☰ to bring it back. In AR on a phone: tap the floor to place the board (35 cm across). Then drag with one finger to slide it, pinch to scale it, and twist with two fingers to turn it; tap a unit to pin its card. The 2D panel is laid over the camera view (WebXR DOM overlay) in place of the 3D panel, starting minimized, with Exit AR, Place board again and Tilt buttons. Taps on it don't reach the AR scene.
- **Troubleshooting switches** (add to the address, combine with `&`): `?shadows=off` or `?shadows=alt` (refresh every other frame in the headset); `?lod=near` (always full detail) or `?lod=far` (always cheap).
- **Frame rate:** add `?perf` to the address (e.g. `https://10.0.0.14:8443/?perf`) to show fps, worst frame time, draw calls and triangles. On the Quest it appears on the info panel.

## Recordings (no SC2, no PC)
A recording is a replay saved as everything the viewer receives, so it plays in any browser, a phone included.
- **Make one on the PC:** set `control.json` to `{"args": ["--record"]}` (newest replay) or `{"args": ["--record", "--record-replays", "C:\\path\\a.SC2Replay", "C:\\path\\b.SC2Replay"]}`. SC2 plays them through at full speed and writes `web/recordings/<name>.sc2rec` plus `web/recordings/index.json`, then idles. A 13-minute game takes a few minutes and is a few MB. `--record-step 4` (the default) keeps a frame every 4 game loops (5.6 per game second). Unit details for the info card are saved every 80 loops.
- **Format:** version 2 stores only the units that changed since the previous frame, with a full keyframe every 224 frames. A 38-minute game is about 9 MB. `python recording.py convert web/recordings/*.sc2rec` upgrades older version-1 files.
- **Inbox:** set `control.json` to `{"args": ["--inbox"]}` and drop replays in `replays\\inbox\\`. It records what it can, moves those to `inbox\\done\\`, and lists the rest with what to do (usually "open it in StarCraft II once") in `inbox\\STATUS.txt` and on `recordings.html`. It keeps watching the folder.
- **Timeline:** recordings carry the replay's timeline (cameras, production, stats). `python recording.py augment rec.sc2rec game.SC2Replay` adds it to an older recording.
- **Online:** https://jonomf.github.io/sc2-ar-viewer/ (GitHub Pages; the `Pages` workflow builds `dist/` on every push).
- **Play one:** `http://localhost:8080/?rec` (or `?rec=<file>`) plays recordings with no SC2. Pause, speed, seeking, markers, the replay picker and unit info all work.
- **Static copy for a phone:** `python build_static.py` writes `dist/`, which plays recordings with no bridge. Host it anywhere static: it loads three.js from jsdelivr, and recordings are stored as base64 `.txt` because some hosts only serve known file types. A private claude.ai artifact of it is how Jono views it on his phone.

## Quest 3 mixed reality
1. Make sure the Quest and this PC are on the same Wi-Fi.
2. In the Quest Browser, open **https://10.0.0.14:8443**. The bridge prints the current address at startup in case your PC's IP changes.
3. The certificate is self-signed, so you'll see a warning. Tap **Advanced → Proceed** once.
4. Tap **Enter MR**. Look at a table: a blue ring follows the surface. Pull the trigger (or pinch) to put the board there.

Headset controls:
- **Panels** (the info panel and the PC screen) stay where you put them in the room. They don't move with the board. Point at a button; it highlights under the ray, and the trigger or a pinch presses it. To move a panel, point at its background and trigger, grip or pinch to grab it. It turns to face you when you let go.
- **Tabletop:** grip grabs the board (or pinch while pointing off the board); two hands scale and turn it. Left stick click places it again.
  - **Tilt** (info panel button): off keeps the board level, so grabs only move, turn and scale it. On gives full 6DoF, and the board stays in whatever pose you leave it. Switching tilt off levels it again.
- **Timeline & replays** (info panel, replays only): ▶/❚❚ pauses. Point at the timeline to preview a time, and hold the trigger and drag to scrub. Letting go seeks there (seeking back restarts the replay and fast-forwards, so it takes a few seconds). **Replays…** opens a paged list under the panel; tap one to load it.
- **Room scale** (right stick click or the info panel button): you stand inside the map. It's always level, and tilt is unavailable.
  - Point at the ground: a ray and ring show where you'd land. Pull the trigger or pinch to teleport there.
  - Grip (or both triggers / both pinches) grabs the world: pull to move, use two hands to turn and to scale yourself up or down. Your feet stay on the terrain.
- **Replay playback:** X pauses or plays, Y cycles speed, and pushing the left stick ←/→ seeks 30 s.
- **Commanding (demo/live, tabletop):** point at the board and pull the trigger or pinch:
  - tap one of your units to select it
  - drag across the ground to box-select
  - tap the ground or an enemy to move or attack
  - A selects your army, B clears the selection

**Playing on the PC screen inside MR (one scene, no app switching):**
1. On the PC, open http://localhost:8080/cast.html (or click "Share this PC's screen to the headset" in the viewer). Click **Choose screen or window…** and pick SC2 or your whole screen. Keep that tab open.
2. In the headset, enter MR as usual. The PC screen appears as a panel about 1.3 m in front of you.
3. Point at the panel and squeeze grip, pull the trigger or pinch to grab it and move it. While holding it, push the stick up or down to resize it. It turns to face you when you let go.
4. Your mouse and keyboard keep controlling the PC. Your hands or controllers control the board at the same time.
5. **Right stick click** switches between tabletop and room scale (the map about 14 m across, centered on you). Left stick click places the board again.

The screen streams peer-to-peer over your home network (WebRTC), with no outside servers. Audio is off by default; tick "include system audio" on the share page to send it.

**If the Quest can't load the page:** Windows Firewall may be blocking Python. Allow `python.exe` on *private* networks (Windows Security → Firewall → Allow an app). Another option is USB plus `adb reverse tcp:8080 tcp:8080`, then open http://localhost:8080 in the Quest Browser. localhost counts as secure, so WebXR works there without the certificate.

**Testing MR on the desktop:** open http://localhost:8080/?emulate=1. This loads Meta's IWER, which emulates a Quest 3 in a normal browser.

## Live games (blocked by SC2 5.0.17)
`--live` creates a game against the built-in AI (e.g. `{"args": ["--live", "--map", "Simple64", "--race", "terran", "--ai-race", "zerg", "--difficulty", "VeryEasy"]}`). Maps are found anywhere under `StarCraft II\Maps` (Blizzard's map packs unzip into nested folders), and the map file is sent along with the request.

On this PC's SC2 (5.0.17, build 98745), every `create_game` fails with `MissingMap`. That covers the API map packs, maps SC2 itself lists as available, Battle.net map names, two API players with no built-in AI, and launching with the matching data version. Replays work fine. Reports elsewhere point to recent Windows builds having broken offline game creation; older builds (5.0.14) reportedly work.

Live mode therefore tries every installed build that has an executable, newest first, each with its data version read from your replays. Your older `Versions\Base*` folders are empty placeholders; SC2 downloads a build when you open a replay that needs it. **To unblock:** open an old replay from patch 5.0.14 in StarCraft II, e.g. `Acropolis LE (300).SC2Replay`, and let it download. After that, live mode should pick up that build by itself.

Diagnostics: `--diag-maps` shows the maps SC2 sees and tries several ways of loading one. `--diag-builds` tries a live game on each installed build. Both log to `logs/` and then idle.

## Performance notes
- Every model has a full-detail and a cheap version. A unit uses the full one only when it's big in your view (leaning in, or close in room scale).
- Each model is one draw: material colours, glow and team colour are stored per vertex, and all models share one material.
- Empty meshes are hidden.
- The viewer checks `models/_version` (one small request) instead of refetching every model file to pick up edits.

## Files
- `bridge.py`: SC2 API ↔ WebSocket. Handles replay, live and demo modes, plus static file serving on :8080 (http) and :8443 (https).
- `replay_events.py`: reads a replay's event logs (no SC2 needed): timeline markers, and `timeline()` (every player's camera, production, upgrades, stats). Try `python replay_events.py game.SC2Replay` or `python replay_events.py timeline game.SC2Replay`.
- `web/timeline.js`: draws the timeline: camera outlines, production holograms / icons / rings, stats.
- `web/prototypes.html`, `web/recordings.html`: the prototypes menu and the recordings list.
- `web/sheet.html`: every model of a group side by side in the board's look (`?group=terran-unit&ink=1&team=trim`, `&pose=turret=40` to check a pivot).
- `web/data/sc2data.json`: SC2's build and research times (`bridge.py --dump-data`).
- `supervisor.py`: keeps the bridge running and restarts it when code or `control.json` changes.
- `web/main.js`: the scene, terrain mesh, instanced units, HUD and network code.
- `web/effects.js`: tracers, hit sparks and death bursts.
- `web/modelkit.js`: builds models from the JSON specs (full and cheap versions) and the shared board material.
- `web/command.js`: selection and commands (desktop input, plus picking helpers used in XR).
- `web/xr.js`: the WebXR session, table placement, grab/scale, room scale, in-headset HUD, XR commanding and the screen panel.
- `web/cast.html` + `web/screen.js`: stream the PC screen to the headset and show it as a panel in the scene.
- `certs/`: the self-signed certificate for :8443 (covers 10.0.0.14, localhost and jauron).
