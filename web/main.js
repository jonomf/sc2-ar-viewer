import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { setupXR } from "./xr.js";
import { setupCommands } from "./command.js";
import { setupScreen } from "./screen.js";
import { buildModel, makeMaterial, modelScale, watchModels, TEAM_MAT } from "./modelkit.js";

if (new URLSearchParams(location.search).has("emulate")) { // desktop WebXR emulation (Meta IWER, Quest 3 profile)
  const { XRDevice, metaQuest3 } = await import("./vendor/iwer.module.js");
  const dev = new XRDevice(metaQuest3);
  dev.installRuntime({ forceInstall: true });
  dev.position.set(0, 1.6, 0.3);
  window.__iwer = dev;
}

// ---------------------------------------------------------------- config
const params = new URLSearchParams(location.search);
const WS_URL = params.get("ws") || `${location.protocol === "https:" ? "wss" : "ws"}://${location.host || "localhost:8080"}/ws`;
const VSCALE = parseFloat(params.get("vscale") || "1.5"); // vertical exaggeration
const LOOPS_PER_SEC = 22.4;
const FLAG = { FLYING: 1, BURROWED: 2, BUILDING: 4, SNAPSHOT: 8, CLOAKED: 16 };
const PLAYER_COLORS = { 1: 0xe5484d, 2: 0x3b82f6, 3: 0x2fbf71, 4: 0xd6a72e, 16: 0x9aa3b2 };
const MAX_INSTANCES = 4000;

// ---------------------------------------------------------------- scene
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b0d12);
// near plane kept tiny so you can push the camera right up against the terrain and units
const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 0.02, 2000);
camera.position.set(0, 140, 140);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI * 0.48;

scene.add(new THREE.HemisphereLight(0xcfd8ff, 0x2a2418, 1.1));
const sun = new THREE.DirectionalLight(0xfff2dd, 2.2);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.bias = -0.0005;
scene.add(sun, sun.target);

const board = new THREE.Group(); // the tabletop: moved/scaled as a whole in XR
scene.add(board);
const world = new THREE.Group(); // everything in SC2 coords lives here (centred inside board)
board.add(world);
let mapSize = 150;
const sunDir = new THREE.Vector3(-0.4, 0.9, 0.3);
let sunScale = -1;
function updateSun() {
  board.updateWorldMatrix(true, false);
  const s = new THREE.Vector3().setFromMatrixScale(board.matrixWorld).x;
  const c = new THREE.Vector3().setFromMatrixPosition(board.matrixWorld);
  sun.target.position.copy(c);
  sun.position.copy(sunDir).multiplyScalar(mapSize * s).add(c);
  if (Math.abs(s - sunScale) > 1e-6) {
    sunScale = s;
    const sc = sun.shadow.camera, half = mapSize * 0.75 * s;
    sc.left = sc.bottom = -half; sc.right = sc.top = half; sc.near = 0.01 * mapSize * s; sc.far = mapSize * 3 * s;
    sc.updateProjectionMatrix();
  }
}

