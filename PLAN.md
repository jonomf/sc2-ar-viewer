# SC2 Miniature: plan

Where things stand, what's waiting on whom, and what's next. Newest decisions at the top of each list.

## Working now
- **Bridge** (`bridge.py`, `run.bat`): plays your replays through SC2 and streams them to the viewer. A supervisor restarts it when `bridge.py` or `control.json` change.
- **Viewer** (desktop, Quest 3 MR, phone/tablet):
  - Terrain, 111 procedural models.
  - Smooth motion, fight effects, timeline markers.
  - Unit info cards, the player-1 camera outline, layout memory.
  - Screen streaming and minimal hands.
  - Phone AR with a 2D overlay and touch gestures.
- **Recordings** (`--record` → `web/recordings/*.sc2rec`, format v2): play with no SC2 or bridge. Six are on the site: 5 of Jono's games and ByuN vs Krystianer.
- **Site:** https://jonomf.github.io/sc2-ar-viewer/. GitHub Pages, Source "GitHub Actions"; every push to `main` deploys.

## Waiting on Jono
1. **Two pro replays:** open Maru vs Rogue (`78f1ea4a…`) and MaxPax vs Clem (`8275074a…`) from `replays\pro\` once in StarCraft II. That downloads build 98310 and their maps. Then Claude records both.
2. **Live games:** open an old 5.0.14 replay (e.g. `Acropolis LE (300)`) in StarCraft II to download an older build. On 5.0.17 (98745), live mode fails because SC2 can't create games through its API.
3. **Quest flicker:** check whether it's gone. Open `https://10.0.0.14:8443/?perf` and read fps (needs ≥ 72). If it still flickers, try `&lod=near`, `&lod=far` and `&shadows=off`.
4. **Phone AR gestures** (drag, pinch, twist): confirm on the real phone.
5. **Cleanup:**
   - delete `replays\pro2\` and `sc2-ar-viz.bundle` on the PC;
   - delete the old private claude.ai "SC2 Miniature" artifact (demo only; superseded by Pages);
   - optionally make `C:\Users\jonof\docs\sc2-ar-viz` a git clone so the PC and GitHub stay in sync.

## Next (Claude's suggested order)
1. **Stats on the board and panel:**
   - supply, income and army value per player;
   - an army-value graph on the timeline;
   - production and upgrade queues.

   Most of this data already comes through the bridge and the replay event log.
2. **Follow cam / auto-director:** optionally ride the observed player's camera, or jump to the biggest fight in view. Good on a phone and in room scale.
3. **More pro games:** a small pipeline for "download a pack → open once in SC2 → `--record` the folder", and a recordings index page.
4. **Art iteration** (deferred until the above):
   - lock the model specs, then the Blender export script (Python);
   - simple animations (walk cycles, turret turns, production glows).
5. **Live mode** once an older build is installed. Then click on the board to move your in-game camera.
6. **Sports MR spin-off:** football first, tied to the TV remote. Separate project.

## Known limits
- **Older games:** replays only play on builds whose `Versions\Base*` folder has an `SC2_x64.exe`. Opening an old replay in the game downloads its build.
- **Maps:** other people's replays need their map in the Battle.net cache. Opening the replay in the game downloads it.
- **SC2 quirks:** `start_replay` can report `MissingReplay` while the replay starts fine. The bridge trusts the status, not the error.
- **Attack targets:** SC2 reports them only for player 1's units, so shots by player 2 are inferred.
- **Camera outline:** the footprint is approximate, because SC2 gives only the look-at point.
