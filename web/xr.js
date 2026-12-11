// WebXR mixed-reality mode: put the miniature on a real table (Quest 3 passthrough).
//
// Controls (controllers or hand pinch):
//   - Before placing: a ring follows surfaces you look at; trigger / pinch to place the board there.
//   - Grip (or pinch while pointing off the board): grab and move; grab with both hands to scale/rotate.
//   - When you can command (live game / demo), point at the board with trigger / pinch:
//       tap your unit: select it · drag across the ground: box-select · tap ground or enemy: move / attack
//       right A: select army · right B: clear selection
//   - Left X: pause or play · left Y: cycle speed · left stick ←/→: seek 30 s · left stick click: place again
//   - Right stick click: room scale (stand inside the map) ⇄ tabletop
//   - PC screen panel (when cast.html is sharing): point + trigger/grip/pinch to grab and move it;
//     while holding it, push either stick up/down to resize; it turns to face you when let go
import * as THREE from "three";

const TABLE_WIDTH = 0.9; // metres across the playable area when first placed

export function setupXR(ctx) {
  const { renderer, scene, board, cmd, screen } = ctx;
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
    note.textContent = window.isSecureContext ? "This browser has no WebXR." : "WebXR needs HTTPS: open the https:// address on port 8443.";
  } else {
    (async () => {
      if (await navigator.xr.isSessionSupported("immersive-ar").catch(() => false)) mode = "immersive-ar";
      else if (await navigator.xr.isSessionSupported("immersive-vr").catch(() => false)) mode = "immersive-vr";
      btn.disabled = !mode;
      btn.textContent = mode === "immersive-ar" ? "Enter MR" : mode ? "Enter VR" : "MR unavailable";
    })();
  }
  btn.onclick = () => start().catch((e) => { note.textContent = "XR failed: " + e.message; console.error(e); });

  // ------------------------------------------------------------ state
  let session = null, hitSource = null, placed = false;
  const saved = { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), scale: new THREE.Vector3(), bg: null };

  const reticle = new THREE.Mesh(
    new THREE.RingGeometry(0.06, 0.075, 40).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: 0x7cc4ff, transparent: true, opacity: 0.9 }));
  reticle.matrixAutoUpdate = false;
  reticle.visible = false;
  scene.add(reticle);

  // controllers: rays + grab state
  const hands = [0, 1].map((i) => {
    const c = renderer.xr.getController(i);
    const ray = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, -1)]),
      new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.5 }));
    ray.scale.z = 0.6; ray.visible = false;
    c.add(ray);
    scene.add(c);
    const h = { c, ray, grabbing: false, source: null, buttons: [] };
    c.addEventListener("connected", (e) => { h.source = e.data; ray.visible = !e.data.hand; });
    c.addEventListener("disconnected", () => { h.source = null; h.grabbing = false; });
    c.addEventListener("selectstart", () => onSelectStart(h));
    c.addEventListener("selectend", () => onSelectEnd(h));
    c.addEventListener("squeezestart", () => { if (session && !tryScreenGrab(h) && placed) startGrab(h); });
    c.addEventListener("squeezeend", () => { if (!endScreenGrab(h)) endGrab(h); });
    return h;
  });

  async function start() {
    session = await navigator.xr.requestSession(mode, {
      requiredFeatures: ["local-floor"],
      optionalFeatures: ["hit-test", "hand-tracking", "bounded-floor", "layers"],
    });
    await renderer.xr.setSession(session);
    renderer.xr.setFoveation?.(1);
    saved.pos.copy(board.position); saved.quat.copy(board.quaternion); saved.scale.copy(board.scale);
    saved.bg = scene.background;
    if (mode === "immersive-ar") scene.background = null;
    const s = TABLE_WIDTH / Math.max(1, ctx.mapSize());
    board.scale.setScalar(s);
    board.quaternion.identity();
    board.position.set(0, 0.8, -0.7);
    placed = false;
    hud.visible = true;
    try {
      const viewer = await session.requestReferenceSpace("viewer");
      hitSource = await session.requestHitTestSource({ space: viewer });
    } catch { hitSource = null; }
    session.addEventListener("end", onEnd);
    ctx.onXR?.(true);
  }

  function onEnd() {
    for (const h of hands) endScreenGrab(h);
    roomScale = false;
    session = null; hitSource = null; reticle.visible = false; hud.visible = false;
    for (const h of hands) { if (board.parent === h.c) scene.attach(board); h.grabbing = false; }
    board.position.copy(saved.pos); board.quaternion.copy(saved.quat); board.scale.copy(saved.scale);
    scene.background = saved.bg;
    ctx.onXR?.(false);
  }

  // ------------------------------------------------------------ grabbing
  let two = null; // two-hand gesture state

  // ------------------------------------------------------------ PC screen panel
  function rayHitsScreen(h) {
    if (!screen?.panel.visible) return false;
    return rayFrom(h).intersectObject(screen.picture, false).length > 0;
  }
  function tryScreenGrab(h) {
    if (!rayHitsScreen(h)) return false;
    h.c.attach(screen.panel);
    h.screenGrab = true;
    return true;
  }
  function endScreenGrab(h) {
    if (!h.screenGrab) return false;
    h.screenGrab = false;
    scene.attach(screen.panel);
    screen.faceViewer();
    return true;
  }

  // ------------------------------------------------------------ room scale
  const ROOM_WIDTH = 14; // metres across the playable area when standing inside the map
  let roomScale = false, tableXf = null;
  function toggleRoomScale() {
    for (const h of hands) { if (board.parent === h.c) scene.attach(board); h.grabbing = false; }
    two = null;
    if (!roomScale) {
      tableXf = { pos: board.position.clone(), quat: board.quaternion.clone(), s: board.scale.x };
      const cam = renderer.xr.getCamera();
      const camPos = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
      board.scale.setScalar(ROOM_WIDTH / Math.max(1, ctx.mapSize()));
      board.position.set(camPos.x, 0, camPos.z);       // map centre under your feet, terrain at floor level
    } else if (tableXf) {
      board.position.copy(tableXf.pos); board.quaternion.copy(tableXf.quat); board.scale.setScalar(tableXf.s);
    }
    roomScale = !roomScale;
    placed = true;
  }

  function onSelectStart(h) {
    if (!session) return;
    if (tryScreenGrab(h)) return;
    if (!placed) {
      if (reticle.visible) {
        const p = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3();
        reticle.matrix.decompose(p, q, sc);
        board.position.copy(p);
        // face the board toward the viewer (yaw only)
        const cam = renderer.xr.getCamera();
        const camPos = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
        board.rotation.set(0, Math.atan2(camPos.x - p.x, camPos.z - p.z), 0);
      }
      placed = true;
      reticle.visible = false;
      return;
    }
    if (cmd?.can()) {
      const pick = cmd.pickRay(rayFrom(h));
      if (pick.unit || pick.ground) { h.cmdStart = pick; return; }
    }
    startGrab(h);
  }

  function startGrab(h) {
    if (h.grabbing) return;
    h.grabbing = true;
    const others = hands.filter((o) => o !== h && o.grabbing);
    if (others.length) { // second hand joined: switch to two-hand scale/rotate
      if (board.parent !== scene) scene.attach(board);
      two = startTwo(others[0], h);
    } else {
      h.c.attach(board);
    }
  }

  function onSelectEnd(h) {
    if (endScreenGrab(h)) return;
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

  function endGrab(h) {
    if (!h.grabbing) return;
    h.grabbing = false;
    if (two) {
      two = null;
      const other = hands.find((o) => o.grabbing);
      if (other) other.c.attach(board); else scene.attach(board);
    } else if (board.parent === h.c) {
      scene.attach(board);
    }
    // keep the board level after one-hand moves
    const e = new THREE.Euler().setFromQuaternion(board.quaternion, "YXZ");
    board.rotation.set(0, e.y, 0);
  }

  const pa = new THREE.Vector3(), pb = new THREE.Vector3();
  function startTwo(a, b) {
    a.c.getWorldPosition(pa); b.c.getWorldPosition(pb);
    return { a, b, d0: pa.distanceTo(pb), s0: board.scale.x, yaw0: Math.atan2(pb.x - pa.x, pb.z - pa.z),
      mid0: pa.clone().add(pb).multiplyScalar(0.5), pos0: board.position.clone(), rot0: board.rotation.y };
  }
  function updateTwo() {
    two.a.c.getWorldPosition(pa); two.b.c.getWorldPosition(pb);
    const k = Math.min(20, Math.max(0.05, pa.distanceTo(pb) / Math.max(0.01, two.d0)));
    const dyaw = Math.atan2(pb.x - pa.x, pb.z - pa.z) - two.yaw0;
    const mid = pa.clone().add(pb).multiplyScalar(0.5);
    // scale + rotate about the starting midpoint, then follow the midpoint
    const off = two.pos0.clone().sub(two.mid0).multiplyScalar(k).applyAxisAngle(new THREE.Vector3(0, 1, 0), dyaw);
    board.position.copy(mid).add(off);
    board.scale.setScalar(two.s0 * k);
    board.rotation.set(0, two.rot0 + dyaw, 0);
  }

  // ------------------------------------------------------------ in-headset HUD
  const canvas = document.createElement("canvas");
  canvas.width = 1024; canvas.height = 256;
  const g2d = canvas.getContext("2d");
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const hud = new THREE.Mesh(new THREE.PlaneGeometry(0.4, 0.1),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false }));
  hud.renderOrder = 10;
  hud.visible = false;
  scene.add(hud);
  let hudAt = 0;

  function drawHud() {
    const info = ctx.hudInfo();
    g2d.clearRect(0, 0, 1024, 256);
    g2d.fillStyle = "rgba(12,15,22,0.82)";
    g2d.beginPath(); g2d.roundRect(0, 0, 1024, 256, 28); g2d.fill();
    g2d.fillStyle = "#d8dde6"; g2d.font = "600 44px system-ui, sans-serif";
    g2d.fillText(info.map || "Waiting for bridge…", 32, 64);
    g2d.font = "600 64px system-ui, sans-serif"; g2d.textAlign = "right";
    g2d.fillText(info.clock + (info.paused ? " ❚❚" : info.speed !== 1 ? ` ${info.speed}×` : ""), 992, 72);
    g2d.textAlign = "left"; g2d.font = "36px system-ui, sans-serif";
    info.players.forEach((p, i) => {
      const y = 140 + i * 56;
      g2d.fillStyle = p.color; g2d.fillRect(32, y - 26, 28, 28);
      g2d.fillStyle = "#d8dde6"; g2d.fillText(`${p.name} · ${p.race}`, 76, y);
      g2d.fillStyle = "#8b95a7"; g2d.textAlign = "right"; g2d.fillText(`${p.units} units · ${p.structs} bldg`, 992, y); g2d.textAlign = "left";
    });
    tex.needsUpdate = true;
  }

  // ------------------------------------------------------------ per frame
  const wp = new THREE.Vector3(), wq = new THREE.Quaternion(), ws = new THREE.Vector3();
  const prevButtons = new Map();
  function pressed(src, idx) {
    const b = src.gamepad?.buttons?.[idx]?.pressed || false;
    const key = src.handedness + idx, was = prevButtons.get(key) || false;
    prevButtons.set(key, b);
    return b && !was;
  }

  function update(frame) {
    if (!session || !frame) return;
    if (!placed && hitSource) {
      const hits = frame.getHitTestResults(hitSource);
      const ref = renderer.xr.getReferenceSpace();
      if (hits.length) {
        const pose = hits[0].getPose(ref);
        reticle.matrix.fromArray(pose.transform.matrix);
        reticle.visible = true;
      } else reticle.visible = false;
    }
    if (two) updateTwo();
    for (const src of session.inputSources) {
      if (!src.gamepad) continue;
      const right = src.handedness === "right";
      if (pressed(src, 4)) { if (right && cmd?.can()) cmd.selectArmy(); else if (!right) ctx.send({ cmd: "pause" }); }  // A / X
      if (pressed(src, 5)) { if (right && cmd?.can()) ctx.selected.clear(); else if (!right) ctx.cycleSpeed(); }       // B / Y
      if (pressed(src, 3)) { if (right) toggleRoomScale(); else { placed = false; if (roomScale) toggleRoomScale(); } }  // stick clicks
      // resizing the screen panel while holding it: stick up = bigger
      const holding = hands.find((h) => h.screenGrab && h.source === src);
      if (holding) {
        const ay = src.gamepad.axes?.[3] || 0;
        if (Math.abs(ay) > 0.2) screen.resize(1 - ay * 0.02);
      }
      if (!right) {                                           // left thumbstick: seek ±30 s in replays
        const ax = src.gamepad.axes?.[2] || 0, key = "seek";
        const was = prevButtons.get(key) || 0, dir = ax > 0.7 ? 1 : ax < -0.7 ? -1 : 0;
        if (dir && dir !== was) ctx.seekBy?.(dir * 30);
        prevButtons.set(key, dir);
      }
    }
    for (const h of hands) {
      if (!h.source || h.source.hand || !placed) continue;
      const pick = cmd?.can() ? cmd.pickRay(rayFrom(h)) : null;
      const hitWorld = pick?.unit ? null : pick?.groundWorld;
      const dist = hitWorld ? hitWorld.distanceTo(raycaster.ray.origin) : 0.6;
      h.ray.scale.z = Math.max(0.05, Math.min(3, dist));
      h.ray.material.color.setHex(!pick ? 0xffffff : pick.unit ? (cmd.mine(pick.unit) ? 0x45e27a : 0xff5a52) : 0xbfd7ff);
      if (h.cmdStart?.ground && pick?.ground) {
        const a = h.cmdStart.ground, b = pick.ground;
        const lp = ctx.world.worldToLocal(h.cmdStart.groundWorld.clone());
        selBox.position.set((a[0] + b[0]) / 2, lp.y + 0.3, -(a[1] + b[1]) / 2);
        selBox.scale.set(Math.abs(a[0] - b[0]) || 0.01, 1, Math.abs(a[1] - b[1]) || 0.01);
        selBox.visible = Math.hypot(a[0] - b[0], a[1] - b[1]) > 3;
      }
    }
    if (roomScale) {
      // standing inside the map: the HUD drifts along about a metre ahead, a little below eye level
      const cam = renderer.xr.getCamera();
      wp.setFromMatrixPosition(cam.matrixWorld);
      const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(wq.setFromRotationMatrix(cam.matrixWorld));
      fwd.y = 0; fwd.normalize();
      const goal = wp.clone().addScaledVector(fwd, 1.1); goal.y = wp.y - 0.45;
      hud.position.lerp(goal, 0.05);
      hud.lookAt(wp.x, hud.position.y, wp.z);
      hud.scale.setScalar(1);
    } else {
      // HUD floats just past the far edge of the board, facing the viewer
      board.updateWorldMatrix(true, false);
      board.matrixWorld.decompose(wp, wq, ws);
      const size = ctx.mapSize() * ws.x;
      hud.position.set(0, 0.14, -size * 0.5 - 0.06).applyQuaternion(wq).add(wp);
      hud.quaternion.copy(wq);
      hud.scale.setScalar(Math.max(0.6, Math.min(2.5, size / 0.9)));
    }
    const now = performance.now();
    if (now - hudAt > 250) { drawHud(); hudAt = now; }
  }

  return { update, toggleRoomScale, get roomScale() { return roomScale; },
           get presenting() { return !!session; }, get placed() { return placed; }, hands };
}
