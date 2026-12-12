// Receives the PC screen from cast.html over WebRTC and shows it on a panel in the MR scene.
// The panel lives in scene (metre) coordinates, independent of the board. xr.js handles grabbing it.
import * as THREE from "three";

export function setupScreen(ctx) {
  const { scene, renderer } = ctx;
  let myId = null, pc = null, casterId = null, hasVideo = false;

  const video = document.createElement("video");
  video.muted = true; video.playsInline = true; video.autoplay = true;
  const tex = new THREE.VideoTexture(video);
  tex.colorSpace = THREE.SRGBColorSpace;

  // panel = the picture plus a thin dark bezel behind it; width in metres, height follows the stream's aspect
  const panel = new THREE.Group();
  const picture = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: tex, toneMapped: false }));
  const bezel = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0x0b0d12 }));
  bezel.position.z = -0.004;
  panel.add(bezel, picture);
  panel.visible = false;
  scene.add(panel);
  let width = 1.6, aspect = 16 / 9, placedOnce = false;

  function applySize() {
    picture.scale.set(width, width / aspect, 1);
    bezel.scale.set(width + 0.03, width / aspect + 0.03, 1);
  }
  applySize();
  video.addEventListener("resize", () => { if (video.videoWidth) { aspect = video.videoWidth / video.videoHeight; applySize(); } });
  video.addEventListener("loadeddata", () => { hasVideo = true; refresh(); });

  function send(o) { ctx.send({ cmd: "rtc", ...o }); }

  async function onOffer(from, sdp) {
    pc?.close();
    casterId = from;
    pc = new RTCPeerConnection({ iceServers: [] });
    pc.ontrack = (e) => { video.srcObject = e.streams[0]; video.play().catch(() => {}); };
    pc.onicecandidate = (e) => e.candidate && send({ to: from, kind: "ice", candidate: e.candidate });
    pc.onconnectionstatechange = () => {
      if (["failed", "closed", "disconnected"].includes(pc?.connectionState)) { hasVideo = false; refresh(); }
    };
    await pc.setRemoteDescription(sdp);
    await pc.setLocalDescription(await pc.createAnswer());
    send({ to: from, kind: "answer", sdp: pc.localDescription });
  }

  function onMessage(msg) {
    if (msg.type === "hello") { myId = msg.id; return; }
    if (msg.type !== "rtc") return;
    if (msg.kind === "caster-ready") send({ kind: "viewer-hello" });
    else if (msg.kind === "offer") onOffer(msg.from, msg.sdp).catch((e) => console.warn("screen offer failed", e));
    else if (msg.kind === "ice" && pc && msg.from === casterId) pc.addIceCandidate(msg.candidate).catch(() => {});
    else if ((msg.kind === "caster-stopped" || msg.kind === "bye") && msg.from === casterId) {
      pc?.close(); pc = null; hasVideo = false; video.srcObject = null; refresh();
    }
  }

  // the panel only shows in MR, once there's a picture
  function refresh() { panel.visible = hasVideo && renderer.xr.isPresenting; }

  // first appearance: ~1.3 m in front of you, a little left, at eye height, facing you
  const camPos = new THREE.Vector3(), camDir = new THREE.Vector3();
  function placeInFront() {
    const cam = renderer.xr.getCamera();
    camPos.setFromMatrixPosition(cam.matrixWorld);
    camDir.set(0, 0, -1).applyQuaternion(new THREE.Quaternion().setFromRotationMatrix(cam.matrixWorld));
    camDir.y = 0; camDir.normalize();
    const left = new THREE.Vector3(-camDir.z, 0, camDir.x).multiplyScalar(-0.45);
    panel.position.copy(camPos).addScaledVector(camDir, 1.3).add(left);
    panel.position.y = camPos.y - 0.05;
    panel.lookAt(camPos.x, panel.position.y, camPos.z);
    placedOnce = true;
  }

  function update() {
    refresh();
    if (panel.visible && !placedOnce) placeInFront();
  }

  return {
    onMessage, update, panel, picture,
    onOpen: () => send({ kind: "viewer-hello" }),         // ask any running capture page for a stream
    onXR: (on) => { refresh(); if (on) placedOnce = false; },
    resize: (factor) => { width = Math.min(5, Math.max(0.3, width * factor)); applySize(); },
    setWidth: (w) => { width = Math.min(5, Math.max(0.3, w)); applySize(); },
    // restore a saved layout: put the panel here (world matrix, no scale) at this width
    placeAt: (matrix, w) => {
      matrix.decompose(panel.position, panel.quaternion, new THREE.Vector3());
      if (w) { width = Math.min(5, Math.max(0.3, w)); applySize(); }
      placedOnce = true;
    },
    get width() { return width; },
    get placed() { return placedOnce; },
    faceViewer: () => {
      const cam = renderer.xr.getCamera();
      camPos.setFromMatrixPosition(cam.matrixWorld);
      panel.lookAt(camPos);
    },
    get live() { return hasVideo; },
    get videoSize() { return [video.videoWidth, video.videoHeight]; },
  };
}
