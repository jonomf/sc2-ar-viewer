"""Recordings: a replay's stream of viewer messages saved to one file, so the viewer can play it back
with no SC2 and no bridge (web/recording.js reads it).

File (.sc2rec) = gzip of:
  "SC2R" + u8 version (2; version 1 had every frame complete)
  u32 header length + header JSON: {meta, map, types, markers, step, frames, details_every}
  u32 frame count, then per frame:
    u32 loop · u16 cam x*10 · u16 cam y*10 · u16 minerals · u16 gas · u16 food used · u16 food cap
    u16 dead count + u32 ids
    version 1: u16 unit count + units
    version 2: u8 kind (1 = keyframe: every unit; 0 = changes: only units that differ from the previous
               frame) · u16 count + units · for changes, also u16 removed count + u32 ids of units gone.
               A keyframe every KEYFRAME frames, so seeking never replays more than that.
    units are 22 bytes each:
      u32 id · u16 type · u8 owner · u8 flags · u16 x*64 · u16 y*64 · u16 z*64 · u8 facing (256 = full turn)
      · u8 radius*32 · u8 hp*250 · u32 target id · u8 weapon cooldown (game loops)
  u32 trailer length + trailer JSON: {details: {loop: {id: {...}}}}
All little-endian.
"""
import gzip
import json
import math
import struct

MAGIC = b"SC2R"
VERSION = 2
KEYFRAME = 224          # frames between keyframes (about 40 game seconds at the default step)
UNIT = struct.Struct("<IHBBHHHBBBIB")


def clamp(v, lo, hi):
    return lo if v < lo else hi if v > hi else v


class Recorder:
    def __init__(self, step):
        self.step = step
        self.messages = {}      # type -> last message (meta, map, types, markers)
        self.frames = []        # encoded frame bytes
        self.details = {}       # loop -> {id: detail}

    def add(self, msg):
        t = msg.get("type")
        if t == "frame":
            self.frames.append(self.encode_frame(msg))
            if msg.get("detail"):
                self.details[msg["loop"]] = msg["detail"]
        elif t in ("meta", "map", "types", "markers", "timeline"):
            self.messages[t] = msg

    @staticmethod
    def encode_frame(msg):
        cam = msg.get("cam") or [0, 0]
        eco = (msg.get("eco") or [0, 0, 0, 0]) + [0, 0, 0, 0]
        dead = msg.get("dead") or []
        units = msg["units"]
        out = [struct.pack("<IHHHHHH", msg["loop"], clamp(int(cam[0] * 10), 0, 65535), clamp(int(cam[1] * 10), 0, 65535),
                           *(clamp(int(v), 0, 65535) for v in eco[:4]))]
        out.append(struct.pack("<H", len(dead)) + struct.pack(f"<{len(dead)}I", *dead))
        out.append(struct.pack("<H", len(units)))
        for u in units:
            uid, typ, owner, x, y, z, facing, r, hp, flags = u[:10]
            target = u[10] if len(u) > 10 else 0
            cd = u[11] if len(u) > 11 else 0
            out.append(UNIT.pack(uid, typ, owner, flags & 255,
                                 clamp(round(x * 64), 0, 65535), clamp(round(y * 64), 0, 65535), clamp(round(z * 64), 0, 65535),
                                 round((facing % (2 * math.pi)) / (2 * math.pi) * 256) & 255,
                                 clamp(round(r * 32), 0, 255), clamp(round(hp * 250), 0, 255), target or 0,
                                 clamp(round(cd), 0, 255)))
        return b"".join(out)

    def save(self, path, extra=None):
        header = dict(self.messages)
        header.update({"step": self.step, "frames": len(self.frames), "keyframe": KEYFRAME, **(extra or {})})
        return write(path, header, self.frames, {"details": self.details})


def split_frame(fr):
    """A version-1 frame -> (fixed part: loop, cam, eco, dead ids; {unit id: 22-byte record})."""
    nd = struct.unpack_from("<H", fr, 16)[0]
    o = 18 + 4 * nd
    nu = struct.unpack_from("<H", fr, o)[0]
    o += 2
    units = {}
    for k in range(nu):
        rec = fr[o + 22 * k:o + 22 * k + 22]
        units[struct.unpack_from("<I", rec)[0]] = rec
    return fr[:18 + 4 * nd], units


def write(path, header, full_frames, trailer):
    """Write a version-2 file from complete (version-1 style) frames."""
    out = [MAGIC, bytes([VERSION])]
    hj = json.dumps(header, separators=(",", ":")).encode()
    out += [struct.pack("<I", len(hj)), hj, struct.pack("<I", len(full_frames))]
    prev = {}
    for i, fr in enumerate(full_frames):
        fixed, units = split_frame(fr)
        out.append(fixed)
        if i % KEYFRAME == 0:
            out += [struct.pack("<BH", 1, len(units)), *units.values()]
        else:
            changed = [r for k, r in units.items() if prev.get(k) != r]
            gone = [k for k in prev if k not in units]
            out += [struct.pack("<BH", 0, len(changed)), *changed,
                    struct.pack("<H", len(gone)), struct.pack(f"<{len(gone)}I", *gone)]
        prev = units
    tj = json.dumps(trailer, separators=(",", ":")).encode()
    out += [struct.pack("<I", len(tj)), tj]
    body = b"".join(out)
    with gzip.open(path, "wb", compresslevel=9) as f:
        f.write(body)
    return len(body)


