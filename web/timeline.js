// What the replay file knows that SC2's raw observation doesn't hand over for every player:
// every player's camera, what each building is producing (units, upgrades, morphs, construction), and
// per-player stats (supply, income, workers, army value). The bridge reads it with replay_events.timeline()
// and sends one "timeline" message; recordings carry the same message in their header.
//
// Production is shown at the building doing it, three ways (prodStyle):
//   holo  — a small hologram of what's being made, filling up from the bottom as it progresses (default)
//   icon  — a floating label with a progress ring
//   stack — every item in progress at that building, stacked, newest on top
// and three amounts (prodMode): all · major (no workers, overlords, supply, gas, creep) · focus (selected / pinned / hovered)
import * as THREE from "three";

const LOOPS_PER_SEC = 22.4;
const MINOR = /^(SCV|Probe|Drone|MULE|Overlord|SupplyDepot|Pylon|Refinery|RefineryRich|Assimilator|AssimilatorRich|Extractor|ExtractorRich|CreepTumor.*|Larva|Zergling|Interceptor|Broodling|Locust.*|AutoTurret)$/;
const COSMETIC = /^(Spray|RewardDance|GameHeart)/;
const OBS_COLOR = 0xd9dee8;

const prettyUpgrade = (n) => {
  const lv = n.match(/Level(\d)$/);
  const base = n.replace(/Level\d$/, "")
    .replace(/^(Terran|Protoss|Zerg)/, "").replace(/Weapons/, " Weapons").replace(/Armors?/, " Armor")
    .replace(/AndShip/, " & Ship");
  const named = {
    Stimpack: "Stim", ShieldWall: "Combat Shield", PunisherGrenades: "Concussive", WarpGateResearch: "Warp Gate",
    BlinkTech: "Blink", PsiStormTech: "Psi Storm", zerglingmovementspeed: "Ling Speed", zerglingattackspeed: "Adrenal",
    overlordspeed: "Overlord Speed", GlialReconstitution: "Roach Speed", CentrificalHooks: "Bane Speed",
    EvolveGroovedSpines: "Hydra Range", EvolveMuscularAugments: "Hydra Speed", ChitinousPlating: "Ultra Armor",
    ExtendedThermalLance: "Colossus Range", AdeptPiercingAttack: "Glaives", HiSecAutoTracking: "Hi-Sec",
    HighCapacityBarrels: "Blue Flame", DrillClaws: "Drilling Claws", BattlecruiserEnableSpecializations: "Yamato",
    PersonalCloaking: "Ghost Cloak", BansheeCloak: "Banshee Cloak", MedivacCaduceusReactor: "Caduceus",
  }[base];
  const words = (named || base).replace(/([a-z])([A-Z])/g, "$1 $2").trim();
  return lv ? `${words} ${lv[1]}` : words;
};

// ---------------------------------------------------------------------------------------------- materials
// hologram: the model in the player's colour, see-through, rim-lit, scan lines; solid up to the progress
// height and faint above it, with a bright line where it's filling
function holoMaterial() {
  return new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    uniforms: { uTime: { value: 0 }, uHeight: { value: 1 } },
    vertexShader: /* glsl */`
      attribute float aProg;
      varying vec3 vN; varying vec3 vView; varying float vH; varying float vProg; varying vec3 vCol; varying float vWy;
      uniform float uHeight;
      void main() {
        vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
        vN = normalize(mat3(viewMatrix) * mat3(modelMatrix) * mat3(instanceMatrix) * normal);
        vec4 mv = viewMatrix * wp;
        vView = normalize(-mv.xyz);
        vH = position.y / uHeight; vProg = aProg; vWy = wp.y;
        vCol = instanceColor;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */`
      uniform float uTime;
      varying vec3 vN; varying vec3 vView; varying float vH; varying float vProg; varying vec3 vCol; varying float vWy;
      void main() {
        float rim = 1.0 - abs(dot(normalize(vN), vView));
        float scan = 0.75 + 0.25 * sin(vWy * 900.0 - uTime * 6.0);
        float built = step(vH, vProg);
        float edge = smoothstep(0.06, 0.0, abs(vH - vProg));
        vec3 c = mix(vCol, vec3(1.0), 0.12) * 1.25;
        float a = built * (0.16 + 0.85 * rim * rim) * scan + (1.0 - built) * 0.06 * (0.4 + rim) + edge * 0.9;
        gl_FragColor = vec4(c * a, 1.0);
      }`,
  });
}
// progress ring: lit clockwise from 12 o'clock up to the progress, dim for the rest
function ringMaterial() {
  return new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
    vertexShader: /* glsl */`
      attribute float aProg; varying vec2 vP; varying float vProg; varying vec3 vCol;
      void main() { vP = position.xz; vProg = aProg; vCol = instanceColor;
        gl_Position = projectionMatrix * viewMatrix * modelMatrix * instanceMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */`
      varying vec2 vP; varying float vProg; varying vec3 vCol;
      void main() {
        float ang = atan(vP.x, -vP.y) / 6.2831853 + 0.5;      // 0 at 12 o'clock, clockwise when seen from above
        float on = step(ang, vProg);
        vec3 c = mix(vCol, vec3(1.0), 0.45);
        gl_FragColor = vec4(mix(c * 0.35, c, on), mix(0.35, 0.95, on));
      }`,
  });
}

