// Building models from JSON part specs, shared by the board (main.js) and the preview page (models.html).
// The same specs are meant to be read by a Blender (bpy) script later for the final, detailed GLBs.
//
// ---------------------------------------------------------------------------------------------
// SPEC FORMAT  (web/models/<name>.json)
//   Units are map cells (1 = one SC2 grid cell). +Y up, origin at the centre of the footprint on
//   the ground, the front faces +Z (toward the default camera).
//   {
//     "name": "headquarters",
//     "kind": "building" | "unit",    // units turn to face their heading on the board (front = +Z)
//     "group": "terran-building",     // groups the model viewer's list
//     "footprint": 5,                 // cells across; the board scales the model to each unit's size
//     "radius": 0.375,                // optional: the SC2 radius it was designed at (units); else footprint/2 + 0.25
//     "extends": "headquarters",      // optional: start from another model's parts (variants)
//     "hide": ["roof vents"],         // optional, with extends: drop these named parts from the base
//     "pivots": { "turret": { "at": [0, 0.7, 0] } },  // optional: named parts that turn on their own around "at"
//                                     // (the board aims them at what the unit is shooting)
//     "notes": "free text",
//     "parts": [ PART, ... ],         // built in Three.js AND Blender
//     "detail": [ PART, ... ]         // Blender-only extras (cutouts, greebles); Three.js skips these
//   }
//   PART:
//     "shape": "box" | "wedge" | "cylinder" | "cone" | "torus" | "sphere"
//     "pos":  [x, y, z]               // centre of the part (y = height of its centre)
//     "rot":  [rx, ry, rz]            // degrees, applied X then Y then Z
//     box / wedge:   "size": [w, h, d]  (wedge slopes down toward +Z: full height at the back, 0 at the front)
//     cylinder/cone: "radius", "height", optional "radiusTop" (cylinder), "segments" (default 16)
//     torus:         "radius", "tube", "segments"
//     sphere:        "radius", "segments"
//     "mat":   "hull" | "dark" | "metal" | "team" | "glass" | "light" | "hazard" | "vent" | "glow"
//              | "flesh" | "carapace" | "chitin" | "bio"   (organic)
//              | "gold" | "ivory" | "psi" | "void" | "voidglow"   (crystalline)
//     "scale": [sx, sy, sz]           // stretch the shape in its own axes (e.g. sphere -> ellipsoid), before rotating
//     "bevel": 0.05                   // rounded edges (boxes in Three.js; everything in Blender)
//     "mirror": "x" | "z" | "xz"      // also place a mirrored copy (or three)
//     "repeat": { "count": 4, "step": [dx, dy, dz] }   // a row of copies
//     "radial": 4                     // copies spun around the Y axis (count includes the original)
//     "pivot": "turret"               // this part belongs to that pivot (see "pivots" above)
//     "name":  "optional label"
// ---------------------------------------------------------------------------------------------
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

// base colours; "team" is white so the instance colour (player colour) shows through
export const MATERIALS = {
  hull:   { color: 0x9aa1aa, roughness: 0.6,  metalness: 0.2 },
  dark:   { color: 0x40454d, roughness: 0.75, metalness: 0.15 },
  metal:  { color: 0x8a919b, roughness: 0.45, metalness: 0.35 },
  team:   { color: 0xffffff, roughness: 0.5,  metalness: 0.1 },
  glass:  { color: 0x1d2a33, roughness: 0.15, metalness: 0.1, emissive: 0xffb04a, emissiveIntensity: 0.85 },  // lit amber windows, never confused with team blue
  light:  { color: 0xfff1c4, roughness: 0.3,  metalness: 0,   emissive: 0xffd26a, emissiveIntensity: 1.6 },
  hazard: { color: 0xd6ac2e, roughness: 0.6,  metalness: 0.1 },
  vent:   { color: 0x23262b, roughness: 0.9,  metalness: 0.05 },
  glow:   { color: 0x22382a, roughness: 0.3,  metalness: 0,   emissive: 0x3dff6e, emissiveIntensity: 1.2 },  // gas / energy
  // organic (Zerg)
  flesh:    { color: 0x8a5468, roughness: 0.55, metalness: 0 },
  carapace: { color: 0x3d2b3c, roughness: 0.4,  metalness: 0.1 },
  chitin:   { color: 0xc9b896, roughness: 0.5,  metalness: 0 },
  bio:      { color: 0x5a2a10, roughness: 0.4,  metalness: 0,   emissive: 0xff8a2a, emissiveIntensity: 1.3 },  // eyes, glands
  // crystalline (Protoss)
  gold:     { color: 0xd9b25e, roughness: 0.35, metalness: 0.35 },
  ivory:    { color: 0xe6dfcc, roughness: 0.45, metalness: 0.05 },
  psi:      { color: 0x0e3a44, roughness: 0.2,  metalness: 0,   emissive: 0x5ff0ff, emissiveIntensity: 1.4 },  // psionic energy
  void:     { color: 0x2a2140, roughness: 0.35, metalness: 0.15 },
  voidglow: { color: 0x2a1040, roughness: 0.3,  metalness: 0,   emissive: 0xb46cff, emissiveIntensity: 1.4 },
};
export const TEAM_MAT = "team";