addEventListener("resize", () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

// ---------------------------------------------------------------- state
let types = {};
let map = null; // {w,h,heights(Uint8Array),pathing,base,...}
let terrainMesh = null;
let meta = null;
let lastLoop = 0;
let replayList = [];
let eco = null;
const units = new Map(); // id -> {from:[x,y,z,f], to:[...], row}
let current = []; // rows of the latest frame
let frameAt = performance.now();
let frameDur = 125;

const decode = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hgt = (v) => -16 + (32 * v) / 255;

function groundAt(x, y) {
  if (!map) return 0;
  const xi = Math.min(map.w - 1, Math.max(0, x | 0));
  const yi = Math.min(map.h - 1, Math.max(0, y | 0));
  return hgt(map.heights[yi * map.w + xi]);
}
const toY = (z) => (z - (map ? map.base : 0)) * VSCALE;
// world-space height of the terrain under a world (x, z) point (board kept level, e.g. room scale)
const _gv = new THREE.Vector3();
function groundWorldY(wx, wz) {
  if (!map) return 0;
  world.updateWorldMatrix(true, false);
  world.worldToLocal(_gv.set(wx, 0, wz));
  const lx = _gv.x, lz = _gv.z;
  return world.localToWorld(_gv.set(lx, toY(groundAt(lx, -lz)), lz)).y;
}

// ---------------------------------------------------------------- terrain
function buildTerrain(m) {
  const w = m.w, h = m.h;
  const heights = decode(m.height), pathing = decode(m.pathing), placement = decode(m.placement);
  const [px0, py0, px1, py1] = m.playable;
  const x0 = Math.max(0, Math.floor(px0) - 1), x1 = Math.min(w, Math.ceil(px1) + 1);
  const y0 = Math.max(0, Math.floor(py0) - 1), y1 = Math.min(h, Math.ceil(py1) + 1);
  const inPlay = (x, y) => x >= px0 && x < px1 && y >= py0 && y < py1;

  let base = Infinity, top = -Infinity;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    if (!pathing[y * w + x] || !inPlay(x, y)) continue;
    const v = hgt(heights[y * w + x]);
    base = Math.min(base, v); top = Math.max(top, v);
  }
  if (!isFinite(base)) { base = 0; top = 1; }
  map = { w, h, heights, pathing, placement, base, top, playable: m.playable };

  const floor = toY(base) - 1.5; // bottom of the board: a little below the lowest walkable ground
  const H = (x, y) => (x < x0 || y < y0 || x >= x1 || y >= y1) ? null : Math.max(floor, toY(hgt(heights[y * w + x])));
  const lowC = new THREE.Color(0x4f4a3f), highC = new THREE.Color(0xb3a888);
  const rampC = new THREE.Color(0x8f8670), cliffC = new THREE.Color(0x30333b), voidC = new THREE.Color(0x15181e);
  const cellColor = (x, y) => {
    const i = y * w + x;
    if (!inPlay(x, y)) return voidC.clone();
    if (!pathing[i] && !placement[i]) return cliffC.clone().multiplyScalar(0.9 + 0.2 * ((hgt(heights[i]) - base) / (top - base + 1e-6)));
    const t = Math.min(1, Math.max(0, (hgt(heights[i]) - base) / (top - base + 1e-6)));
    const c = lowC.clone().lerp(highC, t);
    if (!placement[i]) c.lerp(rampC, 0.35);
    if ((x + y) & 1) c.multiplyScalar(0.96);
    return c;
  };

  const pos = [], col = [];
  const quad = (a, b, c, d, color) => { // a,b,c,d counter-clockwise seen from the front
    for (const p of [a, b, c, a, c, d]) { pos.push(...p); col.push(color.r, color.g, color.b); }
  };
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const hy = H(x, y), c = cellColor(x, y);
    // top face (three: X = x, Z = -y)
    quad([x, hy, -y], [x + 1, hy, -y], [x + 1, hy, -(y + 1)], [x, hy, -(y + 1)], c);
    const wall = c.clone().multiplyScalar(0.62);
    // east neighbour
    const he = H(x + 1, y) ?? floor;
    if (he !== hy) {
      if (hy > he) quad([x + 1, he, -y], [x + 1, he, -(y + 1)], [x + 1, hy, -(y + 1)], [x + 1, hy, -y], wall);
      else quad([x + 1, hy, -(y + 1)], [x + 1, hy, -y], [x + 1, he, -y], [x + 1, he, -(y + 1)], cellColor(Math.min(x + 1, w - 1), y).multiplyScalar(0.62));
    }
    // north neighbour (y+1 => more negative Z)
    const hn = H(x, y + 1) ?? floor;
    if (hn !== hy) {
      if (hy > hn) quad([x, hn, -(y + 1)], [x + 1, hn, -(y + 1)], [x + 1, hy, -(y + 1)], [x, hy, -(y + 1)], wall.clone().multiplyScalar(1.15));
      else quad([x + 1, hy, -(y + 1)], [x, hy, -(y + 1)], [x, hn, -(y + 1)], [x + 1, hn, -(y + 1)], cellColor(x, Math.min(y + 1, h - 1)).multiplyScalar(0.7));
    }
    // west / south edges of the bounding box
    if (x === x0) quad([x, floor, -y], [x, floor, -(y + 1)], [x, hy, -(y + 1)], [x, hy, -y], c.clone().multiplyScalar(0.5));
    if (y === y0) quad([x + 1, floor, -y], [x, floor, -y], [x, hy, -y], [x + 1, hy, -y], c.clone().multiplyScalar(0.5));
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
  geo.computeVertexNormals();
  if (terrainMesh) { world.remove(terrainMesh); terrainMesh.geometry.dispose(); }
  terrainMesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.95, metalness: 0, side: THREE.DoubleSide, flatShading: true }));
  terrainMesh.receiveShadow = true;
  world.add(terrainMesh);

  // centre the playable area on the origin and frame it
  const cx = (px0 + px1) / 2, cy = (py0 + py1) / 2, size = Math.max(px1 - px0, py1 - py0);
  world.position.set(-cx, -floor, cy); // board origin = centre of the board's underside
  const resized = Math.abs(size - mapSize) > 0.5;
  mapSize = size; sunScale = -1;
  if (!xr.presenting) {
    controls.target.set(0, 0, 0);
    camera.position.set(0, size * 0.85, size * 0.75);
  } else if (resized) board.scale.setScalar(0.9 / size);
}

