import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { setupXR } from "./xr.js";
import { setupCommands } from "./command.js";
import { setupScreen } from "./screen.js";
import { buildModel, mergeModel, makeBoardMaterial, pivotMatrix, modelScale, watchModels } from "./modelkit.js";
import { setupEffects } from "./effects.js";
import { createPlayer } from "./recording.js";
import { setupTimeline } from "./timeline.js";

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
renderer.shadowMap.type = THREE.PCFShadowMap; // soft PCF costs a lot more per pixel, which matters on the Quest
const PERF = params.has("perf");
// switches for tracking down rendering problems on the headset
const SHADOWS = params.get("shadows") || "on";          // on | alt | off
const LOD = params.get("lod") || "auto";                // auto | near (always full detail) | far (always cheap)
if (SHADOWS === "off") renderer.shadowMap.enabled = false;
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
const units = new Map(); // id -> { pos: [x, y, Y, r, cat] } as last drawn (picking, tooltips)
let current = []; // rows of the latest frame
let markers = [];  // timeline markers from the bridge: { loop, kind: "fight"|"expand", label, player, value }

// Smooth motion: frames arrive ~8x a second, unevenly. Keep the last few and draw a moment in the past
// (about 1.5 frame intervals), blending between the two frames either side of it. The pause costs
// ~0.2 s of lag but never stalls or jerks when a frame shows up late.
const snaps = [];          // { loop, at, rows, pos: Map id -> [x, y, z, facing] }
let dispLoop = 0;          // the game loop being drawn
let loopRate = 0;          // game loops per ms, measured
let interval = 125;        // ms between frames, measured
let renderDt = 16, renderAt = performance.now();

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
    // tall screens (phones) need to stand further back to fit the board's width
    const k = Math.max(1, 1.05 / Math.max(0.3, camera.aspect));
    camera.position.set(0, size * 0.85 * k, size * 0.75 * k);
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
// round miniature bases (LOOK.bases === "round"): a dark disc and a team-coloured rim under each ground unit
layers.base = makeLayer(up(new THREE.CylinderGeometry(0.96, 1, 0.12, 28), 0.06), { roughness: 0.8, color: 0x26282d });
layers.baseRim = makeLayer(up(new THREE.CylinderGeometry(1.012, 1.016, 0.055, 28, 1, true), 0.06), { roughness: 0.5, side: THREE.DoubleSide, emissive: 0x111111 });
layers.base.castShadow = false; layers.baseRim.castShadow = false;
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
// the look (modelkit.js LOOKS): painted miniatures by default; variants for the prototypes menu (prototypes.html)
const lsGet = (k, d) => { try { return localStorage.getItem("sc2." + k) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem("sc2." + k, v); } catch { /* private mode */ } };
const LOOK = {
  look: params.get("look") || lsGet("look", "painted"),          // painted | classic
  team: params.get("team") || lsGet("team", "panels"),           // panels | trim | full
  chunky: (params.get("chunky") ?? lsGet("chunky", "0")) === "1",
  bases: params.get("bases") || lsGet("bases", "none"),          // none | round
  outline: (params.get("outline") ?? lsGet("outline", "0")) === "1", // ink outlines (one more draw per model)
  anim: (params.get("anim") ?? lsGet("anim", "1")) !== "0",      // walk bob, hover, working glow
};
let lastModels = null;
function outlineMaterial(h) {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide, uniforms: { uW: { value: 0.022 * Math.max(0.6, Math.min(h, 6)) } },
    vertexShader: "uniform float uW; void main() { vec3 p = position + normal * uW; gl_Position = projectionMatrix * viewMatrix * modelMatrix * instanceMatrix * vec4(p, 1.0); }",
    fragmentShader: "void main() { gl_FragColor = vec4(0.05, 0.05, 0.06, 1.0); }",
  });
}
let modelTypes = {};              // SC2 unit type name -> model name
const modelLayers = new Map();    // model name -> { model, meshes: [{ mesh, team }] }
function rebuildModels(arg) {
  lastModels = arg;
  const { index, specs } = arg, errors = [...arg.errors];
  for (const { all, holo } of modelLayers.values()) {
    for (const { mesh, outline } of all) { world.remove(mesh); if (outline) { world.remove(outline); outline.material.dispose(); } mesh.geometry.dispose(); mesh.dispose(); }
    holo?.geometry.dispose();
  }
  modelLayers.clear();
  modelTypes = index?.types || {};
  for (const [name, spec] of Object.entries(specs)) {
    let model;
    try { model = buildModel(spec, { chunky: LOOK.chunky }); } catch (e) { errors.push(e.message); continue; }
    let far;
    try { far = buildModel(spec, { lod: 1, chunky: LOOK.chunky }); } catch { far = model; }
    // two meshes per model: full detail for units you're close to, a cheap one for the rest.
    // Models with pivots (a tank's turret) get one more mesh per pivot, turned on its own each frame.
    const all = [];
    const makeEntry = (m, groups) => {
      const geometry = mergeModel({ ...m, groups }, LOOK);
      geometry.setAttribute("aTint", new THREE.InstancedBufferAttribute(new Float32Array(MODEL_CAP * 4), 4).setUsage(THREE.DynamicDrawUsage));
      const mesh = new THREE.InstancedMesh(geometry, makeBoardMaterial(LOOK), MODEL_CAP);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.setColorAt(0, white);
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.count = 0; mesh.visible = false;
      world.add(mesh);
      const e = { mesh, tint: geometry.attributes.aTint };
      all.push(e);
      return e;
    };
    const meshes = [model, far].map((m) => {
      if (!m.pivots) return makeEntry(m, m.groups);
      const body = makeEntry(m, m.pivots[0].name ? [] : m.pivots[0].groups);
      body.pivots = m.pivots.filter((pv) => pv.name).map((pv) => ({ ...makeEntry(m, pv.groups), at: pv.at, aim: pv.aim, name: pv.name }));
      return body;
    });
    // ink outline: the same instances drawn again, back faces pushed out along the normals, in near-black
    if (LOOK.outline) for (const L of all) {
      const o = new THREE.InstancedMesh(L.mesh.geometry, outlineMaterial(model.height), MODEL_CAP);
      o.instanceMatrix = L.mesh.instanceMatrix;
      o.frustumCulled = false; o.count = 0; o.visible = false;
      world.add(o);
      L.outline = o;
    }
    // holograms (production) want the whole model in one piece
    const holo = model.pivots ? { geometry: mergeModel(far, LOOK) } : null;
    for (const m of new Set([model, far])) {
      m.groups.forEach((g) => g.geometry.dispose());
      m.pivots?.forEach((pv) => pv.groups.forEach((g) => g.geometry.dispose()));
    }
    modelLayers.set(name, { model, meshes, all, holo, hi: meshes[0], lo: meshes[1] });
  }
  const el = document.getElementById("modelerr");
  if (el) el.textContent = errors.length ? "Model errors: " + errors.join(" · ") : "";
  if (errors.length) console.warn("model errors", errors);
}
function setLook(k, v) {
  LOOK[k] = v; lsSet(k, typeof v === "boolean" ? (v ? "1" : "0") : v);
  if (lastModels) rebuildModels(lastModels);
}
function updateLookButtons() {
  const b = (id) => document.getElementById(id);
  b("lklook").textContent = `Look: ${LOOK.look}`;
  b("lkteam").textContent = `Team: ${LOOK.team}`;
  b("lkbases").textContent = `Bases: ${LOOK.bases === "round" ? "round" : "off"}`;
  b("lkchunky").textContent = `Chunky: ${LOOK.chunky ? "on" : "off"}`;
  b("lkoutline").textContent = `Ink: ${LOOK.outline ? "on" : "off"}`;
}
{
  const next = (opts, v) => opts[(opts.indexOf(v) + 1) % opts.length];
  const b = (id) => document.getElementById(id);
  b("lklook").onclick = () => { setLook("look", next(["painted", "classic"], LOOK.look)); updateLookButtons(); };
  b("lkteam").onclick = () => { setLook("team", next(["panels", "trim", "full"], LOOK.team)); updateLookButtons(); };
  b("lkbases").onclick = () => { setLook("bases", LOOK.bases === "round" ? "none" : "round"); updateLookButtons(); };
  b("lkchunky").onclick = () => { setLook("chunky", !LOOK.chunky); updateLookButtons(); };
  b("lkoutline").onclick = () => { setLook("outline", !LOOK.outline); updateLookButtons(); };
  updateLookButtons();
}
watchModels(rebuildModels, { bridge: !new URLSearchParams(location.search).has("rec") && !document.querySelector('meta[name="sc2-mode"]') });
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