// ---------------------------------------------------------------------------------------------
// LOOKS ("style sets"). A look changes how the same specs are drawn; later a look can also bring its own
// spec folder (models/<look>/…, e.g. a faithful SC2 set) and the panel picks between them.
//   classic — the first pass: plain PBR plastic
//   painted — a painted tabletop miniature: warmer, more saturated palette, soft light bands, a dark
//             wash low on the model, drybrushed highlights on up-facing and top surfaces, a varnish rim,
//             faint brush grain
// Options (each a prototype variant):
//   team:   "panels" (team-coloured armour panels) | "trim" (panels in hull colour with team pinstripes)
//           | "full" (the hull itself takes some of the team colour)
//   chunky: true — heroic miniature proportions for units (wider, a touch shorter)
//   bases:  "round" — units stand on round bases with a team-coloured rim (drawn by the board)
export const PAINTED = {
  hull:   0xa9aeb3, dark: 0x34373f, metal: 0x9da4ad, hazard: 0xe8ac24, vent: 0x1f2126,
  flesh:  0xa25670, carapace: 0x4d2b48, chitin: 0xe0cb9c,
  gold:   0xeab64a, ivory: 0xf1e6c8, void: 0x33264f,
};
const HULLISH = new Set(["hull", "carapace", "ivory"]);

export function makeMaterial(key) {
  const m = MATERIALS[key] || MATERIALS.hull;
  return new THREE.MeshStandardMaterial({ ...m, flatShading: false });
}

// lod 0 = full; lod 1 = the far-away version: few sides on round parts, no rounded edges
function partGeometry(p, lod = 0) {
  const seg = lod ? Math.min(p.segments ?? 16, p.shape === "sphere" ? 8 : 7) : (p.segments ?? 16);
  switch (p.shape) {
    case "box": {
      const [w, h, d] = p.size || [1, 1, 1];
      const b = lod ? 0 : Math.min(p.bevel || 0, Math.min(w, h, d) / 2 - 1e-3);
      // one segment per rounded edge is plenty at miniature scale (two only on big, very round boxes)
      const segs = p.bevelSegments ?? (b > 0.08 && Math.min(w, h, d) > 0.4 ? 2 : 1);
      return b > 0.005 ? new RoundedBoxGeometry(w, h, d, segs, b) : new THREE.BoxGeometry(w, h, d);
    }
    case "wedge": {
      const [w, h, d] = p.size || [1, 1, 1];
      const g = new THREE.BoxGeometry(w, h, d);
      const pos = g.attributes.position;
      for (let i = 0; i < pos.count; i++) // drop the top-front edge to the bottom: slope down toward +Z
        if (pos.getY(i) > 0 && pos.getZ(i) > 0) pos.setY(i, -h / 2);
      g.computeVertexNormals();
      return g;
    }
    case "cylinder":
      return new THREE.CylinderGeometry(p.radiusTop ?? p.radius ?? 0.5, p.radius ?? 0.5, p.height ?? 1, seg);
    case "cone":
      return new THREE.CylinderGeometry(0, p.radius ?? 0.5, p.height ?? 1, seg);
    case "torus":
      return new THREE.TorusGeometry(p.radius ?? 0.5, p.tube ?? 0.1, lod ? 4 : 8, seg).rotateX(Math.PI / 2);
    case "sphere":
      return new THREE.SphereGeometry(p.radius ?? 0.5, seg, lod ? Math.max(4, seg >> 1) : Math.max(6, seg >> 1));
    default:
      throw new Error(`unknown shape "${p.shape}"`);
  }
}

