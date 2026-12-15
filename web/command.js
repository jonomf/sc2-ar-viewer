// Selecting and commanding your units (live games, and the demo).
//
// Desktop (when the game lets you command):
//   left-drag: box-select your units · left-click: select one (shift adds)
//   right-click: smart command (move / attack / follow / gather)
//   A then left-click: attack-move · M then left-click: move · S: stop · H: hold
//   Ctrl+A or F2: select army · Esc: clear · hold Space (or middle-drag): orbit the camera
// XR uses pickRay() / commandAt() / boxSelect() from xr.js.
import * as THREE from "three";
import { describeHTML } from "./infocard.js";

const WORKERS = /^(SCV|Probe|Drone|MULE|Larva|Egg|Overlord|Overseer|OverlordTransport|Broodling|LarvaEgg)/;

export function setupCommands(ctx) {
  const { renderer, camera, world, controls, selected, units, send } = ctx;
  const dom = renderer.domElement;
  const ray = new THREE.Raycaster();
  let pendingKind = null; // "attack" | "move" after pressing A / M
  let drag = null;
  let spaceDown = false;

  const can = () => !!ctx.meta()?.you;
  const mine = (row) => row[2] === ctx.meta()?.you;
  const typeOf = (row) => ctx.types()[row[1]] || ["", 0];
  const isStructure = (row) => !!typeOf(row)[1];
  const isArmy = (row) => !isStructure(row) && !WORKERS.test(typeOf(row)[0]);

  // ---------------------------------------------------------- geometry helpers
  const v = new THREE.Vector3();
  function unitWorld(id, out = new THREE.Vector3()) {
    const u = units.get(id);
    if (!u?.pos) return null;
    return world.localToWorld(out.set(u.pos[0], u.pos[2] + u.pos[3] * 0.6, -u.pos[1]));
  }
  function toSc2(worldPoint) {
    const p = world.worldToLocal(worldPoint.clone());
    return [+p.x.toFixed(2), +(-p.z).toFixed(2)];
  }
  function rowById(id) { return ctx.current().find((r) => r[0] === id); }

  // nearest unit to a ray, within its radius (+ slack), in world units
  function pickRay(raycaster, filter = () => true) {
    const scale = new THREE.Vector3().setFromMatrixScale(world.matrixWorld).x;
    let best = null, bestD = Infinity;
    for (const row of ctx.current()) {
      if (!filter(row)) continue;
      const p = unitWorld(row[0], v);
      if (!p) continue;
      const along = raycaster.ray.origin.distanceTo(p);
      const d = raycaster.ray.distanceToPoint(p);
      const lim = (Math.max(0.6, row[7]) * 1.3 + 0.3) * scale;
      if (d < lim && along < bestD) { best = row; bestD = along; }
    }
    const terrain = ctx.terrain();
    const hit = terrain ? raycaster.intersectObject(terrain, false)[0] : null;
    return { unit: best, ground: hit ? toSc2(hit.point) : null, groundWorld: hit?.point || null };
  }

  function boxSelect(test, additive) {
    if (!additive) selected.clear();
    const rows = ctx.current().filter((r) => mine(r) && test(r));
    const army = rows.filter((r) => !isStructure(r));
    for (const r of (army.length ? army : rows)) selected.add(r[0]);
  }

  function clickSelect(row, additive) {
    if (!additive) selected.clear();
    if (!row || !mine(row)) return;
    if (additive && selected.has(row[0])) selected.delete(row[0]); else selected.add(row[0]);
  }

  function commandAt(kind, pick, queue = false) {
    if (!selected.size) return false;
    const msg = { cmd: "command", kind, units: [...selected], queue };
    if (pick.unit && !mine(pick.unit) && kind !== "move") msg.targetUnit = pick.unit[0];
    else if (pick.unit && mine(pick.unit) && kind === "smart" && pick.unit[0] !== msg.units[0]) msg.targetUnit = pick.unit[0];
    else if (pick.ground) msg.target = pick.ground;
    else return false;
    send(msg);
    const at = pick.unit ? unitWorld(pick.unit[0]) : pick.groundWorld;
    if (at) ping(at, kind === "attack" || (msg.targetUnit && !mine(pick.unit)) ? 0xff5a52 : 0x45e27a);
    return true;
  }

  function simple(kind) {
    if (selected.size) send({ cmd: "command", kind, units: [...selected] });
  }

  function selectArmy() {
    selected.clear();
    for (const r of ctx.current()) if (mine(r) && isArmy(r)) selected.add(r[0]);
  }

  // prune selection to live units
  function prune() {
    if (!selected.size) return;
    const alive = new Set(ctx.current().map((r) => r[0]));
    for (const id of selected) if (!alive.has(id)) selected.delete(id);
  }

  // ---------------------------------------------------------- pings
  const pings = [];
  const pingGeo = new THREE.RingGeometry(0.7, 1, 32).rotateX(-Math.PI / 2);
  function ping(worldPos, colorHex) {
    const m = new THREE.Mesh(pingGeo, new THREE.MeshBasicMaterial({ color: colorHex, transparent: true, depthTest: false }));
    m.renderOrder = 5;
    ctx.scene.add(m);
    m.position.copy(worldPos);
    const s = new THREE.Vector3().setFromMatrixScale(world.matrixWorld).x;
    pings.push({ m, t0: performance.now(), s });
  }
  function update() {
    const now = performance.now();
    for (let i = pings.length - 1; i >= 0; i--) {
      const p = pings[i], k = (now - p.t0) / 600;
      if (k >= 1) { ctx.scene.remove(p.m); p.m.material.dispose(); pings.splice(i, 1); continue; }
      p.m.scale.setScalar(p.s * (2.2 - 1.4 * k));
      p.m.material.opacity = 1 - k;
    }
    prune();
  }

  // ---------------------------------------------------------- desktop input
  const box = document.createElement("div");
  box.style.cssText = "position:fixed;border:1px solid #45e27a;background:rgba(69,226,122,.12);pointer-events:none;display:none;z-index:5";
  document.body.appendChild(box);

  function applyMouseMode() {
    if (can() && !spaceDown) controls.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: null };
    else controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
  }

  function ndc(e) {
    const r = dom.getBoundingClientRect();
    return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  }
  function pickScreen(e, filter) {
    ray.setFromCamera(ndc(e), camera);
    return pickRay(ray, filter);
  }

  dom.addEventListener("pointerdown", (e) => {
    if (!can() || spaceDown || e.button !== 0 || renderer.xr.isPresenting) return;
    if (pendingKind) {
      commandAt(pendingKind, pickScreen(e), e.shiftKey);
      pendingKind = null; dom.style.cursor = "";
      return;
    }
    drag = { x: e.clientX, y: e.clientY, shift: e.shiftKey };
  });
  addEventListener("pointermove", (e) => {
    if (!drag) return;
    const x0 = Math.min(drag.x, e.clientX), y0 = Math.min(drag.y, e.clientY);
    const w = Math.abs(e.clientX - drag.x), h = Math.abs(e.clientY - drag.y);
    if (w + h > 6) Object.assign(box.style, { display: "block", left: x0 + "px", top: y0 + "px", width: w + "px", height: h + "px" });
  });
  addEventListener("pointerup", (e) => {
    if (!drag) return;
    const d = drag; drag = null; box.style.display = "none";
    if (Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) <= 6) {
      clickSelect(pickScreen(e, mine).unit, d.shift);
      return;
    }
    const r = dom.getBoundingClientRect();
    const x0 = Math.min(d.x, e.clientX), x1 = Math.max(d.x, e.clientX);
    const y0 = Math.min(d.y, e.clientY), y1 = Math.max(d.y, e.clientY);
    boxSelect((row) => {
      const p = unitWorld(row[0], v);
      if (!p) return false;
      p.project(camera);
      const sx = r.left + (p.x + 1) / 2 * r.width, sy = r.top + (1 - p.y) / 2 * r.height;
      return p.z < 1 && sx >= x0 && sx <= x1 && sy >= y0 && sy <= y1;
    }, d.shift);
  });
  // hover tooltip: name, owner, health/shields/energy, current orders (details come from the bridge on request)
  const tip = document.getElementById("tip");
  let tipAt = 0, tipId = null, tipXY = [0, 0];
  function showTip() {
    const info = tipId != null && ctx.unitInfo(tipId);
    if (!info) { tip.style.display = "none"; tipId = null; return; }
    ctx.inspect([tipId]);
    tip.innerHTML = describeHTML(info);
    Object.assign(tip.style, { display: "block", left: tipXY[0] + 14 + "px", top: tipXY[1] + 10 + "px" });
  }
  setInterval(() => { if (tipId != null && !drag && !renderer.xr.isPresenting) showTip(); }, 250);
  dom.addEventListener("pointermove", (e) => {
    if (drag || renderer.xr.isPresenting || !tip) return;
    const now = performance.now();
    if (now - tipAt < 60) return;
    tipAt = now;
    const row = pickScreen(e).unit;
    tipId = row ? row[0] : null; tipXY = [e.clientX, e.clientY];
    showTip();
  });
  dom.addEventListener("pointerleave", (e) => { if (e.pointerType === "touch") return; if (tip) tip.style.display = "none"; tipId = null; });
  // touch: a tap (not a drag) on a unit shows its info until you tap elsewhere
  let tapAt = null;
  dom.addEventListener("pointerdown", (e) => { if (e.pointerType === "touch") tapAt = [e.clientX, e.clientY, performance.now()]; });
  dom.addEventListener("pointerup", (e) => {
    if (e.pointerType !== "touch" || !tapAt || renderer.xr.isPresenting || !tip) return;
    const moved = Math.hypot(e.clientX - tapAt[0], e.clientY - tapAt[1]), held = performance.now() - tapAt[2];
    tapAt = null;
    if (moved > 12 || held > 500) return;
    const row = pickScreen(e).unit;
    tipId = row ? row[0] : null;
    tipXY = [Math.min(e.clientX, innerWidth - 190), Math.min(e.clientY, innerHeight - 140)];
    showTip();
  });
  dom.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (!can() || renderer.xr.isPresenting) return;
    pendingKind = null; dom.style.cursor = "";
    commandAt("smart", pickScreen(e), e.shiftKey);
  });
  addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT") return;
    if (e.code === "Space" && !spaceDown) { spaceDown = true; applyMouseMode(); e.preventDefault(); return; }
    if (!can()) return;
    const k = e.key.toLowerCase();
    if ((k === "a" && (e.ctrlKey || e.metaKey)) || e.key === "F2") { selectArmy(); e.preventDefault(); return; }
    if (k === "a" || k === "m") { if (selected.size) { pendingKind = k === "a" ? "attack" : "move"; dom.style.cursor = "crosshair"; } }
    else if (k === "s") simple("stop");
    else if (k === "h") simple("hold");
    else if (e.key === "Escape") { pendingKind = null; dom.style.cursor = ""; selected.clear(); }
  });
  addEventListener("keyup", (e) => { if (e.code === "Space") { spaceDown = false; applyMouseMode(); } });

  return { get tipId() { return tipId; }, update, applyMouseMode, pickRay, can, toSc2, commandAt, boxSelect, clickSelect, selectArmy, simple, mine, isStructure,
           get pendingKind() { return pendingKind; } };
}
