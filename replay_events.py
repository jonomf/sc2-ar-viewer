"""Read a replay's tracker events (no SC2 needed) and pick out timeline markers:
big fights (lots of army value lost in a short window) and expansions (new town halls).

    markers(path, costs=None) -> [{"loop", "kind": "fight"|"expand", "label", "player", "value", "x", "y"}]

Uses Blizzard's s2protocol. That package still imports the old `imp` module (gone since Python 3.12),
so a stub is put in place and the protocol module for the replay's build is loaded straight from its file.
"""
import importlib.util
import os
import re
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


# ---------------------------------------------------------------------------------------------------------
# Timeline: everything the viewer can show that SC2's raw observation doesn't give for every player.
# Build and research times are in game seconds ("faster" speed; 22.4 loops a second). web/data/sc2data.json
# (bridge.py --dump-data) overrides them when present.
BUILD_SECS = {
    "SCV": 12, "MULE": 0, "Marine": 18, "Marauder": 21, "Reaper": 32, "Ghost": 29, "Hellion": 21, "HellionTank": 21,
    "WidowMine": 21, "SiegeTank": 32, "Cyclone": 32, "Thor": 43, "VikingFighter": 30, "Medivac": 30, "Liberator": 43,
    "Raven": 34, "Banshee": 43, "Battlecruiser": 64,
    "Probe": 12, "Zealot": 27, "Stalker": 27, "Sentry": 23, "Adept": 30, "HighTemplar": 39, "DarkTemplar": 39,
    "Immortal": 39, "Colossus": 54, "Disruptor": 36, "Observer": 21, "WarpPrism": 36, "Phoenix": 25, "VoidRay": 37,
    "Oracle": 37, "Tempest": 43, "Carrier": 64, "Mothership": 79,
    "Drone": 12, "Overlord": 18, "Zergling": 17, "Queen": 36, "Roach": 19, "Hydralisk": 24, "Mutalisk": 24,
    "Corruptor": 29, "Infestor": 36, "SwarmHostMP": 29, "Ultralisk": 39, "Viper": 29,
    # morphs (unit type changes)
    "Baneling": 14, "Ravager": 9, "LurkerMP": 18, "BroodLord": 24, "Overseer": 12, "OrbitalCommand": 25,
    "PlanetaryFortress": 36, "Lair": 57, "Hive": 71, "GreaterSpire": 71, "WarpGate": 7,
}
# upgrade name (prefix before Level1/2/3) -> (building types that research it, seconds per level)
RESEARCH = {
    "TerranInfantryWeapons": ("EngineeringBay", (114, 136, 157)), "TerranInfantryArmors": ("EngineeringBay", (114, 136, 157)),
    "HiSecAutoTracking": ("EngineeringBay", 57), "TerranBuildingArmor": ("EngineeringBay", 100),
    "TerranVehicleWeapons": ("Armory", (114, 136, 157)), "TerranShipWeapons": ("Armory", (114, 136, 157)),
    "TerranVehicleAndShipArmors": ("Armory", (114, 136, 157)),
    "Stimpack": ("BarracksTechLab", 100), "ShieldWall": ("BarracksTechLab", 79), "PunisherGrenades": ("BarracksTechLab", 43),
    "DrillClaws": ("FactoryTechLab", 79), "SmartServos": ("FactoryTechLab", 79), "HighCapacityBarrels": ("FactoryTechLab", 79),
    "CycloneLockOnDamageUpgrade": ("FactoryTechLab", 100), "CycloneRapidFireLaunchers": ("FactoryTechLab", 79),
    "BansheeCloak": ("StarportTechLab", 79), "BansheeSpeed": ("StarportTechLab", 100), "InterferenceMatrix": ("StarportTechLab", 57),
    "LiberatorAGRangeUpgrade": ("StarportTechLab", 79), "MedivacCaduceusReactor": ("StarportTechLab", 50),
    "RavenCorvidReactor": ("StarportTechLab", 79), "PersonalCloaking": ("GhostAcademy", 86),
    "BattlecruiserEnableSpecializations": ("FusionCore", 100), "MedivacIncreaseSpeedBoost": ("FusionCore", 57),
    "WarpGateResearch": ("CyberneticsCore", 100), "ProtossAirWeapons": ("CyberneticsCore", (129, 154, 179)),
    "ProtossAirArmors": ("CyberneticsCore", (129, 154, 179)), "ProtossGroundWeapons": ("Forge", (129, 154, 179)),
    "ProtossGroundArmors": ("Forge", (129, 154, 179)), "ProtossShields": ("Forge", (129, 154, 179)),
    "Charge": ("TwilightCouncil", 100), "BlinkTech": ("TwilightCouncil", 121), "AdeptPiercingAttack": ("TwilightCouncil", 100),
    "PsiStormTech": ("TemplarArchive", 79), "DarkTemplarBlinkUpgrade": ("DarkShrine", 121),
    "ExtendedThermalLance": ("RoboticsBay", 100), "ObserverGraviticBooster": ("RoboticsFacility", 57),
    "GraviticDrive": ("RoboticsFacility", 57), "PhoenixRangeUpgrade": ("FleetBeacon", 64), "VoidRaySpeedUpgrade": ("FleetBeacon", 57),
    "TempestGroundAttackUpgrade": ("FleetBeacon", 100),
    "zerglingmovementspeed": ("SpawningPool", 79), "zerglingattackspeed": ("SpawningPool", 93),
    "overlordspeed": ("Hatchery Lair Hive", 43), "Burrow": ("Hatchery Lair Hive", 71),
    "ZergMeleeWeapons": ("EvolutionChamber", (114, 136, 157)), "ZergMissileWeapons": ("EvolutionChamber", (114, 136, 157)),
    "ZergGroundArmors": ("EvolutionChamber", (114, 136, 157)), "ZergFlyerWeapons": ("Spire GreaterSpire", (114, 136, 157)),
    "ZergFlyerArmors": ("Spire GreaterSpire", (114, 136, 157)), "CentrificalHooks": ("BanelingNest", 71),
    "GlialReconstitution": ("RoachWarren", 79), "TunnelingClaws": ("RoachWarren", 79),
    "EvolveGroovedSpines": ("HydraliskDen", 50), "EvolveMuscularAugments": ("HydraliskDen", 71),
    "DiggingClaws": ("LurkerDenMP", 57), "LurkerRange": ("LurkerDenMP", 57), "ChitinousPlating": ("UltraliskCavern", 79),
    "AnabolicSynthesis": ("UltraliskCavern", 43), "InfestorEnergyUpgrade": ("InfestationPit", 57),
    "NeuralParasite": ("InfestationPit", 79),
}
COSMETIC = ("Spray", "RewardDance", "GameHeart")
MORPH_FROM = {"Lair": "Hatchery", "Hive": "Lair", "GreaterSpire": "Spire", "OrbitalCommand": "CommandCenter",
              "PlanetaryFortress": "CommandCenter", "WarpGate": "Gateway", "Overseer": "OverlordCocoon",
              "BroodLord": "BroodLordCocoon", "Baneling": "BanelingCocoon", "Ravager": "RavagerCocoon",
              "LurkerMP": "LurkerMPEgg"}