// expand mirror / repeat / radial into a list of {pos: Vector3, q: Quaternion} placements.
// Every shape here is symmetric across its local X axis, so mirroring = moving + re-orienting.
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const mirrorX = (q) => new THREE.Quaternion(q.x, -q.y, -q.z, q.w);
const mirrorZ = (q) => new THREE.Quaternion().setFromAxisAngle(Y_AXIS, Math.PI).multiply(mirrorX(q));

function placements(p) {
  const deg = THREE.MathUtils.degToRad;
  const r = p.rot || [0, 0, 0];
  let out = [{ pos: new THREE.Vector3(...(p.pos || [0, 0, 0])),
               q: new THREE.Quaternion().setFromEuler(new THREE.Euler(deg(r[0]), deg(r[1]), deg(r[2]), "XYZ")) }];
  const sc = new THREE.Vector3(...(p.scale || [1, 1, 1]));
  if (p.repeat) {
    const { count = 1, step = [0, 0, 0] } = p.repeat;
    const st = new THREE.Vector3(...step);
    out = out.flatMap((o) => Array.from({ length: count }, (_, i) =>
      ({ pos: o.pos.clone().addScaledVector(st, i), q: o.q })));
  }
  for (const ax of (p.mirror || "").split("")) {
    out = out.flatMap((o) => {
      if (ax === "x") return [o, { pos: new THREE.Vector3(-o.pos.x, o.pos.y, o.pos.z), q: mirrorX(o.q) }];
      if (ax === "z") return [o, { pos: new THREE.Vector3(o.pos.x, o.pos.y, -o.pos.z), q: mirrorZ(o.q) }];
      return [o];
    });
  }
  if (p.radial > 1) {
    out = out.flatMap((o) => Array.from({ length: p.radial }, (_, i) => {
      const spin = new THREE.Quaternion().setFromAxisAngle(Y_AXIS, (i / p.radial) * Math.PI * 2);
      return { pos: o.pos.clone().applyQuaternion(spin), q: spin.clone().multiply(o.q) };
    }));
  }
  return out.map((o) => ({ ...o, scale: sc }));
}

/**
 * Build a model spec into one merged geometry per material.
 * Returns { name, footprint, groups: [{ mat, geometry }], height, partCount }
 */
export function buildModel(spec, { lod = 0, chunky = false } = {}) {
  const squash = chunky && (spec.kind || "building") === "unit" ? new THREE.Matrix4().makeScale(1.18, 0.9, 1.18) : null;
  const byMat = new Map();
  // parts with "pivot": "<name>" also go into that pivot's own set, so the board can turn them on their own
  // (spec.pivots: { "<name>": { "at": [x, y, z], "aim": "target" } } — at is the point it turns around)
  const pivotDefs = spec.pivots || {};
  const byPivot = new Map();   // "" (the body) or a pivot name -> Map(mat -> geometries)
  const m4 = new THREE.Matrix4();
  let partCount = 0;
  const tiny = (spec.footprint || 3) * 0.045;   // lod 1 drops parts smaller than this (cells)
  (spec.parts || []).forEach((p, idx) => {
    if (lod && partSize(p) < tiny) return;
    // buildings: sharp boxes get a small bevel, so they catch the drybrush highlight like a cast miniature
    if (p.shape === "box" && p.bevel == null && (spec.kind || "building") === "building" && spec.autoBevel !== false) {
      const md = Math.min(...(p.size || [1, 1, 1]));
      if (md > 0.15) p = { ...p, bevel: Math.min(0.06, md * 0.12) };
    }
    let base;
    try { base = partGeometry(p, lod); }
    catch (err) { throw new Error(`${spec.name || "model"} part ${idx}${p.name ? ` (${p.name})` : ""}: ${err.message}`); }
    if (base.index) base = base.toNonIndexed();
    base.deleteAttribute("uv");
    for (const pl of placements(p)) {
      m4.compose(pl.pos, pl.q, pl.scale);
      if (squash) m4.premultiply(squash);
      const g = base.clone().applyMatrix4(m4);
      const mat = MATERIALS[p.mat] ? p.mat : "hull";
      if (!byMat.has(mat)) byMat.set(mat, []);
      byMat.get(mat).push(g);
      if (spec.pivots) {
        const pv = p.pivot && pivotDefs[p.pivot] ? p.pivot : "";
        if (!byPivot.has(pv)) byPivot.set(pv, new Map());
        const pm = byPivot.get(pv);
        if (!pm.has(mat)) pm.set(mat, []);
        pm.get(mat).push(g.clone());
      }
      partCount++;
    }
    base.dispose();
  });
  const groups = [];
  const box = new THREE.Box3();
  for (const [mat, list] of byMat) {
    const geometry = mergeGeometries(list, false);
    list.forEach((g) => g.dispose());
    geometry.computeBoundingBox();
    box.union(geometry.boundingBox);
    groups.push({ mat, geometry });
  }
  const footprint = spec.footprint || 3;
  let pivots = null;
  if (spec.pivots) {
    pivots = [];
    for (const [name, pm] of byPivot) {
      const gs = [];
      for (const [mat, list] of pm) { gs.push({ mat, geometry: mergeGeometries(list, false) }); list.forEach((g) => g.dispose()); }
      const def = pivotDefs[name] || {};
      const at = new THREE.Vector3(...(def.at || [0, 0, 0]));
      if (squash) at.applyMatrix4(squash);
      pivots.push({ name, at: at.toArray(), aim: def.aim || "target", range: def.range ?? 180, groups: gs });
    }
    pivots.sort((x, y) => (x.name ? 1 : 0) - (y.name ? 1 : 0));   // the body first
  }
  return { name: spec.name, kind: spec.kind || "building", group: spec.group || "", footprint,
           radius: spec.radius || footprint / 2 + 0.25, groups, pivots, height: box.isEmpty() ? 1 : box.max.y, partCount };
}

