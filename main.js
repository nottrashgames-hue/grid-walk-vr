import * as THREE from 'three';
import { VRButton } from './lib/VRButton.js';

const WALK_SPEED = 3;      // m/s
const JUMP_SPEED = 4.5;    // m/s, about a 1 m jump
const GRAVITY = 9.81;
const DEADZONE = 0.15;
const SNAP_TURN = Math.PI / 6;
const EYE_HEIGHT = 1.6;    // desktop only; VR uses the real head height

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');
document.body.append(renderer.domElement, VRButton.createButton(renderer));

const scene = new THREE.Scene();
const sky = new THREE.Color(0x0b1020);
scene.background = sky;

const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 500);
camera.rotation.order = 'YXZ';
camera.position.y = EYE_HEIGHT;
const rig = new THREE.Group(); // the player's feet; the headset moves inside it
rig.add(camera);
scene.add(rig);

// 1 m grid, brighter line every 10 m, fading out before the plane's edge.
const floor = new THREE.Mesh(
  new THREE.PlaneGeometry(400, 400).rotateX(-Math.PI / 2),
  new THREE.ShaderMaterial({
    uniforms: {
      base: { value: sky },
      minor: { value: new THREE.Color(0x2f6fb5) },
      major: { value: new THREE.Color(0x6fd3ff) },
    },
    vertexShader: `
      varying vec3 vWorld;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vWorld = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: `
      uniform vec3 base, minor, major;
      varying vec3 vWorld;
      float grid(vec2 p, float width) {
        vec2 fw = max(fwidth(p), 1e-5);
        vec2 w = max(vec2(width), fw);
        vec2 d = abs(fract(p - 0.5) - 0.5);
        vec2 l = (1.0 - smoothstep(w * 0.5, w * 0.5 + fw, d)) * min(width / fw, 1.0);
        return max(l.x, l.y);
      }
      void main() {
        vec3 c = mix(base, minor, grid(vWorld.xz, 0.025));
        c = mix(c, major, grid(vWorld.xz / 10.0, 0.006));
        c = mix(c, base, smoothstep(20.0, 150.0, distance(vWorld, cameraPosition)));
        gl_FragColor = vec4(c, 1.0);
        #include <colorspace_fragment>
      }`,
  }),
);
floor.frustumCulled = false;
scene.add(floor);

// ---- Desktop input
const keys = new Set();
addEventListener('keydown', (e) => { if (e.code === 'Space') e.preventDefault(); keys.add(e.code); });
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('blur', () => keys.clear());
renderer.domElement.addEventListener('pointerdown', (e) => renderer.domElement.setPointerCapture(e.pointerId));
renderer.domElement.addEventListener('pointermove', (e) => {
  if (!e.buttons || renderer.xr.isPresenting) return;
  camera.rotation.y -= e.movementX * 0.004;
  camera.rotation.x = THREE.MathUtils.clamp(camera.rotation.x - e.movementY * 0.004, -1.5, 1.5);
});

// Desktop look must not leak into VR, or the headset pose into desktop.
const resetCamera = () => {
  camera.position.set(0, EYE_HEIGHT, 0);
  camera.rotation.set(0, 0, 0);
};
renderer.xr.addEventListener('sessionstart', () => { keys.clear(); resetCamera(); });
renderer.xr.addEventListener('sessionend', () => { resetCamera(); resize(); });

function resize() {
  if (renderer.xr.isPresenting) return;
  camera.aspect = innerWidth / innerHeight;
  camera.fov = 70;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
}
addEventListener('resize', resize);
resize();

// ---- Movement
const UP = new THREE.Vector3(0, 1, 0);
const forward = new THREE.Vector3();
const right = new THREE.Vector3();
const head = new THREE.Vector3();
let velocityY = 0;
let turnReady = true;
let jumpHeld = false;

function readInput() {
  let x = 0, y = 0, turn = 0, jump = false;
  const session = renderer.xr.getSession();
  if (session) {
    for (const { gamepad, handedness } of session.inputSources) {
      if (!gamepad) continue;
      const sx = gamepad.axes[2] ?? gamepad.axes[0] ?? 0;
      const sy = gamepad.axes[3] ?? gamepad.axes[1] ?? 0;
      if (handedness === 'right') turn = sx;
      else { x = sx; y = sy; }
      jump ||= !!gamepad.buttons[4]?.pressed; // A on the right, X on the left
    }
  } else {
    const down = (...codes) => codes.some((c) => keys.has(c)) ? 1 : 0;
    x = down('KeyD', 'ArrowRight') - down('KeyA', 'ArrowLeft');
    y = down('KeyS', 'ArrowDown') - down('KeyW', 'ArrowUp');
    jump = keys.has('Space');
  }
  return { x, y, turn, jump };
}

function update(dt) {
  const input = readInput();

  // Snap turn around the head, so turning never shifts the player sideways.
  if (Math.abs(input.turn) < 0.4) turnReady = true;
  else if (turnReady && Math.abs(input.turn) > 0.7) {
    turnReady = false;
    const angle = -Math.sign(input.turn) * SNAP_TURN;
    head.copy(camera.position).applyQuaternion(rig.quaternion);
    rig.position.add(head);
    rig.rotateY(angle);
    rig.position.sub(head.applyAxisAngle(UP, angle));
  }

  // Walk where the head faces. The camera's right vector stays level when
  // looking straight up or down, so forward is derived from it.
  const push = Math.min(Math.hypot(input.x, input.y), 1);
  if (push > DEADZONE) {
    rig.updateMatrixWorld();
    right.setFromMatrixColumn(camera.matrixWorld, 0).setY(0).normalize();
    forward.crossVectors(UP, right);
    const step = WALK_SPEED * dt * (push - DEADZONE) / (1 - DEADZONE) / Math.hypot(input.x, input.y);
    rig.position.addScaledVector(right, input.x * step);
    rig.position.addScaledVector(forward, -input.y * step);
  }

  if (input.jump && !jumpHeld && rig.position.y <= 0) velocityY = JUMP_SPEED;
  jumpHeld = input.jump;
  rig.position.y += velocityY * dt - 0.5 * GRAVITY * dt * dt;
  velocityY -= GRAVITY * dt;
  if (rig.position.y <= 0) { rig.position.y = 0; velocityY = 0; }

  // The plane follows the player; its lines are fixed in the world, so it is endless.
  floor.position.set(rig.position.x, 0, rig.position.z);
}

let last;
renderer.setAnimationLoop((time) => {
  const dt = Math.min((time - (last ?? time)) / 1000, 0.05);
  last = time;
  if (dt > 0) update(dt);
  renderer.render(scene, camera);
});

window.game = { rig, camera, renderer };