def api_tag(index, recycle):
    return (index << 18) | recycle


def research_of(name):
    """(building types, seconds) for an upgrade name like 'TerranInfantryWeaponsLevel2'."""
    level = 1
    base = name
    for n in (1, 2, 3):
        if name.endswith(f"Level{n}"):
            base, level = name[:-6], n
    r = RESEARCH.get(base)
    if not r:
        return None, 90
    secs = r[1][level - 1] if isinstance(r[1], tuple) else r[1]
    return set(r[0].split()), secs


def _players(archive, proto):
    """player id -> {name, race}, and user id -> player id (observers aren't in it)."""
    details = proto.decode_replay_details(archive.read_file("replay.details"))
    init = proto.decode_replay_initdata(archive.read_file("replay.initData"))
    slots = init["m_syncLobbyState"]["m_lobbyState"]["m_slots"]
    # details name each player's lobby slot by its working-set slot id (not its index in the slot list)
    slot_user = {s.get("m_workingSetSlotId", i): s.get("m_userId") for i, s in enumerate(slots)}
    players, user_player = {}, {}
    for i, pl in enumerate(details["m_playerList"]):
        pid = i + 1
        name = _name(pl["m_name"])
        name = re.sub(r"^(&lt;.*?&gt;|<.*?>|\[.*?\])", "", name.split("<sp/>")[-1]).strip() or name
        players[pid] = {"name": name, "race": _name(pl["m_race"])}
        ws = pl.get("m_workingSetSlotId")
        uid = slot_user.get(ws if ws is not None else i)
        if uid is None and ws is None:
            uid = i
        if uid is not None:
            user_player[uid] = pid
    return players, user_player