def convert(path):
    """Upgrade a version-1 recording to version 2 in place."""
    b = gzip.open(path).read()
    assert b[:4] == MAGIC, "not a recording"
    if b[4] != 1:
        return False
    o = 5
    hl = struct.unpack_from("<I", b, o)[0]; o += 4
    header = json.loads(b[o:o + hl]); o += hl
    n = struct.unpack_from("<I", b, o)[0]; o += 4
    frames = []
    for _ in range(n):
        s = o
        nd = struct.unpack_from("<H", b, o + 16)[0]
        o += 18 + 4 * nd
        nu = struct.unpack_from("<H", b, o)[0]
        o += 2 + 22 * nu
        frames.append(b[s:o])
    tl = struct.unpack_from("<I", b, o)[0]
    trailer = json.loads(b[o + 4:o + 4 + tl])
    header["keyframe"] = KEYFRAME
    write(path, header, frames, trailer)
    return True


def read(path):
    """(raw body bytes, header, offset where the frame count starts) of a version-2 recording."""
    b = gzip.open(path).read()
    assert b[:4] == MAGIC and b[4] == 2, "not a version-2 recording"
    hl = struct.unpack_from("<I", b, 5)[0]
    return b, json.loads(b[9:9 + hl]), 9 + hl


def states(b, o, want):
    """Walk the frames from offset o; for each loop in `want` (sorted), yield (loop, {id: (type, owner, x, y)})
    for the first frame at or after it."""
    n = struct.unpack_from("<I", b, o)[0]
    o += 4
    st = {}
    wi = 0
    for _ in range(n):
        loop = struct.unpack_from("<I", b, o)[0]
        nd = struct.unpack_from("<H", b, o + 16)[0]
        o += 18 + 4 * nd
        key = b[o]
        c = struct.unpack_from("<H", b, o + 1)[0]
        o += 3
        if key:
            st = {}
        for k in range(c):
            uid, typ, own, _fl, x, y = struct.unpack_from("<IHBBHH", b, o + 22 * k)
            st[uid] = (typ, own, x / 64, y / 64)
        o += 22 * c
        if not key:
            nr = struct.unpack_from("<H", b, o)[0]
            for uid in struct.unpack_from(f"<{nr}I", b, o + 2):
                st.pop(uid, None)
            o += 2 + 4 * nr
        while wi < len(want) and want[wi] <= loop:
            yield want[wi], st
            wi += 1


def resolve_timeline(tl, b, o, types):
    """Swap the replay tags in a timeline (replay_events.timeline) for this recording's unit ids, by finding the
    unit of the right owner (and, preferably, type) nearest where the replay says it is."""
    names = {int(k): v[0] for k, v in types.items()}
    def query(r):
        start, end = r[4], r[5]
        if r[3] == "build":
            return start + 16
        return max(start, end - 8)
    rows = sorted(range(len(tl["prod"])), key=lambda i: query(tl["prod"][i]))
    want = [query(tl["prod"][i]) for i in rows]
    out = [None] * len(rows)
    found = 0
    by_loop = {}
    for i, q in zip(rows, want):
        by_loop.setdefault(q, []).append(i)
    for q, st in states(b, o, sorted(by_loop)):
        for i in by_loop[q]:
            r = tl["prod"][i]
            best, score = 0, 3.0
            if r[1] and r[6]:
                for uid, (typ, own, x, y) in st.items():
                    if own != r[0]:
                        continue
                    d = abs(x - r[6]) + abs(y - r[7])
                    if d > 3:
                        continue
                    sc = d + (0 if names.get(typ) == r[8] else 1.5)
                    if sc < score:
                        best, score = uid, sc
            found += best > 0
            out[i] = [r[0], best, r[2], r[3], r[4], r[5]]
    for i, r in enumerate(out):
        if r is None:
            p = tl["prod"][i]
            out[i] = [p[0], 0, p[2], p[3], p[4], p[5]]
    return {"type": "timeline", **{k: v for k, v in tl.items() if k != "prod"}, "prod": out}, found


def augment(path, replay, data=None):
    """Add a timeline (cameras, production, upgrades, stats) read from the replay to an existing recording."""
    import replay_events
    b, header, o = read(path)
    tl = replay_events.timeline(replay, data)
    msg, found = resolve_timeline(tl, b, o, header["types"]["types"])
    header["timeline"] = msg
    hj = json.dumps(header, separators=(",", ":")).encode()
    body = b[:5] + struct.pack("<I", len(hj)) + hj + b[o:]
    with gzip.open(path, "wb", compresslevel=9) as f:
        f.write(body)
    return found, len(tl["prod"])


if __name__ == "__main__":
    import os
    import sys
    if sys.argv[1:2] == ["augment"]:
        # python recording.py augment rec.sc2rec replay.SC2Replay [rec2 replay2 ...]
        a = sys.argv[2:]
        dp = os.path.join(os.path.dirname(os.path.abspath(__file__)), "web", "data", "sc2data.json")
        data = json.load(open(dp)) if os.path.exists(dp) else None
        for rec, rp in zip(a[::2], a[1::2]):
            found, total = augment(rec, rp, data)
            print(f"{rec}: timeline added; {found}/{total} production items placed on units")
    if sys.argv[1:2] == ["convert"]:
        for p in sys.argv[2:]:
            before = os.path.getsize(p)
            done = convert(p)
            print(f"{p}: " + (f"{before / 1e6:.1f} MB -> {os.path.getsize(p) / 1e6:.1f} MB" if done else "already version 2"))