// ---------------------------------------------------------------- unit meshes
function makeLayer(geometry, opts = {}) {
  const mesh = new THREE.InstancedMesh(geometry, new THREE.MeshStandardMaterial({
    roughness: 0.55, metalness: 0.1, ...opts }), MAX_INSTANCES);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.castShadow = true; mesh.receiveShadow = true;
  mesh.count = 0;
  mesh.frustumCulled = false;
  world.add(mesh);
  return mesh;
}
const up = (g, y) => { g.translate(0, y, 0); return g; };
const layers = {
  ground: makeLayer(up(new THREE.CylinderGeometry(0.7, 1, 1, 14), 0.5)),
  struct: makeLayer(up(new THREE.BoxGeometry(1, 1, 1), 0.5)),
  air: makeLayer(new THREE.OctahedronGeometry(1)),
  mineral: makeLayer(up(new THREE.OctahedronGeometry(1, 0), 0.7), { emissive: 0x0b4c66, roughness: 0.25 }),
  geyser: makeLayer(up(new THREE.CylinderGeometry(1, 1.15, 0.6, 12), 0.3), { emissive: 0x0d3a12 }),
  rock: makeLayer(up(new THREE.DodecahedronGeometry(1), 0.5), { roughness: 1 }),
  bar: makeLayer(new THREE.BoxGeometry(1, 0.18, 0.18), { roughness: 1 }),
};
layers.bar.castShadow = false;
layers.sel = makeLayer(new THREE.RingGeometry(0.82, 1, 28).rotateX(-Math.PI / 2), { roughness: 1, emissive: 0x1f7a3a });
layers.sel.castShadow = false;
const selColor = new THREE.Color(0x45e27a);
const selected = new Set();
// the unit's "nose" so facing reads at a glance
const noseGeo = new THREE.ConeGeometry(0.35, 0.8, 8);
noseGeo.rotateZ(-Math.PI / 2); noseGeo.translate(1.05, 0.55, 0);
layers.nose = makeLayer(noseGeo);

function category(row) {
  const [, type, owner, , , , , , , flags] = row;
  const t = types[type] || ["", 0];
  if (owner === 16 || owner === 0) {
    if (/Mineral/i.test(t[0])) return "mineral";
    if (/Geyser|Vespene/i.test(t[0])) return "geyser";
    return "rock";
  }
  if (flags & FLAG.FLYING) return "air";
  return t[1] ? "struct" : "ground";
}

