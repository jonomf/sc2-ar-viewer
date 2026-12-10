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

    async def handler(self, ws):
        self.clients.add(ws)
        log(f"viewer connected ({len(self.clients)} total)")
        try:
            for key in ("meta", "map", "types"):
                if key in self.cached:
                    await ws.send(self.cached[key])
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
                await self.broadcast(self.state_msg())
        except Exception:
            pass
        finally:
            self.clients.discard(ws)
            log(f"viewer disconnected ({len(self.clients)} total)")

    def state_msg(self):
        return {"type": "state", "paused": self.paused, "speed": self.speed}

    async def broadcast(self, msg, cache=False):
        data = json.dumps(msg, separators=(",", ":"))
        if cache:
            self.cached[msg["type"]] = data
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

    def __call__(self, tag):
        i = self.ids.get(tag)
        if i is None:
            i = self.ids[tag] = len(self.ids) + 1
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
                "-dataDir", self.root, "-tempDir", tempfile.mkdtemp(prefix="sc2viz_")]
        if data_version:
            args += ["-dataVersion", data_version]
        log(f"launching SC2 build {build} on port {self.port}")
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


def find_newest_replay():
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
    if not files:
        return None
    return max(files, key=os.path.getmtime)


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


async def run_sc2(hub, args):
    sc, data_pb2, common_pb2 = load_proto()
    replay = args.replay or find_newest_replay()
    if not replay:
        sys.exit("No replay found. Pass one: python bridge.py path\\to\\game.SC2Replay (or try --demo)")
    replay = os.path.abspath(replay)
    log(f"replay: {replay}")

    game = SC2(args.sc2, args.sc2_port)
    game.sc = sc
    try:
        build = await game.launch()
        info = (await game.req(replay_info=sc.RequestReplayInfo(replay_path=replay))).replay_info
        log(f"map: {info.map_name}  replay build {info.base_build}  length {info.game_duration_seconds:.0f}s")
        if info.base_build != build:
            vers = game.versions()
            if info.base_build not in vers:
                sys.exit(f"This replay is from build {info.base_build}, which isn't installed "
                         f"(have {sorted(vers)}). Try a replay from the current patch.")
            await game.launch(info.base_build, info.data_version)

        players = []
        for p in info.player_info:
            pi = p.player_info
            players.append({"id": pi.player_id, "name": pi.player_name or f"Player {pi.player_id}",
                            "race": common_pb2.Race.Name(pi.race_actual or pi.race_requested),
                            "result": sc.Result.Name(p.player_result.result) if p.player_result.result else None})
        await hub.broadcast({"type": "meta", "map": info.map_name, "players": players,
                             "duration": info.game_duration_loops, "source": "replay"}, cache=True)

        while True:  # one iteration per playthrough (restart / loop at end)
            hub.restart_requested = False
            opts = sc.InterfaceOptions(raw=True, score=True, show_cloaked=True,
                                       show_burrowed_shadows=True, raw_crop_to_playable_area=False)
            await game.req(start_replay=sc.RequestStartReplay(
                replay_path=replay, observed_player_id=1, options=opts,
                disable_fog=True, realtime=False))

            gi = (await game.req(game_info=sc.RequestGameInfo())).game_info
            raw = gi.start_raw
            w, h = raw.map_size.x, raw.map_size.y
            heights = decode_grid(raw.terrain_height, w, h)
            pathing = decode_grid(raw.pathing_grid, w, h)
            placement = decode_grid(raw.placement_grid, w, h)

            dat = (await game.req(data=sc.RequestData(unit_type_id=True))).data
            structure = data_pb2.Attribute.Value("Structure")
            types = {u.unit_id: [u.name, 1 if structure in u.attributes else 0]
                     for u in dat.units if u.name}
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
                "type": "map", "name": info.map_name, "w": w, "h": h,
                "playable": [pa.p0.x, pa.p0.y, pa.p1.x, pa.p1.y],
                "height": b64(heights), "pathing": b64(pathing), "placement": b64(placement),
                "heightCheck": round(min(err.values()), 3),
            }, cache=True)

            tags = TagMap()
            next_t = time.monotonic()
            while not hub.restart_requested:
                if hub.paused:
                    await asyncio.sleep(0.05)
                    next_t = time.monotonic()
                    continue
                steps = max(1, round(LOOPS_PER_SEC * hub.speed / args.fps))
                resp = await game.req(step=sc.RequestStep(count=steps))
                if resp.status == sc.Status.Value("ended"):
                    break
                o = await game.req(observation=sc.RequestObservation())
                if o.status == sc.Status.Value("ended"):
                    break
                ob = o.observation.observation
                units = []
                for u in ob.raw_data.units:
                    flags = ((FLAG_FLYING if u.is_flying else 0) | (FLAG_BURROWED if u.is_burrowed else 0) |
                             (FLAG_BUILDING if u.build_progress < 1 else 0) |
                             (FLAG_SNAPSHOT if u.display_type != 1 else 0) |
                             (FLAG_CLOAKED if u.cloak in (1, 2) else 0))
                    hp_max = u.health_max + u.shield_max
                    hp = (u.health + u.shield) / hp_max if hp_max else 1
                    units.append([tags(u.tag), u.unit_type, u.owner,
                                  round(u.pos.x, 2), round(u.pos.y, 2), round(u.pos.z, 2),
                                  round(u.facing, 2), round(u.radius, 2), round(hp, 2), flags])
                await hub.broadcast({"type": "frame", "loop": ob.game_loop, "dt": 1 / args.fps,
                                     "units": units})
                next_t += 1 / args.fps
                await asyncio.sleep(max(0, next_t - time.monotonic()))
            log("replay finished" if not hub.restart_requested else "restarting")
            await hub.broadcast({"type": "reset"})
            await asyncio.sleep(1)
    finally:
        await game.close()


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
    await hub.broadcast({"type": "meta", "map": "Demo Plateau", "source": "demo", "duration": 0,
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
    while True:
        if hub.restart_requested:
            hub.restart_requested = False
            loop = 0
        if hub.paused:
            await asyncio.sleep(0.05)
            continue
        loop += round(LOOPS_PER_SEC * hub.speed / args.fps)
        t = loop / LOOPS_PER_SEC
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
            hp = 1 - 0.6 * fight * (0.5 + 0.5 * math.sin(m["id"])) if m["kind"] != "worker" else 1
            zz = z(x, y) + (3.5 if fly else 0)
            radius = {45: 0.375, 84: 0.375, 48: 0.375, 73: 0.5, 35: 0.75, 80: 1.0}[m["type"]]
            units.append([m["id"], m["type"], m["owner"], round(x, 2), round(y, 2), round(zz, 2),
                          round(facing, 2), radius, round(max(0.05, hp), 2), FLAG_FLYING if fly else 0])
        await hub.broadcast({"type": "frame", "loop": loop, "dt": 1 / args.fps, "units": units})
        await asyncio.sleep(1 / args.fps)


# --------------------------------------------------------------------------
async def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("replay", nargs="?", help="path to a .SC2Replay (default: newest in Documents)")
    ap.add_argument("--demo", action="store_true", help="fake data, no SC2 needed")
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
        if args.demo:
            await run_demo(hub, args)
        else:
            await run_sc2(hub, args)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
