"""Read a replay's tracker events (no SC2 needed) and pick out timeline markers:
big fights (lots of army value lost in a short window) and expansions (new town halls).

    markers(path, costs=None) -> [{"loop", "kind": "fight"|"expand", "label", "player", "value", "x", "y"}]

Uses Blizzard's s2protocol. That package still imports the old `imp` module (gone since Python 3.12),
so a stub is put in place and the protocol module for the replay's build is loaded straight from its file.
"""
import importlib.util
import os
import sys
import types

if "imp" not in sys.modules:          # s2protocol.versions imports it at the top but we never call it
    sys.modules["imp"] = types.ModuleType("imp")

import mpyq  # noqa: E402
import s2protocol  # noqa: E402,F401  (imported here so a missing package fails at import time)

LOOPS_PER_SEC = 22.4
TOWN_HALLS = {"CommandCenter", "Nexus", "Hatchery"}
WORKERS = {"SCV", "Probe", "Drone", "MULE"}
# rough mineral+gas values, used when the bridge has no game data to hand
FALLBACK_COST = {
    "SCV": 50, "Probe": 50, "Drone": 50, "MULE": 0, "Marine": 50, "Marauder": 125, "Reaper": 100, "Ghost": 275,
    "Hellion": 100, "HellionTank": 100, "WidowMine": 100, "SiegeTank": 275, "SiegeTankSieged": 275, "Cyclone": 225,
    "Thor": 500, "ThorAP": 500, "VikingFighter": 225, "VikingAssault": 225, "Medivac": 200, "Liberator": 275,
    "LiberatorAG": 275, "Raven": 300, "Banshee": 250, "Battlecruiser": 700,
    "Zealot": 100, "Stalker": 175, "Sentry": 150, "Adept": 125, "HighTemplar": 200, "DarkTemplar": 250, "Archon": 400,
    "Immortal": 375, "Colossus": 500, "Disruptor": 300, "Observer": 100, "WarpPrism": 250, "Phoenix": 250,
    "VoidRay": 400, "Oracle": 300, "Tempest": 425, "Carrier": 600, "Mothership": 700,
    "Zergling": 25, "Baneling": 50, "Queen": 150, "Roach": 100, "Ravager": 200, "Hydralisk": 150, "Lurker": 300,
    "LurkerMP": 300, "Infestor": 250, "SwarmHostMP": 175, "Ultralisk": 375, "Mutalisk": 200, "Corruptor": 250,
    "BroodLord": 550, "Viper": 300, "Overlord": 100, "Overseer": 150,
}
SKIP = {"Larva", "Egg", "Broodling", "Interceptor", "AdeptPhaseShift", "Locust", "LocustMP", "LocustMPFlying",
        "AutoTurret", "KD8Charge", "ParasiticBombDummy", "ChangelingZealot", "ChangelingMarine", "Changeling"}


def _protocol(build):
    vdir = os.path.join(os.path.dirname(s2protocol.__file__), "versions")
    have = sorted(int(f[8:-3]) for f in os.listdir(vdir) if f.startswith("protocol") and f[8:-3].isdigit())
    pick = build if build in have else max(have)       # unknown build: the newest protocol usually decodes fine
    name = f"s2protocol.versions.protocol{pick}"
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, os.path.join(vdir, f"protocol{pick}.py"))
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def build_info(path):
    """(base build, data version hex) from a replay's header: what SC2 needs to launch that build."""
    archive = mpyq.MPQArchive(path)
    h = _protocol(10 ** 9).decode_replay_header(archive.header["user_data_header"]["content"])
    return h["m_version"]["m_baseBuild"], h.get("m_ngdpRootKey", {}).get("m_data", b"").hex().upper() or None


def _name(v):
    return v.decode("utf-8", "replace") if isinstance(v, bytes) else v


def markers(path, costs=None, max_fights=14):
    costs = costs or {}
    archive = mpyq.MPQArchive(path)
    base = _protocol(10 ** 9)                       # newest protocol: any can read the header
    header = base.decode_replay_header(archive.header["user_data_header"]["content"])
    build = header["m_version"]["m_baseBuild"]
    proto = _protocol(build)
    events = proto.decode_replay_tracker_events(archive.read_file("replay.tracker.events"))

    def cost(t):
        return costs.get(t) or FALLBACK_COST.get(t, 0 if t in SKIP else 75)

    alive = {}          # (index, recycle) -> (type, player)
    halls = {}          # player -> count of town halls started
    deaths = []         # (loop, player, value, x, y)
    out = []
    for e in events:
        ev = e["_event"]
        loop = e["_gameloop"]
        if ev in ("NNet.Replay.Tracker.SUnitBornEvent", "NNet.Replay.Tracker.SUnitInitEvent"):
            t = _name(e["m_unitTypeName"])
            p = e["m_controlPlayerId"]
            alive[(e["m_unitTagIndex"], e["m_unitTagRecycle"])] = (t, p)
            if t in TOWN_HALLS and 1 <= p <= 8:
                halls[p] = halls.get(p, 0) + 1
                if halls[p] > 1 and loop > 0:
                    out.append({"loop": loop, "kind": "expand", "player": p, "value": 0,
                                "x": e["m_x"], "y": e["m_y"], "label": f"P{p} expands"})
        elif ev == "NNet.Replay.Tracker.SUnitTypeChangeEvent":
            k = (e["m_unitTagIndex"], e["m_unitTagRecycle"])
            if k in alive:
                alive[k] = (_name(e["m_unitTypeName"]), alive[k][1])
        elif ev == "NNet.Replay.Tracker.SUnitDiedEvent":
            t, p = alive.pop((e["m_unitTagIndex"], e["m_unitTagRecycle"]), (None, 0))
            if t and 1 <= p <= 8 and t not in SKIP and e.get("m_killerPlayerId"):
                deaths.append((loop, p, cost(t), e["m_x"], e["m_y"]))

    # fights: deaths no more than 12 s apart chain into one fight; keep the ones worth noticing
    gap = 12 * LOOPS_PER_SEC
    fights, cur = [], None
    for d in deaths:
        if cur and d[0] - cur["end"] <= gap:
            cur["end"] = d[0]; cur["value"] += d[2]; cur["pts"].append(d); cur["lost"][d[1]] = cur["lost"].get(d[1], 0) + d[2]
        else:
            cur = {"start": d[0], "end": d[0], "value": d[2], "pts": [d], "lost": {d[1]: d[2]}}
            fights.append(cur)
    fights = [f for f in fights if f["value"] >= 600]
    fights.sort(key=lambda f: -f["value"])
    for f in fights[:max_fights]:
        xs = sorted(p[3] for p in f["pts"]); ys = sorted(p[4] for p in f["pts"])
        lost = " vs ".join(f"P{p} -{v/1000:.1f}k" if v >= 1000 else f"P{p} -{v}" for p, v in sorted(f["lost"].items()))
        secs = round((f["end"] - f["start"]) / LOOPS_PER_SEC)
        out.append({"loop": max(0, int(f["start"] - 4 * LOOPS_PER_SEC)), "kind": "fight", "player": 0,
                    "value": f["value"], "x": xs[len(xs) // 2], "y": ys[len(ys) // 2],
                    "label": f"Fight · {lost} · {secs}s"})
    out.sort(key=lambda m: m["loop"])
    return out


if __name__ == "__main__":
    import json
    for m in markers(sys.argv[1]):
        s = int(m["loop"] / LOOPS_PER_SEC)
        print(f"{s // 60:2d}:{s % 60:02d}  {m['kind']:6s}  {m['label']}")