// pick the pair of frames either side of dispLoop
function framePair() {
  const n = snaps.length;
  if (!n) return null;
  let i = n - 1;
  while (i > 0 && snaps[i - 1].loop > dispLoop) i--;
  const b = snaps[i], a = snaps[Math.max(0, i - 1)];
  const t = b.loop > a.loop ? Math.min(1, Math.max(0, (dispLoop - a.loop) / (b.loop - a.loop))) : 1;
  return { a, b, t };
}
function advanceClock(now) {
  if (!snaps.length) return;
  const latest = snaps[snaps.length - 1];
  const target = latest.loop + loopRate * (now - latest.at - interval * 1.5);
  dispLoop += loopRate * renderDt;
  dispLoop += (target - dispLoop) * 0.08;
  dispLoop = Math.min(latest.loop, Math.max(snaps[0].loop, dispLoop));
  // events are queued on the frame they arrived with; play them when the drawn clock reaches it
  while (pending.length && pending[0].loop <= dispLoop) playEvents(pending.shift());
}

const hiPos = new THREE.Vector3(), camLocal = new THREE.Vector3();
const flashes = new Map(); // id -> time the hit flash ends
const LOD_NEAR = 0.012;    // unit radius / distance above which the full-detail model is used

let lastRenderAt = 0;
function render() {
  const now = performance.now();
  const dtSec = Math.min(0.1, (now - (lastRenderAt || now)) / 1000);
  lastRenderAt = now;
  renderDt = Math.min(100, now - renderAt); renderAt = now;
  advanceClock(now);
  for (const k in layers) layers[k].count = 0;
  for (const { all } of modelLayers.values()) for (const { mesh } of all) mesh.count = 0;
  const pair = framePair();
  // camera position in SC2 world-group coords, and how big one world unit is in metres (LOD test)
  world.updateWorldMatrix(true, false);
  camera.getWorldPosition(camLocal);
  world.worldToLocal(camLocal);
  const rows = pair ? pair.b.rows : [];
  updateCamOutline(pair);
  const t = pair ? pair.t : 1;
  const busy = tline.busy(dispLoop);

  // geysers with a refinery built on them are hidden so the vent doesn't poke through the model
  const covered = new Set();
  for (const row of rows)
    if (row[2] >= 1 && row[2] <= 15 && GAS_BUILDING.test(types[row[1]]?.[0] || "")) covered.add(Math.round(row[3]) + "," + Math.round(row[4]));
  for (const row of rows) {
    const id = row[0];
    if (covered.size && covered.has(Math.round(row[3]) + "," + Math.round(row[4])) && category(row) === "geyser") continue;
    const pb = pair.b.pos.get(id), pa = pair.a.pos.get(id) || pb;
    const [fx, fy, fz, ff] = pa, [tx, ty, tz, tf] = pb;
    const jump = Math.abs(tx - fx) + Math.abs(ty - fy) > 12; // warp-in, unload, blink across the map
    const k = jump ? 1 : t;
    const x = fx + (tx - fx) * k, y = fy + (ty - fy) * k;
    let z = fz + (tz - fz) * k;
    const facing = lerpAngle(ff, tf, k);
    const [, type, owner, , , , , r0, hp, rawFlags] = row;
    const flags = noSnapshots() ? rawFlags & ~FLAG.SNAPSHOT : rawFlags;
    const r = Math.max(0.3, r0);
    const cat = category(row);
    if (cat === "air") z = Math.max(z, groundAt(x, y) + 3);
    const Y = toY(z);
    let u = units.get(id);
    if (!u) units.set(id, (u = {}));
    u.pos = [x, y, Y, r, cat];
    const flash = flashes.has(id) ? Math.max(0, (flashes.get(id) - now) / 140) : 0;
    if (flash <= 0 && flashes.has(id)) flashes.delete(id);
    if (selected.has(id)) {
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
    let bob = 0, lean = 0;
    if (LOOK.anim && owner >= 1 && owner <= 15) {
      if (cat === "ground") {
        // a stepping bob while moving (speed from the two frames either side)
        const dl = pair.b.loop - pair.a.loop;
        const v = dl > 0 ? Math.hypot(tx - fx, ty - fy) / dl : 0;          // cells per game loop
        if (v > 0.01 && !jump) { bob = Math.abs(Math.sin(dispLoop * 0.55 + id * 1.7)) * Math.min(0.12, r * 0.25); lean = Math.min(0.18, v * 2.2); }
      } else if (cat === "air") bob = Math.sin(now * 0.0021 + id * 2.3) * 0.12;
    }
    if (LOOK.bases === "round" && cat === "ground" && owner >= 1 && owner <= 15 && !(flags & FLAG.BURROWED)) {
      const br = r * 1.05;
      tmp.position.y = Y; tmp.scale.set(br, 1, br); tmp.rotation.set(0, 0, 0); tmp.updateMatrix();
      const B = layers.base, R = layers.baseRim;
      if (B.count < MAX_INSTANCES) {
        B.setMatrixAt(B.count, tmp.matrix); B.setColorAt(B.count, white); B.count++;
        R.setMatrixAt(R.count, tmp.matrix); R.setColorAt(R.count, color); R.count++;
      }
      tmp.position.y = Y + 0.12;
    }
    tmp.position.y += bob;
    tmp.rotation.set(0, facing, 0);
    const mf = (cat === "struct" || cat === "air" || cat === "ground") ? modelFor(type) : null;
    const ml = mf?.ml;
    if (ml) {
      // team parts take the player colour (instanceColor), the rest a neutral tint (aTint)
      tint.setHex(0xffffff);
      if (flags & FLAG.BUILDING) tint.setHex(0xe8f4ff);
      if (flags & FLAG.CLOAKED) tint.lerp(dark, 0.5);
      if (flags & FLAG.SNAPSHOT) tint.multiplyScalar(0.5);
      const s = modelScale(ml.model, r) * (mf.opt.scale || 1);
      let sy = s * (mf.opt.scaleY || 1) * ((flags & FLAG.BUILDING) ? 0.55 : 1);
      if (flags & FLAG.BURROWED) sy *= 0.25;
      // units face their heading (model front = +Z), leaning into a run; buildings stay square to the grid
      if (ml.model.kind === "unit") { tmp.rotation.set(0, facing + Math.PI / 2, 0, "YXZ"); tmp.rotation.x = lean; }
      else tmp.rotation.set(0, 0, 0);
      tmp.scale.set(s, sy, s);
      tmp.updateMatrix();
      // near or far version, by how big the unit looks from the camera
      const d = Math.hypot(camLocal.x - x, camLocal.y - Y, camLocal.z + y) || 1e-6;
      const L = LOD === "near" ? ml.hi : LOD === "far" ? ml.lo
        : (r * Math.max(1, ml.model.footprint / 3)) / d > LOD_NEAR ? ml.hi : ml.lo;
      const mesh = L.mesh;
      if (mesh.count < MODEL_CAP) {
        mesh.setMatrixAt(mesh.count, tmp.matrix); mesh.setColorAt(mesh.count, color);
        // a building that's making something glows softly (from the replay's production timeline)
        const work = LOOK.anim && cat === "struct" && busy.has(id) ? 0.06 + 0.05 * Math.sin(now * 0.004 + id) : 0;
        L.tint.setXYZW(mesh.count, tint.r, tint.g, tint.b, Math.max(flash, work));
        mesh.count++;
        if (L.pivots) {
          // turrets turn toward what the unit is shooting (its reported target, or the attacker we guessed
          // for the damage), and drift back to the front when it stops
          let want = 0;
          const tid = row[10] || aimAt.get(id)?.to;
          const tu = tid && units.get(tid);
          if (tu?.pos && (row[10] || aimAt.get(id).until > now)) {
            const a = Math.atan2(tu.pos[0] - x, -(tu.pos[1] - y)) - tmp.rotation.y;
            want = Math.atan2(Math.sin(a), Math.cos(a));
          }
          let cur = u.turret ?? 0;
          let dlt = Math.atan2(Math.sin(want - cur), Math.cos(want - cur));
          cur += Math.sign(dlt) * Math.min(Math.abs(dlt), dtSec * 3.2);
          u.turret = cur;
          for (const P of L.pivots) {
            if (P.mesh.count >= MODEL_CAP) continue;
            pivotMatrix(P.at, LOOK.anim ? cur : 0, pivotM).premultiply(tmp.matrix);
            P.mesh.setMatrixAt(P.mesh.count, pivotM); P.mesh.setColorAt(P.mesh.count, color);
            P.tint.setXYZW(P.mesh.count, tint.r, tint.g, tint.b, flash);
            P.mesh.count++;
          }
        }
      }
      top = ml.model.height * tmp.scale.y;
    } else {
    if (flash > 0) color.lerp(white, flash * 0.7);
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
      N.setMatrixAt(N.count, tmp.matrix); N.setColorAt(N.count, noseColor.copy(color).lerp(white, 0.3)); N.count++;
    }
    u.top = top;
    if (owner >= 1 && owner <= 8 && hp < 0.995) { // health bar
      const bw = Math.max(1, r * 2) * hp;
      tmp.position.set(x - (Math.max(1, r * 2) - bw) / 2, Y + top + (cat === "air" ? 0.6 : 0.5), -y);
      tmp.rotation.set(0, 0, 0); tmp.scale.set(bw, 1, 1); tmp.updateMatrix();
      const B = layers.bar;
      color.setHSL(0.33 * hp, 0.85, 0.5);
      B.setMatrixAt(B.count, tmp.matrix); B.setColorAt(B.count, color); B.count++;
    }
  }
  tline.update(dispLoop, now);
  for (const k in layers) {
    const L = layers[k];
    L.visible = L.count > 0;
    if (!L.count) continue;
    L.instanceMatrix.needsUpdate = true;
    if (L.instanceColor) L.instanceColor.needsUpdate = true;
  }
  // empty meshes are hidden so they cost nothing (not even a skipped draw in each pass and eye)
  for (const { all } of modelLayers.values()) for (const { mesh, tint: tA, outline } of all) {
    if (outline) { outline.count = mesh.count; outline.visible = mesh.count > 0; }
    mesh.visible = mesh.count > 0;
    if (!mesh.count) continue;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.instanceColor.needsUpdate = true;
    tA.needsUpdate = true;
  }
}
const noseColor = new THREE.Color();

// Replays run with fog disabled, yet SC2 still marks most of the other player's units as snapshots
// ("last seen"). Everything in a replay is live, so ignore the flag there (and in recordings of them).
const noSnapshots = () => meta?.source === "replay";

// ---------------------------------------------------------------- the observed player's in-game camera
// SC2 reports where the camera looks (a ground point), not its footprint, so this is the default
// view's footprint around it: a trapezoid, wider at the far (top) edge. Approximate.
const CAM_SHAPE = [[-12, -9], [12, -9], [16.5, 13], [-16.5, 13]];
const camMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.65, depthWrite: false, side: THREE.DoubleSide });
const camGeo = new THREE.BufferGeometry();
const CAM_STEPS = 18, CAM_PTS = CAM_STEPS * 4;
camGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(CAM_PTS * 2 * 3), 3).setUsage(THREE.DynamicDrawUsage));
{ const idx = []; for (let i = 0; i < CAM_PTS; i++) { const a = i * 2, b = ((i + 1) % CAM_PTS) * 2; idx.push(a, a + 1, b, b, a + 1, b + 1); } camGeo.setIndex(idx); }
const camOutline = new THREE.Mesh(camGeo, camMat);
camOutline.frustumCulled = false; camOutline.visible = false; camOutline.renderOrder = 2;
world.add(camOutline);
let showCam = params.get("cam") !== "0";
const camAt = [NaN, NaN];
function updateCamOutline(pair) {
  const a = pair?.a.cam, b = pair?.b.cam;
  camOutline.visible = showCam && !!b && !!map && !tline.hasCams;
  if (!camOutline.visible) return;
  const t = pair.t, cx = a ? a[0] + (b[0] - a[0]) * t : b[0], cy = a ? a[1] + (b[1] - a[1]) * t : b[1];
  if (Math.abs(cx - camAt[0]) < 0.01 && Math.abs(cy - camAt[1]) < 0.01) return;
  camAt[0] = cx; camAt[1] = cy;
  const pts = [];
  for (let e = 0; e < 4; e++) {
    const [x0, y0] = CAM_SHAPE[e], [x1, y1] = CAM_SHAPE[(e + 1) % 4];
    for (let k = 0; k < CAM_STEPS; k++) { const f = k / CAM_STEPS; pts.push([cx + x0 + (x1 - x0) * f, cy + y0 + (y1 - y0) * f]); }
  }
  const pos = camGeo.attributes.position, W = 0.13;
  pts.forEach(([x, y], i) => {
    const [px, py] = pts[(i + CAM_PTS - 1) % CAM_PTS], [nx, ny] = pts[(i + 1) % CAM_PTS];
    let dx = nx - px, dy = ny - py; const l = Math.hypot(dx, dy) || 1; dx /= l; dy /= l;
    const Y = toY(groundAt(x, y)) + 0.35;
    pos.setXYZ(i * 2, x - dy * W, Y, -(y + dx * W));
    pos.setXYZ(i * 2 + 1, x + dy * W, Y, -(y - dx * W));
  });
  pos.needsUpdate = true;
}