// ---------------------------------------------------------------- building models (web/models/*.json, hot-reloaded)
const MODEL_CAP = 512;
let modelTypes = {};              // SC2 unit type name -> model name
const modelLayers = new Map();    // model name -> { model, meshes: [{ mesh, team }] }
function rebuildModels({ index, specs, errors }) {
  for (const { meshes } of modelLayers.values())
    for (const { mesh } of meshes) { world.remove(mesh); mesh.geometry.dispose(); mesh.material.dispose(); mesh.dispose(); }
  modelLayers.clear();
  modelTypes = index?.types || {};
  for (const [name, spec] of Object.entries(specs)) {
    let model;
    try { model = buildModel(spec); } catch (e) { errors.push(e.message); continue; }
    const meshes = model.groups.map(({ mat, geometry }) => {
      const mesh = new THREE.InstancedMesh(geometry, makeMaterial(mat), MODEL_CAP);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.count = 0;
      world.add(mesh);
      return { mesh, team: mat === TEAM_MAT };
    });
    modelLayers.set(name, { model, meshes });
  }
  const el = document.getElementById("modelerr");
  if (el) el.textContent = errors.length ? "Model errors: " + errors.join(" · ") : "";
  if (errors.length) console.warn("model errors", errors);
}
watchModels(rebuildModels);
// index.json "types" values are a model name, or { "model": name, "scaleY": 0.35, "scale": 1.2 } for per-type tweaks
const NO_OPT = {};
function modelFor(typeId) {
  const m = modelTypes[types[typeId]?.[0]];
  if (!m) return null;
  const ml = modelLayers.get(typeof m === "string" ? m : m.model);
  return ml ? { ml, opt: typeof m === "string" ? NO_OPT : m } : null;
}

const tmp = new THREE.Object3D();
const color = new THREE.Color();
const tint = new THREE.Color();
const GAS_BUILDING = /^(Refinery|Assimilator|Extractor)/;
const white = new THREE.Color(0xffffff), dark = new THREE.Color(0x0b0d12);
const lerpAngle = (a, b, t) => { let d = ((b - a + Math.PI) % (2 * Math.PI)) - Math.PI; if (d < -Math.PI) d += 2 * Math.PI; return a + d * t; };

