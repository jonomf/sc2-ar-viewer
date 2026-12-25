# SC2 Miniature: plan

Where things stand, what's waiting on whom, and what's next. Newest decisions at the top of each list.

## Working now
- **Bridge** (`bridge.py`, `run.bat`): plays your replays through SC2 and streams them to the viewer. A supervisor restarts it when `bridge.py` or `control.json` change.
  - `--inbox`: records every replay dropped in `replays\inbox\`, moves each to `inbox\done\`, and lists what it can't record yet in `inbox\STATUS.txt` (and on `recordings.html`). Keeps watching.
  - `--dump-data`: writes `web/data/sc2data.json` (SC2's build and research times), used for production timing.
- **Timeline from the replay file** (`replay_events.timeline`, no SC2 needed; recordings carry it in their header):
  - every player's camera (and casters/observers in pro games);
  - production at buildings for every player: units, upgrades, morphs, construction;
  - stats: supply, workers, army value, income; army-value graph under the timeline.
- **Viewer** (desktop, Quest 3 MR, phone/tablet):
  - Terrain, 111 procedural models, **painted-miniature look** (default) with variants: team panels / trim / full,
    round bases, chunky, ink outlines. Procedural animation: stepping bob and lean, hover, working glow.
  - Production display: hologram (default) / icon / stack; all / major / selected; buttons in the panel and the MR panel.
  - Smooth motion, fight effects, timeline markers, unit info cards (with what a building is making), layout memory.
  - Screen streaming and minimal hands. Phone AR with a 2D overlay and touch gestures.
- **Pages:** `prototypes.html` (every variant with previews), `recordings.html` (all recordings + the inbox's waiting list).
- **Recordings** (`web/recordings/*.sc2rec`, format v2): six on the site, all with timelines.
  `python recording.py augment rec.sc2rec replay.SC2Replay` adds a timeline to an older recording.
- **Site:** https://jonomf.github.io/sc2-ar-viewer/. GitHub Pages, Source "GitHub Actions"; every push to `main` deploys.

## Waiting on Jono
1. **Two pro replays:** open Maru vs Rogue (`78f1ea4a…`) and MaxPax vs Clem (`8275074a…`) from `replays\inbox\` once in StarCraft II. That downloads build 98310 and their maps. Then set `control.json` to `{"args": ["--inbox"]}` (or ask Claude) and the bridge records both. ByuN vs Krystianer went through the inbox overnight (recording takes about as long as the game at 1×… ~18 min for 20 min).
2. **Pick from the prototypes** (`prototypes.html`): production style, and which painted-mini variants become defaults.
3. **Live games:** open an old 5.0.14 replay (e.g. `Acropolis LE (300)`) in StarCraft II to download an older build. On 5.0.17 (98745), live mode fails because SC2 can't create games through its API.
4. **Quest flicker:** check whether it's gone. Open `https://10.0.0.14:8443/?perf` and read fps (needs ≥ 72). If it still flickers, try `&lod=near`, `&lod=far` and `&shadows=off`.
5. **Phone AR gestures** (drag, pinch, twist): confirm on the real phone.
6. **Cleanup:**
   - delete `replays\pro2\` and `sc2-ar-viz.bundle` on the PC;
   - delete the old private claude.ai "SC2 Miniature" artifact (demo only; superseded by Pages);
   - optionally make `C:\Users\jonof\docs\sc2-ar-viz` a git clone so the PC and GitHub stay in sync.

## Next (agreed order)
Not doing: follow cam / auto-director (uncomfortable in room scale, twitchy on a phone).

Done overnight (Dec 15): every player's camera, production at buildings, stats + army graph, the inbox,
the painted look and its variants, the prototypes menu. Next:
1. **Your picks from the prototypes** → defaults. Terran is done (Dec 24): all 18 units remodelled at heroic
   miniature scale, plus new models for siege mode, Viking assault and Liberator defender; buildings bevelled;
   turrets (tank, cyclone, missile turret, fortress cannon) aim at their target via spec `pivots`.
   Next: Protoss and Zerg the same way (`sheet.html?group=protoss-unit`), then Terran buildings in more detail.
2. **Production polish:** Zerg eggs show holograms (on by "all"); warp-ins aren't shown (no building does them);
   Chrono Boost makes Protoss start times a little early. Lifted Terran buildings can swap add-ons, so a few
   items land on the neighbour.
3. **Recordings index filters** (matchup, player, map, length) once there are more than a handful.
4. **Live mode** once an older build is installed. Then click the board to move your in-game camera.
5. **Sports MR spin-off:** football first, tied to the TV remote. Separate project.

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