// ---------------------------------------------------------------- timeline: every player's camera, production, stats
const tline = setupTimeline({
  world, toY, groundAt, units, colors: PLAYER_COLORS, prettyName: (n) => prettyName(n),
  modelByName: (n) => { const m = modelTypes[n]; return m ? modelLayers.get(typeof m === "string" ? m : m.model) : null; },
  isFocus: (id) => selected.has(id) || xr.card?.id === id || cmd.tipId === id,
});
const byId = (id) => document.getElementById(id);
const kfmt = (v) => (v >= 1000 ? (v / 1000).toFixed(1) + "k" : String(v));
function statLine(st) {
  return st ? `${st.food}/${st.cap} supply · ${st.workers} workers · army ${kfmt(st.army)} · ${kfmt(st.minRate)}/${kfmt(st.gasRate)} income` : "";
}
// army value over the game under the timeline slider, one line per player
function drawArmyGraph() {
  const c = byId("army");
  if (!c) return;
  const dur = meta?.duration || 0;
  const { series, max } = tline.armySeries();
  c.hidden = !dur || !Object.keys(series).length;
  if (c.hidden) return;
  const w = (c.width = c.clientWidth * devicePixelRatio || 300), h = (c.height = 34 * devicePixelRatio);
  const g = c.getContext("2d");
  g.clearRect(0, 0, w, h);
  for (const [pid, s] of Object.entries(series)) {
    const col = "#" + (PLAYER_COLORS[pid] ?? 0xcccccc).toString(16).padStart(6, "0");
    g.beginPath();
    s.forEach(([l, v], i) => { const x = (l / dur) * w, y = h - 2 - (v / max) * (h - 4); i ? g.lineTo(x, y) : g.moveTo(x, y); });
    g.strokeStyle = col; g.lineWidth = 1.5 * devicePixelRatio; g.stroke();
    g.lineTo((s[s.length - 1]?.[0] / dur) * w, h); g.lineTo((s[0]?.[0] / dur) * w, h); g.closePath();
    g.globalAlpha = 0.12; g.fillStyle = col; g.fill(); g.globalAlpha = 1;
  }
}
addEventListener("resize", () => drawArmyGraph());
function updateTlButtons() {
  const st = tline.state;
  byId("tlcams").textContent = `Cameras: ${st.camsMode}`;
  byId("tlprod").textContent = `Production: ${st.prodMode === "focus" ? "selected" : st.prodMode}`;
  byId("tlstyle").textContent = `Style: ${st.prodStyle === "holo" ? "hologram" : st.prodStyle}`;
  byId("tlctl").hidden = !tline.loaded;
}
byId("tlcams").onclick = () => { tline.cycleCams(); updateTlButtons(); };
byId("tlprod").onclick = () => { tline.cycleProd(); updateTlButtons(); };
byId("tlstyle").onclick = () => { tline.cycleStyle(); updateTlButtons(); };

