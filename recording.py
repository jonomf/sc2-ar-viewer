"""Recordings: a replay's stream of viewer messages saved to one file, so the viewer can play it back
with no SC2 and no bridge (web/recording.js reads it).

File (.sc2rec) = gzip of:
  "SC2R" + u8 version(1)
  u32 header length + header JSON: {meta, map, types, markers, step, frames, details_every}
  u32 frame count, then per frame:
    u32 loop · u16 cam x*10 · u16 cam y*10 · u16 minerals · u16 gas · u16 food used · u16 food cap
    u16 dead count + u32 ids · u16 unit count + units, 22 bytes each:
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
VERSION = 1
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
        elif t in ("meta", "map", "types", "markers"):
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
        header.update({"step": self.step, "frames": len(self.frames), **(extra or {})})
        hj = json.dumps(header, separators=(",", ":")).encode()
        tj = json.dumps({"details": self.details}, separators=(",", ":")).encode()
        body = b"".join([MAGIC, bytes([VERSION]), struct.pack("<I", len(hj)), hj, struct.pack("<I", len(self.frames)),
                         *self.frames, struct.pack("<I", len(tj)), tj])
        with gzip.open(path, "wb", compresslevel=9) as f:
            f.write(body)
        return len(body)