function partSize(p) {
  const sc = p.scale || [1, 1, 1], m = Math.max(...sc);
  if (p.size) return Math.max(...p.size.map((v, i) => v * sc[i]));
  return 2 * Math.max(p.radius ?? 0.5, p.radiusTop ?? 0, (p.height ?? 0) / 2) * m;
}

/**
 * One geometry for the whole model, for the shared board material (makeBoardMaterial): each vertex
 * carries its material's colour, glow, roughness/metalness and whether it takes the team colour.
 */
export function mergeModel(model, { look = "classic", team: teamMode = "panels" } = {}) {
  const painted = look === "painted";
  const H = model.height || 1;
  const parts = model.groups.map(({ mat, geometry }) => {
    const m = MATERIALS[mat] || MATERIALS.hull;
    const g = geometry.clone(), n = g.attributes.position.count;
    const c = new THREE.Color(painted && PAINTED[mat] != null ? PAINTED[mat] : m.color), e = new THREE.Color(m.emissive ?? 0).multiplyScalar(m.emissiveIntensity ?? 1);
    // painted: a little rougher and less metallic, like acrylic over primer
    const rough = painted ? Math.min(0.9, (m.roughness ?? 0.6) + 0.15) : m.roughness ?? 0.6;
    const metal = painted ? (m.metalness ?? 0.1) * 0.5 : m.metalness ?? 0.1;
    const tv = mat === TEAM_MAT ? 1 : teamMode === "full" && HULLISH.has(mat) ? 0.38 : 0;
    const col = new Float32Array(n * 3), emi = new Float32Array(n * 3), rm = new Float32Array(n * 2), team = new Float32Array(n), hh = new Float32Array(n);
    const pos = g.attributes.position;
    for (let i = 0; i < n; i++) {
      col.set([c.r, c.g, c.b], i * 3); emi.set([e.r, e.g, e.b], i * 3);
      rm[i * 2] = rough; rm[i * 2 + 1] = metal; team[i] = tv;
      hh[i] = Math.min(1, Math.max(0, pos.getY(i) / H));
    }
    g.setAttribute("aH", new THREE.BufferAttribute(hh, 1));
    g.setAttribute("color", new THREE.BufferAttribute(col, 3));
    g.setAttribute("aEmissive", new THREE.BufferAttribute(emi, 3));
    g.setAttribute("aRM", new THREE.BufferAttribute(rm, 2));
    g.setAttribute("aTeam", new THREE.BufferAttribute(team, 1));
    return g;
  });
  const merged = mergeGeometries(parts, false);
  parts.forEach((g) => g.dispose());
  return merged;
}

/**
 * The one material every board model shares (one shader, one draw per model).
 * Per instance: instanceColor = team colour; aTint (vec4) = colour for the non-team parts in rgb,
 * and a white flash in a (hit flash).
 */
