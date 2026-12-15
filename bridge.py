r"""
SC2 -> WebSocket bridge.

Plays a StarCraft II replay through Blizzard's official API (s2client-proto),
and streams the map + unit state as JSON to any browser that connects.

  python bridge.py                     # newest replay in your Documents
  python bridge.py path\to\game.SC2Replay
  python bridge.py --demo              # no SC2 needed: fake map + units

Then open http://localhost:8080 (or http://<this-pc-ip>:8080 from another device).
"""
import argparse
import asyncio
import base64
import contextlib
import ssl
import glob
import json
import math
import os
import re
import random
import socket
import subprocess
import sys
import tempfile
import time

from websockets.asyncio.client import connect as ws_connect
from websockets.asyncio.server import serve as ws_serve

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_SC2 = r"C:\Program Files (x86)\StarCraft II"
LOOPS_PER_SEC = 22.4  # "faster" game speed


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


# --------------------------------------------------------------------------
# Browser side: static file server + WebSocket broadcast hub
# --------------------------------------------------------------------------
class Hub:
    def __init__(self):
        self.clients = set()
        self.cached = {}  # type -> last message (meta/map/types), replayed to new clients
        self.paused = False
        self.speed = 1.0
        self.restart_requested = False
        self.commands = []
        self.tags = TagMap()
        self.load_request = None   # replay path to switch to
        self.seek_request = None   # game loop to jump to
        self.ids = {}              # ws -> small client id (for WebRTC signaling)
        self.next_id = 1
        self.last_frame = None     # replayed to new viewers, so a paused game still shows units
        self.inspect = {}          # unit id -> time a viewer last asked for its details
        self.recorder = None       # recording.Recorder while --record is saving a replay
        self.abil_names = {}       # ability id -> name, for unit orders

    async def handler(self, ws):
        self.clients.add(ws)
        cid = self.ids[ws] = self.next_id
        self.next_id += 1
        log(f"viewer connected ({len(self.clients)} total)")
        try:
            await ws.send(json.dumps({"type": "hello", "id": cid}))
            for key in ("replays", "meta", "markers", "timeline", "map", "types"):
                if key in self.cached:
                    await ws.send(self.cached[key])
            if self.last_frame:
                await ws.send(self.last_frame)
            await ws.send(json.dumps(self.state_msg()))
            async for raw in ws:
                try:
                    msg = json.loads(raw)
                except ValueError:
                    continue
                cmd = msg.get("cmd")
                if cmd == "pause":
                    self.paused = not self.paused
                elif cmd == "speed":
                    self.speed = max(0.25, min(16.0, float(msg.get("value", 1))))
                elif cmd == "restart":
                    self.restart_requested = True
                elif cmd == "command":
                    self.commands.append(msg)
                    continue
                elif cmd == "inspect":
                    # a viewer is looking at these units: send their details with the next frames (for ~3 s)
                    now = time.monotonic()
                    for i in msg.get("ids", [])[:8]:
                        self.inspect[int(i)] = now
                    continue
                elif cmd == "load" and msg.get("path"):
                    self.load_request = msg["path"]
                    self.restart_requested = True
                elif cmd == "seek":
                    self.seek_request = int(msg.get("loop", 0))
                elif cmd == "rtc":
                    # WebRTC signaling between the PC capture page and headset viewers:
                    # forward to one client ("to": id) or to everyone else
                    out = json.dumps({**msg, "type": "rtc", "from": cid})
                    to = msg.get("to")
                    for c in list(self.clients):
                        if c is not ws and (to is None or self.ids.get(c) == to):
                            try:
                                await c.send(out)
                            except Exception:
                                pass
                    continue
                await self.broadcast(self.state_msg())
        except Exception:
            pass
        finally:
            self.clients.discard(ws)
            self.ids.pop(ws, None)
            log(f"viewer disconnected ({len(self.clients)} total)")
            # let capture pages drop their connection to this viewer
            await self.broadcast({"type": "rtc", "kind": "bye", "from": cid})

    def inspected(self):
        now = time.monotonic()
        for i in [i for i, t in self.inspect.items() if now - t > 3]:
            del self.inspect[i]
        return self.inspect

    def state_msg(self):
        return {"type": "state", "paused": self.paused, "speed": self.speed}

    async def broadcast(self, msg, cache=False):
        if self.recorder:
            self.recorder.add(msg)
        data = json.dumps(msg, separators=(",", ":"))
        if cache:
            self.cached[msg["type"]] = data
        if msg.get("type") == "frame":
            self.last_frame = data
        elif msg.get("type") == "reset":
            self.last_frame = None
        dead = []
        for c in list(self.clients):
            try:
                await c.send(data)
            except Exception:
                dead.append(c)
        for c in dead:
            self.clients.discard(c)


MIME = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css",
        ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".glb": "model/gltf-binary",
        ".wasm": "application/wasm", ".ico": "image/x-icon"}
WEB = os.path.join(HERE, "web")


