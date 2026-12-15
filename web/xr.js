// WebXR mixed-reality mode: put the miniature on a real table (Quest 3 passthrough).
//
// Controls (controllers or hand pinch):
//   - Before placing: a ring follows surfaces you look at; trigger / pinch to place the board there.
//   - Panels (info panel, PC screen): point at them; buttons highlight under the ray, trigger / pinch presses.
//     Point at a panel's background and trigger / grip / pinch to grab and move it; it turns to face you
//     when let go. While holding the PC screen, push the stick up/down to resize it.
//   - Tabletop: grip (or pinch while pointing off the board) grabs the board; two hands scale/rotate.
//       Tilt off (info panel button): grabs only move, turn and scale it, so it stays level.
//       Tilt on: full 6DoF, and the board keeps whatever pose you leave it in.
//     When you can command (live game / demo), point at the board with trigger / pinch:
//       tap your unit: select it · drag across the ground: box-select · tap ground or enemy: move / attack
//       right A: select army · right B: clear selection
//   - Room scale (right stick click or the info panel button): you stand inside the map, always level.
//       point + trigger / pinch: teleport to the ring on the ground
//       grip (or both triggers / both pinches): grab the world and pull to move; two hands to turn and
//       scale yourself. Your feet stay on the terrain.
//   - Info panel: play/pause, drag the timeline to seek (replays), "Replays…" opens a paged list (tap one to load),
//     Room scale and Tilt buttons
//   - Hands and controllers are drawn minimally: joint dots + bones, or a ring and a pointer dot.
//   - PC screen: grab it with both hands and spread / pinch to resize it, twist to turn it.
//   - Info card: point at a unit to see its name, owner, health/shields/energy and orders above it.
//     In replays, trigger / pinch on a unit pins its card (it follows the unit); again to unpin.
//   - Layout memory: the board (as a persistent anchor), its size, tilt, the info panel and the PC screen
//     come back where you left them next time. Left stick click places the board somewhere new.
//   - Left X: pause or play · left Y: cycle speed · left stick ←/→: seek 30 s · left stick click: place again
import * as THREE from "three";
import { describe } from "./infocard.js";

const TABLE_WIDTH = 0.9; // metres across the playable area when first placed
const PHONE_WIDTH = 0.35; // the same on a phone / tablet, where you hold the view at arm's length
const ROOM_WIDTH = 14;   // metres across the playable area in room scale