const boardMaterials = new Map();
export function makeBoardMaterial({ look = "classic", team = "panels" } = {}) {
  const key = look + "/" + team;
  if (boardMaterials.has(key)) return boardMaterials.get(key);
  const painted = look === "painted", trim = team === "trim";
  const m = new THREE.MeshStandardMaterial({ vertexColors: true });
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", `#include <common>
attribute vec3 aEmissive; attribute vec2 aRM; attribute float aTeam; attribute vec4 aTint; attribute float aH;
varying vec3 vEmis; varying vec2 vRM; varying float vH; varying vec3 vWN; varying vec3 vObjP; varying float vTeam;`)
      .replace("#include <color_vertex>", `
vColor = color.xyz;
float teamAmt = aTeam;
${trim ? "teamAmt = 0.0;   // trim: panels in hull colour; the stripes come in the fragment shader" : ""}
#ifdef USE_INSTANCING_COLOR
vColor *= mix(aTint.xyz, instanceColor.xyz, teamAmt);
vTeam = aTeam;
vEmis = aEmissive * aTint.xyz + vec3(aTint.w * 0.9);
${trim ? "if (aTeam > 0.5) vColor = mix(vec3(0.66, 0.68, 0.71), vColor, 0.0) * aTint.xyz;" : ""}
#else
vTeam = 0.0;${trim ? " vInstanceTeam = vec3(1.0);" : ""}
vEmis = aEmissive;
#endif
vRM = aRM; vH = aH; vObjP = position;`)
      .replace("#include <defaultnormal_vertex>", `#include <defaultnormal_vertex>
#ifdef USE_INSTANCING
vWN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * objectNormal);
#else
vWN = normalize(mat3(modelMatrix) * objectNormal);
#endif`);
    let frag = sh.fragmentShader
      .replace("#include <common>", `#include <common>
varying vec3 vEmis; varying vec2 vRM; varying float vH; varying vec3 vWN; varying vec3 vObjP; varying float vTeam;
float hash3(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float vnoise(vec3 x) { vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hash3(i), hash3(i + vec3(1,0,0)), f.x), mix(hash3(i + vec3(0,1,0)), hash3(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(hash3(i + vec3(0,0,1)), hash3(i + vec3(1,0,1)), f.x), mix(hash3(i + vec3(0,1,1)), hash3(i + vec3(1,1,1)), f.x), f.y), f.z); }`)
      .replace("#include <roughnessmap_fragment>", "float roughnessFactor = vRM.x;")
      .replace("#include <metalnessmap_fragment>", "float metalnessFactor = vRM.y;")
      .replace("#include <emissivemap_fragment>", "totalEmissiveRadiance = vEmis;");
    if (trim) frag = frag.replace("#include <color_fragment>", `#include <color_fragment>
// team colour as pinstripes on the armour panels (vTeam is 0 without per-instance colour)
if (vTeam > 0.5) { float st = step(0.74, fract(vObjP.y * 7.0 + vObjP.x * 0.5)); diffuseColor.rgb = mix(diffuseColor.rgb, vInstanceTeam, st); }`).replace("#include <common>", "#include <common>\nvarying vec3 vInstanceTeam;");
    if (painted) frag = frag.replace("#include <opaque_fragment>", `
{
  vec3 base = diffuseColor.rgb;
  float lum = dot(outgoingLight, vec3(0.299, 0.587, 0.114));
  float band = floor(lum * 3.0 + 0.5) / 3.0;                         // soft light bands
  outgoingLight *= mix(1.0, (band + 0.06) / (lum + 0.06), 0.5);
  outgoingLight *= mix(0.5, 1.0, smoothstep(0.0, 0.65, vH));          // wash pooled low on the model
  float up = smoothstep(0.55, 0.95, vWN.y);
  outgoingLight += base * (0.26 * up + 0.1 * smoothstep(0.7, 1.0, vH)); // drybrush on tops
  float rim = pow(1.0 - clamp(dot(normalize(normal), normalize(vViewPosition)), 0.0, 1.0), 3.0);
  outgoingLight += base * rim * 0.22;                                 // varnish sheen
  outgoingLight *= 0.93 + 0.1 * vnoise(vObjP * 22.0);                 // brush grain
  float g = dot(outgoingLight, vec3(0.299, 0.587, 0.114));
  outgoingLight = mix(vec3(g), outgoingLight, 1.18);                  // a touch more saturated
}
#include <opaque_fragment>`);
    sh.fragmentShader = frag;
    if (trim) sh.vertexShader = sh.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vInstanceTeam;")
      .replace("vTeam = aTeam;", "vTeam = aTeam; vInstanceTeam = instanceColor.xyz;");
  };
  m.customProgramCacheKey = () => "sc2-board-model-" + key;
  boardMaterials.set(key, m);
  return m;
}