def serve_static(connection, request):
    """One port for everything: WebSocket upgrades go to the hub, other GETs serve web/."""
    if request.headers.get("Upgrade", "").lower() == "websocket":
        return None
    from websockets.datastructures import Headers
    from websockets.http11 import Response
    path = request.path.split("?", 1)[0]
    if path.endswith("/models/_version"):
        # one tiny request tells the viewer whether any model file changed (instead of fetching them all)
        d = os.path.join(WEB, "models")
        sig = "%d" % sum(int(os.stat(os.path.join(d, f)).st_mtime_ns // 1000000) + i * 7919
                         for i, f in enumerate(sorted(os.listdir(d))) if f.endswith(".json"))
        from websockets.datastructures import Headers as H
        from websockets.http11 import Response as Rs
        body = sig.encode()
        return Rs(200, "OK", H([("Content-Type", "text/plain"), ("Content-Length", str(len(body))),
                                ("Cache-Control", "no-store"), ("Access-Control-Allow-Origin", "*")]), body)
    if path.endswith("/"):
        path += "index.html"
    full = os.path.normpath(os.path.join(WEB, path.lstrip("/")))
    if not full.startswith(WEB) or not os.path.isfile(full):
        return connection.respond(404, "not found\n")
    with open(full, "rb") as f:
        body = f.read()
    headers = Headers([("Content-Type", MIME.get(os.path.splitext(full)[1], "application/octet-stream")),
                       ("Content-Length", str(len(body))), ("Cache-Control", "no-store"),
                       ("Access-Control-Allow-Origin", "*")])
    return Response(200, "OK", headers, body)


def lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


# --------------------------------------------------------------------------
# Shared packing helpers
# --------------------------------------------------------------------------
class TagMap:
    """SC2 unit tags are uint64 (too big for JS numbers) -> small ints."""

    def __init__(self):
        self.ids = {}
        self.rev = {}

    def __call__(self, tag):
        i = self.ids.get(tag)
        if i is None:
            i = self.ids[tag] = len(self.ids) + 1
            self.rev[i] = tag
        return i


FLAG_FLYING, FLAG_BURROWED, FLAG_BUILDING, FLAG_SNAPSHOT, FLAG_CLOAKED = 1, 2, 4, 8, 16


def b64(byts):
    return base64.b64encode(bytes(byts)).decode("ascii")


# --------------------------------------------------------------------------
# Real SC2 via s2client-proto
# --------------------------------------------------------------------------
def load_proto():
    try:
        from s2clientprotocol import sc2api_pb2  # noqa
    except TypeError:
        sys.exit("protobuf is too new for s2clientprotocol. Run: pip install protobuf==3.20.3")
    from s2clientprotocol import sc2api_pb2, data_pb2, common_pb2
    return sc2api_pb2, data_pb2, common_pb2


class SC2:
    def __init__(self, root, port):
        self.root = root
        self.port = port
        self.proc = None
        self.ws = None
        self.sc = None

    def versions(self):
        out = {}
        for d in glob.glob(os.path.join(self.root, "Versions", "Base*")):
            try:
                out[int(os.path.basename(d)[4:])] = d
            except ValueError:
                pass
        return out

    async def launch(self, build=None, data_version=None):
        await self.close()
        vers = self.versions()
        if not vers:
            sys.exit(f"No Versions\\Base* folders found in {self.root}")
        if build is None:
            build = max(vers)
        exe = os.path.join(vers[build], "SC2_x64.exe")
        args = [exe, "-listen", "127.0.0.1", "-port", str(self.port),
                "-displayMode", "0", "-windowwidth", "1024", "-windowheight", "768",
                "-dataDir", self.root, "-tempDir", self.temp_dir()]
        if data_version:
            args += ["-dataVersion", data_version]
        log(f"launching SC2 build {build}" + (f" (data {data_version[:8]})" if data_version else "") + f" on port {self.port}")
        self.build = build
        self.data_version = data_version
        self.proc = subprocess.Popen(args, cwd=os.path.join(self.root, "Support64"))
        with open(os.path.join(HERE, ".sc2pid"), "w") as f:
            f.write(str(self.proc.pid))
        url = f"ws://127.0.0.1:{self.port}/sc2api"
        for _ in range(120):
            try:
                self.ws = await ws_connect(url, max_size=None, ping_interval=None)
                log("connected to SC2 API")
                return build
            except OSError:
                await asyncio.sleep(0.5)
        sys.exit("Timed out connecting to SC2")

    def temp_dir(self):
        # SC2_TEMP=project: keep SC2's temp files in sc2temp/ (diagnostics); else a fresh system temp folder
        if os.environ.get("SC2_TEMP") == "project":
            d = os.path.join(HERE, "sc2temp", time.strftime("%H%M%S"))
            os.makedirs(d, exist_ok=True)
            return d
        return tempfile.mkdtemp(prefix="sc2viz_")

    async def req(self, **kw):
        sc = self.sc
        r = sc.Request()
        for k, v in kw.items():
            getattr(r, k).CopyFrom(v)
        await self.ws.send(r.SerializeToString())
        resp = sc.Response()
        resp.ParseFromString(await self.ws.recv())
        if resp.error:
            raise RuntimeError(f"SC2 error on {list(kw)}: {list(resp.error)}")
        return resp

    async def close(self):
        if self.ws:
            try:
                await self.ws.close()
            except Exception:
                pass
            self.ws = None
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(10)
            except Exception:
                self.proc.kill()
        self.proc = None


def list_replays(limit=60):
    home = os.path.expanduser("~")
    pats = [os.path.join(home, "Documents", "StarCraft II", "Accounts", "**", "*.SC2Replay"),
            os.path.join(home, "OneDrive*", "Documents", "StarCraft II", "Accounts", "**", "*.SC2Replay"),
            os.path.join(HERE, "replays", "*.SC2Replay")]
    files = set()
    for p in pats:
        files.update(glob.glob(p, recursive=True))
    files = sorted(files, key=lambda f: (os.path.getmtime(f), f), reverse=True)[:limit]
    return [{"path": f, "name": os.path.splitext(os.path.basename(f))[0], "kb": os.path.getsize(f) // 1024} for f in files]


def all_replays():
    home = os.path.expanduser("~")
    pats = [
        os.path.join(home, "Documents", "StarCraft II", "Accounts", "**", "*.SC2Replay"),
        os.path.join(home, "OneDrive*", "Documents", "StarCraft II", "Accounts", "**", "*.SC2Replay"),
        os.path.join(home, "OneDrive*", "*", "StarCraft II", "Accounts", "**", "*.SC2Replay"),
        os.path.join(HERE, "replays", "*.SC2Replay"),
    ]
    files = []
    for p in pats:
        files += glob.glob(p, recursive=True)
    return files


def clean_name(n):
    """'&lt;RBLN&gt;<sp/>ByuN' -> 'ByuN': unescape, drop the clan tag."""
    import html
    import re
    n = html.unescape((n or "").replace("<sp/>", " ")).strip()
    return re.sub(r"^<[^>]*>\s*", "", n).strip()


def find_newest_replay():
    files = all_replays()
    return max(files, key=os.path.getmtime) if files else None


def decode_grid(img, w, h):
    """ImageData -> flat list of w*h ints (handles 1-bit and 8-bit)."""
    data = img.data
    if img.bits_per_pixel == 8:
        return list(data[: w * h])
    out = []
    for byte in data:
        for bit in range(7, -1, -1):
            out.append((byte >> bit) & 1)
    return out[: w * h]


def height_at(heights, w, h, x, y, flip):
    xi = min(w - 1, max(0, int(x)))
    yi = min(h - 1, max(0, int(y)))
    if flip:
        yi = h - 1 - yi
    return -16 + 32 * heights[yi * w + xi] / 255


ABIL = {"smart": 1, "move": 16, "attack": 3674, "stop": 3665, "hold": 3793}


async def send_map_and_types(hub, game, sc, data_pb2, map_name):
    """Broadcast the 'types' and 'map' messages for the current game."""
    gi = (await game.req(game_info=sc.RequestGameInfo())).game_info
    raw = gi.start_raw
    w, h = raw.map_size.x, raw.map_size.y
    heights = decode_grid(raw.terrain_height, w, h)
    pathing = decode_grid(raw.pathing_grid, w, h)
    placement = decode_grid(raw.placement_grid, w, h)

    dat = (await game.req(data=sc.RequestData(unit_type_id=True, ability_id=True))).data
    hub.abil_names = {a.ability_id: (a.friendly_name or a.link_name or "").replace("_", " ")
                      for a in dat.abilities if a.available}
    structure = data_pb2.Attribute.Value("Structure")
    types = {u.unit_id: [u.name, 1 if structure in u.attributes else 0] for u in dat.units if u.name}
    await hub.broadcast({"type": "types", "types": types}, cache=True)

    # Work out grid row orientation by comparing unit z with the height map.
    obs = (await game.req(observation=sc.RequestObservation())).observation.observation
    ground = [u for u in obs.raw_data.units if not u.is_flying]
    err = {}
    for flip in (False, True):
        err[flip] = sum(abs(u.pos.z - height_at(heights, w, h, u.pos.x, u.pos.y, flip))
                        for u in ground) / max(1, len(ground))
    flip = err[True] < err[False]
    log(f"height-map check: err normal={err[False]:.2f} flipped={err[True]:.2f} -> flip={flip}")
    if flip:
        heights = [heights[(h - 1 - y) * w + x] for y in range(h) for x in range(w)]
        pathing = [pathing[(h - 1 - y) * w + x] for y in range(h) for x in range(w)]
        placement = [placement[(h - 1 - y) * w + x] for y in range(h) for x in range(w)]

    pa = raw.playable_area
    await hub.broadcast({
        "type": "map", "name": map_name or gi.map_name, "w": w, "h": h,
        "playable": [pa.p0.x, pa.p0.y, pa.p1.x, pa.p1.y],
        "height": b64(heights), "pathing": b64(pathing), "placement": b64(placement),
        "heightCheck": round(min(err.values()), 3),
    }, cache=True)
    return gi


def pack_units(ob, tags):
    units = []
    for u in ob.raw_data.units:
        flags = ((FLAG_FLYING if u.is_flying else 0) | (FLAG_BURROWED if u.is_burrowed else 0) |
                 (FLAG_BUILDING if u.build_progress < 1 else 0) |
                 (FLAG_SNAPSHOT if u.display_type == 2 else 0) |    # 2 = Snapshot; replays report other values with fog off
                 (FLAG_CLOAKED if u.cloak in (1, 2) else 0))
        hp_max = u.health_max + u.shield_max
        hp = (u.health + u.shield) / hp_max if hp_max else 1
        # [id, type, owner, x, y, z, facing, radius, hp+shield fraction, flags, target id, weapon cooldown]
        # (target / cooldown are only reported for the observed player's units; 0 otherwise)
        target = tags(u.engaged_target_tag) if u.engaged_target_tag else 0
        units.append([tags(u.tag), u.unit_type, u.owner,
                      round(u.pos.x, 2), round(u.pos.y, 2), round(u.pos.z, 2),
                      round(u.facing, 2), round(u.radius, 2), round(hp, 3), flags,
                      target, round(u.weapon_cooldown, 2)])
    return units


def unit_details(ob, tags, hub, everyone=False):
    """Extra info for the units a viewer is inspecting (the info card); everyone=True: all units (recordings)."""
    want = set(tags.ids.values()) if everyone else hub.inspected()
    if not want:
        return None
    out = {}
    for u in ob.raw_data.units:
        i = tags.ids.get(u.tag)
        if i not in want:
            continue
        d = {"hp": [round(u.health), round(u.health_max)], "build": round(u.build_progress, 3)}
        if u.shield_max:
            d["shield"] = [round(u.shield), round(u.shield_max)]
        if u.energy_max:
            d["energy"] = [round(u.energy), round(u.energy_max)]
        if u.orders:
            d["orders"] = [{"name": hub.abil_names.get(o.ability_id, f"ability {o.ability_id}"),
                            "progress": round(o.progress, 3)} for o in u.orders[:5]]
        if u.cargo_space_max:
            d["cargo"] = [u.cargo_space_taken, u.cargo_space_max]
        if u.assigned_harvesters or u.ideal_harvesters:
            d["workers"] = [u.assigned_harvesters, u.ideal_harvesters]
        if u.mineral_contents or u.vespene_contents:
            d["resources"] = u.mineral_contents or u.vespene_contents
        if u.buff_ids:
            d["buffs"] = len(u.buff_ids)
        out[i] = d
    return out


def dead_ids(ob, tags):
    """Units that died since the last observation (only ones the viewer has seen)."""
    return [tags.ids[t] for t in ob.raw_data.event.dead_units if t in tags.ids]


def build_actions(sc, cmds, tags):
    """Viewer commands -> one RequestAction."""
    from s2clientprotocol import raw_pb2, common_pb2
    req = sc.RequestAction()
    for c in cmds:
        unit_tags = [tags.rev[i] for i in c.get("units", []) if i in tags.rev]
        if not unit_tags:
            continue
        ab = ABIL.get(c.get("kind", "smart"), 1)
        cmd = raw_pb2.ActionRawUnitCommand(ability_id=ab, unit_tags=unit_tags, queue_command=bool(c.get("queue")))
        if c.get("targetUnit") in tags.rev:
            cmd.target_unit_tag = tags.rev[c["targetUnit"]]
        elif c.get("target"):
            cmd.target_world_space_pos.CopyFrom(common_pb2.Point2D(x=float(c["target"][0]), y=float(c["target"][1])))
        req.actions.add().action_raw.unit_command.CopyFrom(cmd)
    return req


async def stream_loop(hub, game, sc, args, realtime=False):
    """Step (unless realtime), observe, broadcast; apply viewer commands. Returns the end reason."""
    tags = hub.tags = TagMap()
    hub.commands.clear()
    if getattr(hub, "timeline_raw", None):
        await hub.broadcast(timeline_message(hub.timeline_raw, tags), cache=True)
    ended = sc.Status.Value("ended")
    next_t = time.monotonic()
    action_errors = 0
    while not hub.restart_requested:
        if hub.commands:
            cmds, hub.commands[:] = list(hub.commands), []
            req = build_actions(sc, cmds, tags)
            if req.actions:
                r = await game.req(action=req)
                from s2clientprotocol import error_pb2
                bad = [error_pb2.ActionResult.Name(x) for x in r.action.result if x != 1]
                if bad and action_errors < 20:
                    action_errors += 1
                    log(f"action results: {bad}")
        if hub.seek_request is not None and not realtime and not args.record:
            target, hub.seek_request = hub.seek_request, None
            cur = (await game.req(observation=sc.RequestObservation())).observation.observation.game_loop
            if target < cur:
                return "seek:%d" % target          # caller restarts the replay, then fast-forwards
            await hub.broadcast({"type": "seeking", "loop": target})
            while cur < target:
                n = min(2240, target - cur)
                r = await game.req(step=sc.RequestStep(count=n))
                cur += n
                if r.status == ended:
                    return "ended"
            next_t = time.monotonic()
        if hub.paused and not realtime and not args.record:
            await asyncio.sleep(0.05)
            next_t = time.monotonic()
            continue
        if not realtime:
            steps = args.record_step if args.record else max(1, round(LOOPS_PER_SEC * hub.speed / args.fps))
            resp = await game.req(step=sc.RequestStep(count=steps))
            if resp.status == ended:
                return "ended"
        o = await game.req(observation=sc.RequestObservation())
        if o.status == ended or o.observation.player_result:
            results = {r.player_id: sc.Result.Name(r.result) for r in o.observation.player_result}
            await hub.broadcast({"type": "result", "results": results})
            log(f"game over: {results}")
            return "ended"
        ob = o.observation.observation
        pc = ob.player_common
        await hub.broadcast({"type": "frame", "loop": ob.game_loop, "dt": 1 / args.fps,
                             "units": pack_units(ob, tags), "dead": dead_ids(ob, tags),
                             "cam": [round(ob.raw_data.player.camera.x, 1), round(ob.raw_data.player.camera.y, 1)],
                             "detail": unit_details(ob, tags, hub, everyone=args.record and ob.game_loop // args.record_step % 20 == 0),
                             "eco": [pc.minerals, pc.vespene, pc.food_used, pc.food_cap]})
        if args.record:
            if ob.game_loop % 2240 < args.record_step:
                log(f"recording… {ob.game_loop / LOOPS_PER_SEC / 60:.1f} min")
            continue
        next_t += 1 / args.fps
        await asyncio.sleep(max(0, next_t - time.monotonic()))
    return "restart"


async def run_sc2(hub, args):
    sc, data_pb2, common_pb2 = load_proto()
    replay = args.replay or find_newest_replay()
    if not replay:
        sys.exit("No replay found. Pass one: python bridge.py path\\to\\game.SC2Replay (or try --demo / --live)")
    await hub.broadcast({"type": "replays", "replays": list_replays()}, cache=True)
    game = SC2(args.sc2, args.sc2_port)
    game.sc = sc
    build = await game.launch()
    failed = set()
    try:
        while True:
            hub.load_request = None
            try:
                replay = await play_replay(hub, game, sc, data_pb2, common_pb2, args, os.path.abspath(replay), build)
            except RuntimeError as e:
                if "start_replay failed" not in str(e):
                    raise
                # this replay won't start: say so and move on to the next newest one
                log(f"can't play {os.path.basename(replay)}: {e}")
                await hub.broadcast({"type": "error", "message": f"Can't play {os.path.basename(replay)}: {e}"})
                failed.add(os.path.abspath(replay))
                left = [r["path"] for r in list_replays() if os.path.abspath(r["path"]) not in failed]
                if not left:
                    raise
                replay = left[0]
                await game.close()
                build = await game.launch()
                continue
            build = game.build
    finally:
        await game.close()


async def play_replay(hub, game, sc, data_pb2, common_pb2, args, replay, build):
    """Play one replay until the viewer asks for another; returns the next replay path."""
    log(f"replay: {replay}")
    if True:
        info = (await game.req(replay_info=sc.RequestReplayInfo(replay_path=replay))).replay_info
        log(f"map: {info.map_name}  replay build {info.base_build}  length {info.game_duration_seconds:.0f}s")
        # match the replay's build *and* data version: a game update can change the data under the same build,
        # and then replays only start (otherwise "MissingReplay") with SC2 launched on the data they were made with
        if info.base_build != build or (info.data_version and info.data_version != getattr(game, "data_version", None)):
            vers = game.versions()
            if info.base_build not in vers:
                msg = (f"{os.path.basename(replay)} is from game build {info.base_build}, which isn't installed "
                       f"(have {sorted(vers)}). Pick a newer replay.")
                log(msg)
                await hub.broadcast({"type": "error", "message": msg})
                hub.load_request = None
                while not hub.load_request:
                    await asyncio.sleep(0.2)
                return hub.load_request
            build = await game.launch(info.base_build, info.data_version)

        players = []
        for p in info.player_info:
            pi = p.player_info
            players.append({"id": pi.player_id, "name": clean_name(pi.player_name) or f"Player {pi.player_id}",
                            "race": common_pb2.Race.Name(pi.race_actual or pi.race_requested),
                            "result": sc.Result.Name(p.player_result.result) if p.player_result.result else None})
        await hub.broadcast({"type": "meta", "map": info.map_name, "players": players,
                             "duration": info.game_duration_loops, "source": "replay",
                             "replay": os.path.basename(replay)}, cache=True)
        await hub.broadcast({"type": "markers", "markers": await replay_markers(replay)}, cache=True)
        hub.timeline_raw = await replay_timeline(replay)

        seek_to = None
        while True:  # one iteration per playthrough (restart / loop at end / seek backwards)
            hub.restart_requested = False
            opts = sc.InterfaceOptions(raw=True, score=True, show_cloaked=True,
                                       show_burrowed_shadows=True, raw_crop_to_playable_area=False)
            req = sc.RequestStartReplay(replay_path=replay, observed_player_id=1, options=opts,
                                        disable_fog=True, realtime=False)
            resp = await game.req(start_replay=req)
            sr = resp.start_replay
            if sr.error and resp.status == sc.Status.Value("in_replay"):
                # SC2 sometimes reports an error (e.g. MissingReplay) yet starts the replay anyway
                log(f"start_replay reported {sc.ResponseStartReplay.Error.Name(sr.error)} but the replay is running; carrying on")
                sr = None
            if sr and sr.error:
                # someone else's replay: SC2 may not resolve its map by itself; hand it the map from the Battle.net cache
                log(f"start_replay: {sc.ResponseStartReplay.Error.Name(sr.error)}; retrying with the map from the Battle.net cache")
                cached = await asyncio.to_thread(find_cached_map, info.map_name)
                if cached:
                    with open(cached, "rb") as f:
                        req.map_data = f.read()
                    resp = await game.req(start_replay=req)
                    sr = resp.start_replay
                    if sr.error and resp.status == sc.Status.Value("in_replay"):
                        sr = None
            if sr and sr.error:
                why = sc.ResponseStartReplay.Error.Name(sr.error)
                hint = (" — SC2 doesn't have this game's map. Play or watch anything on it once in StarCraft II "
                        "so Battle.net downloads it." if why in ("InvalidMapData", "MissingMap") else "")
                raise RuntimeError(f"start_replay failed: {why} {sr.error_details} (status {sc.Status.Name(resp.status)}){hint}")
            await send_map_and_types(hub, game, sc, data_pb2, info.map_name)
            await hub.broadcast({"type": "reset"})
            if seek_to:
                hub.seek_request, seek_to = seek_to, None
            reason = await stream_loop(hub, game, sc, args)
            if hub.load_request:
                await hub.broadcast({"type": "reset"})
                return hub.load_request
            if reason.startswith("seek:"):
                seek_to = int(reason[5:])
                continue
            if args.record and reason == "ended":
                return None
            log("replay finished" if reason == "ended" else "restarting")
            await hub.broadcast({"type": "reset"})
            await asyncio.sleep(1)


async def replay_markers(path):
    """Fights and expansions read straight from the replay file (see replay_events.py)."""
    try:
        try:
            import replay_events
        except ImportError:
            # a package added to requirements.txt since run.bat last installed them
            log("installing missing requirements (requirements.txt)...")
            r = await asyncio.to_thread(subprocess.run, [sys.executable, "-m", "pip", "install", "-q", "-r",
                                                         os.path.join(HERE, "requirements.txt")], capture_output=True, text=True)
            if r.returncode:
                log("pip install failed: " + (r.stderr or r.stdout).strip()[-400:])
            import importlib
            importlib.invalidate_caches()
            import replay_events
        m = await asyncio.to_thread(replay_events.markers, path)
        log(f"timeline markers: {sum(x['kind'] == 'fight' for x in m)} fights, {sum(x['kind'] == 'expand' for x in m)} expansions")
        return m
    except Exception as e:  # missing s2protocol, unknown build, odd replay: just no markers
        log(f"timeline markers unavailable: {e}")
        return []


async def replay_timeline(path):
    """Every player's camera, production, upgrades and stats, read from the replay file (replay_events.timeline)."""
    try:
        import replay_events
        data = None
        dp = os.path.join(WEB, "data", "sc2data.json")
        if os.path.exists(dp):
            with open(dp) as f:
                data = json.load(f)
        tl = await asyncio.to_thread(replay_events.timeline, path, data)
        log(f"timeline: cameras for {', '.join(tl['cams'])}; {len(tl['prod'])} production items, {len(tl['ups'])} upgrades")
        return tl
    except Exception as e:
        log(f"timeline unavailable: {e}")
        return None


def timeline_message(tl, tags):
    """The timeline with replay unit tags swapped for the viewer's unit ids."""
    prod = [[r[0], tags(r[1]) if r[1] else 0, r[2], r[3], r[4], r[5]] for r in tl["prod"]]
    return {"type": "timeline", **{k: v for k, v in tl.items() if k != "prod"}, "prod": prod}


def find_cached_map(name):
    """Find a Battle.net-cached map (.s2ma) whose header mentions `name`."""
    root = os.path.join(os.environ.get("ProgramData", r"C:\ProgramData"), "Blizzard Entertainment", "Battle.net", "Cache")
    cands = [p for p in glob.glob(os.path.join(root, "**", "*.s2ma"), recursive=True) if os.path.getsize(p) > 300_000]
    log(f"searching {len(cands)} cached maps for {name!r}")
    want = name.encode("utf-8")
    try:
        import mpyq
    except ImportError:
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", "mpyq"])
        import mpyq
    for p in sorted(cands, key=os.path.getmtime, reverse=True):
        try:
            arc = mpyq.MPQArchive(p)
            hdr = arc.read_file("DocumentHeader") or b""
            if want in hdr:
                return p
        except Exception:
            with open(p, "rb") as f:
                if want in f.read():
                    return p
    return None


def resolve_map(name, root):
    """Find a map for a live game. Returns (path relative to <SC2>/Maps, absolute path) or (None, None).
    Accepts a map name ("Acropolis LE", "Simple64"), a file name, or a full path. Searches <SC2>/Maps
    recursively (Blizzard's map packs unzip into nested folders), then falls back to the Battle.net cache."""
    import shutil
    maps_dir = os.path.join(root, "Maps")
    os.makedirs(maps_dir, exist_ok=True)
    if os.path.isfile(name):
        rel = os.path.relpath(name, maps_dir)
        if rel.startswith(".."):
            shutil.copyfile(name, os.path.join(maps_dir, os.path.basename(name)))
            rel = os.path.basename(name)
        return rel, os.path.join(maps_dir, rel)
    key = lambda s: os.path.splitext(os.path.basename(s))[0].lower().replace(" ", "")
    want = key(name)
    found = glob.glob(os.path.join(maps_dir, "**", "*.SC2Map"), recursive=True)
    for cand in (want, want + "le", want.removesuffix("le")):
        hits = [f for f in found if key(f) == cand]
        if hits:
            return os.path.relpath(hits[0], maps_dir), hits[0]
    log(f"map {name!r} not in Maps\\ (have: {', '.join(sorted(key(f) for f in found)[:20]) or 'none'})")
    cached = find_cached_map(name.replace(" LE", ""))
    if cached:
        fname = name.replace(" ", "") + ".SC2Map"
        shutil.copyfile(cached, os.path.join(maps_dir, fname))
        return fname, os.path.join(maps_dir, fname)
    return None, None


async def run_live(hub, args):
    sc, data_pb2, common_pb2 = load_proto()
    race = common_pb2.Race.Value(args.race.capitalize())
    ai_race = common_pb2.Race.Value(args.ai_race.capitalize())
    diff = sc.Difficulty.Value(args.difficulty)
    game = SC2(args.sc2, args.sc2_port)
    game.sc = sc
    map_rel, map_abs = resolve_map(args.map, args.sc2)
    if not map_rel:
        msg = (f"Couldn't find map {args.map!r}. Unzip Blizzard's map packs into StarCraft II\\Maps "
               f"or pass --map with a map name or path.")
        await hub.broadcast({"type": "error", "message": msg})
        sys.exit(msg)
    log(f"map file: Maps\\{map_rel}")
    # SC2 5.0.17 (build 98745) refuses every create_game with MissingMap, even for maps it lists and
    # with the map bytes sent (replays are fine). Older builds may still host games, so try each
    # installed build that has an executable, newest first, with its data version from a replay.
    dvs = await asyncio.to_thread(data_versions)
    vers = game.versions()
    builds = [b for b in sorted(vers, reverse=True) if os.path.exists(os.path.join(vers[b], "SC2_x64.exe"))]
    working = None
    try:
        while True:
            req = sc.RequestCreateGame(realtime=args.realtime, disable_fog=args.nofog)
            req.player_setup.add(type=sc.PlayerType.Value("Participant"), race=race, player_name=args.name)
            req.player_setup.add(type=sc.PlayerType.Value("Computer"), race=ai_race, difficulty=diff)
            req.local_map.map_path = map_rel
            with open(map_abs, "rb") as f:   # also send the bytes, as pysc2 does: works whatever SC2 thinks of the path
                req.local_map.map_data = f.read()
            errors = []
            for b in ([working] if working else builds):
                await game.launch(b, None if b == max(vers) else dvs.get(b))
                r = (await game.req(create_game=req)).create_game
                if not r.error:
                    working = b
                    break
                errors.append(f"build {b}: {sc.ResponseCreateGame.Error.Name(r.error)}")
                log(f"create_game on build {b} failed: {sc.ResponseCreateGame.Error.Name(r.error)} {r.error_details}")
            else:
                old = REPLAY_FOR_BUILD.get(93333) or REPLAY_FOR_BUILD.get(94137)
                msg = ("Live games don't work on this SC2 install yet: " + "; ".join(errors) +
                       ". SC2 5.0.17 can't create games through its API. Opening an older replay in StarCraft II "
                       "(one from patch 5.0.14" + (f", e.g. {old}" if old else "") + ") downloads an older build, "
                       "which live mode will then use.")
                await hub.broadcast({"type": "error", "message": msg})
                sys.exit(msg)
            opts = sc.InterfaceOptions(raw=True, score=True, show_cloaked=True,
                                       show_burrowed_shadows=True, raw_crop_to_playable_area=False)
            j = (await game.req(join_game=sc.RequestJoinGame(race=race, options=opts, player_name=args.name))).join_game
            me = j.player_id
            gi = await send_map_and_types(hub, game, sc, data_pb2, None)
            players = []
            for p in gi.player_info:
                is_me = p.player_id == me
                players.append({"id": p.player_id,
                                "name": args.name if is_me else f"A.I. ({args.difficulty})",
                                "race": common_pb2.Race.Name(p.race_actual or p.race_requested)})
            await hub.broadcast({"type": "meta", "map": gi.map_name, "players": players, "duration": 0,
                                 "source": "live", "you": me, "realtime": args.realtime}, cache=True)
            log(f"live game on {gi.map_name}: you are player {me} ({args.race}) vs {args.ai_race} {args.difficulty}"
                f"{' (realtime: you can also play in the SC2 window)' if args.realtime else ''}")
            hub.restart_requested = False
            reason = await stream_loop(hub, game, sc, args, realtime=args.realtime)
            log(f"live game {reason}; starting a new one shortly")
            await hub.broadcast({"type": "reset"})
            await asyncio.sleep(8 if reason == "ended" else 1)
    finally:
        await game.close()


async def run_diag_maps(hub, args):
    """One-off: what maps can SC2 see, and which ways of asking for one does create_game accept?"""
    sc, data_pb2, common_pb2 = load_proto()
    game = SC2(args.sc2, args.sc2_port)
    game.sc = sc
    maps_dir = os.path.join(args.sc2, "Maps")
    rel, ab = resolve_map(args.map, args.sc2)
    log(f"diag: map {args.map!r} -> rel={rel!r} abs={ab!r}")
    import shutil
    flat = os.path.join(maps_dir, os.path.basename(ab))
    if not os.path.exists(flat):
        shutil.copyfile(ab, flat)
    with open(ab, "rb") as f:
        data = f.read()
    variants = [
        ("rel backslash", rel, None), ("rel forward slash", rel.replace("\\", "/"), None), ("absolute", ab, None),
        ("flat copy in Maps", os.path.basename(ab), None), ("rel + data", rel.replace("\\", "/"), data),
        ("basename + data", os.path.basename(ab), data), ("battlenet name", None, None),
    ]
    os.environ["SC2_TEMP"] = "project"
    variants = variants[:1] + variants[4:5] + variants[-1:]       # one path, one with data, then Battle.net names
    try:
        await game.launch()
        if getattr(args, "diag_dataversion", False):
            # same build as the newest replay: use its data version, as replays do
            rp = find_newest_replay()
            info = (await game.req(replay_info=sc.RequestReplayInfo(replay_path=rp))).replay_info
            log(f"diag: relaunching with dataVersion {info.data_version} (from {os.path.basename(rp)}, build {info.base_build})")
            await game.launch(info.base_build, info.data_version)
        try:
            am = (await game.req(available_maps=sc.RequestAvailableMaps())).available_maps
            log(f"diag: SC2 sees {len(am.local_map_paths)} local maps: {list(am.local_map_paths)[:12]}")
            log(f"diag: and {len(am.battlenet_map_names)} Battle.net maps: {list(am.battlenet_map_names)}")
            bn = [n for n in am.battlenet_map_names if n in ("Acropolis LE",)] + list(am.battlenet_map_names)[-2:]
            variants[-1:] = [("battlenet " + n, "BN:" + n, None) for n in bn]
        except Exception as e:
            log(f"diag: available_maps failed: {e}")
        for name, path, dat in variants:
            req = sc.RequestCreateGame(realtime=False)
            req.player_setup.add(type=sc.PlayerType.Value("Participant"), race=common_pb2.Race.Value("Terran"))
            req.player_setup.add(type=sc.PlayerType.Value("Computer"), race=common_pb2.Race.Value("Zerg"),
                                 difficulty=sc.Difficulty.Value("VeryEasy"))
            if path is None or path.startswith("BN:"):
                req.battlenet_map_name = path[3:] if path else os.path.splitext(os.path.basename(ab))[0]
            else:
                req.local_map.map_path = path
                if dat:
                    req.local_map.map_data = dat
            try:
                r = await game.req(create_game=req)
                err = r.create_game.error
                log(f"diag: {name:20s} -> " + ("OK" if not err else f"{sc.ResponseCreateGame.Error.Name(err)} {r.create_game.error_details}")
                    + f"  (status {sc.Status.Name(r.status)})")
                if not err:
                    break
                if r.status == sc.Status.Value("init_game"):
                    # the game exists despite the error? try joining it
                    opts = sc.InterfaceOptions(raw=True)
                    try:
                        j = await asyncio.wait_for(game.req(join_game=sc.RequestJoinGame(race=common_pb2.Race.Value("Terran"), options=opts)), 90)
                        jerr = j.join_game.error
                        log(f"diag:   join anyway -> " + ("OK, player %d (status %s)" % (j.join_game.player_id, sc.Status.Name(j.status)) if not jerr
                                                       else f"{sc.ResponseJoinGame.Error.Name(jerr)} {j.join_game.error_details}"))
                        if not jerr:
                            gi = (await game.req(game_info=sc.RequestGameInfo())).game_info
                            log(f"diag:   in game on {gi.map_name} ({gi.start_raw.map_size.x}x{gi.start_raw.map_size.y})")
                            break
                    except Exception as e:
                        log(f"diag:   join anyway -> exception {e}")
                    await game.launch()
            except Exception as e:
                log(f"diag: {name:20s} -> exception {e}")
                await game.launch()
    finally:
        await game.close()
    log("diag: done. Waiting for a code or control.json change.")
    while True:
        await asyncio.sleep(3600)


REPLAY_FOR_BUILD = {}   # base build -> one replay recorded on it


def data_versions():
    """base build -> data version, read from the headers of replays on this PC."""
    import replay_events
    out = {}
    for p in sorted(all_replays(), key=os.path.getmtime, reverse=True):
        try:
            b, dv = replay_events.build_info(p)
            if dv and b not in out:
                out[b] = dv
                REPLAY_FOR_BUILD[b] = p
        except Exception:
            pass
    return out


async def try_live_build(game, sc, common_pb2, build, dv, map_rel, map_abs):
    """Launch one SC2 build and try to start a game vs the AI. Returns None if it worked, else the error."""
    await game.launch(build, dv)
    req = sc.RequestCreateGame(realtime=False)
    req.player_setup.add(type=sc.PlayerType.Value("Participant"), race=common_pb2.Race.Value("Terran"))
    req.player_setup.add(type=sc.PlayerType.Value("Computer"), race=common_pb2.Race.Value("Zerg"),
                         difficulty=sc.Difficulty.Value("VeryEasy"))
    req.local_map.map_path = map_rel
    with open(map_abs, "rb") as f:
        req.local_map.map_data = f.read()
    r = await game.req(create_game=req)
    if r.create_game.error:
        return f"create_game {sc.ResponseCreateGame.Error.Name(r.create_game.error)}"
    j = await game.req(join_game=sc.RequestJoinGame(race=common_pb2.Race.Value("Terran"), options=sc.InterfaceOptions(raw=True)))
    if j.join_game.error:
        return f"join_game {sc.ResponseJoinGame.Error.Name(j.join_game.error)}"
    await game.req(step=sc.RequestStep(count=22))
    o = await game.req(observation=sc.RequestObservation())
    log(f"diag:   build {build}: in game, loop {o.observation.observation.game_loop}, {len(o.observation.observation.raw_data.units)} units")
    return None


async def diag_two_clients(sc, common_pb2, args, map_rel, map_abs):
    """Two API players, no built-in AI: does create_game work then?"""
    host, guest = SC2(args.sc2, args.sc2_port), SC2(args.sc2, args.sc2_port + 1)
    host.sc = guest.sc = sc
    try:
        await host.launch(); await guest.launch()
        req = sc.RequestCreateGame(realtime=False)
        req.player_setup.add(type=sc.PlayerType.Value("Participant"))
        req.player_setup.add(type=sc.PlayerType.Value("Participant"))
        req.local_map.map_path = map_rel
        with open(map_abs, "rb") as f:
            req.local_map.map_data = f.read()
        r = await host.req(create_game=req)
        if r.create_game.error:
            return f"create_game {sc.ResponseCreateGame.Error.Name(r.create_game.error)}"
        ports = dict(shared_port=args.sc2_port + 10)
        def jreq():
            j = sc.RequestJoinGame(race=common_pb2.Race.Value("Terran"), options=sc.InterfaceOptions(raw=True))
            j.shared_port = args.sc2_port + 10
            j.server_ports.game_port, j.server_ports.base_port = args.sc2_port + 11, args.sc2_port + 12
            c = j.client_ports.add(); c.game_port, c.base_port = args.sc2_port + 13, args.sc2_port + 14
            return j
        jh, jg = await asyncio.gather(host.req(join_game=jreq()), guest.req(join_game=jreq()))
        if jh.join_game.error or jg.join_game.error:
            return f"join {jh.join_game.error} / {jg.join_game.error}"
        await asyncio.gather(host.req(step=sc.RequestStep(count=22)), guest.req(step=sc.RequestStep(count=22)))
        o = await host.req(observation=sc.RequestObservation())
        return f"WORKS: loop {o.observation.observation.game_loop}, {len(o.observation.observation.raw_data.units)} units"
    except Exception as e:
        return f"exception {e}"
    finally:
        await host.close(); await guest.close()


async def run_diag_builds(hub, args):
    """Which installed SC2 builds can host a live game vs the AI?"""
    sc, data_pb2, common_pb2 = load_proto()
    game = SC2(args.sc2, args.sc2_port)
    game.sc = sc
    map_rel, map_abs = resolve_map(args.map, args.sc2)
    dvs = await asyncio.to_thread(data_versions)
    log(f"diag: data versions from replays: {dvs}")
    log("diag: two API players (no built-in AI): " + await asyncio.wait_for(diag_two_clients(sc, common_pb2, args, map_rel, map_abs), 180))
    builds = [b for b in sorted(game.versions(), reverse=True) if os.path.exists(os.path.join(game.versions()[b], "SC2_x64.exe"))]
    log(f"diag: installed builds (with an executable): {builds}")
    for b in builds:
        dv = dvs.get(b)
        try:
            err = await asyncio.wait_for(try_live_build(game, sc, common_pb2, b, dv, map_rel, map_abs), 120)
        except Exception as e:
            err = f"exception {e}"
        log(f"diag: build {b} (dataVersion {dv or 'none'}): " + ("WORKS" if err is None else err))
    await game.close()
    log("diag: done. Waiting for a code or control.json change.")
    while True:
        await asyncio.sleep(3600)


INBOX = os.path.join(HERE, "replays", "inbox")


def inbox_status(entries):
    """What the inbox couldn't record yet: replays/inbox/STATUS.txt (for you) and web/recordings/inbox.json (for the page)."""
    with open(os.path.join(WEB, "recordings", "inbox.json"), "w") as f:
        json.dump({"updated": time.strftime("%Y-%m-%d %H:%M"), "waiting": entries}, f, indent=1)
    lines = [f"Updated {time.strftime('%Y-%m-%d %H:%M')}. Drop .SC2Replay files in this folder; the bridge (--inbox) records them.", ""]
    if not entries:
        lines.append("Nothing waiting.")
    for e in entries:
        lines.append(f"- {e['file']}: {e['why']}")
    with open(os.path.join(INBOX, "STATUS.txt"), "w") as f:
        f.write("\n".join(lines) + "\n")


async def run_record(hub, args):
    """Play replays through SC2 as fast as it goes and save each as a recording in web/recordings/.
    With --inbox: record everything dropped in replays/inbox/, move each to replays/inbox/done/ when saved, list
    what can't be recorded yet (and why) in replays/inbox/STATUS.txt, and keep watching the folder."""
    import recording
    import shutil
    sc, data_pb2, common_pb2 = load_proto()
    paths = []
    if args.inbox:
        os.makedirs(os.path.join(INBOX, "done"), exist_ok=True)
        # anything with a copy in done/ was recorded already
        paths = [p for p in sorted(glob.glob(os.path.join(INBOX, "*.SC2Replay")))
                 if not os.path.exists(os.path.join(INBOX, "done", os.path.basename(p)))]
    for p in ([] if args.inbox else (args.record_replays or [args.replay or find_newest_replay()])):
        p = os.path.join(HERE, p) if not os.path.isabs(p) else p
        paths += sorted(glob.glob(os.path.join(p, "*.SC2Replay"))) if os.path.isdir(p) else [p]
    waiting = []
    recorded = []
    out_dir = os.path.join(WEB, "recordings")
    os.makedirs(out_dir, exist_ok=True)
    game = SC2(args.sc2, args.sc2_port)
    game.sc = sc
    build = await game.launch()
    index_path = os.path.join(out_dir, "index.json")
    try:
        index = json.load(open(index_path)) if os.path.exists(index_path) else []
    except Exception:
        index = []
    try:
        import replay_events
        installed = game.versions()
        for path in paths:
            path = os.path.abspath(path)
            name = os.path.splitext(os.path.basename(path))[0]
            fname = "".join(c if c.isalnum() or c in "-_" else "_" for c in name) + ".sc2rec"
            try:
                rb, _ = replay_events.build_info(path)
            except Exception as e:
                log(f"skipping {name}: can't read it ({e})")
                waiting.append({"file": os.path.basename(path), "why": f"can't read it ({e})"})
                continue
            # downloaded replays are often named by a hash: name the recording after the players instead
            if re.fullmatch(r"[0-9a-f]{16,}", name):
                try:
                    pl = replay_events.timeline_players(path)
                    better = " vs ".join(p["name"] for p in pl.values())
                    if better:
                        name = better
                        fname = "".join(c if c.isalnum() or c in "-_" else "_" for c in name) + ".sc2rec"
                except Exception:
                    pass
            if rb not in installed or not os.path.exists(os.path.join(installed[rb], "SC2_x64.exe")):
                log(f"skipping {name}: it's from game build {rb}, which isn't installed (open it in StarCraft II once to download that build)")
                waiting.append({"file": os.path.basename(path), "name": name, "build": rb,
                                "why": f"game build {rb} isn't installed: open this replay in StarCraft II once (it downloads that build), then close SC2"})
                continue
            hub.recorder = recording.Recorder(args.record_step)
            t0 = time.monotonic()
            log(f"recording {name} (every {args.record_step} game loops)…")
            try:
                await play_replay(hub, game, sc, data_pb2, common_pb2, args, path, build)
            except Exception as e:
                log(f"recording {name} failed: {e!r}")
                waiting.append({"file": os.path.basename(path), "name": name, "why": f"recording failed: {e}"[:300]})
                hub.recorder = None
                await game.close()
                build = await game.launch()
                continue
            build = game.build
            meta = hub.recorder.messages.get("meta", {})
            if not hub.recorder.frames:
                log(f"recording {name} produced no frames (see above); skipped")
                waiting.append({"file": os.path.basename(path), "name": name, "why": "no frames recorded (see the bridge log)"})
                hub.recorder = None
                continue
            raw = hub.recorder.save(os.path.join(out_dir, fname), {"replay": os.path.basename(path)})
            size = os.path.getsize(os.path.join(out_dir, fname))
            log(f"saved recordings/{fname}: {len(hub.recorder.frames)} frames, {raw / 1e6:.1f} MB raw, "
                f"{size / 1e6:.1f} MB on disk, took {time.monotonic() - t0:.0f}s")
            ps = meta.get("players") or []
            title = " vs ".join(p.get("name", "?") for p in ps)
            index = [{
                "file": fname, "name": name, "title": title, "map": meta.get("map"), "duration": meta.get("duration"),
                "players": meta.get("players"), "size": size}] + [e for e in index if e["file"] != fname]   # newest first
            with open(index_path, "w") as f:
                json.dump(index, f, indent=1)
            hub.recorder = None
            if args.inbox:
                recorded.append(path)
    finally:
        await game.close()
    # moved once SC2 has closed (Windows won't move a file SC2 still has open); a copy already in done/ counts as recorded
    for path in recorded:
        dest = os.path.join(INBOX, "done", os.path.basename(path))
        for _ in range(10):
            try:
                if os.path.exists(dest):
                    os.remove(path)
                else:
                    shutil.move(path, dest)
                break
            except OSError:
                await asyncio.sleep(1)
        else:
            log(f"inbox: couldn't move {os.path.basename(path)} to done/ (in use?); it's recorded and will be skipped")
    if args.inbox:
        inbox_status(waiting)
        log(f"inbox: {len(paths) - len(waiting)} recorded, {len(waiting)} waiting (see replays/inbox/STATUS.txt). Watching for new replays…")
        seen = {os.path.basename(p) for p in paths}
        while True:
            await asyncio.sleep(20)
            now = {os.path.basename(p) for p in glob.glob(os.path.join(INBOX, "*.SC2Replay"))
                   if not os.path.exists(os.path.join(INBOX, "done", os.path.basename(p)))}
            if now - seen:
                log("inbox: new replays; recording them")
                return await run_record(hub, args)
            seen = now
    log("recording done. Waiting for a code or control.json change.")
    while True:
        await asyncio.sleep(3600)


async def run_dump_data(hub, args):
    """Write web/data/sc2data.json: build times, costs and supply of units, research times of upgrades,
    from SC2's own game data (used to rebuild production from replays). Then idle."""
    sc, data_pb2, common_pb2 = load_proto()
    game = SC2(args.sc2, args.sc2_port)
    game.sc = sc
    rp = find_newest_replay()
    await game.launch()
    # game data needs a game or replay running: start the newest replay and ask
    info = (await game.req(replay_info=sc.RequestReplayInfo(replay_path=rp))).replay_info
    await game.launch(info.base_build, info.data_version)
    resp = await game.req(start_replay=sc.RequestStartReplay(replay_path=rp, observed_player_id=1,
                          options=sc.InterfaceOptions(raw=True), disable_fog=True, realtime=False))
    if resp.start_replay.error and resp.status != sc.Status.Value("in_replay"):
        sys.exit(f"dump-data: couldn't start a replay: {resp.start_replay.error}")
    dat = (await game.req(data=sc.RequestData(unit_type_id=True, upgrade_id=True, ability_id=True))).data
    races = {1: "Terran", 2: "Zerg", 3: "Protoss"}
    out = {"build": info.base_build, "units": {}, "upgrades": {}, "abilities": {}}
    for u in dat.units:
        if u.name and u.available:
            out["units"][u.name] = {"id": u.unit_id, "build": round(u.build_time, 1), "m": u.mineral_cost, "g": u.vespene_cost,
                                    "food": u.food_required, "race": races.get(u.race, ""), "structure": 1 in list(u.attributes) if False else None}
    for g in dat.upgrades:
        if g.name:
            out["upgrades"][g.name] = {"id": g.upgrade_id, "research": round(g.research_time, 1), "m": g.mineral_cost, "g": g.vespene_cost,
                                       "ability": g.ability_id}
    for a in dat.abilities:
        if a.available and a.link_name:
            out["abilities"][a.ability_id] = {"link": a.link_name, "index": a.link_index, "button": a.button_name, "name": a.friendly_name}
    os.makedirs(os.path.join(WEB, "data"), exist_ok=True)
    with open(os.path.join(WEB, "data", "sc2data.json"), "w") as f:
        json.dump(out, f, indent=0, sort_keys=True)
    log(f"wrote web/data/sc2data.json: {len(out['units'])} units, {len(out['upgrades'])} upgrades, {len(out['abilities'])} abilities")
    await game.close()
    while True:
        await asyncio.sleep(3600)


# --------------------------------------------------------------------------
# Demo mode: synthetic map + units, no SC2 required
# --------------------------------------------------------------------------
async def run_demo(hub, args):
    w, h = 128, 128
    rng = random.Random(4)
    heights, pathing = [], []
    for y in range(h):
        for x in range(w):
            # two raised main bases in opposite corners, a mid plateau, unpathable border
            d1 = math.hypot(x - 28, y - 28)
            d2 = math.hypot(x - 100, y - 100)
            dm = math.hypot(x - 64, y - 64)
            lvl = 0
            if d1 < 22 or d2 < 22:
                lvl = 2
            elif dm < 14:
                lvl = 1
            border = x < 6 or y < 6 or x >= w - 6 or y >= h - 6
            hm = 10 + lvl * 2 + (-3 if border else 0)
            heights.append(int((hm + 16) / 32 * 255))
            pathing.append(0 if border else 1)
    types = {18: ["CommandCenter", 1], 45: ["SCV", 0], 48: ["Marine", 0], 35: ["VikingFighter", 0],
             59: ["Nexus", 1], 84: ["Probe", 0], 73: ["Zealot", 0], 80: ["VoidRay", 0],
             341: ["MineralField", 1], 342: ["VespeneGeyser", 1]}
    fake_replay = getattr(args, "demo_replay", False)
    if fake_replay:  # pretend to be a replay so the timeline / replay picker can be exercised without SC2
        fake_list = [{"path": f"C:\\demo\\Demo Plateau ({n}).SC2Replay", "name": f"Demo Plateau ({n})", "kb": 40 + n} for n in range(30, 0, -1)]
        await hub.broadcast({"type": "replays", "replays": fake_list}, cache=True)
        fake_marks = [{"loop": int(LOOPS_PER_SEC * (14 + 40 * k)), "kind": "fight", "player": 0, "value": 900 + 400 * (k % 4),
                       "label": f"Fight · P1 -{0.4 + 0.2 * (k % 3):.1f}k vs P2 -{0.5 + 0.3 * (k % 2):.1f}k · 12s"} for k in range(15)]
        fake_marks += [{"loop": int(LOOPS_PER_SEC * s), "kind": "expand", "player": 1 + i % 2, "value": 0,
                        "label": f"P{1 + i % 2} expands"} for i, s in enumerate((75, 110, 260, 300, 470))]
        await hub.broadcast({"type": "markers", "markers": sorted(fake_marks, key=lambda m: m["loop"])}, cache=True)
    await hub.broadcast({"type": "meta", "map": "Demo Plateau", "source": "replay" if fake_replay else "demo",
                         "duration": int(LOOPS_PER_SEC * 600) if fake_replay else 0, "you": None if fake_replay else 1,
                         "replay": "Demo Plateau (30).SC2Replay" if fake_replay else None,
                         "players": [{"id": 1, "name": "Red (demo)", "race": "Terran"},
                                     {"id": 2, "name": "Blue (demo)", "race": "Protoss"}]}, cache=True)
    await hub.broadcast({"type": "types", "types": types}, cache=True)
    await hub.broadcast({"type": "map", "name": "Demo Plateau", "w": w, "h": h,
                         "playable": [6, 6, w - 6, h - 6], "height": b64(heights),
                         "pathing": b64(pathing), "placement": b64(pathing)}, cache=True)

    def z(x, y):
        return height_at(heights, w, h, x, y, False)

    static = [[1, 18, 1, 28, 28, 0, 2.75], [2, 59, 2, 100, 100, 0, 2.75]]
    nid = 3
    for bx, by, sx in ((28, 28, 1), (100, 100, -1)):
        for i in range(8):
            a = math.pi * (0.9 + i * 0.09) * sx
            static.append([nid, 341, 16, bx + 9 * math.cos(a) * sx, by + 9 * math.sin(a) * sx, 0, 0.75]); nid += 1
    movers = []
    for owner, (bx, by), worker, army, air in ((1, (28, 28), 45, 48, 35), (2, (100, 100), 84, 73, 80)):
        for i in range(10):
            movers.append({"id": nid, "type": worker, "owner": owner, "base": (bx, by), "phase": i / 10, "kind": "worker"}); nid += 1
        for i in range(14):
            movers.append({"id": nid, "type": army, "owner": owner, "base": (bx, by),
                           "off": (rng.uniform(-4, 4), rng.uniform(-4, 4)), "kind": "army"}); nid += 1
        for i in range(3):
            movers.append({"id": nid, "type": air, "owner": owner, "base": (bx, by),
                           "off": (rng.uniform(-3, 3), rng.uniform(-3, 3)), "kind": "air"}); nid += 1
    loop = 0
    last = {}  # id -> (x, y) last sent position
    COOLDOWN = {48: 0.61, 73: 0.86, 35: 1.43, 80: 0.36}   # seconds between shots, roughly
    demo_cam = [40.0, 40.0]
    by_id = {m["id"]: m for m in movers}
    while True:
        if hub.seek_request is not None:
            loop, hub.seek_request = hub.seek_request, None
            log(f"demo seek -> loop {loop}")
        if hub.load_request:
            name = os.path.basename(hub.load_request)
            log(f"demo load -> {name}")
            hub.load_request = None
            hub.cached.pop("meta", None)
            await hub.broadcast({"type": "meta", "map": "Demo Plateau", "source": "replay", "duration": int(LOOPS_PER_SEC * 600),
                                 "replay": name, "players": [{"id": 1, "name": "Red (demo)", "race": "Terran"},
                                                             {"id": 2, "name": "Blue (demo)", "race": "Protoss"}]}, cache=True)
        if hub.restart_requested:
            hub.restart_requested = False
            loop = 0
            for m in movers:
                m.pop("ctl", None)
        for c in hub.commands:  # demo: player 1's units obey move / attack / stop commands
            goal = c.get("target")
            if c.get("targetUnit") in last:
                goal = last[c["targetUnit"]]
            for uid in c.get("units", []):
                m = by_id.get(uid)
                if not m or m["owner"] != 1 or uid not in last:
                    continue
                ctl = m.setdefault("ctl", {"pos": list(last[uid])})
                ctl["goal"] = None if c.get("kind") in ("stop", "hold") or not goal else list(goal)
        hub.commands.clear()
        if hub.paused:
            await asyncio.sleep(0.05)
            continue
        step = round(LOOPS_PER_SEC * hub.speed / args.fps)
        loop += step
        t = loop / LOOPS_PER_SEC
        dead = []
        units = [[s[0], s[1], s[2], round(s[3], 2), round(s[4], 2), round(z(s[3], s[4]), 2), 0, s[6], 1, 0]
                 for s in static]
        fight = 0.5 - 0.5 * math.cos(t * 2 * math.pi / 40)  # armies march to mid and back every 40s
        for m in movers:
            bx, by = m["base"]
            if m["kind"] == "worker":
                p = (t / 6 + m["phase"]) % 1
                k = p * 2 if p < 0.5 else 2 - p * 2
                sgn = 1 if m["owner"] == 1 else -1
                a = math.pi * (0.9 + m["phase"] * 0.7) * sgn
                x = bx + (3 + 5 * k) * math.cos(a) * sgn
                y = by + (3 + 5 * k) * math.sin(a) * sgn
                fly = 0
            else:
                tx, ty = 64 + (m["off"][0] * 1.5), 64 + (m["off"][1] * 1.5)
                sx, sy = bx + m["off"][0] + (12 if m["owner"] == 1 else -12), by + m["off"][1] + (12 if m["owner"] == 1 else -12)
                x = sx + (tx - sx) * fight
                y = sy + (ty - sy) * fight
                fly = m["kind"] == "air"
            facing = math.atan2(64 - by, 64 - bx) if m["kind"] != "worker" else (t * 2) % (2 * math.pi)
            if "ctl" in m:  # under player control: walk toward the goal
                ctl = m["ctl"]
                x, y = ctl["pos"]
                if ctl.get("goal"):
                    dx, dy = ctl["goal"][0] - x, ctl["goal"][1] - y
                    d = math.hypot(dx, dy)
                    stepd = 3.5 * hub.speed / args.fps
                    if d <= stepd:
                        x, y = ctl["goal"]; ctl["goal"] = None
                    else:
                        x += dx / d * stepd; y += dy / d * stepd
                        facing = math.atan2(dy, dx)
                    ctl["pos"] = [x, y]
            if m.get("dead_until", -1) > t:
                last.pop(m["id"], None)
                continue
            last[m["id"]] = (x, y)
            hp = 1 - 0.6 * fight * (0.5 + 0.5 * math.sin(m["id"])) if m["kind"] != "worker" else 1
            # demo combat: shoot the nearest enemy in range; deaths near the peak of each clash
            target, cd = 0, 0.0
            if m["kind"] != "worker":
                m["cd"] = max(0.0, m.get("cd", 0.0) - step / LOOPS_PER_SEC)
                foe, fd = None, 7.0
                for o in movers:
                    if o["owner"] != m["owner"] and o["kind"] != "worker" and o["id"] in last and o.get("dead_until", -1) <= t:
                        ox, oy = last[o["id"]]
                        d = math.hypot(ox - x, oy - y)
                        if d < fd:
                            foe, fd = o, d
                if foe:
                    if m["cd"] <= 0:
                        m["cd"] = COOLDOWN[m["type"]]
                        m["dmg"] = m.get("dmg", 0) + 0.06
                        foe["dmg"] = foe.get("dmg", 0) + 0.05
                    target = foe["id"] if m["owner"] == 1 else 0   # like SC2: only the observed player reports targets
                    cd = round(m["cd"], 2) if m["owner"] == 1 else 0.0
                hp = max(0.05, 1 - m.get("dmg", 0) * 0.5) if foe else hp
                if foe and fight > 0.9 and rng.random() < 0.012 * hub.speed:
                    m["dead_until"] = t + 7; m["dmg"] = 0
                    dead.append(m["id"])
                    continue
                if fight < 0.3:
                    m["dmg"] = 0
            zz = z(x, y) + (3.5 if fly else 0)
            radius = {45: 0.375, 84: 0.375, 48: 0.375, 73: 0.5, 35: 0.75, 80: 1.0}[m["type"]]
            units.append([m["id"], m["type"], m["owner"], round(x, 2), round(y, 2), round(zz, 2),
                          round(facing, 2), radius, round(max(0.05, hp), 2), FLAG_FLYING if fly else 0])
            units[-1] += [target, cd] if m["kind"] != "worker" else [0, 0.0]
        # demo camera: drifts after Red's army, like a player following the fight
        army = [u for u in units if u[2] == 1 and u[1] in (48, 35)]
        if army:
            ax = sum(u[3] for u in army) / len(army); ay = sum(u[4] for u in army) / len(army)
            demo_cam = [demo_cam[0] + (ax - demo_cam[0]) * 0.08, demo_cam[1] + (ay - demo_cam[1]) * 0.08]
        want = hub.inspected()
        detail = None
        if want:
            names = {45: "Harvest Gather", 84: "Harvest Gather", 48: "Attack", 73: "Attack", 35: "Attack", 80: "Attack"}
            maxhp = {45: (45, 0), 84: (20, 20), 48: (45, 0), 73: (100, 50), 35: (135, 0), 80: (150, 100), 18: (1500, 0), 59: (1000, 1000)}
            detail = {}
            for u in units:
                if u[0] in want:
                    hm, sm = maxhp.get(u[1], (100, 0))
                    tot = (hm + sm) * u[8]
                    d = {"hp": [round(min(hm, tot)), hm], "build": 1}
                    if sm:
                        d["shield"] = [round(max(0, tot - hm)), sm]
                    if u[1] in names:
                        d["orders"] = [{"name": names[u[1]], "progress": 0}]
                    if u[1] == 18:
                        d["orders"] = [{"name": "Train SCV", "progress": round((t / 12) % 1, 3)}]; d["workers"] = [10, 16]
                    if u[1] == 80:
                        d["energy"] = [round(50 + 40 * math.sin(t / 5)), 100]
                    detail[u[0]] = d
        await hub.broadcast({"type": "frame", "loop": loop, "dt": 1 / args.fps, "units": units, "dead": dead,
                             "cam": [round(demo_cam[0], 1), round(demo_cam[1], 1)], "detail": detail})
        await asyncio.sleep(1 / args.fps)


# --------------------------------------------------------------------------
async def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("replay", nargs="?", help="path to a .SC2Replay (default: newest in Documents)")
    ap.add_argument("--demo", action="store_true", help="fake data, no SC2 needed")
    ap.add_argument("--demo-replay", action="store_true", help="with --demo: pretend to be a replay (timeline + replay list)")
    ap.add_argument("--live", action="store_true", help="play a live game vs the built-in AI instead of a replay")
    ap.add_argument("--diag-maps", action="store_true", help="test which ways of loading a map SC2 accepts, then idle")
    ap.add_argument("--dump-data", action="store_true", help="write web/data/sc2data.json (build/research times) from SC2's game data, then idle")
    ap.add_argument("--inbox", action="store_true",
                    help="record every replay dropped in replays/inbox/ (see replays/inbox/STATUS.txt), and keep watching")
    ap.add_argument("--record", action="store_true", help="save the replay (or --record-replays ...) as recordings in web/recordings, then idle")
    ap.add_argument("--record-replays", nargs="*", default=None, help="replays to record (default: the newest)")
    ap.add_argument("--record-step", type=int, default=4, help="game loops between recorded frames (4 = 5.6 per game second)")
    ap.add_argument("--diag-builds", action="store_true", help="test which installed SC2 builds can host a live game, then idle")
    ap.add_argument("--diag-dataversion", action="store_true", help="with --diag-maps: launch with the newest replay's data version")
    ap.add_argument("--map", default="Acropolis LE", help="live: Battle.net map name or path to a .SC2Map")
    ap.add_argument("--race", default="zerg", help="live: your race")
    ap.add_argument("--ai-race", default="random", help="live: AI race")
    ap.add_argument("--difficulty", default="Hard", help="live: VeryEasy..VeryHard, CheatInsane")
    ap.add_argument("--name", default="Jono", help="live: your player name")
    ap.add_argument("--no-realtime", dest="realtime", action="store_false",
                    help="live: step the game from the bridge (pause/speed work; can't also play in the SC2 window)")
    ap.add_argument("--nofog", action="store_true", help="live: disable fog of war")
    ap.add_argument("--sc2", default=os.environ.get("SC2PATH", DEFAULT_SC2), help="SC2 install folder")
    ap.add_argument("--sc2-port", type=int, default=5000)
    ap.add_argument("--port", type=int, default=8080, help="viewer page + WebSocket stream")
    ap.add_argument("--https-port", type=int, default=8443, help="same over HTTPS (needed for WebXR on Quest)")
    ap.add_argument("--fps", type=float, default=8, help="state updates per second sent to viewers")
    args = ap.parse_args()

    hub = Hub()
    async with contextlib.AsyncExitStack() as stack:
        await stack.enter_async_context(
            ws_serve(hub.handler, "0.0.0.0", args.port, max_size=None, process_request=serve_static))
        ip = lan_ip()
        log(f"viewer:  http://localhost:{args.port}   (other devices: http://{ip}:{args.port})")
        cert, key = os.path.join(HERE, "certs", "cert.pem"), os.path.join(HERE, "certs", "key.pem")
        if os.path.exists(cert) and os.path.exists(key):
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            tls.load_cert_chain(cert, key)
            await stack.enter_async_context(
                ws_serve(hub.handler, "0.0.0.0", args.https_port, max_size=None, process_request=serve_static, ssl=tls))
            log(f"Quest:   https://{ip}:{args.https_port}   (self-signed: tap Advanced > Proceed once)")
        if args.dump_data:
            await run_dump_data(hub, args)
        elif args.record or args.inbox:
            args.record = args.record or args.inbox      # the inbox records the same way
            await run_record(hub, args)
        elif args.diag_builds:
            await run_diag_builds(hub, args)
        elif args.diag_maps:
            await run_diag_maps(hub, args)
        elif args.demo:
            await run_demo(hub, args)
        elif args.live:
            await run_live(hub, args)
        else:
            await run_sc2(hub, args)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