// ---------------------------------------------------------------- unit details (info card)
const details = new Map(); // id -> { hp:[cur,max], shield, energy, orders:[{name,progress}], build, workers, cargo, resources, at }
let inspectAt = 0;
function inspect(ids) {
  const now = performance.now();
  if (now - inspectAt < 1000 || !ids.length) return;
  inspectAt = now;
  send({ cmd: "inspect", ids });
}
const prettyName = (n) => (n || "Unknown").replace(/(Sieged|Burrowed|Flying|Lowered|Uprooted|AP|AG|MP)$/, (m) => " (" + m.toLowerCase() + ")")
  .replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
function unitInfo(id) {
  const row = (snaps[snaps.length - 1]?.rows || current).find((r) => r[0] === id);
  if (!row) return null;
  const [, type, owner, , , , , , hp, rawFlags] = row;
  const flags = noSnapshots() ? rawFlags & ~FLAG.SNAPSHOT : rawFlags;
  const t = types[type] || ["Unknown", 0];
  const p = meta?.players?.find((q) => q.id === owner);
  const d = details.get(id);
  const producing = tline.loaded ? tline.producingAt(id, dispLoop) : [];
  return { id, name: prettyName(t[0]), structure: !!t[1], owner, ownerName: p ? p.name : owner === 16 ? "Neutral" : "", producing,
           color: "#" + (PLAYER_COLORS[owner] ?? 0x9aa3b2).toString(16).padStart(6, "0"), hp, flags,
           detail: d && performance.now() - d.at < 4000 ? d : null };
}