def timeline_players(path):
    """{pid: {name, race}} from a replay's details."""
    archive = mpyq.MPQArchive(path)
    header = _protocol(10 ** 9).decode_replay_header(archive.header["user_data_header"]["content"])
    return _players(archive, _protocol(header["m_version"]["m_baseBuild"]))[0]


def timeline(path, data=None):
    """Read a replay (no SC2) and return what the viewer layers on top of the unit stream:
      players  {pid: {name, race}}
      cams     {pid or "obs<user>": [loop, x*4, y*4, ...]}  every player's camera (from their game events)
      prod     [[pid, at (API tag of the unit it shows on), what, kind, start, end, x, y, at type], ...]
               end < 0: a building destroyed before it finished (at -end)
               kind: "unit" (trained at a building or hatched from an egg), "up" (upgrade), "morph", "build"
      ups      [[pid, name, loop], ...]  finished upgrades
      stats    {pid: [loop, food used, food cap, minerals/min, gas/min, workers, army value, minerals, gas], ...} flat
    data: optional sc2data.json contents (exact build/research times)."""
    secs = dict(BUILD_SECS)
    research = {}
    if data:
        for n, u in (data.get("units") or {}).items():
            if u.get("build"):
                secs[n] = u["build"] / LOOPS_PER_SEC
        for n, g in (data.get("upgrades") or {}).items():
            if g.get("research"):
                research[n] = g["research"] / LOOPS_PER_SEC
    archive = mpyq.MPQArchive(path)
    header = _protocol(10 ** 9).decode_replay_header(archive.header["user_data_header"]["content"])
    proto = _protocol(header["m_version"]["m_baseBuild"])
    players, user_player = _players(archive, proto)
    L = LOOPS_PER_SEC

    # --- cameras: every user's camera moves (players and observers)
    cams = {}
    last = {}
    for e in proto.decode_replay_game_events(archive.read_file("replay.game.events")):
        if e["_event"] != "NNet.Game.SCameraUpdateEvent" or not e.get("m_target"):
            continue
        uid = e["_userid"]["m_userId"]
        key = str(user_player[uid]) if uid in user_player else f"obs{uid}"
        x, y = round(e["m_target"]["x"] / 64), round(e["m_target"]["y"] / 64)     # quarter cells
        loop = e["_gameloop"]
        pr = last.get(key)
        if pr and pr[1] == x and pr[2] == y:
            continue
        tr = cams.setdefault(key, [])
        if pr and loop - pr[0] < 3:              # a drag: keep one point every 3 loops
            tr[-2:] = [x, y]
            last[key] = (pr[0], x, y)
            continue
        tr += [loop, x, y]
        last[key] = (loop, x, y)

    # --- production, upgrades, stats from tracker events
    alive = {}                  # (index, recycle) -> [type, player, born loop]
    prod, ups = [], []
    stats = {}
    busy = {}                   # tag -> list of (start, end) on it
    def place(cands, start, end):
        """The candidate building free over [start, end] (else the least busy one)."""
        best, score = None, None
        for tag in cands:
            ov = sum(1 for s, e in busy.get(tag, ()) if s < end and e > start)
            if score is None or ov < score:
                best, score = tag, ov
                if ov == 0:
                    break
        return best

    for e in proto.decode_replay_tracker_events(archive.read_file("replay.tracker.events")):
        ev = e["_event"][20:]
        loop = e["_gameloop"]
        if ev in ("SUnitBornEvent", "SUnitInitEvent"):
            t = _name(e["m_unitTypeName"])
            p = e["m_controlPlayerId"]
            k = (e["m_unitTagIndex"], e["m_unitTagRecycle"])
            alive[k] = [t, p, loop, e["m_x"], e["m_y"]]
            if ev == "SUnitInitEvent" and 1 <= p <= 8:
                prod.append([p, api_tag(*k), t, "build", loop, None, e["m_x"], e["m_y"], t])   # finished by SUnitDoneEvent
            elif ev == "SUnitBornEvent" and 1 <= p <= 8 and loop > 0 and e.get("m_creatorUnitTagIndex") is not None:
                ab = _name(e.get("m_creatorAbilityName") or "")
                ck = (e["m_creatorUnitTagIndex"], e["m_creatorUnitTagRecycle"])
                cu = alive.get(ck)
                ct = cu[0] if cu else None
                if t in secs and secs[t] > 0 and "WarpGate" not in ab and ct not in (None, "Larva"):
                    start = max(0, loop - round(secs[t] * L))
                    tag = api_tag(*ck)
                    # an egg sits where its unit hatches; buildings are where they were placed
                    x, y = (e["m_x"], e["m_y"]) if ct == "Egg" else (cu[3], cu[4])
                    prod.append([p, tag, t, "unit", start, loop, x, y, ct])
                    busy.setdefault(tag, []).append((start, loop))
        elif ev == "SUnitDoneEvent":
            tag = api_tag(e["m_unitTagIndex"], e["m_unitTagRecycle"])
            for r in reversed(prod):
                if r[1] == tag and r[3] == "build" and r[5] is None:
                    r[5] = loop
                    break
        elif ev == "SUnitTypeChangeEvent":
            k = (e["m_unitTagIndex"], e["m_unitTagRecycle"])
            t = _name(e["m_unitTypeName"])
            if k in alive:
                old = alive[k][0]
                alive[k][0] = t
                p = alive[k][1]
                if t in MORPH_FROM and secs.get(t) and old != t and 1 <= p <= 8 and loop > 0:
                    start = max(0, loop - round(secs[t] * L))
                    tag = api_tag(*k)
                    prod.append([p, tag, t, "morph", start, loop, alive[k][3], alive[k][4], t])
                    busy.setdefault(tag, []).append((start, loop))
        elif ev == "SUnitDiedEvent":
            k = (e["m_unitTagIndex"], e["m_unitTagRecycle"])
            if k in alive:
                tag = api_tag(*k)
                for r in reversed(prod):          # a building that dies unfinished
                    if r[1] == tag and r[3] == "build" and r[5] is None:
                        r[5] = -loop
                        break
                del alive[k]
        elif ev == "SUpgradeEvent":
            name = _name(e["m_upgradeTypeName"])
            p = e["m_playerId"]
            if loop == 0 or name.startswith(COSMETIC) or not 1 <= p <= 8:
                continue
            ups.append([p, name, loop])
            where, s = research_of(name)
            s = research.get(name, s)
            start = max(0, loop - round(s * L))
            tag = 0
            if where:
                cands = {api_tag(*k): u for k, u in alive.items() if u[1] == p and u[0] in where and u[2] <= start + 30}
                tag = place(cands, start, loop) or 0
            u = cands.get(tag) if tag else None
            prod.append([p, tag, name, "up", start, loop, u[3] if u else 0, u[4] if u else 0, u[0] if u else ""])
            if tag:
                busy.setdefault(tag, []).append((start, loop))
        elif ev == "SPlayerStatsEvent":
            p = e["m_playerId"]
            st = e["m_stats"]
            army = st["m_scoreValueMineralsUsedCurrentArmy"] + st["m_scoreValueVespeneUsedCurrentArmy"]
            stats.setdefault(str(p), []).extend([
                loop, st["m_scoreValueFoodUsed"] // 4096, st["m_scoreValueFoodMade"] // 4096,
                st["m_scoreValueMineralsCollectionRate"], st["m_scoreValueVespeneCollectionRate"],
                st["m_scoreValueWorkersActiveCount"], army,
                st["m_scoreValueMineralsCurrent"], st["m_scoreValueVespeneCurrent"]])
    # buildings: keep only ones that finished or died building; drop the map's own (loop 0)
    prod = [r for r in prod if r[5] is not None and not (r[3] == "build" and r[4] == 0)]
    prod.sort(key=lambda r: r[4])
    return {"players": {str(k): v for k, v in players.items()}, "cams": cams, "prod": prod, "ups": ups,
            "stats": stats, "stats_fields": ["loop", "food", "cap", "min_rate", "gas_rate", "workers", "army", "min", "gas"]}


if __name__ == "__main__":
    import json
    if sys.argv[1:2] == ["timeline"]:
        tl = timeline(sys.argv[2])
        js = json.dumps(tl, separators=(",", ":"))
        print(f"{len(js) / 1e3:.0f} kB: players {tl['players']}, cams " + ", ".join(f"{k}:{len(v) // 3}" for k, v in tl["cams"].items())
              + f", prod {len(tl['prod'])}, ups {len(tl['ups'])}")
        sys.exit()
    for m in markers(sys.argv[1]):
        s = int(m["loop"] / LOOPS_PER_SEC)
        print(f"{s // 60:2d}:{s % 60:02d}  {m['kind']:6s}  {m['label']}")