/** World-units scale for a model drawn at a unit with SC2 radius r. */
export const modelScale = (model, r) => r / model.radius;

/** Resolve "extends" / "hide": returns a spec whose parts include the base model's (minus hidden ones). */
export function resolveSpec(spec, specs, depth = 0) {
  if (!spec.extends || depth > 5) return spec;
  const base = specs[spec.extends];
  if (!base) throw new Error(`${spec.name}: extends unknown model "${spec.extends}"`);
  const b = resolveSpec(base, specs, depth + 1);
  const hide = new Set(spec.hide || []);
  return { ...b, ...spec, extends: undefined, base: spec.extends, parts: [...(b.parts || []).filter((p) => !hide.has(p.name)), ...(spec.parts || [])],
           detail: [...(b.detail || []).filter((p) => !hide.has(p.name)), ...(spec.detail || [])] };
}

/**
 * Poll web/models/index.json and every spec it lists; call onChange({ index, specs, errors })
 * whenever any file's text changes. Returns a stop() function.
 */
export function watchModels(onChange, { base = "models/", interval = 1200, bridge = true } = {}) {
  const seen = new Map();
  let stopped = false, timer = null;
  async function grab(path) {
    const r = await fetch(base + path + "?t=" + Date.now(), { cache: "no-store" });
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
    return r.text();
  }
  let version = null;
  async function tick() {
    if (stopped) return;
    try {
      // the bridge answers models/_version with a stamp of every model file: only refetch when it changes
      const v = !bridge ? null : await fetch(base + "_version?t=" + Date.now(), { cache: "no-store" }).then((r) => (r.ok ? r.text() : null)).catch(() => null);
      if (v !== null && v === version) { timer = setTimeout(tick, interval); return; }
      if (v === null && seen.has("sig")) return;   // no bridge (static hosting): models don't change, stop checking
      version = v;
      const indexText = await grab("index.json");
      const index = JSON.parse(indexText);
      const files = Object.entries(index.models || {});
      const texts = await Promise.all(files.map(([, f]) => grab(f).catch((e) => "ERROR:" + e.message)));
      const sig = indexText + "\u0000" + texts.join("\u0000");
      if (seen.get("sig") !== sig) {
        seen.set("sig", sig);
        const specs = {}, errors = [];
        files.forEach(([name, f], i) => {
          if (texts[i].startsWith("ERROR:")) { errors.push(texts[i].slice(6)); return; }
          try { specs[name] = { name, ...JSON.parse(texts[i]) }; }
          catch (e) { errors.push(`${f}: ${e.message}`); }
        });
        const raw = { ...specs };
        for (const name of Object.keys(raw)) {
          try { specs[name] = resolveSpec(raw[name], raw); }
          catch (e) { errors.push(e.message); delete specs[name]; }
        }
        onChange({ index, specs, errors });
      }
    } catch (e) {
      if (seen.get("err") !== e.message) { seen.set("err", e.message); onChange({ index: null, specs: {}, errors: [e.message] }); }
    }
    timer = setTimeout(tick, interval);
  }
  tick();
  return () => { stopped = true; clearTimeout(timer); };
}

// The matrix a pivot's instance adds after the unit's own: turn by yaw (radians) around the pivot point.
const _pt = new THREE.Matrix4(), _pr = new THREE.Matrix4(), _pb = new THREE.Matrix4();
export function pivotMatrix(at, yaw, out = new THREE.Matrix4()) {
  _pt.makeTranslation(at[0], at[1], at[2]); _pr.makeRotationY(yaw); _pb.makeTranslation(-at[0], -at[1], -at[2]);
  return out.multiplyMatrices(_pt, _pr).multiply(_pb);
}
// For previews: set each pivot mesh's single instance to its pose ({ name: yaw }).
export function poseModel(meshes, pose = {}) {
  for (const m of meshes) {
    const pv = m.userData.pivot;
    if (!pv?.name) continue;
    m.setMatrixAt(0, pivotMatrix(pv.at, pose[pv.name] || 0));
    m.instanceMatrix.needsUpdate = true;
  }
}