export function setupXR(ctx) {
  const { renderer, scene, board, cmd, screen, world } = ctx;
  const raycaster = new THREE.Raycaster();
  const rotM = new THREE.Matrix4();
  function rayFrom(h) {
    rotM.identity().extractRotation(h.c.matrixWorld);
    raycaster.ray.origin.setFromMatrixPosition(h.c.matrixWorld);
    raycaster.ray.direction.set(0, 0, -1).applyMatrix4(rotM);
    return raycaster;
  }
  function buzz(h, intensity, ms) {
    try { h.source?.gamepad?.hapticActuators?.[0]?.pulse(intensity, ms); } catch {}
  }
  const camPos = () => new THREE.Vector3().setFromMatrixPosition(renderer.xr.getCamera().matrixWorld);

  // box-selection preview, drawn in map coordinates
  const selBox = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: 0x45e27a, transparent: true, opacity: 0.25, depthTest: false }));
  selBox.renderOrder = 6; selBox.visible = false;
  ctx.world.add(selBox);
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType("local-floor");

  const btn = document.getElementById("xr");
  const note = document.getElementById("xrnote");
  let mode = null;
  if (!navigator.xr) {
    btn.disabled = true;
    btn.textContent = "MR unavailable";
    document.body.classList.add("no-xr");
    note.textContent = window.isSecureContext ? "This browser has no WebXR." : "WebXR needs HTTPS: open the https:// address on port 8443.";
  } else {
    (async () => {
      if (await navigator.xr.isSessionSupported("immersive-ar").catch(() => false)) mode = "immersive-ar";
      else if (await navigator.xr.isSessionSupported("immersive-vr").catch(() => false)) mode = "immersive-vr";
      btn.disabled = !mode;
      btn.textContent = mode === "immersive-ar" ? "Enter MR" : mode ? "Enter VR" : "MR unavailable";
      document.body.classList.toggle("no-xr", !mode);
    })();
  }
  btn.onclick = () => start().catch((e) => { note.textContent = "XR failed: " + e.message; console.error(e); });

  // ------------------------------------------------------------ state
  let session = null, hitSource = null, placed = false;
  let tilt = false, roomScale = false, tableXf = null;
  let two = null; // two-hand gesture state
  const saved = { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), scale: new THREE.Vector3(), bg: null };

  const reticle = new THREE.Mesh(
    new THREE.RingGeometry(0.06, 0.075, 40).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: 0x7cc4ff, transparent: true, opacity: 0.9 }));
  reticle.matrixAutoUpdate = false;
  reticle.visible = false;
  scene.add(reticle);

  // teleport target: a ring + dot on the ground (room scale)
  const teleMarker = new THREE.Group();
  teleMarker.add(
    new THREE.Mesh(new THREE.RingGeometry(0.22, 0.27, 40).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0x7cf0ff, transparent: true, opacity: 0.9, depthTest: false })),
    new THREE.Mesh(new THREE.CircleGeometry(0.05, 20).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0x7cf0ff, transparent: true, opacity: 0.9, depthTest: false })));
  teleMarker.children.forEach((m) => (m.renderOrder = 7));
  teleMarker.visible = false;
  scene.add(teleMarker);

  // controllers / hands: rays + interaction state
  const hands = [0, 1].map((i) => {
    const c = renderer.xr.getController(i);
    const ray = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, -1)]),
      new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.6 }));
    ray.scale.z = 0.6; ray.visible = false;
    c.add(ray);
    scene.add(c);
    const h = { c, ray, grabbing: false, source: null };
    c.addEventListener("connected", (e) => { h.source = e.data; });
    c.addEventListener("disconnected", () => { h.source = null; h.grabbing = false; h.teleArm = false; h.scrub = false; scrubLoop = null; releasePanel(h); });
    c.addEventListener("selectstart", () => onSelectStart(h));
    c.addEventListener("selectend", () => onSelectEnd(h));
    c.addEventListener("squeezestart", () => onSqueezeStart(h));
    c.addEventListener("squeezeend", () => onSqueezeEnd(h));
    return h;
  });

  // Phones and tablets: the 2D panel (#ui) is laid over the camera view (WebXR DOM overlay) in place of
  // the 3D info panel, which is awkward to tap. Headsets keep the 3D panel.
  const uiRoot = document.getElementById("ui");
  const handheld = matchMedia("(pointer: coarse)").matches && !/OculusBrowser|Quest|Pico|Wolvic/i.test(navigator.userAgent);
  let overlayMode = false;
  // taps on the overlay's buttons must not also act in the AR scene (grab / place / select)
  uiRoot?.addEventListener("beforexrselect", (e) => { if (e.target.closest?.("#hud, #pill")) e.preventDefault(); });

  async function start() {
    const opts = {
      requiredFeatures: ["local-floor"],
      optionalFeatures: ["hit-test", "hand-tracking", "bounded-floor", "layers", "anchors"],
    };
    if (handheld && uiRoot) { opts.optionalFeatures.push("dom-overlay"); opts.domOverlay = { root: uiRoot }; }
    session = await navigator.xr.requestSession(mode, opts);
    await renderer.xr.setSession(session);
    renderer.xr.setFoveation?.(1);
    saved.pos.copy(board.position); saved.quat.copy(board.quaternion); saved.scale.copy(board.scale);
    saved.bg = scene.background;
    if (mode === "immersive-ar") scene.background = null;
    board.scale.setScalar(TABLE_WIDTH / Math.max(1, ctx.mapSize()));
    board.quaternion.identity();
    board.position.set(0, 0.8, -0.7);
    placed = false; roomScale = false; hudMoved = false; layoutRestored = false; restoring = null; pinned = null;
    overlayMode = !!session.domOverlayState;
    document.body.classList.toggle("xr-overlay", overlayMode);
    if (overlayMode) document.body.classList.add("hudicon");   // start minimized: keep the camera view clear
    hud.visible = !overlayMode;
    hudNeedsPlacing = !overlayMode;
    try {
      const viewer = await session.requestReferenceSpace("viewer");
      hitSource = await session.requestHitTestSource({ space: viewer });
    } catch { hitSource = null; }
    session.addEventListener("end", onEnd);
    ctx.onXR?.(true);
    restoreLayout();
  }

  function onEnd() {
    for (const h of hands) { releasePanel(h); h.teleArm = false; h.scrub = false; if (board.parent === h.c) scene.attach(board); h.grabbing = false; h.follow = null; }
    two = null; twoPanel = null; roomScale = false; scrubLoop = null; list.mesh.visible = false;
    for (const g of grips) g.visible = false;
    handDots.visible = handLines.visible = false;
    session = null; hitSource = null; reticle.visible = false; hud.visible = false; teleMarker.visible = false;
    overlayMode = false; document.body.classList.remove("xr-overlay");
    board.position.copy(saved.pos); board.quaternion.copy(saved.quat); board.scale.copy(saved.scale);
    scene.background = saved.bg;
    ctx.onXR?.(false);
  }

  // ------------------------------------------------------------ panels (info panel + PC screen)
  // Whatever UI the ray points at: { obj, button?, dist, point }
  function uiUnderRay(h) {
    const r = rayFrom(h);
    let best = null;
    const test = (panel, els, prefix) => {
      if (!panel.mesh.visible || !hud.visible) return;
      const hit = r.intersectObject(panel.mesh, false)[0];
      if (!hit || (best && hit.distance >= best.dist)) return;
      const x = hit.uv.x * HUD_W, y = (1 - hit.uv.y) * panel.h;
      const el = els.find((e) => x >= e.x && x <= e.x + e.w && y >= e.y && y <= e.y + e.h) || null;
      best = { obj: hud, el, key: el ? prefix + el.id : null, x, y, dist: hit.distance, point: hit.point };
    };
    test(main, [...markerEls(), ...HUD_EL], "hud:");
    test(list, list.mesh.visible ? listEls() : [], "list:");
    if (screen?.panel.visible) {
      const hit = r.intersectObject(screen.picture, false)[0];
      if (hit && (!best || hit.distance < best.dist)) best = { obj: screen.panel, el: null, key: null, dist: hit.distance, point: hit.point };
    }
    return best;
  }
  // Two hands on the PC screen: spread / pinch them to resize it, twist to turn it.
  let twoPanel = null;   // { a, b, obj, d0, w0, yaw0, q0, off } while both hands hold the screen
  const handPos = (h, out) => h.c.getWorldPosition(out);
  const pA = new THREE.Vector3(), pB = new THREE.Vector3(), pMid = new THREE.Vector3();
  const flatYaw = (a, b) => Math.atan2(b.x - a.x, b.z - a.z);
  function grabPanel(h, obj) {
    const other = hands.find((o) => o !== h && o.panel === obj);
    if (other && obj === screen?.panel) {
      scene.attach(obj);
      handPos(other, pA); handPos(h, pB); pMid.addVectors(pA, pB).multiplyScalar(0.5);
      const yaw0 = flatYaw(pA, pB);
      twoPanel = { a: other, b: h, obj, d0: Math.max(0.05, pA.distanceTo(pB)), w0: screen.width, yaw0, q0: obj.quaternion.clone(),
                   off: obj.position.clone().sub(pMid).applyAxisAngle(Y_UP, -yaw0) };
      h.panel = obj;
      buzz(h, 0.3, 20); buzz(other, 0.3, 20);
      return;
    }
    if (other) return;             // the info panel: one hand at a time
    h.c.attach(obj);
    h.panel = obj;
    if (obj === hud) hudMoved = true;
  }
  function updateTwoPanel() {
    const t = twoPanel;
    handPos(t.a, pA); handPos(t.b, pB); pMid.addVectors(pA, pB).multiplyScalar(0.5);
    const k = Math.max(0.05, pA.distanceTo(pB)) / t.d0, dyaw = flatYaw(pA, pB) - t.yaw0;
    screen.setWidth(t.w0 * k);
    t.obj.position.copy(t.off).multiplyScalar(k).applyAxisAngle(Y_UP, t.yaw0 + dyaw).add(pMid);
    t.obj.quaternion.setFromAxisAngle(Y_UP, dyaw).multiply(t.q0);
  }
  function releasePanel(h) {
    if (!h.panel) return false;
    const obj = h.panel;
    h.panel = null;
    if (twoPanel && (twoPanel.a === h || twoPanel.b === h)) {
      // back to one hand: the other keeps holding it
      const keep = twoPanel.a === h ? twoPanel.b : twoPanel.a;
      twoPanel = null;
      keep.c.attach(obj);
      markLayout();
      return true;
    }
    scene.attach(obj);
    obj.lookAt(camPos());          // face you, wherever you left it
    markLayout();
    return true;
  }
  function pressElement(h, ui) {
    const el = ui.el;
    if (el.disabled?.()) { buzz(h, 0.1, 15); return; }
    if (el.kind === "track") { h.scrub = true; scrubLoop = trackLoop(ui.x); drawHud(); buzz(h, 0.2, 15); return; }
    el.press();
    buzz(h, 0.4, 25);
    drawHud(); drawList();
  }

  // ------------------------------------------------------------ room scale
  // keep the terrain under your feet at floor level
  function snapFeet() {
    const c = camPos();
    board.updateWorldMatrix(true, true);
    board.position.y -= ctx.groundWorldY(c.x, c.z);
  }
  function enterRoomScale() {
    tableXf = { pos: board.position.clone(), quat: board.quaternion.clone(), s: board.scale.x };
    const c = camPos();
    levelBoard();                                   // no pitch / roll in room scale
    board.scale.setScalar(ROOM_WIDTH / Math.max(1, ctx.mapSize()));
    board.position.set(c.x, 0, c.z);                // map centre under your feet
    snapFeet();
    roomScale = true;
  }
  function exitRoomScale() {
    if (tableXf) { board.position.copy(tableXf.pos); board.quaternion.copy(tableXf.quat); board.scale.setScalar(tableXf.s); }
    roomScale = false;
    teleMarker.visible = false;
  }
  function toggleRoomScale() {
    for (const h of hands) { if (board.parent === h.c) scene.attach(board); h.grabbing = false; h.follow = null; h.teleArm = false; }
    two = null;
    if (roomScale) exitRoomScale(); else enterRoomScale();
    placed = true;
    drawHud();
  }
  function teleportTo(h) {
    const g = cmd.pickRay(rayFrom(h)).groundWorld;
    if (!g) return;
    const c = camPos();
    board.position.x += c.x - g.x;
    board.position.z += c.z - g.z;
    snapFeet();
    buzz(h, 0.5, 30);
  }

  // ------------------------------------------------------------ input events
  function onSelectStart(h) {
    if (!session) return;
    const ui = uiUnderRay(h);
    if (ui?.el) { pressElement(h, ui); return; }
    if (ui) { grabPanel(h, ui.obj); return; }
    if (!placed) {
      if (reticle.visible) {
        const p = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3();
        reticle.matrix.decompose(p, q, sc);
        board.position.copy(p);
        const c = camPos();
        board.rotation.set(0, Math.atan2(c.x - p.x, c.z - p.z), 0);   // face the board toward you (yaw only)
        if (!hudMoved) hudNeedsPlacing = true;
      }
      placed = true;
      reticle.visible = false;
      restoring = null;
      if (overlayMode) board.scale.setScalar(PHONE_WIDTH / Math.max(1, ctx.mapSize()));
      const l = readLayout();      // panels and size from last time, around the newly placed board
      if (l && !layoutRestored) { if (l.scale) board.scale.setScalar(l.scale); hudMoved = false; applyLayout(l, null); layoutRestored = true; }
      markLayout();
      return;
    }
    // phones (DOM overlay): a tap on a unit pins its card; moving, scaling and turning the board are
    // touch gestures on the overlay (see phone gestures below), not AR input
    if (overlayMode) { h.tapAt = performance.now(); return; }   // a quick tap that doesn't move pins (on release)
    // replays (nothing to command): the trigger on a unit pins its info card; on it again unpins
    if (!cmd?.can() && !hands.some((o) => o !== h && (o.teleArm || o.grabbing))) {
      const u = cmd?.pickRay(rayFrom(h)).unit;
      if (u) { pinned = pinned === u[0] ? null : u[0]; cardSig = ""; buzz(h, 0.3, 20); return; }
      if (pinned != null && !roomScale) { pinned = null; }
    }
    if (roomScale) {
      // a second trigger / pinch while the other hand is aiming or grabbing = two-hand world grab
      const other = hands.find((o) => o !== h && (o.teleArm || o.grabbing));
      if (other) {
        if (other.teleArm) { other.teleArm = false; startGrab(other); }
        startGrab(h);
        return;
      }
      h.teleArm = true;            // teleport on release
      return;
    }
    if (cmd?.can()) {
      const pick = cmd.pickRay(rayFrom(h));
      if (pick.unit || pick.ground) { h.cmdStart = pick; return; }
    }
    startGrab(h);
  }

  function onSelectEnd(h) {
    if (overlayMode && h.tapAt) {
      const quick = performance.now() - h.tapAt < 450 && gesture.lastMove < h.tapAt;
      h.tapAt = 0;
      const u = quick ? cmd?.pickRay(rayFrom(h)).unit : null;
      if (u) { pinned = pinned === u[0] ? null : u[0]; cardSig = ""; }
      return;
    }
    if (h.scrub) { h.scrub = false; if (scrubLoop != null) ctx.seekTo(scrubLoop); scrubLoop = null; drawHud(); return; }
    if (releasePanel(h)) return;
    if (h.teleArm) { h.teleArm = false; teleportTo(h); return; }
    if (h.cmdStart) {
      const start = h.cmdStart, end = cmd.pickRay(rayFrom(h));
      h.cmdStart = null; selBox.visible = false;
      const a = start.ground, b = end.ground;
      if (a && b && Math.hypot(a[0] - b[0], a[1] - b[1]) > 3) {        // drag: box select
        const [x0, x1] = [Math.min(a[0], b[0]), Math.max(a[0], b[0])], [y0, y1] = [Math.min(a[1], b[1]), Math.max(a[1], b[1])];
        cmd.boxSelect((row) => row[3] >= x0 && row[3] <= x1 && row[4] >= y0 && row[4] <= y1, false);
      } else if (start.unit && cmd.mine(start.unit)) {                  // tap own unit: select it
        cmd.clickSelect(start.unit, false);
      } else {                                                            // tap ground / enemy: command
        cmd.commandAt("smart", start);
      }
      buzz(h, 0.3, 30);
      return;
    }
    endGrab(h);
  }

  // is the hand physically over the board (tabletop)? grip then grabs the board, not a panel behind it
  function handOverBoard(h) {
    if (roomScale) return true;
    h.c.updateWorldMatrix(true, false);
    const p = ctx.world.worldToLocal(new THREE.Vector3().setFromMatrixPosition(h.c.matrixWorld));
    const half = ctx.mapSize() / 2 + 2;
    const bp = ctx.world.worldToLocal(board.getWorldPosition(new THREE.Vector3()));
    const sc = new THREE.Vector3().setFromMatrixScale(board.matrixWorld).x;
    return Math.abs(p.x - bp.x) < half && Math.abs(p.z - bp.z) < half && (p.y - bp.y) * sc < 0.45;
  }
  function onSqueezeStart(h) {
    if (!session) return;
    if (placed && handOverBoard(h)) { h.teleArm = false; startGrab(h); return; }
    const ui = uiUnderRay(h);
    if (ui) { grabPanel(h, ui.obj); return; }
    if (placed) { h.teleArm = false; startGrab(h); }
  }
  function onSqueezeEnd(h) {
    if (releasePanel(h)) return;
    endGrab(h);
  }

  // ------------------------------------------------------------ board grabbing
  // Tilt off (and always in room scale): grabs only move, yaw and scale the board, so it stays level.
  // Tilt on: full 6DoF; the board keeps exactly the pose you leave it in.
  const Y_UP = new THREE.Vector3(0, 1, 0);
  const tq = new THREE.Quaternion(), tv = new THREE.Vector3();
  const useTilt = () => tilt && !roomScale;
  const yawOf = (q) => { tv.set(0, 0, -1).applyQuaternion(q); return Math.atan2(-tv.x, -tv.z); };
  const levelBoard = () => { const e = new THREE.Euler().setFromQuaternion(board.quaternion, "YXZ"); board.rotation.set(0, e.y, 0); };

  function startSingle(h) {
    if (useTilt()) { h.c.attach(board); return; }   // rigidly follow the hand
    // level follow: remember where the board sits relative to the hand, in the hand's yaw frame
    h.c.updateWorldMatrix(true, false);
    const p0 = new THREE.Vector3().setFromMatrixPosition(h.c.matrixWorld);
    const yaw0 = yawOf(tq.setFromRotationMatrix(h.c.matrixWorld));
    h.follow = { off: board.position.clone().sub(p0).applyAxisAngle(Y_UP, -yaw0), boardYaw: board.rotation.y - yaw0 };
  }
  function updateSingle(h) {
    h.c.updateWorldMatrix(true, false);
    const p = new THREE.Vector3().setFromMatrixPosition(h.c.matrixWorld);
    const yaw = yawOf(tq.setFromRotationMatrix(h.c.matrixWorld));
    board.position.copy(p).add(h.follow.off.clone().applyAxisAngle(Y_UP, yaw));
    board.rotation.set(0, h.follow.boardYaw + yaw, 0);
  }
  function stopSingle(h) {
    h.follow = null;
    if (board.parent === h.c) scene.attach(board);  // keeps the world pose exactly where it was let go
  }
  function startGrab(h) {
    if (h.grabbing) return;
    h.grabbing = true;
    const others = hands.filter((o) => o !== h && o.grabbing);
    if (others.length) { stopSingle(others[0]); two = startTwo(others[0], h); }  // second hand: scale/rotate
    else startSingle(h);
  }
  function endGrab(h) {
    if (!h.grabbing) return;
    h.grabbing = false;
    if (two) {
      two = null;
      const other = hands.find((o) => o.grabbing);
      if (other) startSingle(other);                 // the remaining hand carries on alone
    } else {
      stopSingle(h);
    }
    if (!useTilt()) levelBoard();
    if (roomScale) snapFeet();
    markLayout();
  }

  const pa = new THREE.Vector3(), pb = new THREE.Vector3();
  const qa = new THREE.Quaternion(), qb = new THREE.Quaternion();
  function startTwo(a, b) {
    a.c.getWorldPosition(pa); b.c.getWorldPosition(pb);
    a.c.getWorldQuaternion(qa); b.c.getWorldQuaternion(qb);
    return { a, b, d0: pa.distanceTo(pb), s0: board.scale.x, yaw0: Math.atan2(pb.x - pa.x, pb.z - pa.z),
      axis0: pb.clone().sub(pa).normalize(), qa0: qa.clone(), qb0: qb.clone(),
      mid0: pa.clone().add(pb).multiplyScalar(0.5), pos0: board.position.clone(), quat0: board.quaternion.clone() };
  }
  // twist of quaternion q about a unit axis (swing-twist decomposition)
  function twistAbout(q, axis) {
    const d = q.x * axis.x + q.y * axis.y + q.z * axis.z;
    const t = new THREE.Quaternion(axis.x * d, axis.y * d, axis.z * d, q.w);
    return t.lengthSq() < 1e-9 ? new THREE.Quaternion() : t.normalize();
  }
  function updateTwo() {
    two.a.c.getWorldPosition(pa); two.b.c.getWorldPosition(pb);
    const kMax = roomScale ? 40 : 20;
    const k = Math.min(kMax, Math.max(0.05, pa.distanceTo(pb) / Math.max(0.01, two.d0)));
    const mid = pa.clone().add(pb).multiplyScalar(0.5);
    let delta;
    if (useTilt()) {
      // full rotation: swing the hand-to-hand axis, plus the hands' average twist around it
      two.a.c.getWorldQuaternion(qa); two.b.c.getWorldQuaternion(qb);
      const axis1 = pb.clone().sub(pa).normalize();
      const swing = new THREE.Quaternion().setFromUnitVectors(two.axis0, axis1);
      const da = qa.clone().multiply(two.qa0.clone().invert());
      const db = qb.clone().multiply(two.qb0.clone().invert());
      const avg = da.clone().slerp(db, 0.5);
      const twist = twistAbout(swing.clone().invert().multiply(avg), two.axis0);
      delta = swing.multiply(twist);
    } else {
      delta = new THREE.Quaternion().setFromAxisAngle(Y_UP, Math.atan2(pb.x - pa.x, pb.z - pa.z) - two.yaw0);
    }
    // scale + rotate about the starting midpoint, then follow the midpoint
    const off = two.pos0.clone().sub(two.mid0).multiplyScalar(k).applyQuaternion(delta);
    board.position.copy(mid).add(off);
    board.scale.setScalar(two.s0 * k);
    board.quaternion.copy(delta).multiply(two.quat0);
  }

  function setTilt(on) {
    if (roomScale) return;                           // room scale is always level
    tilt = on;
    // switching off mid-grab: drop rigid attachment and continue level
    for (const h of hands) if (h.grabbing && !two && board.parent === h.c) { stopSingle(h); startSingle(h); }
    if (!tilt) levelBoard();
    drawHud();
    markLayout();
  }

  // ------------------------------------------------------------ info panel (lives in the room, not on the board)
  const HUD_W = 1024, HUD_H = 620, HUD_M = 0.42;          // canvas px, and metres wide
  const LIST_H = 660, LIST_PER = 8;
  const mkPanel = (h) => {
    const canvas = document.createElement("canvas");
    canvas.width = HUD_W; canvas.height = h;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(HUD_M, HUD_M * h / HUD_W),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false }));
    mesh.renderOrder = 10;
    return { canvas, g: canvas.getContext("2d"), tex, mesh, h };
  };
  const main = mkPanel(HUD_H), list = mkPanel(LIST_H);
  const hud = main.mesh;
  hud.visible = false;
  scene.add(hud);
  // the replay list hangs just under the info panel and moves with it
  list.mesh.position.y = -(HUD_M * HUD_H / HUD_W) / 2 - (HUD_M * LIST_H / HUD_W) / 2 - 0.008;
  list.mesh.renderOrder = 11;
  list.mesh.visible = false;
  hud.add(list.mesh);
  let hudAt = 0, hudNeedsPlacing = false, hudMoved = false;
  let hoverKey = null, hoverX = null, listPage = 0, scrubLoop = null;

  let infoCache = null, infoAt = -1;
  const info = () => {          // once per frame, not once per button check
    if (infoAt !== frameCount || !infoCache) { infoCache = ctx.hudInfo(); infoAt = frameCount; }
    return infoCache;
  };
  let frameCount = 0, hudSig = "";
  const canSeek = () => { const i = info(); return i.source === "replay" && i.duration > 0; };
  const fmt = (loop) => { const s = Math.max(0, Math.floor(loop / 22.4)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
  const TRACK = { x: 150, y: 300, w: 842, h: 64 };        // hit area; the bar is drawn through its middle
  const trackLoop = (x) => Math.min(1, Math.max(0, (x - TRACK.x - 12) / (TRACK.w - 24))) * info().duration;

  const MARK_Y = 250, MARK_H = 36;
  const markX = (m) => TRACK.x + 12 + (TRACK.w - 24) * Math.min(1, m.loop / info().duration);
  // one hit box per timeline marker, rebuilt when the list changes
  let markEls = [], markSrc = null;
  function markerEls() {
    const i = info();
    if (!canSeek()) return [];
    if (markSrc !== i.markers) {
      markSrc = i.markers;
      markEls = i.markers.map((m, k) => {
        const cx = markX(m), half = m.kind === "fight" ? 13 : 10;
        return { id: "mark" + k, kind: "marker", m, x: cx - half, y: MARK_Y, w: half * 2, h: MARK_H, press: () => ctx.seekTo(m.loop) };
      });
    }
    return markEls;
  }
  const HUD_EL = [
    { id: "play", kind: "button", x: 32, y: 300, w: 100, h: 64, disabled: () => !canSeek(), on: () => !info().paused,
      label: () => (info().paused ? "▶" : "❚❚"), press: () => ctx.togglePause() },
    { id: "track", kind: "track", ...TRACK, disabled: () => !canSeek() },
    { id: "replays", kind: "button", x: 32, y: 392, w: 360, h: 64, disabled: () => info().source !== "replay" || !info().replays.length,
      on: () => list.mesh.visible, label: () => (list.mesh.visible ? "Hide replays" : "Replays…"),
      press: () => { list.mesh.visible = !list.mesh.visible; if (list.mesh.visible) listPage = Math.floor(currentIndex() / LIST_PER) || 0; drawList(); } },
    { id: "room", kind: "button", x: 412, y: 392, w: 288, h: 64, on: () => roomScale,
      label: () => (roomScale ? "Back to tabletop" : "Room scale"), press: () => toggleRoomScale() },
    { id: "tilt", kind: "button", x: 720, y: 392, w: 272, h: 64, on: () => tilt && !roomScale, disabled: () => roomScale,
      label: () => (roomScale ? "Tilt (tabletop only)" : `Tilt: ${tilt ? "on" : "off"}`), press: () => setTilt(!tilt) },
    // the replay's timeline: whose cameras, how much production, which look
    { id: "tlcams", kind: "button", x: 32, y: 476, w: 300, h: 64, disabled: () => !ctx.timeline?.loaded,
      label: () => `Cameras: ${ctx.timeline?.state.camsMode ?? "–"}`, press: () => ctx.timeline.cycleCams() },
    { id: "tlprod", kind: "button", x: 352, y: 476, w: 340, h: 64, disabled: () => !ctx.timeline?.loaded,
      label: () => { const m = ctx.timeline?.state.prodMode; return `Production: ${m === "focus" ? "pinned" : m ?? "–"}`; },
      press: () => ctx.timeline.cycleProd() },
    { id: "tlstyle", kind: "button", x: 712, y: 476, w: 280, h: 64, disabled: () => !ctx.timeline?.loaded,
      label: () => { const m = ctx.timeline?.state.prodStyle; return `Style: ${m === "holo" ? "hologram" : m ?? "–"}`; },
      press: () => ctx.timeline.cycleStyle() },
  ];
  const currentIndex = () => {
    const i = info();
    return Math.max(0, i.replays.findIndex((r) => i.currentReplay && r.path.endsWith(i.currentReplay)));
  };
  const pages = () => Math.max(1, Math.ceil(info().replays.length / LIST_PER));
  function listEls() {
    const i = info(), els = [];
    for (let k = 0; k < LIST_PER; k++) {
      const r = i.replays[listPage * LIST_PER + k];
      if (!r) break;
      els.push({ id: "row" + k, kind: "row", x: 24, y: 78 + k * 62, w: 976, h: 56, replay: r,
        press: () => { ctx.loadReplay(r.path); list.mesh.visible = false; } });
    }
    els.push({ id: "prev", kind: "button", x: 24, y: 584, w: 220, h: 60, disabled: () => listPage <= 0, label: () => "◀  Newer",
      press: () => { listPage = Math.max(0, listPage - 1); } });
    els.push({ id: "next", kind: "button", x: 264, y: 584, w: 220, h: 60, disabled: () => listPage >= pages() - 1, label: () => "Older  ▶",
      press: () => { listPage = Math.min(pages() - 1, listPage + 1); } });
    els.push({ id: "close", kind: "button", x: 780, y: 584, w: 220, h: 60, label: () => "Close", press: () => { list.mesh.visible = false; } });
    return els;
  }

  // first placement: just past the far edge of the board, facing you; after that it stays put
  function placeHud() {
    board.updateWorldMatrix(true, false);
    const wp = new THREE.Vector3(), wq = new THREE.Quaternion(), ws = new THREE.Vector3();
    board.matrixWorld.decompose(wp, wq, ws);
    const size = ctx.mapSize() * ws.x;
    hud.position.set(0, 0.2, -size * 0.5 - 0.06).applyQuaternion(wq).add(wp);
    const c = camPos();
    hud.lookAt(c.x, hud.position.y, c.z);
    hudNeedsPlacing = false;
  }

  function drawButton(g, el, prefix) {
    const on = el.on?.(), dis = el.disabled?.(), hover = hoverKey === prefix + el.id && !dis;
    g.fillStyle = dis ? "#141922" : on ? (hover ? "#3d63a3" : "#2f4a7a") : (hover ? "#2a3550" : "#1b2130");
    g.strokeStyle = dis ? "#222936" : hover ? "#9cc2ff" : on ? "#4a6db0" : "#2c3446";
    g.lineWidth = hover ? 5 : 3;
    g.beginPath(); g.roundRect(el.x, el.y, el.w, el.h, 18); g.fill(); g.stroke();
    const label = el.label();
    g.fillStyle = dis ? "#5d6577" : "#eef2f8"; g.font = `600 ${label.length > 14 ? 26 : 32}px system-ui, sans-serif`; g.textAlign = "center";
    g.fillText(label, el.x + el.w / 2, el.y + el.h / 2 + 10); g.textAlign = "left";
  }

  function drawHud() {
    const i = info(), g = main.g;
    g.clearRect(0, 0, HUD_W, HUD_H);
    g.fillStyle = "rgba(12,15,22,0.88)";
    g.beginPath(); g.roundRect(0, 0, HUD_W, HUD_H, 28); g.fill();
    g.fillStyle = "#d8dde6"; g.font = "600 44px system-ui, sans-serif";
    g.fillText(i.map || "Waiting for bridge…", 32, 64);
    g.font = "600 64px system-ui, sans-serif"; g.textAlign = "right";
    g.fillText(i.clock + (i.paused ? " ❚❚" : i.speed !== 1 ? ` ${i.speed}×` : ""), 992, 72);
    g.textAlign = "left"; g.font = "36px system-ui, sans-serif";
    i.players.slice(0, 2).forEach((p, k) => {
      const y = 128 + k * 62;
      g.font = "36px system-ui, sans-serif";
      g.fillStyle = p.color; g.fillRect(32, y - 26, 28, 28);
      g.fillStyle = "#d8dde6"; g.fillText(`${p.name} · ${p.race}`, 76, y);
      g.fillStyle = "#8b95a7"; g.textAlign = "right"; g.fillText(`${p.units} units · ${p.structs} bldg`, 992, y); g.textAlign = "left";
      if (p.statLine) { g.font = "24px system-ui, sans-serif"; g.fillStyle = "#8b95a7"; g.fillText(p.statLine, 76, y + 28); }
    });
    // army value over the game, behind the timeline bar
    const army = ctx.timeline?.loaded ? ctx.timeline.armySeries() : null;
    if (army && i.duration) {
      const gx0 = TRACK.x + 12, gw = TRACK.w - 24, gy1 = TRACK.y + TRACK.h / 2 - 9, gh = 34;
      for (const [pid, s] of Object.entries(army.series)) {
        const p = i.players.find((q) => q.id === +pid);
        g.beginPath();
        s.forEach(([l, v], k) => { const x = gx0 + gw * l / i.duration, y = gy1 - gh * v / army.max; k ? g.lineTo(x, y) : g.moveTo(x, y); });
        g.strokeStyle = p?.color || "#9aa3b2"; g.globalAlpha = 0.75; g.lineWidth = 3; g.stroke(); g.globalAlpha = 1;
      }
    }
    // timeline: bar, progress, handle, hover preview
    const seekable = canSeek(), barY = TRACK.y + TRACK.h / 2, x0 = TRACK.x + 12, x1 = TRACK.x + TRACK.w - 12;
    const shown = scrubLoop ?? i.loop, frac = seekable ? Math.min(1, shown / i.duration) : 0;
    g.fillStyle = "#222a38"; g.beginPath(); g.roundRect(x0, barY - 7, x1 - x0, 14, 7); g.fill();
    if (seekable) {
      g.fillStyle = "#4a6db0"; g.beginPath(); g.roundRect(x0, barY - 7, Math.max(14, (x1 - x0) * frac), 14, 7); g.fill();
      const hx = x0 + (x1 - x0) * frac, hot = hoverKey === "hud:track" || scrubLoop != null;
      g.fillStyle = hot ? "#cfe1ff" : "#eef2f8"; g.beginPath(); g.arc(hx, barY, hot ? 17 : 13, 0, Math.PI * 2); g.fill();
      g.fillStyle = "#8b95a7"; g.font = "24px system-ui, sans-serif"; g.textAlign = "right";
      g.fillText(fmt(i.duration), x1, TRACK.y + TRACK.h - 2); g.textAlign = "left";
      const px = scrubLoop != null ? hx : hoverKey === "hud:track" && hoverX != null ? Math.min(x1, Math.max(x0, hoverX)) : null;
      if (px != null) {
        const t = fmt(scrubLoop ?? trackLoop(px));
        g.font = "600 26px system-ui, sans-serif"; const tw = g.measureText(t).width + 20;
        const bx = Math.min(x1 - tw, Math.max(x0, px - tw / 2));
        g.fillStyle = "#2f4a7a"; g.beginPath(); g.roundRect(bx, TRACK.y - 30, tw, 34, 8); g.fill();
        g.fillStyle = "#fff"; g.fillText(t, bx + 10, TRACK.y - 5);
        if (scrubLoop == null) { g.fillStyle = "rgba(207,225,255,0.6)"; g.fillRect(px - 2, barY - 16, 4, 32); }
      }
    } else {
      g.fillStyle = "#5d6577"; g.font = "24px system-ui, sans-serif";
      g.fillText(i.source === "live" ? "live game" : "timeline: replays only", x0 + 8, TRACK.y + 2);
    }
    // timeline markers: orange diamonds for fights (bigger = more lost), dots in the player's colour for expansions
    let tipFor = null;
    for (const el of markerEls()) {
      const m = el.m, cx = el.x + el.w / 2, cy = MARK_Y + MARK_H / 2, hot = hoverKey === "hud:" + el.id;
      if (hot) tipFor = el;
      g.save(); g.translate(cx, cy);
      if (m.kind === "fight") {
        const r = (6 + Math.min(7, Math.sqrt(m.value) / 14)) * (hot ? 1.35 : 1);
        g.rotate(Math.PI / 4); g.fillStyle = hot ? "#ffc38a" : "#ff9a4a"; g.fillRect(-r, -r, r * 2, r * 2);
      } else {
        const p = i.players.find((q) => q.id === m.player);
        g.fillStyle = p?.color || "#9aa3b2"; g.beginPath(); g.arc(0, 0, hot ? 9 : 6, 0, Math.PI * 2); g.fill();
        g.strokeStyle = "#e8ecf4"; g.lineWidth = 2; g.stroke();
      }
      g.restore();
    }
    for (const el of HUD_EL) if (el.kind === "button") drawButton(g, el, "hud:");
    g.fillStyle = "#6b7588"; g.font = "24px system-ui, sans-serif";
    if (i.perf) {   // ?perf in the URL: frame rate instead of the hint
      g.fillStyle = "#9fe0a8"; g.font = "26px ui-monospace, monospace";
      g.fillText(`${i.perf.fps} fps · worst ${i.perf.ms} ms · ${i.perf.calls} draws · ${(i.perf.tris / 1000).toFixed(0)}k tris`, 32, 590);
    } else g.fillText("trigger / pinch to press · drag the timeline · tap a marker to jump · grab the panel to move it", 32, 590);
    if (tipFor) {
      const m = tipFor.m, label = `${fmt(m.loop)}  ${m.label.replace(/P(\d)/g, (_, n) => i.playerName(+n))}`;
      g.font = "600 26px system-ui, sans-serif";
      const tw = g.measureText(label).width + 24, cx = tipFor.x + tipFor.w / 2;
      const bx = Math.min(HUD_W - 16 - tw, Math.max(16, cx - tw / 2)), by = MARK_Y - 40;
      g.fillStyle = "#2f4a7a"; g.beginPath(); g.roundRect(bx, by, tw, 36, 8); g.fill();
      g.fillStyle = "#fff"; g.fillText(label, bx + 12, by + 26);
    }
    main.tex.needsUpdate = true;
  }

  function drawList() {
    if (!list.mesh.visible) return;
    const i = info(), g = list.g, cur = currentIndex();
    g.clearRect(0, 0, HUD_W, LIST_H);
    g.fillStyle = "rgba(12,15,22,0.92)";
    g.beginPath(); g.roundRect(0, 0, HUD_W, LIST_H, 28); g.fill();
    g.fillStyle = "#d8dde6"; g.font = "600 36px system-ui, sans-serif";
    g.fillText("Replays", 28, 52);
    g.fillStyle = "#8b95a7"; g.font = "26px system-ui, sans-serif"; g.textAlign = "right";
    g.fillText(`page ${listPage + 1} / ${pages()} · newest first`, 996, 52); g.textAlign = "left";
    for (const el of listEls()) {
      if (el.kind !== "row") { drawButton(g, el, "list:"); continue; }
      const isCur = i.replays.indexOf(el.replay) === cur, hover = hoverKey === "list:" + el.id;
      g.fillStyle = isCur ? (hover ? "#3d63a3" : "#2f4a7a") : (hover ? "#2a3550" : "#161b26");
      g.beginPath(); g.roundRect(el.x, el.y, el.w, el.h, 12); g.fill();
      if (hover) { g.strokeStyle = "#9cc2ff"; g.lineWidth = 4; g.stroke(); }
      g.fillStyle = "#eef2f8"; g.font = "30px system-ui, sans-serif";
      let name = el.replay.name;
      while (g.measureText(name).width > 820 && name.length > 4) name = name.slice(0, -2);
      if (name !== el.replay.name) name += "…";
      g.fillText(name, el.x + 18, el.y + 38);
      g.fillStyle = isCur ? "#cfe1ff" : "#6b7588"; g.font = "24px system-ui, sans-serif"; g.textAlign = "right";
      g.fillText(isCur ? "playing" : `${el.replay.kb} KB`, el.x + el.w - 18, el.y + 37); g.textAlign = "left";
    }
    list.tex.needsUpdate = true;
  }

  // ------------------------------------------------------------ unit info card (point at a unit; trigger pins it)
  const CARD_W = 560, CARD_M = 0.11;                      // canvas px, metres wide at 0.6 m away
  const cardCanvas = document.createElement("canvas");
  cardCanvas.width = CARD_W; cardCanvas.height = 300;
  const cardG = cardCanvas.getContext("2d");
  const cardTex = new THREE.CanvasTexture(cardCanvas);
  cardTex.colorSpace = THREE.SRGBColorSpace;
  const card = new THREE.Mesh(new THREE.PlaneGeometry(1, 1),
    new THREE.MeshBasicMaterial({ map: cardTex, transparent: true, depthTest: false }));
  card.renderOrder = 12; card.visible = false;
  scene.add(card);
  const stem = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 6).translate(0, 0.5, 0),
    new THREE.MeshBasicMaterial({ color: 0xd8dde6, transparent: true, opacity: 0.6, depthTest: false }));
  stem.renderOrder = 11; stem.visible = false;
  scene.add(stem);
  let pinned = null, hoverUnit = null, cardId = null, cardSig = "", cardH = 1;
  const unitTop = new THREE.Vector3(), cardTmp = new THREE.Vector3();

  function drawCard(info) {
    const c = describe(info);
    const H = 92 + c.bars.length * 40 + c.lines.length * 36 + 14;
    if (cardCanvas.height !== H) { cardCanvas.height = H; cardTex.dispose(); }   // new size: the GPU texture must be reallocated
    const g = cardG;
    g.clearRect(0, 0, CARD_W, H);
    g.fillStyle = "rgba(12,15,22,0.92)"; g.beginPath(); g.roundRect(0, 0, CARD_W, H, 22); g.fill();
    g.fillStyle = c.color; g.fillRect(0, 18, 8, 52);
    g.fillStyle = "#eef2f8"; g.font = "600 38px system-ui, sans-serif";
    let title = c.title; while (g.measureText(title).width > CARD_W - 60 && title.length > 4) title = title.slice(0, -2);
    g.fillText(title, 28, 52);
    g.font = "26px system-ui, sans-serif"; g.fillStyle = c.color;
    g.fillText((c.sub || "") + (info.id === pinned ? "  · pinned" : ""), 28, 84);
    let y = 104;
    for (const b of c.bars) {
      const f = Math.max(0, Math.min(1, b.frac ?? b.cur / b.max));
      g.fillStyle = "#8b95a7"; g.font = "24px system-ui, sans-serif"; g.fillText(b.label, 28, y + 22);
      g.fillStyle = "#252c3b"; g.beginPath(); g.roundRect(150, y + 6, 250, 18, 9); g.fill();
      g.fillStyle = b.color; g.beginPath(); g.roundRect(150, y + 6, Math.max(10, 250 * f), 18, 9); g.fill();
      g.fillStyle = "#d8dde6"; g.textAlign = "right";
      g.fillText(b.frac != null ? Math.round(b.frac * 100) + "%" : `${b.cur}/${b.max}`, CARD_W - 24, y + 22); g.textAlign = "left";
      y += 40;
    }
    g.font = "28px system-ui, sans-serif"; g.fillStyle = "#c9d1de";
    for (const l of c.lines) {
      let t = l; while (g.measureText(t).width > CARD_W - 56 && t.length > 4) t = t.slice(0, -2);
      g.fillText(t === l ? t : t + "…", 28, y + 26); y += 36;
    }
    cardTex.needsUpdate = true;
    cardH = H / CARD_W;
  }

  function updateCard(now) {
    const id = pinned ?? hoverUnit;
    const info = id != null ? ctx.unitInfo(id) : null;
    if (!info || !placed) { card.visible = stem.visible = false; if (pinned != null && !info) pinned = null; cardId = null; return; }
    ctx.inspect([id]);
    const sig = JSON.stringify([info, pinned]);
    if (sig !== cardSig || id !== cardId) { cardSig = sig; cardId = id; drawCard(info); }
    // float above the unit, facing you, staying about the same apparent size
    const u = ctx.unitPos(id);
    if (!u) { card.visible = stem.visible = false; return; }
    world.localToWorld(unitTop.set(u[0], u[2] + (u.top ?? u[3] * 1.5), -u[1]));
    const cam = camPos(), dist = Math.max(0.15, cam.distanceTo(unitTop));
    const w = CARD_M * Math.min(3, dist / 0.6) * (roomScale ? 1.4 : 1);
    const lift = w * 0.35;
    card.scale.set(w, w * cardH, 1);
    card.position.copy(unitTop).add(cardTmp.set(0, lift + (w * cardH) / 2, 0));
    card.lookAt(cam.x, card.position.y, cam.z);
    stem.position.copy(unitTop);
    stem.scale.set(w * 0.006, lift, w * 0.006);
    card.visible = stem.visible = true;
  }

  // ------------------------------------------------------------ hands and controllers (minimal)
  // Controllers: a thin ring around the grip and a dot at the pointer; the ring brightens with the
  // trigger and tightens with the grip. Hands: a dot per joint and thin bones; thumb and index tips
  // turn cyan when they pinch.
  const vizWhite = new THREE.Color(0xe8ecf4), vizCyan = new THREE.Color(0x7cf0ff), vizTmp = new THREE.Color();
  const grips = [0, 1].map((i) => {
    const g = renderer.xr.getControllerGrip(i);
    const ringMat = new THREE.MeshBasicMaterial({ color: 0xe8ecf4, transparent: true, opacity: 0.55 });
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.034, 0.0022, 6, 40), ringMat);
    ring.position.set(0, 0.012, -0.035); ring.rotation.x = Math.PI / 2 - 0.45;
    g.add(ring);
    g.userData = { ring, ringMat };
    g.visible = false;
    scene.add(g);
    return g;
  });
  const tipDots = hands.map((h) => {
    const d = new THREE.Mesh(new THREE.SphereGeometry(0.0045, 10, 8),
      new THREE.MeshBasicMaterial({ color: 0xe8ecf4, transparent: true, opacity: 0.8 }));
    h.c.add(d);
    return d;
  });
  const JOINTS = ["wrist",
    "thumb-metacarpal", "thumb-phalanx-proximal", "thumb-phalanx-distal", "thumb-tip",
    ...["index", "middle", "ring", "pinky"].flatMap((f) => [`${f}-finger-metacarpal`, `${f}-finger-phalanx-proximal`,
      `${f}-finger-phalanx-intermediate`, `${f}-finger-phalanx-distal`, `${f}-finger-tip`])];
  const BONES = [];
  { const chain = (names) => { for (let i = 0; i + 1 < names.length; i++) BONES.push([JOINTS.indexOf(names[i]), JOINTS.indexOf(names[i + 1])]); };
    chain(["wrist", "thumb-metacarpal", "thumb-phalanx-proximal", "thumb-phalanx-distal", "thumb-tip"]);
    for (const f of ["index", "middle", "ring", "pinky"])
      chain(["wrist", `${f}-finger-metacarpal`, `${f}-finger-phalanx-proximal`, `${f}-finger-phalanx-intermediate`, `${f}-finger-phalanx-distal`, `${f}-finger-tip`]); }
  const handDots = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 1),
    new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.7, depthWrite: false }), JOINTS.length * 2);
  handDots.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  handDots.setColorAt(0, vizWhite);
  handDots.frustumCulled = false; handDots.visible = false; handDots.renderOrder = 8;
  scene.add(handDots);
  const lineGeo = new THREE.BufferGeometry();
  lineGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(BONES.length * 2 * 2 * 3), 3).setUsage(THREE.DynamicDrawUsage));
  const handLines = new THREE.LineSegments(lineGeo, new THREE.LineBasicMaterial({ color: 0xe8ecf4, transparent: true, opacity: 0.35, depthWrite: false }));
  handLines.frustumCulled = false; handLines.visible = false; handLines.renderOrder = 8;
  scene.add(handLines);
  const jm = new THREE.Matrix4(), jp = new THREE.Vector3(), jq = new THREE.Quaternion(), js = new THREE.Vector3();
  const jointPos = [[], []];

  function updateBodyViz(frame) {
    const ref = renderer.xr.getReferenceSpace();
    let dots = 0, segs = 0;
    const lp = lineGeo.attributes.position;
    hands.forEach((h, i) => {
      const src = h.source, g = grips[i];
      // controllers
      g.visible = !!src && !src.hand;
      tipDots[i].visible = !!src && !src.hand;
      if (g.visible) {
        const trig = src.gamepad?.buttons?.[0]?.value || 0, sq = src.gamepad?.buttons?.[1]?.value || 0;
        g.userData.ringMat.color.copy(vizWhite).lerp(vizCyan, trig);
        g.userData.ringMat.opacity = 0.45 + 0.45 * Math.max(trig, sq);
        g.userData.ring.scale.setScalar(1 - 0.25 * sq);
        tipDots[i].material.color.copy(vizWhite).lerp(vizCyan, trig);
      }
      // hands
      if (!src?.hand) return;
      const P = jointPos[i];
      JOINTS.forEach((name, k) => {
        const space = src.hand.get(name), pose = space && frame.getJointPose?.(space, ref);
        if (!pose) { P[k] = null; return; }
        const t = pose.transform.position;
        P[k] = (P[k] || new THREE.Vector3()).set(t.x, t.y, t.z);
        P[k].r = pose.radius || 0.008;
      });
      const pinch = P[4] && P[9] ? P[4].distanceTo(P[9]) < 0.022 : false;
      P.forEach((p, k) => {
        if (!p) return;
        const tip = name => name.endsWith("tip");
        const r = tip(JOINTS[k]) ? 0.0042 : Math.min(0.0034, Math.max(0.0022, p.r * 0.3));
        jm.compose(p, jq.identity(), js.setScalar(r));
        handDots.setMatrixAt(dots, jm);
        handDots.setColorAt(dots, pinch && (k === 4 || k === 9) ? vizCyan : vizWhite);
        dots++;
      });
      for (const [a, b] of BONES) {
        if (!P[a] || !P[b]) continue;
        lp.setXYZ(segs * 2, P[a].x, P[a].y, P[a].z); lp.setXYZ(segs * 2 + 1, P[b].x, P[b].y, P[b].z);
        segs++;
      }
    });
    handDots.count = dots; handDots.visible = dots > 0;
    if (dots) { handDots.instanceMatrix.needsUpdate = true; handDots.instanceColor.needsUpdate = true; }
    lineGeo.setDrawRange(0, segs * 2); handLines.visible = segs > 0; lp.needsUpdate = true;
  }

  // ------------------------------------------------------------ phone gestures (DOM overlay)
  // One finger drags the board along the floor, two fingers pinch to scale (about the point between them)
  // and twist to turn it. Touches that start on the panel or pill are left to the panel.
  const gesture = { touches: new Map(), moved: false, lastMove: 0 };
  const ndc = new THREE.Vector2(), gRay = new THREE.Raycaster(), gPlane = new THREE.Plane(), gHit = new THREE.Vector3();
  function floorPoint(x, y, out) {
    const cams = renderer.xr.getCamera().cameras;
    const cam = cams?.[0] || renderer.xr.getCamera();
    ndc.set((x / innerWidth) * 2 - 1, -(y / innerHeight) * 2 + 1);
    gRay.setFromCamera(ndc, cam);
    gPlane.set(new THREE.Vector3(0, 1, 0), -board.position.y);
    return gRay.ray.intersectPlane(gPlane, out);
  }
  function gestureState() {
    const pts = [...gesture.touches.values()];
    if (!pts.length) return null;
    const mid = pts.reduce((a, p) => [a[0] + p[0] / pts.length, a[1] + p[1] / pts.length], [0, 0]);
    const st = { n: pts.length, mid, floor: floorPoint(mid[0], mid[1], new THREE.Vector3()) };
    if (pts.length >= 2) {
      st.dist = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]);
      st.ang = Math.atan2(pts[1][1] - pts[0][1], pts[1][0] - pts[0][0]);
    }
    return st;
  }
  let gPrev = null;
  const gestureOK = () => overlayMode && placed && !roomScale;
  function onTouch(e) {
    if (!gestureOK()) return;
    for (const t of e.changedTouches) {
      if (e.type === "touchstart") {
        if (t.target.closest?.("#hud, #pill")) continue;
        gesture.touches.set(t.identifier, [t.clientX, t.clientY]);
        if (gesture.touches.size === 1) gesture.moved = false;
      } else if (e.type === "touchmove") {
        if (gesture.touches.has(t.identifier)) gesture.touches.set(t.identifier, [t.clientX, t.clientY]);
      } else gesture.touches.delete(t.identifier);
    }
    if (!gesture.touches.size) { if (gPrev) markLayout(); gPrev = null; return; }
    const now = gestureState();
    if (e.type !== "touchmove" || !gPrev || now.n !== gPrev.n) { gPrev = now; return; }   // new finger: re-anchor
    e.preventDefault();
    const boardW = board.scale.x * Math.max(1, ctx.mapSize());
    const nearBoard = (p) => p && Math.hypot(p.x - board.position.x, p.z - board.position.z) < boardW * 1.5;
    if (now.floor && gPrev.floor && now.floor.distanceTo(gPrev.floor) < boardW) {
      // slide with the fingers (a grazing view of the floor can jump the point far away: ignore those)
      board.position.x += now.floor.x - gPrev.floor.x;
      board.position.z += now.floor.z - gPrev.floor.z;
      if (now.floor.distanceTo(gPrev.floor) > 0.002) { gesture.moved = true; gesture.lastMove = performance.now(); }
    }
    if (now.n >= 2 && gPrev.dist > 10) {
      // pivot: the floor point between the fingers if it's on or near the board, else the board's centre
      const pivot = nearBoard(now.floor) ? now.floor : board.position.clone();
      const k = Math.min(1.5, Math.max(0.67, now.dist / gPrev.dist));
      const da = -(now.ang - gPrev.ang);
      const minS = 0.05 / Math.max(1, ctx.mapSize()), maxS = 6 / Math.max(1, ctx.mapSize());
      const kk = Math.min(maxS, Math.max(minS, board.scale.x * k)) / board.scale.x;
      // scale and turn about the floor point between the fingers
      const off = new THREE.Vector3().subVectors(board.position, pivot);
      off.y = 0; off.multiplyScalar(kk).applyAxisAngle(Y_UP, da);
      board.position.x = pivot.x + off.x; board.position.z = pivot.z + off.z;
      board.scale.multiplyScalar(kk);
      board.rotateOnWorldAxis(Y_UP, da);
      if (Math.abs(kk - 1) > 0.003 || Math.abs(da) > 0.003) { gesture.moved = true; gesture.lastMove = performance.now(); }
    }
    gPrev = now;
  }
  for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"])
    uiRoot?.addEventListener(type, onTouch, { passive: false });

  // ------------------------------------------------------------ remembered layout
  // Saved in localStorage (per browser, so per headset). The board's pose is kept as a persistent
  // spatial anchor where the browser supports it (Quest Browser does), so next time the board comes back
  // to the same spot in your room without placing it. The info panel and PC screen are stored relative
  // to the board; tilt and the board's size too. Without anchors you place the board as usual and the
  // panels come back around it.
  const LAYOUT_KEY = handheld ? "sc2viz.layout.v1.handheld" : "sc2viz.layout.v1";
  let layoutDirty = 0, savingAnchor = false, restoring = null; // restoring: { anchor, saved } until it's located
  const readLayout = () => { try { return JSON.parse(localStorage.getItem(LAYOUT_KEY) || "null"); } catch { return null; } };
  const writeLayout = (l) => { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(l)); } catch {} };
  const boardPose = () => {            // board world matrix without its scale
    board.updateWorldMatrix(true, false);
    const p = new THREE.Vector3(), q = new THREE.Quaternion();
    board.matrixWorld.decompose(p, q, new THREE.Vector3());
    return new THREE.Matrix4().compose(p, q, new THREE.Vector3(1, 1, 1));
  };
  const relTo = (base, obj) => { obj.updateWorldMatrix(true, false); return base.clone().invert().multiply(obj.matrixWorld).toArray(); };
  function markLayout() { if (!roomScale && placed) layoutDirty = performance.now(); }

  async function saveLayout(frame) {
    layoutDirty = 0;
    const base = boardPose();
    const prev = readLayout() || {};
    const l = { v: 1, scale: board.scale.x, tilt, hud: relTo(base, hud), anchor: prev.anchor || null,
                screen: screen?.placed ? { m: relTo(base, screen.panel), w: screen.width } : prev.screen || null, at: Date.now() };
    writeLayout(l);
    // new persistent anchor at the board, replacing the old one
    if (!frame.createAnchor || savingAnchor) return;
    savingAnchor = true;
    try {
      const p = new THREE.Vector3(), q = new THREE.Quaternion();
      base.decompose(p, q, new THREE.Vector3());
      const anchor = await frame.createAnchor(new XRRigidTransform({ x: p.x, y: p.y, z: p.z }, { x: q.x, y: q.y, z: q.z, w: q.w }),
                                              renderer.xr.getReferenceSpace());
      if (anchor?.requestPersistentHandle) {
        const uuid = await anchor.requestPersistentHandle();
        if (l.anchor && l.anchor !== uuid) session?.deletePersistentAnchor?.(l.anchor).catch(() => {});
        writeLayout({ ...readLayout(), anchor: uuid });
      }
    } catch (e) { console.warn("anchor save failed", e); }
    savingAnchor = false;
  }

  async function restoreLayout() {
    const l = readLayout();
    if (!l) return;
    if (l.tilt != null) tilt = !!l.tilt;
    if (l.anchor && session?.restorePersistentAnchor) {
      try { restoring = { anchor: await session.restorePersistentAnchor(l.anchor), l, since: performance.now() }; }
      catch (e) { console.warn("anchor restore failed", e); restoring = null; }
    }
  }
  // put the board (if a pose is given) and the panels back
  function applyLayout(l, poseMatrix) {
    if (poseMatrix) {
      poseMatrix.decompose(board.position, board.quaternion, new THREE.Vector3());
      board.scale.setScalar(l.scale || board.scale.x);
      placed = true; reticle.visible = false;
    }
    const base = boardPose();
    if (l.hud) { base.clone().multiply(new THREE.Matrix4().fromArray(l.hud)).decompose(hud.position, hud.quaternion, new THREE.Vector3()); hudMoved = true; hudNeedsPlacing = false; }
    if (l.screen && screen?.placeAt) screen.placeAt(base.clone().multiply(new THREE.Matrix4().fromArray(l.screen.m)), l.screen.w);
    drawHud();
  }
  function layoutFrame(frame) {
    if (restoring) {
      const pose = frame.getPose(restoring.anchor.anchorSpace, renderer.xr.getReferenceSpace());
      if (pose) {
        applyLayout(restoring.l, new THREE.Matrix4().fromArray(pose.transform.matrix));
        restoring = null; layoutRestored = true;
      } else if (performance.now() - restoring.since > 8000) restoring = null;   // not found here: place it by hand
    }
    if (layoutDirty && performance.now() - layoutDirty > 1200 && !hands.some((h) => h.grabbing || h.panel)) saveLayout(frame);
  }
  let layoutRestored = false;

  // ------------------------------------------------------------ per frame
  const prevButtons = new Map();
  function pressed(src, idx) {
    const b = src.gamepad?.buttons?.[idx]?.pressed || false;
    const key = src.handedness + idx, was = prevButtons.get(key) || false;
    prevButtons.set(key, b);
    return b && !was;
  }
  function showRay(h, dist, color) {
    h.ray.visible = true;
    h.ray.scale.z = Math.max(0.05, Math.min(roomScale ? 30 : 3, dist));
    h.ray.material.color.setHex(color);
  }

  function update(frame) {
    if (!session || !frame) return;
    frameCount++;
    layoutFrame(frame);
    if (!placed && hitSource) {
      const hits = frame.getHitTestResults(hitSource);
      const ref = renderer.xr.getReferenceSpace();
      if (hits.length) {
        reticle.matrix.fromArray(hits[0].getPose(ref).transform.matrix);
        reticle.visible = true;
      } else reticle.visible = false;
    }
    if (hudNeedsPlacing && !overlayMode) placeHud();
    if (twoPanel) updateTwoPanel();
    updateBodyViz(frame);
    if (two) updateTwo();
    else for (const h of hands) if (h.grabbing && h.follow) updateSingle(h);
    if (roomScale && (two || hands.some((h) => h.grabbing))) snapFeet();

    for (const src of session.inputSources) {
      if (!src.gamepad) continue;
      const right = src.handedness === "right";
      if (pressed(src, 4)) { if (right && cmd?.can()) cmd.selectArmy(); else if (!right) ctx.send({ cmd: "pause" }); }  // A / X
      if (pressed(src, 5)) { if (right && cmd?.can()) ctx.selected.clear(); else if (!right) ctx.cycleSpeed(); }       // B / Y
      if (pressed(src, 3)) { if (right) toggleRoomScale(); else { if (roomScale) toggleRoomScale(); placed = false; } }  // stick clicks
      // resizing the screen panel while holding it: stick up = bigger
      if (hands.some((h) => h.panel === screen?.panel && h.source === src)) {
        const ay = src.gamepad.axes?.[3] || 0;
        if (Math.abs(ay) > 0.2) { screen.resize(1 - ay * 0.02); markLayout(); }
      }
      if (!right) {                                           // left thumbstick: seek ±30 s in replays
        const ax = src.gamepad.axes?.[2] || 0, key = "seek";
        const was = prevButtons.get(key) || 0, dir = ax > 0.7 ? 1 : ax < -0.7 ? -1 : 0;
        if (dir && dir !== was) ctx.seekBy?.(dir * 30);
        prevButtons.set(key, dir);
      }
    }

    // rays, hover and the teleport marker
    let hover = null, hx = null, teleHand = null, teleAt = null;
    hoverUnit = null;
    for (const h of hands) {
      if (!h.source) { h.ray.visible = false; continue; }
      const isHand = !!h.source.hand;
      if (h.scrub) {                                   // dragging along the timeline
        const ui = uiUnderRay(h);
        if (ui?.obj === hud && ui.y !== undefined) { scrubLoop = trackLoop(ui.x); showRay(h, ui.dist, 0x9cc2ff); }
        hover = "hud:track";
        continue;
      }
      if (h.panel || h.grabbing) { h.ray.visible = !isHand; h.ray.scale.z = 0.3; h.ray.material.color.setHex(0xffffff); continue; }
      const ui = uiUnderRay(h);
      if (ui) {
        if (ui.key && !hover) { hover = ui.key; hx = ui.x; }
        showRay(h, ui.dist, ui.el ? (ui.el.disabled?.() ? 0x6b7588 : 0x9cc2ff) : 0xd8dde6);
        continue;
      }
      if (!placed) { h.ray.visible = !isHand; h.ray.scale.z = 0.6; h.ray.material.color.setHex(0xffffff); continue; }
      if (roomScale) {
        const pk = cmd.pickRay(rayFrom(h));
        if (pk.unit && hoverUnit == null) hoverUnit = pk.unit[0];
        const g = pk.groundWorld;
        if (g) {
          showRay(h, g.distanceTo(raycaster.ray.origin), h.teleArm ? 0x7cf0ff : 0x5aa8b8);
          // one marker: the hand that's aiming wins, else the right hand
          if (!teleHand || h.teleArm || (h.source.handedness === "right" && !teleHand.teleArm)) { teleHand = h; teleAt = g; }
        } else { h.ray.visible = !isHand; h.ray.scale.z = 0.6; h.ray.material.color.setHex(0xffffff); }
        continue;
      }
      // tabletop: point at a unit for its info card; command feedback when you can command
      const pick = cmd ? cmd.pickRay(rayFrom(h)) : null;
      if (pick?.unit && hoverUnit == null) hoverUnit = pick.unit[0];
      if (isHand) {   // hands stay ray-less unless they're on a unit or UI
        if (pick?.unit) showRay(h, 0.5, 0xd8dde6); else h.ray.visible = false;
        continue;
      }
      if (!cmd?.can()) { showRay(h, pick?.unit ? 0.5 : 0.6, pick?.unit ? 0xd8dde6 : 0xffffff); continue; }
      const hitWorld = pick?.unit ? null : pick?.groundWorld;
      showRay(h, hitWorld ? hitWorld.distanceTo(raycaster.ray.origin) : 0.6,
        !pick ? 0xffffff : pick.unit ? (cmd.mine(pick.unit) ? 0x45e27a : 0xff5a52) : 0xbfd7ff);
      if (h.cmdStart?.ground && pick?.ground) {
        const a = h.cmdStart.ground, b = pick.ground;
        const lp = ctx.world.worldToLocal(h.cmdStart.groundWorld.clone());
        selBox.position.set((a[0] + b[0]) / 2, lp.y + 0.3, -(a[1] + b[1]) / 2);
        selBox.scale.set(Math.abs(a[0] - b[0]) || 0.01, 1, Math.abs(a[1] - b[1]) || 0.01);
        selBox.visible = Math.hypot(a[0] - b[0], a[1] - b[1]) > 3;
      }
    }
    updateCard(performance.now());
    teleMarker.visible = !!teleAt;
    if (teleAt) {
      teleMarker.position.copy(teleAt).y += 0.01;
      const s = teleHand.teleArm ? 1.15 : 1;
      teleMarker.scale.setScalar(s);
      teleMarker.children.forEach((m) => (m.material.opacity = teleHand.teleArm ? 1 : 0.55));
    }

    const now = performance.now();
    const hoverMoved = hover === "hud:track" && hx != null && (hoverX == null || Math.abs(hx - hoverX) > 4);
    if (hover !== hoverKey || hoverMoved || scrubLoop != null || now - hudAt > 250) {
      const listHoverChanged = (hover?.startsWith("list:") || hoverKey?.startsWith("list:")) && hover !== hoverKey;
      const i = info();
      // skip the redraw (and the texture upload) when nothing on the panel changed
      const sig = [hover, hoverX, scrubLoop, i.clock, i.paused, i.speed, i.map, Math.round(i.loop / 20), i.duration, i.markers.length,
                   roomScale, tilt, list.mesh.visible, i.perf?.fps, ...i.players.map((p) => p.units + "/" + p.structs + p.statLine),
                   ctx.timeline?.loaded, JSON.stringify(ctx.timeline?.state)].join("|");
      hoverKey = hover; if (hx != null) hoverX = hx;
      if (sig !== hudSig) { hudSig = sig; drawHud(); }
      if (listHoverChanged || now - hudAt > 1000) drawList();
      hudAt = now;
    }
  }

  return { update, toggleRoomScale, setTilt, get tilt() { return tilt; }, get roomScale() { return roomScale; },
           get presenting() { return !!session; }, get placed() { return placed; }, get hover() { return hoverKey; },
           get teleVisible() { return teleMarker.visible; }, get overlay() { return overlayMode; },
           exit: () => session?.end(), __forceOverlay: () => { overlayMode = true; document.body.classList.add("xr-overlay"); hud.visible = false; } /* tests only */,
           placeAgain: () => { if (roomScale) toggleRoomScale(); placed = false; }, grips, handDots, handLines, get card() { return card.visible ? { id: cardId, pinned } : null; }, get scrubLoop() { return scrubLoop; }, listPanel: list.mesh, hands, hud };
}
