// Combat effects on the board, all instanced and in SC2 world coords (children of `world`):
//   tracer(from, to, color)  - a bright streak flying from attacker to target
//   spark(at, color)         - a small flash (melee hits, impacts)
//   death(at, radius, color, air) - a burst, a ring on the ground and a few bits of debris
// Positions are THREE.Vector3 in world-group space. update(now) animates and recycles.
import * as THREE from "three";

const MAX_TRACERS = 600, MAX_FLASH = 600, MAX_DEBRIS = 900, MAX_RINGS = 200;

function layer(world, geometry, material, cap) {
  const m = new THREE.InstancedMesh(geometry, material, cap);
  m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  m.setColorAt(0, new THREE.Color());
  m.frustumCulled = false;
  m.count = 0;
  m.visible = false;
  world.add(m);
  return m;
}
const glowMat = () => new THREE.MeshBasicMaterial({ transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });

export function setupEffects(world) {
  // streak along +Z, length 1, centred
  const tracerGeo = new THREE.BoxGeometry(1, 1, 1);
  const tracers = layer(world, tracerGeo, glowMat(), MAX_TRACERS);
  const flashes = layer(world, new THREE.IcosahedronGeometry(1, 1), glowMat(), MAX_FLASH);
  const rings = layer(world, new THREE.RingGeometry(0.7, 1, 24).rotateX(-Math.PI / 2), glowMat(), MAX_RINGS);
  const debris = layer(world, new THREE.TetrahedronGeometry(1), new THREE.MeshStandardMaterial({ roughness: 0.7, metalness: 0.2 }), MAX_DEBRIS);
  debris.castShadow = true;

  const live = { tracer: [], flash: [], ring: [], debris: [] };
  const caps = { tracer: MAX_TRACERS, flash: MAX_FLASH, ring: MAX_RINGS, debris: MAX_DEBRIS };
  // stamped when created (not with the last frame's time), and always drawn for at least one frame,
  // so short effects still show on slow devices
  const add = (kind, o) => { const a = live[kind]; if (a.length >= caps[kind]) a.shift(); o.born = performance.now(); a.push(o); };
  const alive = (o, t) => { if (!o.shown) { o.shown = true; return true; } return t - o.born < o.dur; };

  let now = performance.now();
  const api = {
    tracer(from, to, color, { width = 0.08, dur = 150 } = {}) {
      add("tracer", { from: from.clone(), to: to.clone(), color: color.clone(), born: now, dur, width });
    },
    spark(at, color, size = 0.5) {
      add("flash", { at: at.clone(), color: color.clone(), born: now, dur: 160, size });
    },
    death(at, radius, color, air = false, groundY = at.y) {
      const r = Math.max(0.4, radius);
      add("flash", { at: at.clone(), color: new THREE.Color(1, 0.62, 0.25), born: now, dur: 380, size: r * 2.2 });
      add("flash", { at: at.clone(), color: color.clone().lerp(new THREE.Color(1, 1, 1), 0.4), born: now, dur: 200, size: r * 1.3 });
      if (!air) add("ring", { at: new THREE.Vector3(at.x, groundY + 0.05, at.z), color: color.clone().multiplyScalar(0.8), born: now, dur: 500, size: r * 2.8 });
      const n = Math.min(10, 4 + Math.round(r * 3));
      for (let i = 0; i < n; i++) {
        const a = Math.random() * Math.PI * 2, sp = (1.5 + Math.random() * 3) * Math.sqrt(r);
        add("debris", {
          at: at.clone().add(new THREE.Vector3(0, r * 0.4, 0)), v: new THREE.Vector3(Math.cos(a) * sp, 3 + Math.random() * 4, Math.sin(a) * sp),
          spin: new THREE.Vector3(Math.random() * 9, Math.random() * 9, 0), color: color.clone().multiplyScalar(0.55 + Math.random() * 0.3),
          born: now, dur: 900 + Math.random() * 500, size: 0.12 + Math.random() * 0.14 * r, floor: groundY,
        });
      }
    },
    clear() { for (const k in live) live[k].length = 0; },
    get counts() { return Object.fromEntries(Object.entries(live).map(([k, a]) => [k, a.length])); },
  };

  const tmp = new THREE.Object3D(), c = new THREE.Color(), dir = new THREE.Vector3(), Z = new THREE.Vector3(0, 0, 1);
  let last = now;
  api.update = (t) => {
    now = t;
    const dt = Math.min(0.05, (t - last) / 1000); last = t;
    // tracers: a streak 40% of the path long, running from shooter to target
    const T = live.tracer.filter((o) => alive(o, t));
    live.tracer = T;
    T.forEach((o, i) => {
      const p = Math.min(1, (t - o.born) / o.dur), head = Math.min(1, p * 1.35), tail = Math.max(0, head - 0.3);
      dir.subVectors(o.to, o.from);
      const len = dir.length() || 0.01;
      tmp.position.copy(o.from).addScaledVector(dir, (head + tail) / 2);
      tmp.quaternion.setFromUnitVectors(Z, dir.multiplyScalar(1 / len));
      tmp.scale.set(o.width, o.width, Math.max(0.05, len * (head - tail)));
      tmp.updateMatrix();
      tracers.setMatrixAt(i, tmp.matrix);
      tracers.setColorAt(i, c.copy(o.color).multiplyScalar(1.6 * (1 - p * 0.5)));
    });
    finish(tracers, T.length);

    const F = live.flash.filter((o) => alive(o, t));
    live.flash = F;
    F.forEach((o, i) => {
      const p = Math.min(1, Math.max(0, (t - o.born) / o.dur));
      tmp.position.copy(o.at); tmp.quaternion.identity(); tmp.scale.setScalar(o.size * (0.4 + 0.8 * Math.sqrt(p)));
      tmp.updateMatrix(); flashes.setMatrixAt(i, tmp.matrix);
      flashes.setColorAt(i, c.copy(o.color).multiplyScalar(1.4 * (1 - p) * (1 - p)));
    });
    finish(flashes, F.length);

    const R = live.ring.filter((o) => alive(o, t));
    live.ring = R;
    R.forEach((o, i) => {
      const p = Math.min(1, Math.max(0, (t - o.born) / o.dur));
      tmp.position.copy(o.at); tmp.quaternion.identity(); tmp.scale.set(o.size * (0.3 + p), 1, o.size * (0.3 + p));
      tmp.updateMatrix(); rings.setMatrixAt(i, tmp.matrix);
      rings.setColorAt(i, c.copy(o.color).multiplyScalar(1 - p));
    });
    finish(rings, R.length);

    const D = live.debris.filter((o) => alive(o, t));
    live.debris = D;
    D.forEach((o, i) => {
      if (o.at.y > o.floor + o.size * 0.5) {
        o.v.y -= 22 * dt;
        o.at.addScaledVector(o.v, dt);
      } else { o.at.y = o.floor + o.size * 0.5; o.v.set(0, 0, 0); o.spin.set(0, 0, 0); }
      const p = Math.min(1, Math.max(0, (t - o.born) / o.dur));
      tmp.position.copy(o.at);
      tmp.rotation.set(o.spin.x * (t - o.born) / 1000, o.spin.y * (t - o.born) / 1000, 0);
      tmp.scale.setScalar(o.size * (p > 0.75 ? (1 - p) * 4 : 1));
      tmp.updateMatrix(); debris.setMatrixAt(i, tmp.matrix); debris.setColorAt(i, o.color);
    });
    finish(debris, D.length);
  };
  function finish(mesh, n) {
    mesh.count = n;
    mesh.visible = n > 0;
    if (n) { mesh.instanceMatrix.needsUpdate = true; mesh.instanceColor.needsUpdate = true; }
  }
  return api;
}