// ---------------------------------------------------------------------------------------------- setup
/**
 * ctx: { world, toY(z), groundAt(x, y), units (Map id -> {pos:[x,y,Y,r,cat], top}), colors {player: hex},
 *        modelByName(sc2TypeName) -> {model, lo:{mesh}} | null, isFocus(id), playerName(id) }
 */
export function setupTimeline(ctx) {
  const { world } = ctx;
  let tl = null;                     // the timeline message
  const params = new URLSearchParams(location.search);
  const store = (() => { try { return localStorage; } catch { return null; } })();
  const saved = (k, d) => { try { return store?.getItem("sc2." + k) || d; } catch { return d; } };
  const save = (k, v) => { try { store?.setItem("sc2." + k, v); } catch { /* private mode */ } };
  const state = {
    camsMode: params.get("cams") || saved("cams", "players"),        // players | all | off
    prodMode: params.get("prod") || saved("prod", "all"),            // all | major | focus | off
    prodStyle: params.get("prodstyle") || saved("prodstyle", "holo"),// holo | icon | stack
  };

  // ------------------------------------------------------------------ cameras
  const CAM_SHAPE = [[-12, -9], [12, -9], [16.5, 13], [-16.5, 13]];
  const CAM_STEPS = 18, CAM_PTS = CAM_STEPS * 4;
  const camIdx = []; for (let i = 0; i < CAM_PTS; i++) { const a = i * 2, b = ((i + 1) % CAM_PTS) * 2; camIdx.push(a, a + 1, b, b, a + 1, b + 1); }
  function makeCam(color, width = 0.13, opacity = 0.8) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(CAM_PTS * 2 * 3), 3).setUsage(THREE.DynamicDrawUsage));
    geo.setIndex(camIdx);
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false, side: THREE.DoubleSide }));
    mesh.frustumCulled = false; mesh.visible = false; mesh.renderOrder = 2;
    world.add(mesh);
    const at = [NaN, NaN];
    return {
      mesh,
      set(cx, cy) {
        if (Math.abs(cx - at[0]) < 0.01 && Math.abs(cy - at[1]) < 0.01) return;
        at[0] = cx; at[1] = cy;
        const pts = [];
        for (let e = 0; e < 4; e++) {
          const [x0, y0] = CAM_SHAPE[e], [x1, y1] = CAM_SHAPE[(e + 1) % 4];
          for (let k = 0; k < CAM_STEPS; k++) { const f = k / CAM_STEPS; pts.push([cx + x0 + (x1 - x0) * f, cy + y0 + (y1 - y0) * f]); }
        }
        const pos = geo.attributes.position;
        pts.forEach(([x, y], i) => {
          const [px, py] = pts[(i + CAM_PTS - 1) % CAM_PTS], [nx, ny] = pts[(i + 1) % CAM_PTS];
          let dx = nx - px, dy = ny - py; const l = Math.hypot(dx, dy) || 1; dx /= l; dy /= l;
          const Y = ctx.toY(ctx.groundAt(x, y)) + 0.35;
          pos.setXYZ(i * 2, x - dy * width, Y, -(y + dx * width));
          pos.setXYZ(i * 2 + 1, x + dy * width, Y, -(y - dx * width));
        });
        pos.needsUpdate = true;
      },
      reset() { at[0] = NaN; },
      dispose() { world.remove(mesh); geo.dispose(); mesh.material.dispose(); },
    };
  }
  let cams = [];   // { key, track (flat loop,x4,y4), cam, obs }
  function camAt(track, loop) {
    const n = track.length / 3;
    if (!n || loop < track[0]) return null;
    let lo = 0, hi = n - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (track[m * 3] <= loop) lo = m; else hi = m - 1; }
    const l0 = track[lo * 3], x0 = track[lo * 3 + 1] / 4, y0 = track[lo * 3 + 2] / 4;
    if (lo + 1 < n) {
      const l1 = track[lo * 3 + 3];
      if (l1 - l0 <= 24) { const f = (loop - l0) / (l1 - l0); return [x0 + (track[lo * 3 + 4] / 4 - x0) * f, y0 + (track[lo * 3 + 5] / 4 - y0) * f]; }
      // a jump (a hotkey or minimap click): glide over the last 4 loops
      if (loop > l1 - 4) { const f = (loop - (l1 - 4)) / 4; return [x0 + (track[lo * 3 + 4] / 4 - x0) * f, y0 + (track[lo * 3 + 5] / 4 - y0) * f]; }
    }
    return [x0, y0];
  }

  // ------------------------------------------------------------------ production
  let prod = [];         // rows [pid, at, what, kind, start, end]
  const holoMeshes = new Map();   // geometry -> { mesh, prog, model }
  const HOLO_CAP = 96;
  function holoFor(name) {
    const ml = ctx.modelByName(name);
    const src = ml?.holo?.geometry || ml?.lo?.mesh?.geometry;
    if (!src) return null;
    let h = holoMeshes.get(name);
    if (h && h.src !== src) { world.remove(h.mesh); h.mesh.material.dispose(); holoMeshes.delete(name); h = null; }   // models reloaded
    if (!h) {
      const geo = src.clone();
      for (const k of Object.keys(geo.attributes)) if (!["position", "normal"].includes(k)) geo.deleteAttribute(k);
      const prog = new THREE.InstancedBufferAttribute(new Float32Array(HOLO_CAP), 1).setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute("aProg", prog);
      const mat = holoMaterial();
      mat.uniforms.uHeight.value = ml.model.height || 1;
      const mesh = new THREE.InstancedMesh(geo, mat, HOLO_CAP);
      mesh.setColorAt(0, new THREE.Color());
      mesh.frustumCulled = false; mesh.renderOrder = 3; mesh.count = 0;
      world.add(mesh);
      h = { mesh, prog, model: ml.model, src };
      holoMeshes.set(name, h);
    }
    return h;
  }
  // stand-ins for things with no model: upgrades (a chip), unknown units (a gem)
  const chipGeo = new THREE.OctahedronGeometry(0.5, 0).translate(0, 0.5, 0);
  const gemGeo = new THREE.IcosahedronGeometry(0.5, 0).translate(0, 0.5, 0);
  function genericHolo(key, geo) {
    let h = holoMeshes.get(key);
    if (!h) {
      const g = geo.clone();
      const prog = new THREE.InstancedBufferAttribute(new Float32Array(HOLO_CAP), 1).setUsage(THREE.DynamicDrawUsage);
      g.setAttribute("aProg", prog);
      const mesh = new THREE.InstancedMesh(g, holoMaterial(), HOLO_CAP);
      mesh.setColorAt(0, new THREE.Color());
      mesh.frustumCulled = false; mesh.renderOrder = 3; mesh.count = 0;
      world.add(mesh);
      h = { mesh, prog, model: { height: 1, footprint: 1 }, src: null };
      holoMeshes.set(key, h);
    }
    return h;
  }
  const RING_CAP = 256;
  const ringGeo = new THREE.RingGeometry(0.8, 1, 48, 1).rotateX(-Math.PI / 2);
  const ringProg = new THREE.InstancedBufferAttribute(new Float32Array(RING_CAP), 1).setUsage(THREE.DynamicDrawUsage);
  ringGeo.setAttribute("aProg", ringProg);
  const rings = new THREE.InstancedMesh(ringGeo, ringMaterial(), RING_CAP);
  rings.setColorAt(0, new THREE.Color()); rings.frustumCulled = false; rings.renderOrder = 4; rings.count = 0;
  world.add(rings);

  // labels (icon style, and upgrade names): canvas sprites, one texture per text
  const labelTex = new Map();
  function texFor(text, color) {
    const key = text + "|" + color;
    let t = labelTex.get(key);
    if (t) return t;
    const c = document.createElement("canvas"), g = c.getContext("2d");
    g.font = "600 44px system-ui, sans-serif";
    const w = Math.ceil(g.measureText(text).width) + 40;
    c.width = w; c.height = 72;
    g.font = "600 44px system-ui, sans-serif";
    g.fillStyle = "rgba(10,14,22,0.82)"; g.beginPath(); g.roundRect(2, 2, w - 4, 68, 18); g.fill();
    g.strokeStyle = color; g.lineWidth = 4; g.stroke();
    g.fillStyle = "#f2f5fa"; g.fillText(text, 20, 51);
    t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
    t.aspect = w / 72;
    labelTex.set(key, t);
    return t;
  }
  const sprites = [];
  let spriteN = 0;
  function sprite(text, color, x, Y, y, h) {
    let s = sprites[spriteN];
    if (!s) {
      s = new THREE.Sprite(new THREE.SpriteMaterial({ depthWrite: false, transparent: true }));
      s.renderOrder = 5; s.frustumCulled = false;
      world.add(s); sprites.push(s);
    }
    spriteN++;
    const tex = texFor(text, color);
    if (s.material.map !== tex) { s.material.map = tex; s.material.needsUpdate = true; }
    s.position.set(x, Y, -y); s.scale.set(h * tex.aspect, h, 1); s.visible = true;
    return s;
  }

  const tmp = new THREE.Object3D(), col = new THREE.Color();
  const hex = (pid) => "#" + (ctx.colors[pid] ?? 0xcccccc).toString(16).padStart(6, "0");
  const shown = (row) => {
    if (state.prodMode === "off") return false;
    const what = row[2];
    if (row[3] === "up" && COSMETIC.test(what)) return false;
    if (state.prodMode === "major") return !MINOR.test(what);
    if (state.prodMode === "focus") return ctx.isFocus(row[1]);
    return true;
  };
  function nameOf(row) { return row[3] === "up" ? prettyUpgrade(row[2]) : ctx.prettyName(row[2]); }

  // rows active at a loop, by host id; start index keeps the scan short (rows are sorted by start)
  let maxLen = 0;
  function activeAt(loop) {
    const out = new Map();
    // rows started before loop - maxLen are all over: binary-search the first that could still be running
    let lo = 0, hi = prod.length;
    const from = loop - maxLen;
    while (lo < hi) { const m = (lo + hi) >> 1; if (prod[m][4] < from) lo = m + 1; else hi = m; }
    for (let i = lo; i < prod.length; i++) {
      const r = prod[i];
      if (r[4] > loop) break;
      const end = r[5] < 0 ? -r[5] : r[5];
      if (loop >= end || !r[1]) continue;
      (out.get(r[1]) || out.set(r[1], []).get(r[1])).push(r);
    }
    return out;
  }

  function drawProduction(loop, now) {
    for (const h of holoMeshes.values()) h.mesh.count = 0;
    rings.count = 0;
    spriteN = 0;
    if (!prod.length || state.prodMode === "off") { hideSprites(); return; }
    const spin = now * 0.0007;
    const active = activeAt(loop);
    for (const [host, rowsAll] of active) {
      const u = ctx.units.get(host);
      if (!u?.pos) continue;
      const rows = rowsAll.filter(shown);
      if (!rows.length) continue;
      const [x, y, Y, r] = u.pos;
      const top = u.top ?? r;
      const pid = rows[0][0];
      col.setHex(ctx.colors[pid] ?? 0xcccccc);
      // construction: a ring around the base, nothing floating (the building itself is there, growing)
      const building = rows.filter((q) => q[3] === "build");
      for (const q of building) ring(x, ctx.toY(ctx.groundAt(x, y)) + 0.12, y, Math.max(1, r * 1.15), progress(q, loop));
      const items = rows.filter((q) => q[3] !== "build").sort((a, b) => a[4] - b[4]);
      if (!items.length) continue;
      const base = Y + top + 0.35;
      if (state.prodStyle === "icon") {
        items.forEach((q, k) => {
          const h = 0.6, sy = base + 0.75 + k * 0.8;
          sprite(nameOf(q), hex(pid), x, sy, y, h);
          ring(x, base + 0.05 + k * 0.02, y, 0.75 + k * 0.28, progress(q, loop));
        });
        continue;
      }
      if (state.prodStyle === "stack") {
        // everything in progress here, stacked; small, the oldest at the bottom
        let sy = base;
        items.forEach((q) => {
          const p = progress(q, loop);
          const hh = holo(q, x, sy, y, 0.8, spin, p);
          ring(x, sy + 0.02, y, 0.62, p);
          sy += hh + 0.25;
        });
        continue;
      }
      // holo: up to two side by side (a reactor makes two at once), bigger
      const show = items.slice(0, 2);
      show.forEach((q, k) => {
        const off = show.length > 1 ? (k ? 0.95 : -0.95) : 0;
        const p = progress(q, loop);
        holo(q, x + off, base, y, 1.35, spin + k, p);
        ring(x + off, base + 0.02, y, 0.9, p);
        if (q[3] === "up") sprite(nameOf(q), hex(pid), x + off, base + 1.8, y, 0.48);
      });
      if (items.length > 2) sprite(`+${items.length - 2}`, hex(pid), x + 1.9, base + 0.6, y, 0.55);
    }
    for (const h of holoMeshes.values()) {
      h.mesh.visible = h.mesh.count > 0;
      if (!h.mesh.count) continue;
      h.mesh.instanceMatrix.needsUpdate = true; h.mesh.instanceColor.needsUpdate = true; h.prog.needsUpdate = true;
      h.mesh.material.uniforms.uTime.value = now / 1000;
    }
    rings.visible = rings.count > 0;
    if (rings.count) { rings.instanceMatrix.needsUpdate = true; rings.instanceColor.needsUpdate = true; ringProg.needsUpdate = true; }
    hideSprites();
  }
  function hideSprites() { for (let i = spriteN; i < sprites.length; i++) sprites[i].visible = false; }
  function progress(q, loop) {
    const end = q[5] < 0 ? -q[5] : q[5];
    return Math.min(1, Math.max(0, (loop - q[4]) / Math.max(1, end - q[4])));
  }
  function ring(x, Y, y, radius, p) {
    if (rings.count >= RING_CAP) return;
    tmp.position.set(x, Y, -y); tmp.rotation.set(0, 0, 0); tmp.scale.setScalar(radius); tmp.updateMatrix();
    rings.setMatrixAt(rings.count, tmp.matrix); rings.setColorAt(rings.count, col);
    ringProg.setX(rings.count, p); rings.count++;
  }
  // one hologram; returns its height
  function holo(q, x, Y, y, size, spin, p) {
    let h = q[3] === "up" ? genericHolo("~chip", chipGeo) : holoFor(q[2]);
    if (!h) h = genericHolo("~gem", gemGeo);
    if (h.mesh.count >= HOLO_CAP) return size;
    const m = h.model;
    // fit within size x size (footprint) and size tall
    const s = size / Math.max(m.height || 1, (m.footprint || 1) * 0.8, 0.5);
    tmp.position.set(x, Y + 0.08 * Math.sin(spin * 2.3), -y);
    tmp.rotation.set(0, spin, 0); tmp.scale.setScalar(s); tmp.updateMatrix();
    h.mesh.setMatrixAt(h.mesh.count, tmp.matrix); h.mesh.setColorAt(h.mesh.count, col);
    h.prog.setX(h.mesh.count, p); h.mesh.count++;
    return (m.height || 1) * s;
  }

  // ------------------------------------------------------------------ stats
  let stats = {};      // pid -> flat [loop, food, cap, minRate, gasRate, workers, army, min, gas] * n
  const NF = 9;
  function statsAt(loop) {
    const out = {};
    for (const [pid, a] of Object.entries(stats)) {
      const n = a.length / NF;
      if (!n) continue;
      let lo = 0, hi = n - 1;
      while (lo < hi) { const m = (lo + hi + 1) >> 1; if (a[m * NF] <= loop) lo = m; else hi = m - 1; }
      const o = lo * NF;
      out[pid] = { food: a[o + 1], cap: a[o + 2], minRate: a[o + 3], gasRate: a[o + 4], workers: a[o + 5], army: a[o + 6],
                   minerals: a[o + 7], gas: a[o + 8] };
    }
    return out;
  }
  function upgradesAt(pid, loop) {
    return (tl?.ups || []).filter((u) => u[0] === +pid && u[2] <= loop).map((u) => prettyUpgrade(u[1]));
  }
  // army value over the game, for the timeline graph: { pid: [[loop, value], ...] }, and the max
  function armySeries() {
    const out = {};
    let max = 1;
    for (const [pid, a] of Object.entries(stats)) {
      const s = [];
      for (let o = 0; o < a.length; o += NF) { s.push([a[o], a[o + 6]]); max = Math.max(max, a[o + 6]); }
      out[pid] = s;
    }
    return { series: out, max };
  }
  // what a building is making at a loop, for the info card
  function producingAt(id, loop) {
    const out = [];
    for (const r of prod) {
      if (r[4] > loop) break;
      const end = r[5] < 0 ? -r[5] : r[5];
      if (r[1] === id && loop < end) out.push({ name: r[3] === "build" ? "Construction" : nameOf(r), progress: progress(r, loop) });
    }
    return out;
  }

  // ids of buildings making something now (for a working glow), cached per loop
  let busyLoop = -1, busySet = new Set();
  function busy(loop) {
    loop = Math.round(loop);
    if (loop === busyLoop) return busySet;
    busyLoop = loop; busySet = new Set();
    if (prod.length) for (const [id, rows] of activeAt(loop)) if (rows.some((r) => r[3] !== "build")) busySet.add(id);
    return busySet;
  }

  // ------------------------------------------------------------------ public
  function set(msg) {
    clear();
    tl = msg;
    prod = (msg.prod || []).slice().sort((a, b) => a[4] - b[4]);
    maxLen = 0;
    for (const r of prod) maxLen = Math.max(maxLen, (r[5] < 0 ? -r[5] : r[5]) - r[4]);
    stats = msg.stats || {};
    // the main observer (most camera moves) stands for the broadcast; others are in "all"
    const obsKeys = Object.keys(msg.cams || {}).filter((k) => k.startsWith("obs")).sort((a, b) => msg.cams[b].length - msg.cams[a].length);
    for (const [key, track] of Object.entries(msg.cams || {})) {
      const obs = key.startsWith("obs");
      const c = obs ? OBS_COLOR : (ctx.colors[+key] ?? 0xcccccc);
      cams.push({ key, track, obs, main: !obs || key === obsKeys[0], cam: makeCam(c, obs ? 0.09 : 0.15, obs ? 0.5 : 0.85) });
    }
  }
  function clear() {
    tl = null; prod = []; stats = {}; busyLoop = -1; busySet = new Set();
    for (const c of cams) c.cam.dispose();
    cams = [];
    for (const h of holoMeshes.values()) h.mesh.count = 0;
    rings.count = 0; spriteN = 0; hideSprites();
  }
  function update(loop, now) {
    for (const c of cams) {
      const on = state.camsMode === "all" || (state.camsMode === "players" && !c.obs);
      const p = on ? camAt(c.track, loop) : null;
      c.cam.mesh.visible = !!p;
      if (p) c.cam.set(p[0], p[1]);
    }
    drawProduction(loop, now);
  }
  const cycle = (k, opts) => { state[k] = opts[(opts.indexOf(state[k]) + 1) % opts.length]; save(k, state[k]); for (const c of cams) c.cam.reset(); return state[k]; };
  return {
    set, clear, update, busy, statsAt, upgradesAt, armySeries, producingAt, prettyUpgrade,
    get loaded() { return !!tl; },
    get hasCams() { return cams.some((c) => !c.obs); },
    get players() { return tl?.players || {}; },
    get state() { return state; },
    cycleCams: () => cycle("camsMode", ["players", "all", "off"]),
    cycleProd: () => cycle("prodMode", ["all", "major", "focus", "off"]),
    cycleStyle: () => cycle("prodStyle", ["holo", "icon", "stack"]),
    setOption(k, v) { state[k] = v; save(k, v); },
  };
}