function render() {
  const t = Math.min(1, (performance.now() - frameAt) / frameDur);
  for (const k in layers) layers[k].count = 0;
  for (const { meshes } of modelLayers.values()) for (const { mesh } of meshes) mesh.count = 0;

  // geysers with a refinery built on them are hidden so the vent doesn't poke through the model
  const covered = new Set();
  for (const row of current)
    if (row[2] >= 1 && row[2] <= 15 && GAS_BUILDING.test(types[row[1]]?.[0] || "")) covered.add(Math.round(row[3]) + "," + Math.round(row[4]));
  for (const row of current) {
    const u = units.get(row[0]);
    if (!u) continue;
    if (covered.size && covered.has(Math.round(row[3]) + "," + Math.round(row[4])) && category(row) === "geyser") continue;
    const [fx, fy, fz, ff] = u.from, [tx, ty, tz, tf] = u.to;
    const x = fx + (tx - fx) * t, y = fy + (ty - fy) * t;
    let z = fz + (tz - fz) * t;
    const facing = lerpAngle(ff, tf, t);
    const [, type, owner, , , , , r0, hp, flags] = row;
    const r = Math.max(0.3, r0);
    const cat = category(row);
    if (cat === "air") z = Math.max(z, groundAt(x, y) + 3);
    const Y = toY(z);
    u.pos = [x, y, Y, r, cat];
    if (selected.has(row[0])) {
      tmp.position.set(x, (cat === "air" ? toY(groundAt(x, y)) : Y) + 0.08, -y);
      tmp.rotation.set(0, 0, 0); tmp.scale.setScalar(r * 1.35 + 0.15); tmp.updateMatrix();
      const S = layers.sel;
      S.setMatrixAt(S.count, tmp.matrix); S.setColorAt(S.count, selColor); S.count++;
    }

    color.setHex(PLAYER_COLORS[owner] ?? 0xcccccc);
    if (cat === "mineral") color.setHex(0x5fd3ff);
    if (cat === "geyser") color.setHex(0x4cc35a);
    if (cat === "rock") color.setHex(0x6f6a60);
    if (flags & FLAG.BUILDING) color.lerp(white, 0.45);
    if (flags & FLAG.CLOAKED) color.lerp(dark, 0.5);
    if (flags & FLAG.SNAPSHOT) color.multiplyScalar(0.5);

    tmp.position.set(x, Y, -y);
    tmp.rotation.set(0, facing, 0);
    let top = 1;
    const mf = (cat === "struct" || cat === "air" || cat === "ground") ? modelFor(type) : null;
    const ml = mf?.ml;
    if (ml) {
      // instanced building model: team parts take the player colour, the rest a neutral tint
      tint.setHex(0xffffff);
      if (flags & FLAG.BUILDING) tint.setHex(0xe8f4ff);
      if (flags & FLAG.CLOAKED) tint.lerp(dark, 0.5);
      if (flags & FLAG.SNAPSHOT) tint.multiplyScalar(0.5);
      const s = modelScale(ml.model, r) * (mf.opt.scale || 1);
      let sy = s * (mf.opt.scaleY || 1) * ((flags & FLAG.BUILDING) ? 0.55 : 1);
      if (flags & FLAG.BURROWED) sy *= 0.25;
      // units face their heading (model front = +Z); buildings stay square to the grid
      tmp.rotation.set(0, ml.model.kind === "unit" ? facing + Math.PI / 2 : 0, 0);
      tmp.scale.set(s, sy, s);
      tmp.updateMatrix();
      for (const { mesh, team } of ml.meshes) {
        if (mesh.count >= MODEL_CAP) continue;
        mesh.setMatrixAt(mesh.count, tmp.matrix); mesh.setColorAt(mesh.count, team ? color : tint); mesh.count++;
      }
      top = ml.model.height * tmp.scale.y;
    } else {
    switch (cat) {
      case "ground": tmp.scale.set(r, r * 1.5 + 0.2, r); top = r * 1.5 + 0.2; if (flags & FLAG.BURROWED) tmp.scale.y *= 0.2; break;
      case "struct": tmp.scale.set(r * 1.6, r * 0.7 + 0.5, r * 1.6); tmp.rotation.y = 0; top = r * 0.7 + 0.5; break;
      case "air": tmp.scale.set(r, r * 0.55, r); top = r * 0.6; break;
      case "mineral": tmp.scale.set(r * 0.9, r * 1.2, r * 0.6); tmp.rotation.y = 0.4; break;
      case "geyser": tmp.scale.set(r * 0.85, 1, r * 0.85); break;
      case "rock": tmp.scale.setScalar(r * 0.8); break;
    }
    tmp.updateMatrix();
    const L = layers[cat];
    L.setMatrixAt(L.count, tmp.matrix); L.setColorAt(L.count, color); L.count++;
    }

    if (!ml && (cat === "ground" || cat === "air")) { // facing nose
      tmp.scale.set(r, r, r);
      if (cat === "air") tmp.position.y -= r * 0.55;
      tmp.updateMatrix();
      const N = layers.nose;
      N.setMatrixAt(N.count, tmp.matrix); N.setColorAt(N.count, color.clone().lerp(white, 0.3)); N.count++;
    }
    if (owner >= 1 && owner <= 8 && hp < 0.995) { // health bar
      const bw = Math.max(1, r * 2) * hp;
      tmp.position.set(x - (Math.max(1, r * 2) - bw) / 2, Y + top + (cat === "air" ? 0.6 : 0.5), -y);
      tmp.rotation.set(0, 0, 0); tmp.scale.set(bw, 1, 1); tmp.updateMatrix();
      const B = layers.bar;
      color.setHSL(0.33 * hp, 0.85, 0.5);
      B.setMatrixAt(B.count, tmp.matrix); B.setColorAt(B.count, color); B.count++;
    }
  }
  for (const k in layers) {
    layers[k].instanceMatrix.needsUpdate = true;
    if (layers[k].instanceColor) layers[k].instanceColor.needsUpdate = true;
  }
  for (const { meshes } of modelLayers.values()) for (const { mesh } of meshes) {
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }
}