// ---------------------------------------------------------------- combat effects
const fx = setupEffects(world);
const pending = []; // per-frame events waiting for the drawn clock: { loop, fires, hits, deaths }
const fxColor = new THREE.Color(), fxA = new THREE.Vector3(), fxB = new THREE.Vector3();
const TRACER = { 1: 0xff8a6a, 2: 0x8ec5ff, 3: 0x8cffb0, 4: 0xffe08a };
// a point on a unit (as last drawn) in world-group coords: chest height
function unitPoint(id, out, h = 0.5) {
  const u = units.get(id);
  if (!u?.pos) return null;
  const [x, y, Y, r] = u.pos;
  return out.set(x, Y + Math.min(u.top ?? r, r * 2) * h, -y);
}
const aimAt = new Map();   // unit id -> { to: what it's shooting, until } (turrets aim at it)
const pivotM = new THREE.Matrix4();
const fxStats = { frames: 0, fires: 0, hits: 0, guessed: 0, deaths: 0, tracers: 0 };
function playEvents(ev) {
  const now = performance.now();
  fxStats.frames++; fxStats.fires += ev.fires.length; fxStats.hits += ev.hits.length; fxStats.deaths += ev.deaths.length;
  fxStats.guessed += ev.hits.filter((h) => h[1]).length;
  const hit = new Set();
  for (const [from, to, owner] of ev.fires) {
    aimAt.set(from, { to, until: now + 2500 });
    if (!unitPoint(from, fxA) || !unitPoint(to, fxB)) continue;
    fxColor.setHex(TRACER[owner] ?? 0xffffff);
    if (fxA.distanceTo(fxB) < 2.2) fx.spark(fxB, fxColor, 0.45);  // melee
    else { fx.tracer(fxA, fxB, fxColor); fxStats.tracers++; }
    hit.add(to);
  }
  for (const [id, by] of ev.hits) {
    flashes.set(id, now + 140);
    if (hit.has(id) || !by) continue;
    // nobody reported shooting it (enemy units don't report targets): streak from the likely attacker
    aimAt.set(by, { to: id, until: now + 2500 });
    const o = ev.owner.get(by) ?? 0;
    if (!unitPoint(by, fxA) || !unitPoint(id, fxB)) continue;
    fxColor.setHex(TRACER[o] ?? 0xffffff);
    if (fxA.distanceTo(fxB) < 2.2) fx.spark(fxB, fxColor, 0.45); else { fx.tracer(fxA, fxB, fxColor); fxStats.tracers++; }
  }
  for (const d of ev.deaths) {
    fxColor.setHex(PLAYER_COLORS[d.owner] ?? 0xcccccc);
    fxA.set(d.x, d.Y + d.r * 0.5, -d.y);
    fx.death(fxA, d.r, fxColor, d.air, toY(groundAt(d.x, d.y)));
  }
}
// what happened between the previous frame and this one
function frameEvents(prev, msg) {
  const fires = [], hits = [], deaths = [], owner = new Map();
  const prevRows = new Map(prev.rows.map((r) => [r[0], r]));
  const armed = [];
  for (const row of msg.units) {
    const [id, type, own, x, y, , , r, hp, flags, target = 0, cd = 0] = row;
    owner.set(id, own);
    const p = prevRows.get(id);
    if (!p) continue;
    if (target && cd > (p[11] ?? 0) + 0.01) fires.push([id, target, own]);  // weapon cooldown restarted: it fired
    if (own >= 1 && own <= 8 && hp < p[8] - 0.004) hits.push([id, 0, x, y, own]);
    if (own >= 1 && own <= 8 && !types[type]?.[1] && (noSnapshots() || !(flags & FLAG.SNAPSHOT)) && !/^(SCV|Probe|Drone|MULE|Larva|Overlord|Observer)/.test(types[type]?.[0] || ""))
      armed.push([id, own, x, y, r]);
  }
  // guess an attacker for damage nobody claimed: the nearest armed enemy within 9 cells
  for (const h of hits) {
    let best = 0, bd = 81;
    for (const [aid, ao, ax, ay] of armed) {
      if (ao === h[4]) continue;
      const d = (ax - h[2]) ** 2 + (ay - h[3]) ** 2;
      if (d < bd) { bd = d; best = aid; }
    }
    h[1] = best;
  }
  const dead = new Set(msg.dead || []);
  for (const id of dead) {
    const p = prevRows.get(id), u = units.get(id);
    if (!p || p[2] < 1 || p[2] > 8) continue;
    const [x, y, Y, r, cat] = u?.pos || [p[3], p[4], toY(p[5]), p[7], "ground"];
    deaths.push({ owner: p[2], x, y, Y, r, air: cat === "air" });
  }
  return { loop: msg.loop, fires, hits: hits.map((h) => [h[0], h[1]]), deaths, owner };
}

