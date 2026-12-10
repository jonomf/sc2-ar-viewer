# SC2 Miniature

StarCraft II game state → a 3D tabletop miniature in the browser, and later in Quest 3 mixed reality.

- `bridge.py` launches SC2 through Blizzard's official API (s2client-proto), plays a replay, and streams the map and units as JSON over a WebSocket (port 8765). It also serves the viewer on port 8080.
- `web/` is the Three.js viewer.

## Run
- `run.bat` plays the newest replay in Documents\StarCraft II.
- `run.bat "C:\path\game.SC2Replay"` plays a specific replay.
- `run.bat --demo` uses fake data; SC2 isn't needed.

Output is written to `bridge.log`. Open http://localhost:8080. Other devices on the LAN can use http://<pc-ip>:8080.
Replays must be from the installed game version.
