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

## Next (agreed order)
Not doing: follow cam / auto-director (uncomfortable in room scale, twitchy on a phone). Instead, scale the board
down and watch where each player's camera is.

1. **Every player's camera.** Read camera moves from the replay's game events (`replay.game.events`,
   `SCameraUpdateEvent`; ~0.4 s for a 20-minute game) in place of the one camera SC2 reports.
   - One outline per player in their colour, plus the tournament observer's camera when there is one (a third
     user with no player slot).
   - Games vs the AI only have the human's camera. Live games stay on your own camera.
   - Recordings: store the camera tracks in the header; the viewer interpolates them.
2. **Production at buildings.** Show what each building is making, with progress.
   - A small floating icon or mini model of the unit or upgrade, with a progress ring, above the building.
   - A switch: all production / major only (tech, expensive units, upgrades) / selected or pinned buildings
     only.
   - **Data:** SC2 sends live orders only for player 1 (checked: none of the AI's ~26k building samples
     have orders). So rebuild it from the replay's tracker events for every player:
     - units: `SUnitBornEvent` gives the unit, the building that made it and the finish time; subtract the
       unit's build time (game data) to get the start;
     - upgrades: `SUpgradeEvent` at finish, minus research time, at the building that researches it;
     - Zerg: eggs and morphs from `SUnitInitEvent` / `SUnitTypeChangeEvent`.
     - Tracker tags map to API tags (index << 18 | recycle), so they line up with the units on the board.
   - Limits: cancelled production isn't logged; Chrono Boost and other speed-ups make start times
     approximate. Live games can use the live orders for your own buildings.
3. **Stats.**
   - Per player, on the panel: supply, income (minerals/gas per minute), workers, army value.
   - An army-value graph under the timeline (from the replay's tracker events: `SPlayerStatsEvent`
     every 10 s has all of these, read with no SC2).
   - Production and upgrade queues on the unit card, and an upgrades line per player.
4. **More games, automated.**
   - Drop replays in `replays\inbox\`. The bridge sorts them by build and map:
     - it records what it can;
     - it lists what needs opening once in SC2 (missing build or map);
     - it commits nothing itself.
   - Claude then pulls, converts and pushes.
   - Spawning Tool and other replay packs: download by hand (the sandbox can't), or by script on the PC.
   - Recordings index page: list by matchup, player, map and length; filters.
5. **Art pass: stylized miniatures** (decided). See "Art pass notes" below. The specs are data, so it can run
   in parallel with 1–4.
6. **Live mode** once an older build is installed. Then click the board to move your in-game camera.
7. **Sports MR spin-off:** football first, tied to the TV remote. Separate project.

## Art pass notes
- **Direction: stylized tabletop miniatures** (chunky, bevelled, painted-mini colours). A faithful SC2-like
  set may follow, so keep art in *style sets*: `models/<style>/…`, chosen in the panel (default "miniature").
  Same part and material naming across styles, so team colour, LOD and animation work for any style.
- **First:** a one-page art direction (palette per race, bevel and proportion rules, base plates, how
  team colour is applied), then one race end to end.
- **Budget**, kept by the near/far LOD split:
  - near: about 1.5k triangles per unit, 4k per building;
  - far: a few hundred.
  - Quest needs ≥ 72 fps with ~400 units on screen: check with `?perf` after each batch.
- **Pipeline:**
  - JSON spec → three.js preview (live reload, already working) → lock → Python Blender script that builds the
    same parts and exports glTF.
  - Add bevels and normals by hand in Blender if needed.
  - The viewer loads the glTF in place of the spec, falling back to the spec.
  - Keep the team-colour material slot name ("team") and the part naming, so team colour and animation keep
    working.
- **Animation**, cheapest first:
  - procedural: walk bob, turret yaw toward target, siege-mode toggles, production glow, flyer hover — driven by
    the data we already have (facing, target, flags);
  - then named-part pivots in the spec (legs, arms);
  - skinned meshes only if needed.
- **Showcase race first:** one race's core army and buildings end to end (spec → Blender → glTF → animation),
  then repeat the recipe.

## Known limits
- **Older games:** replays only play on builds whose `Versions\Base*` folder has an `SC2_x64.exe`. Opening an old replay in the game downloads its build.
- **Maps:** other people's replays need their map in the Battle.net cache. Opening the replay in the game downloads it.
- **SC2 quirks:** `start_replay` can report `MissingReplay` while the replay starts fine. The bridge trusts the status, not the error.
- **Attack targets:** SC2 reports them only for player 1's units, so shots by player 2 are inferred.
- **Camera outline:** the footprint is approximate, because SC2 gives only the look-at point.
