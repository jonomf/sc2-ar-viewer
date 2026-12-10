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
| `{"args": ["--live"]}` | A live game vs the built-in AI. **Not working yet** (see below) |

Output goes to `logs/` (one file per run) and `supervisor.log`. You can also run the bridge directly: `python bridge.py --help`.

## Desktop viewer: http://localhost:8080
- **Replays:** drag to orbit, right-drag to pan, scroll to zoom. Use the dropdown to switch replays and the slider to seek (backward seeks restart the replay and fast-forward). Pause and the ½×–8× buttons control playback. Hovering a unit shows its name, owner and health.
- **Commanding** (demo and live games):
  - Selecting: left-drag to box-select, click to select one unit (shift adds), Ctrl+A or F2 to select your army, Esc to clear.
  - Orders: right-click for a smart command (move, attack, follow or gather). Press A then click for attack-move, M then click for move. S stops, H holds position.
  - Camera: hold Space and drag, or middle-drag.

## Quest 3 mixed reality
1. Make sure the Quest and this PC are on the same Wi-Fi.
2. In the Quest Browser, open **https://10.0.0.14:8443**. The bridge prints the current address at startup in case your PC's IP changes.
3. The certificate is self-signed, so you'll see a warning. Tap **Advanced → Proceed** once.
4. Tap **Enter MR**. Look at a table: a blue ring follows the surface. Pull the trigger (or pinch) to put the board there.

Headset controls:
- **Moving the board:** squeeze the grip (or pinch while pointing off the board) to grab and move it. Grab with both hands to scale and rotate it. Click a thumbstick to place it again.
- **Replay playback:** X pauses or plays, Y cycles speed, and pushing the left stick ←/→ seeks 30 s.
- **Commanding (demo/live):** point at the board and pull the trigger or pinch:
  - tap one of your units to select it
  - drag across the ground to box-select
  - tap the ground or an enemy to move or attack
  - A selects your army, B clears the selection

**If the Quest can't load the page:** Windows Firewall may be blocking Python. Allow `python.exe` on *private* networks (Windows Security → Firewall → Allow an app). Another option is USB plus `adb reverse tcp:8080 tcp:8080`, then open http://localhost:8080 in the Quest Browser. localhost counts as secure, so WebXR works there without the certificate.

**Testing MR on the desktop:** open http://localhost:8080/?emulate=1. This loads Meta's IWER, which emulates a Quest 3 in a normal browser.

## Live games (not working yet)
`--live` creates a game against the built-in AI. You play as the participant: realtime by default, so you can also play in the SC2 window while the viewer mirrors the game and sends commands. Every map tried so far makes SC2 answer `create_game: MissingMap`:
- loading by Battle.net name (`Acropolis LE`)
- the cached Acropolis map file
- a ladder map from Blizzard's API map packs, placed in `C:\Program Files (x86)\StarCraft II\Maps`

The next thing to try is Blizzard's official API map packs from the s2client-proto page. Downloading one means agreeing to Blizzard's AI/ML license; it then gets unzipped into that `Maps` folder.

## Files
- `bridge.py`: SC2 API ↔ WebSocket. Handles replay, live and demo modes, plus static file serving on :8080 (http) and :8443 (https).
- `supervisor.py`: keeps the bridge running and restarts it when code or `control.json` changes.
- `web/main.js`: the scene, terrain mesh, instanced units, HUD and network code.
- `web/command.js`: selection and commands (desktop input, plus picking helpers used in XR).
- `web/xr.js`: the WebXR session, table placement, grab/scale, in-headset HUD and XR commanding.
- `certs/`: the self-signed certificate for :8443 (covers 10.0.0.14, localhost and jauron).