// ---------------------------------------------------------------- HUD
const $ = (id) => document.getElementById(id);
function updateHud() {
  $("eco").textContent = eco ? `⛏ ${eco[0]}   ⛽ ${eco[1]}   ◼ ${eco[2]}/${eco[3]}` : "";
  $("sel").textContent = selected.size ? `${selected.size} selected` : (meta?.you ? "nothing selected" : "");
  $("clock").textContent = (() => { const s = Math.floor(lastLoop / LOOPS_PER_SEC); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; })();
  if (!meta) return;
  const counts = {};
  for (const row of current) {
    const o = row[2]; if (o < 1 || o > 8) continue;
    const c = (counts[o] ??= { units: 0, structs: 0 });
    (types[row[1]]?.[1] ? c.structs++ : c.units++);
  }
  $("players").innerHTML = meta.players.map((p) => {
    const c = counts[p.id] || { units: 0, structs: 0 };
    const sw = "#" + (PLAYER_COLORS[p.id] ?? 0xcccccc).toString(16).padStart(6, "0");
    return `<div class="row"><span class="sw" style="background:${sw}"></span><span class="pname">${esc(p.name)} <span class="cnt">${esc(p.race || "")}</span></span><span class="cnt">${c.units}u · ${c.structs}b</span></div>`;
  }).join("");
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// ---------------------------------------------------------------- network
let ws;
function connect() {
  ws = new WebSocket(WS_URL);
  ws.onopen = () => { $("status").textContent = `connected · ${WS_URL}`; $("status").className = "ok"; if (typeof screen !== "undefined") screen.onOpen(); };
  ws.onclose = () => { $("status").textContent = `disconnected · retrying ${WS_URL}`; $("status").className = "bad"; setTimeout(connect, 1500); };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "rtc" || msg.type === "hello") { if (typeof screen !== "undefined") screen.onMessage(msg); return; }
    switch (msg.type) {
      case "meta":
        meta = msg; $("mapname").textContent = msg.map; updateHud();
        cmd.applyMouseMode();
        $("help").textContent = msg.you
          ? "Left-drag: select · right-click: move/attack · A: attack-move · S: stop · Ctrl+A: army · Space+drag or middle-drag: orbit · scroll: zoom"
          : "Drag to orbit · right-drag to pan · scroll to zoom";
        document.querySelectorAll("#controls [data-speed], #pause").forEach((b) => (b.hidden = !!msg.realtime));
        $("timeline").hidden = msg.source !== "replay";
        $("timeline").max = msg.duration || 1;
        $("replays").hidden = msg.source !== "replay";
        if (msg.replay) { const o = [...$("replays").options].find((o) => o.value.endsWith(msg.replay)); if (o) $("replays").value = o.value; }
        break;
      case "replays": {
        replayList = msg.replays;
        const sel = $("replays");
        sel.innerHTML = msg.replays.map((r) => `<option value="${esc(r.path)}">${esc(r.name)}</option>`).join("");
        sel.hidden = !msg.replays.length;
        if (meta?.replay) sel.value = msg.replays.find((r) => r.path.endsWith(meta.replay))?.path || sel.value;
        break;
      }
      case "seeking": $("status").textContent = "seeking…"; break;
      case "error": $("eco").innerHTML = `<span class="err">${esc(msg.message)}</span>`; break;
      case "result": $("eco").textContent = "Game over: " + Object.entries(msg.results).map(([k, v]) => `P${k} ${v}`).join(", "); break;
      case "types": types = msg.types; break;
      case "map": buildTerrain(msg); break;
      case "reset": units.clear(); current = []; break;
      case "state":
        paused = msg.paused; speed = msg.speed;
        $("pause").textContent = msg.paused ? "Play" : "Pause";
        document.querySelectorAll("[data-speed]").forEach((b) => b.classList.toggle("on", +b.dataset.speed === msg.speed));
        break;
      case "frame": {
        const now = performance.now();
        frameDur = Math.max(30, Math.min(500, now - frameAt || msg.dt * 1000));
        frameAt = now;
        const seen = new Set();
        for (const row of msg.units) {
          const id = row[0]; seen.add(id);
          const to = [row[3], row[4], row[5], row[6]];
          const u = units.get(id);
          if (u) {
            const jump = Math.hypot(to[0] - u.to[0], to[1] - u.to[1]) > 12; // e.g. warp / unload
            u.from = jump ? to : u.to; u.to = to;
          } else units.set(id, { from: to, to });
        }
        for (const id of units.keys()) if (!seen.has(id)) units.delete(id);
        current = msg.units;
        eco = msg.eco || null;
        lastLoop = msg.loop;
        if (!scrubbing) $("timeline").value = msg.loop;
        if (!$("status").textContent.startsWith("connected")) { $("status").textContent = `connected · ${WS_URL}`; $("status").className = "ok"; }
        updateHud();
        break;
      }
    }
  };
}
const send = (o) => ws?.readyState === 1 && ws.send(JSON.stringify(o));
$("pause").onclick = () => send({ cmd: "pause" });
$("restart").onclick = () => send({ cmd: "restart" });
let scrubbing = false;
$("timeline").addEventListener("input", () => { scrubbing = true; const s = Math.floor($("timeline").value / LOOPS_PER_SEC); $("clock").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; });
$("timeline").addEventListener("change", () => { scrubbing = false; send({ cmd: "seek", loop: +$("timeline").value }); });
$("replays").addEventListener("change", () => { send({ cmd: "load", path: $("replays").value }); $("status").textContent = "loading replay…"; });
document.querySelectorAll("[data-speed]").forEach((b) => (b.onclick = () => send({ cmd: "speed", value: +b.dataset.speed })));
connect();

