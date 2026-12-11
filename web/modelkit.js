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

export function makeMaterial(key) {
  const m = MATERIALS[key] || MATERIALS.hull;
  return new THREE.MeshStandardMaterial({ ...m, flatShading: false });
}

function partGeometry(p) {
  const seg = p.segments ?? 16;
  switch (p.shape) {
    case "box": {
      const [w, h, d] = p.size || [1, 1, 1];
      const b = Math.min(p.bevel || 0, Math.min(w, h, d) / 2 - 1e-3);
      return b > 0.005 ? new RoundedBoxGeometry(w, h, d, 2, b) : new THREE.BoxGeometry(w, h, d);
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
      return new THREE.TorusGeometry(p.radius ?? 0.5, p.tube ?? 0.1, 8, seg).rotateX(Math.PI / 2);
    case "sphere":
      return new THREE.SphereGeometry(p.radius ?? 0.5, seg, Math.max(6, seg >> 1));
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
export function buildModel(spec) {
  const byMat = new Map();
  const m4 = new THREE.Matrix4();
  let partCount = 0;
  (spec.parts || []).forEach((p, idx) => {
    let base;
    try { base = partGeometry(p); }
    catch (err) { throw new Error(`${spec.name || "model"} part ${idx}${p.name ? ` (${p.name})` : ""}: ${err.message}`); }
    if (base.index) base = base.toNonIndexed();
    base.deleteAttribute("uv");
    for (const pl of placements(p)) {
      m4.compose(pl.pos, pl.q, pl.scale);
      const g = base.clone().applyMatrix4(m4);
      const mat = MATERIALS[p.mat] ? p.mat : "hull";
      if (!byMat.has(mat)) byMat.set(mat, []);
      byMat.get(mat).push(g);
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
  return { name: spec.name, kind: spec.kind || "building", group: spec.group || "", footprint,
           radius: spec.radius || footprint / 2 + 0.25, groups, height: box.isEmpty() ? 1 : box.max.y, partCount };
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
export function watchModels(onChange, { base = "models/", interval = 1200 } = {}) {
  const seen = new Map();
  let stopped = false, timer = null;
  async function grab(path) {
    const r = await fetch(base + path + "?t=" + Date.now(), { cache: "no-store" });
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
    return r.text();
  }
  async function tick() {
    if (stopped) return;
    try {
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
