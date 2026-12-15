// Plays a recording (see recording.py) in the browser: no SC2, no bridge. It stands in for the bridge's
// websocket: send(cmd) takes the same commands (pause, speed, seek, restart, load, inspect) and it hands
// the viewer the same messages (meta, types, map, markers, replays, state, frame, reset).
const LOOPS_PER_SEC = 22.4;

async function gunzip(buf) {
  const b = new Uint8Array(buf);
  if (b[0] !== 0x1f || b[1] !== 0x8b) return buf;        // the server already undid the gzip
  const ds = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
  return await new Response(ds).arrayBuffer();
}

export async function loadRecording(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  let buf;
  const total = +res.headers.get("content-length") || 0;
  if (onProgress && res.body && total) {
    const reader = res.body.getReader(), parts = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); got += value.length;
      onProgress(got / total);
    }
    buf = await new Blob(parts).arrayBuffer();
  } else buf = await res.arrayBuffer();
  // static copies (build_static.py) store recordings as base64 text: "H4sI" is how a gzip file starts in base64
  const head = new Uint8Array(buf, 0, 4);
  if (String.fromCharCode(...head) === "H4sI") {
    const bin = atob(new TextDecoder().decode(buf).replace(/\s+/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    buf = bytes.buffer;
  }
  buf = await gunzip(buf);
  const v = new DataView(buf), td = new TextDecoder();
  if (td.decode(new Uint8Array(buf, 0, 4)) !== "SC2R") throw new Error("not a recording");
  const version = v.getUint8(4);
  if (version !== 1 && version !== 2) throw new Error(`recording version ${version} not supported`);
  let o = 5;
  const hl = v.getUint32(o, true); o += 4;
  const header = JSON.parse(td.decode(new Uint8Array(buf, o, hl))); o += hl;
  const n = v.getUint32(o, true); o += 4;
  // index every frame: where its units (and, in version 2, its removals) are
  const frames = new Array(n);
  let lastKey = 0;
  for (let i = 0; i < n; i++) {
    const f = { loop: v.getUint32(o, true), cam: [v.getUint16(o + 4, true) / 10, v.getUint16(o + 6, true) / 10],
                eco: [v.getUint16(o + 8, true), v.getUint16(o + 10, true), v.getUint16(o + 12, true), v.getUint16(o + 14, true)] };
    o += 16;
    const nd = v.getUint16(o, true); o += 2;
    f.dead = []; for (let k = 0; k < nd; k++) { f.dead.push(v.getUint32(o, true)); o += 4; }
    f.key = version === 1 ? true : v.getUint8(o++) === 1;
    if (f.key) lastKey = i;
    f.keyIdx = lastKey;
    f.count = v.getUint16(o, true); o += 2;
    f.at = o; o += f.count * 22;
    if (!f.key) {
      const nr = v.getUint16(o, true); o += 2;
      f.removed = []; for (let k = 0; k < nr; k++) { f.removed.push(v.getUint32(o, true)); o += 4; }
    }
    frames[i] = f;
  }
  const tl = v.getUint32(o, true); o += 4;
  const trailer = JSON.parse(td.decode(new Uint8Array(buf, o, tl)));
  const detailLoops = Object.keys(trailer.details || {}).map(Number).sort((a, b) => a - b);
  const TAU = Math.PI * 2;
  // the units present at frame i, as id -> byte offset of the unit's record; rebuilt from the nearest
  // keyframe, or moved forward from the last frame asked for (normal playback)
  let stIdx = -1, st = null;
  function stateAt(i) {
    const k = frames[i].keyIdx;
    if (!st || i < stIdx || k > stIdx) { st = new Map(); stIdx = k - 1; }
    while (stIdx < i) {
      const f = frames[++stIdx];
      if (f.key) st.clear();
      else for (const id of f.removed) st.delete(id);
      for (let j = 0, p = f.at; j < f.count; j++, p += 22) st.set(v.getUint32(p, true), p);
    }
    return st;
  }
  return {
    header, frames, details: trailer.details || {}, detailLoops,
    // unit rows in the bridge's format: [id, type, owner, x, y, z, facing, radius, hp, flags, target, cooldown]
    units(i) {
      const rows = [];
      for (const p of stateAt(i).values()) {
        // layout (recording.py UNIT): id u32 @0 · type u16 @4 · owner @6 · flags @7 · x @8 · y @10 · z @12 (u16 /64)
        // · facing @14 · radius @15 (/32) · hp @16 (/250) · target u32 @17 · cooldown @21
        rows.push([v.getUint32(p, true), v.getUint16(p + 4, true), v.getUint8(p + 6), v.getUint16(p + 8, true) / 64,
                   v.getUint16(p + 10, true) / 64, v.getUint16(p + 12, true) / 64, v.getUint8(p + 14) / 256 * TAU,
                   v.getUint8(p + 15) / 32, v.getUint8(p + 16) / 250, v.getUint8(p + 7), v.getUint32(p + 17, true), v.getUint8(p + 21)]);
      }
      return rows;
    },
  };
}

/**
 * deliver(msg) receives messages exactly like the websocket handler would. list = recordings/index.json entries.
 */
// "Acropolis LE (620) · ZvP · 38 min"
function label(e) {
  // "Maru vs Rogue · Washout LE" when it's someone else's game; your own keep their replay name
  const own = (e.players || []).some((p) => p.name === "Jono");
  const name = e.title && !own ? `${e.title}${e.map ? " · " + e.map : ""}` : e.map && !e.name.includes(e.map) ? `${e.name} (${e.map})` : e.name;
  const races = (e.players || []).map((p) => (p.race || "?")[0]).join("v");
  const min = e.duration ? Math.round(e.duration / 22.4 / 60) + " min" : "";
  return [name, races.length > 2 ? races : "", min].filter(Boolean).join(" · ");
}

export function createPlayer({ deliver, list, base, onStatus }) {
  let rec = null, file = null, idx = 0, loop = 0, paused = false, speed = 1, timer = null, lastEmit = 0, lastTick = 0;
  let inspect = new Map();  // id -> time asked
  const state = () => deliver({ type: "state", paused, speed });

  async function open(name) {
    stop();
    onStatus?.(`loading ${name}…`, true);
    deliver({ type: "reset" });
    rec = await loadRecording(base + name, (f) => onStatus?.(`loading ${name}… ${Math.round(f * 100)}%`, true));
    file = name;
    const h = rec.header;
    deliver({ type: "replays", replays: list.map((e) => ({ path: e.file, name: label(e), kb: Math.round((e.size || 0) / 1024) })) });
    if (h.types) deliver(h.types);
    if (h.map) deliver(h.map);
    deliver({ ...(h.meta || {}), type: "meta", source: "replay", realtime: false, you: null, replay: name,
              duration: h.meta?.duration || rec.frames[rec.frames.length - 1]?.loop || 0 });
    deliver({ type: "markers", markers: h.markers?.markers || [] });
    if (h.timeline) deliver({ ...h.timeline, type: "timeline" });
    idx = 0; loop = rec.frames[0]?.loop || 0; paused = false;
    state();
    onStatus?.(`recording · ${name}`);
    start();
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }
  function start() {
    lastTick = performance.now();
    timer = setInterval(tick, 16);
  }
  function emit(i) {
    const f = rec.frames[i];
    const msg = { type: "frame", loop: f.loop, units: rec.units(i), dead: f.dead, cam: f.cam, eco: f.eco };
    // info-card details: the latest saved sample at or before this moment, for units being looked at
    const now = performance.now();
    for (const [id, t] of inspect) if (now - t > 3000) inspect.delete(id);
    if (inspect.size && rec.detailLoops.length) {
      let lo = 0, hi = rec.detailLoops.length - 1, best = -1;
      while (lo <= hi) { const m = (lo + hi) >> 1; if (rec.detailLoops[m] <= f.loop) { best = m; lo = m + 1; } else hi = m - 1; }
      if (best >= 0) {
        const d = rec.details[rec.detailLoops[best]];
        msg.detail = {};
        for (const id of inspect.keys()) if (d[id]) msg.detail[id] = d[id];
      }
    }
    deliver(msg);
  }
  function tick() {
    const now = performance.now(), dt = now - lastTick;
    lastTick = now;
    if (!rec || !rec.frames.length) return;
    if (!paused) loop += dt / 1000 * LOOPS_PER_SEC * speed;
    const last = rec.frames.length - 1;
    // the newest recorded frame at or before the clock, at most ~9 times a second (like the bridge's 8 fps)
    let i = idx;
    while (i < last && rec.frames[i + 1].loop <= loop) i++;
    if (i !== idx || !lastEmit) {
      if (now - lastEmit >= 110 || paused) { idx = i; emit(idx); lastEmit = now; }
    }
    if (idx === last && !paused) { paused = true; state(); }
  }
  function seek(target) {
    if (!rec) return;
    let lo = 0, hi = rec.frames.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (rec.frames[m].loop <= target) lo = m; else hi = m - 1; }
    idx = lo; loop = rec.frames[lo].loop;
    emit(idx); lastEmit = performance.now();
  }

  return {
    open,
    get file() { return file; },
    send(o) {
      switch (o.cmd) {
        case "pause": paused = !paused; if (!paused && idx === rec.frames.length - 1) seek(0); state(); break;
        case "speed": speed = o.value; state(); break;
        case "restart": seek(0); paused = false; state(); break;
        case "seek": seek(o.loop); break;
        case "load": if (o.path !== file) open(o.path); break;
        case "inspect": for (const id of o.ids || []) inspect.set(id, performance.now()); break;
      }
      return true;
    },
  };
}