const cmd = setupCommands({
  renderer, camera, world, controls, selected, units, send, scene,
  meta: () => meta, types: () => types, current: () => current, terrain: () => terrainMesh,
});
const screen = setupScreen({ scene, renderer, send });
if (ws?.readyState === 1) screen.onOpen();
const SPEEDS = [0.5, 1, 2, 4, 8];
let speed = 1, paused = false;
const xr = setupXR({
  renderer, scene, board, camera, cmd, selected, world, screen, groundWorldY,
  mapSize: () => mapSize,
  send,
  cycleSpeed: () => send({ cmd: "speed", value: SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length] }),
  hudInfo,
  seekBy: (sec) => { if (meta?.source === "replay") send({ cmd: "seek", loop: Math.max(0, Math.round(lastLoop + sec * LOOPS_PER_SEC)) }); },
  seekTo: (loop) => { if (meta?.source === "replay") send({ cmd: "seek", loop: Math.max(0, Math.round(loop)) }); },
  loadReplay: (path) => send({ cmd: "load", path }),
  togglePause: () => send({ cmd: "pause" }),
  onXR: (on) => {
    screen.onXR(on);
    // in XR, three.js passes camera.near/far to the headset as depthNear/depthFar (metres): 5 mm lets you lean right in
    camera.near = on ? 0.005 : 0.02; camera.far = on ? 100 : 2000; camera.updateProjectionMatrix();
    document.body.classList.toggle("xr", on); sun.shadow.mapSize.set(on ? 1024 : 2048, on ? 1024 : 2048); sun.shadow.map?.dispose(); sun.shadow.map = null; },
});

function hudInfo() {
  const counts = {};
  for (const row of current) {
    const o = row[2]; if (o < 1 || o > 8) continue;
    const c = (counts[o] ??= { units: 0, structs: 0 });
    (types[row[1]]?.[1] ? c.structs++ : c.units++);
  }
  const s = Math.floor(lastLoop / LOOPS_PER_SEC);
  return {
    map: meta?.map, paused, speed, clock: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`,
    loop: lastLoop, duration: meta?.duration || 0, source: meta?.source, realtime: !!meta?.realtime,
    replays: replayList, currentReplay: meta?.replay || null,
    players: (meta?.players || []).map((p) => ({ ...p, ...(counts[p.id] || { units: 0, structs: 0 }),
      color: "#" + (PLAYER_COLORS[p.id] ?? 0xcccccc).toString(16).padStart(6, "0") })),
  };
}

renderer.setAnimationLoop((t, frame) => {
  if (!xr.presenting) controls.update();
  xr.update(frame);
  cmd.update();
  screen.update();
  updateSun();
  render();
  renderer.render(scene, camera);
});
window.__sc2 = { units, layers, board, xr, cmd, screen, groundWorldY, selected, camera, world, controls, modelLayers, get types() { return types; }, get current() { return current; }, get map() { return map; }, hudInfo }; // for debugging