// ---------------------------------------------------------------- HUD
const $ = (id) => document.getElementById(id);
function updateHud() {
  $("eco").textContent = eco ? `⛏ ${eco[0]}   ⛽ ${eco[1]}   ◼ ${eco[2]}/${eco[3]}` : "";
  $("sel").textContent = selected.size ? `${selected.size} selected` : (meta?.you ? "nothing selected" : "");
  $("clock").textContent = (() => { const s = Math.floor(lastLoop / LOOPS_PER_SEC); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; })();
  $("pillclock").textContent = $("clock").textContent;
  if (!meta) return;
  const counts = {};
  for (const row of current) {
    const o = row[2]; if (o < 1 || o > 8) continue;
    const c = (counts[o] ??= { units: 0, structs: 0 });
    (types[row[1]]?.[1] ? c.structs++ : c.units++);
  }
  const stats = tline.loaded ? tline.statsAt(lastLoop) : {};
  $("players").innerHTML = meta.players.map((p) => {
    const c = counts[p.id] || { units: 0, structs: 0 };
    const sw = "#" + (PLAYER_COLORS[p.id] ?? 0xcccccc).toString(16).padStart(6, "0");
    const st = stats[p.id];
    return `<div class="row"><span class="sw" style="background:${sw}"></span><span class="pname">${esc(p.name)} <span class="cnt">${esc(p.race || "")}</span></span><span class="cnt">${c.units}u · ${c.structs}b</span></div>` +
      (st ? `<div class="stat">${esc(statLine(st))}</div>` : "");
  }).join("");
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// ---------------------------------------------------------------- network
let ws;
function connect() {
  ws = new WebSocket(WS_URL);
  ws.onopen = () => { $("status").textContent = `connected · ${WS_URL}`; $("status").className = "ok"; if (typeof screen !== "undefined") screen.onOpen(); };
  ws.onclose = () => { $("status").textContent = `disconnected · retrying ${WS_URL}`; $("status").className = "bad"; setTimeout(connect, 1500); };
  ws.onmessage = (ev) => onMessage(JSON.parse(ev.data));
}
// ?rec plays a recording (web/recordings) in the browser: no bridge, no SC2. ?rec=<file> picks one.
// a static copy (build_static.py) marks itself with <meta name="sc2-mode" content="recordings">
const REC = params.get("rec") ?? (document.querySelector('meta[name="sc2-mode"]')?.content === "recordings" ? "" : null);
let player = null;
const TOUCH = matchMedia("(pointer: coarse)").matches;
if (REC !== null) document.body.classList.add("rec");
// the panel folds down on phones (the ▾ button); starts folded there
if (matchMedia("(max-width: 640px)").matches) document.body.classList.add("hudmin");
$("hudtoggle").onclick = () => { const min = document.body.classList.toggle("hudmin"); $("hudtoggle").textContent = min ? "▾" : "▴"; };
// minimize the panel to a pill (play/pause, clock, open) and back
$("hudmini").onclick = () => document.body.classList.add("hudicon");
$("pillopen").onclick = () => document.body.classList.remove("hudicon");
// ?at=12000 (game loop) or ?at=10:30 (game time) starts a recording there
const toLoop = (v) => { const [m, sec] = String(v).split(":").map(Number); return Math.round((m * 60 + (sec || 0)) * LOOPS_PER_SEC); };
async function startRecording() {
  $("status").textContent = "loading recordings…"; $("status").className = "";
  try {
    const list = await fetch("recordings/index.json", { cache: "no-store" }).then((r) => r.json());
    if (!list.length) throw new Error("recordings/index.json is empty");
    player = createPlayer({ deliver: onMessage, list, base: "recordings/",
                            onStatus: (t, loading) => { $("status").textContent = t; $("status").className = "ok"; document.body.classList.toggle("loading", !!loading); } });
    await player.open(list.find((e) => e.file === REC)?.file || list[0].file);   // index.json is newest first
    const at = params.get("at");
    if (at) player.send({ cmd: "seek", loop: at.includes(":") ? toLoop(at) : Math.round(+at) });
  } catch (e) {
    $("status").textContent = "recording: " + e.message; $("status").className = "bad";
  }
}
function onMessage(msg) {
    if (msg.type === "rtc" || msg.type === "hello") { if (typeof screen !== "undefined") screen.onMessage(msg); return; }
    switch (msg.type) {
      case "meta":
        if (msg.replay !== meta?.replay || msg.source !== meta?.source) { tline.clear(); drawArmyGraph(); updateTlButtons(); }
        meta = msg; $("mapname").textContent = msg.map; updateHud();
        cmd.applyMouseMode();
        $("help").textContent = msg.you
          ? "Left-drag: select · right-click: move/attack · A: attack-move · S: stop · Ctrl+A: army · Space+drag or middle-drag: orbit · scroll: zoom"
          : TOUCH ? "Drag to orbit · two fingers to pan and zoom · tap a unit for info" : "Drag to orbit · right-drag to pan · scroll to zoom";
        document.querySelectorAll("#controls [data-speed], #pause").forEach((b) => (b.hidden = !!msg.realtime));
        $("timeline").hidden = msg.source !== "replay";
        $("timeline").max = msg.duration || 1;
        drawMarks();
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
      case "reset": units.clear(); current = []; snaps.length = 0; pending.length = 0; fx.clear(); details.clear(); break;
      case "markers": markers = msg.markers || []; drawMarks(); break;
      case "timeline": tline.set(msg); drawArmyGraph(); updateTlButtons(); updateHud(); break;
      case "state":
        paused = msg.paused; speed = msg.speed;
        $("pause").textContent = msg.paused ? "Play" : "Pause";
        $("pillplay").textContent = msg.paused ? "▶" : "❚❚";
        document.querySelectorAll("[data-speed]").forEach((b) => b.classList.toggle("on", +b.dataset.speed === msg.speed));
        break;
      case "frame": {
        const now = performance.now();
        const pos = new Map();
        for (const row of msg.units) pos.set(row[0], [row[3], row[4], row[5], row[6]]);
        const last = snaps[snaps.length - 1];
        const dl = last ? msg.loop - last.loop : 0;
        if (last && (dl < 0 || dl > LOOPS_PER_SEC * 30)) { snaps.length = 0; pending.length = 0; fx.clear(); }  // seek / restart
        const prev = snaps[snaps.length - 1];
        if (prev) {
          const dt = now - prev.at;
          if (dt > 5 && dt < interval * 4 && dl > 0) {     // a long gap (paused, loading) isn't a rate sample
            interval += (Math.min(500, dt) - interval) * 0.2;
            const r = dl / dt;
            loopRate = loopRate ? loopRate + (r - loopRate) * 0.3 : r;
          } else if (dl > 0 && !loopRate) loopRate = dl / Math.max(30, dt);
          if (dl > 0) pending.push(frameEvents(prev, msg));
        }
        snaps.push({ loop: msg.loop, at: now, rows: msg.units, pos, cam: msg.cam || null });
        if (msg.detail) for (const [id, d] of Object.entries(msg.detail)) details.set(+id, { ...d, at: now });
        while (snaps.length > 6) snaps.shift();
        if (snaps.length === 1) dispLoop = msg.loop;
        for (const id of units.keys()) if (!pos.has(id)) units.delete(id);
        current = msg.units;
        eco = msg.eco || null;
        lastLoop = msg.loop;
        if (!scrubbing) $("timeline").value = msg.loop;
        if (!player && !$("status").textContent.startsWith("connected")) { $("status").textContent = `connected · ${WS_URL}`; $("status").className = "ok"; }
        updateHud();
        break;
      }
    }
}
const send = (o) => (player ? player.send(o) : ws?.readyState === 1 && ws.send(JSON.stringify(o)));
const fmtLoop = (loop) => { const s = Math.floor(loop / LOOPS_PER_SEC); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
function drawMarks() {
  const el = $("marks");
  if (!el) return;
  const dur = meta?.duration || 0;
  el.hidden = meta?.source !== "replay" || !markers.length || !dur;
  el.innerHTML = markers.map((m, i) => {
    const sw = m.kind === "expand" ? "#" + (PLAYER_COLORS[m.player] ?? 0xcccccc).toString(16).padStart(6, "0") : "";
    const size = m.kind === "fight" ? Math.round(6 + Math.min(5, Math.sqrt(m.value) / 20)) : 6;
    const label = m.label.replace(/P(\d)/g, (_, n) => meta?.players?.find((p) => p.id === +n)?.name || "P" + n);
    return `<button class="mk ${m.kind}" data-i="${i}" style="left:${(100 * m.loop / dur).toFixed(2)}%;--s:${size}px;${sw ? `--c:${sw}` : ""}" title="${fmtLoop(m.loop)} · ${esc(label)}"></button>`;
  }).join("");
}
$("marks")?.addEventListener("click", (e) => { const m = markers[+e.target.dataset.i]; if (m) send({ cmd: "seek", loop: m.loop }); });
$("pause").onclick = () => send({ cmd: "pause" });
$("pillplay").onclick = () => send({ cmd: "pause" });
$("restart").onclick = () => send({ cmd: "restart" });
let scrubbing = false;
$("timeline").addEventListener("input", () => { scrubbing = true; const s = Math.floor($("timeline").value / LOOPS_PER_SEC); $("clock").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; });
$("timeline").addEventListener("change", () => { scrubbing = false; send({ cmd: "seek", loop: +$("timeline").value }); });
$("replays").addEventListener("change", () => { send({ cmd: "load", path: $("replays").value }); $("status").textContent = "loading replay…"; });
document.querySelectorAll("[data-speed]").forEach((b) => (b.onclick = () => send({ cmd: "speed", value: +b.dataset.speed })));
if (REC !== null) startRecording(); else connect();

const cmd = setupCommands({
  renderer, camera, world, controls, selected, units, send, scene, inspect: (ids) => inspect(ids), unitInfo: (id) => unitInfo(id),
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
  inspect, unitInfo,
  unitPos: (id) => { const u = units.get(id); return u?.pos ? Object.assign([...u.pos], { top: u.top }) : null; },
  toggleCam: () => { if (tline.hasCams) { const m = tline.cycleCams(); updateTlButtons(); return m !== "off"; } showCam = !showCam; camAt[0] = NaN; return showCam; },
  get camShown() { return tline.hasCams ? tline.state.camsMode !== "off" : showCam; },
  timeline: {
    get loaded() { return tline.loaded; }, get state() { return tline.state; },
    cycleProd: () => { const v = tline.cycleProd(); updateTlButtons(); return v; },
    cycleStyle: () => { const v = tline.cycleStyle(); updateTlButtons(); return v; },
    cycleCams: () => { const v = tline.cycleCams(); updateTlButtons(); return v; },
    armySeries: () => tline.armySeries(),
  },
  onXR: (on) => {
    screen.onXR(on);
    // in XR, three.js passes camera.near/far to the headset as depthNear/depthFar (metres): 5 mm lets you lean right in
    camera.near = on ? 0.005 : 0.02; camera.far = on ? 100 : 2000; camera.updateProjectionMatrix();
    document.body.classList.toggle("xr", on); sun.shadow.mapSize.set(on ? 1024 : 2048, on ? 1024 : 2048); sun.shadow.map?.dispose(); sun.shadow.map = null; },
});

// AR on a phone: the 2D panel's own controls for the session
$("xrexit").onclick = () => xr.exit();
$("xrplace").onclick = () => { xr.placeAgain(); document.body.classList.add("hudicon"); };
$("xrtilt").onclick = () => { xr.setTilt(!xr.tilt); $("xrtilt").textContent = `Tilt: ${xr.tilt ? "on" : "off"}`; };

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
    replays: replayList, currentReplay: meta?.replay || null, markers, perf: PERF ? perfStats : null,
    playerName: (id) => meta?.players?.find((p) => p.id === id)?.name || "P" + id,
    players: (meta?.players || []).map((p) => ({ ...p, ...(counts[p.id] || { units: 0, structs: 0 }),
      stats: tline.loaded ? tline.statsAt(lastLoop)[p.id] || null : null, statLine: tline.loaded ? statLine(tline.statsAt(lastLoop)[p.id]) : "",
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
  fx.update(performance.now());
  // shadows: every frame by default. ?shadows=alt refreshes them every other frame in the headset
  // (suspected of flickering on the Quest, so opt-in only); ?shadows=off turns them off.
  if (SHADOWS === "alt" && xr.presenting) { renderer.shadowMap.autoUpdate = false; if ((frameNo & 1) === 0) renderer.shadowMap.needsUpdate = true; }
  else renderer.shadowMap.autoUpdate = true;
  frameNo++;
  renderer.render(scene, camera);
  if (PERF) trackPerf();
});
let frameNo = 0;
const perfStats = { fps: 0, calls: 0, tris: 0, ms: 0 };
let perfFrames = 0, perfAt = performance.now(), perfWorst = 0, perfPrev = performance.now();
function trackPerf() {
  const now = performance.now();
  perfWorst = Math.max(perfWorst, now - perfPrev); perfPrev = now;
  perfFrames++;
  if (now - perfAt < 1000) return;
  perfStats.fps = Math.round(perfFrames * 1000 / (now - perfAt));
  perfStats.ms = Math.round(perfWorst);
  perfStats.calls = renderer.info.render.calls; perfStats.tris = renderer.info.render.triangles;
  perfFrames = 0; perfAt = now; perfWorst = 0;
  const el = $("perf");
  if (el) { el.hidden = false; el.textContent = `${perfStats.fps} fps · worst ${perfStats.ms} ms · ${perfStats.calls} draws · ${(perfStats.tris / 1000).toFixed(0)}k tris`; }
}
window.__sc2 = { tline, fx, fxStats, snaps, get dispLoop() { return dispLoop; }, get markers() { return markers; }, perfStats, renderer, scene, units, layers, board, xr, cmd, screen, groundWorldY, selected, camera, world, controls, modelLayers, get types() { return types; }, get current() { return current; }, get map() { return map; }, hudInfo }; // for debugging
