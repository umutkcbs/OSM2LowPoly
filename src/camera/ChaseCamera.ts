import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { CameraMode } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { clamp, lerp } from '../utils/math';

export class ChaseCamera {
  readonly camera: THREE.PerspectiveCamera;
  readonly orbitControls: OrbitControls;
  private mode: CameraMode = 'chase';
  private currentPos = new THREE.Vector3(0, 8, -14);
  private currentLook = new THREE.Vector3(0, 1, 0);

  // Subtle mouse-look offset for first-person cockpit driving
  private fpYawOffset = 0;
  private fpPitchOffset = 0;
  private isDraggingLook = false;
  private readonly canvas: HTMLCanvasElement;
  /** performance.now() of the last mouse-look movement (pointer-locked free look). */
  private lastLookMove = -1e9;
  private lastMouseX = 0;
  private lastMouseY = 0;
  // Scroll-adjustable altitude scale and mouse-orbit angles for high-altitude City View
  private cityZoomScale = 1.0;
  private cityYawOffset = 0;
  private cityPitch = 0.99; // ~57 deg elevation; clamp [0.18, 1.48]

  // On-foot walking camera state (supports 1st-person and 3rd-person over-shoulder with mouse-drag look)
  private onFootActive = false;
  private onFootFirstPerson = false;
  /** 0..1 how strongly the boost FOV effect is applied (set by the engine each frame). */
  boostAmount = 0;
  private duckShakeTime = 0;
  private onFootYaw = 0;
  private onFootPitch = 0.14;
  private onFootZoom = 4.2;

  constructor(canvas: HTMLCanvasElement, aspect: number) {
    // Near plane 0.08m so the handlebars and dashboard render cleanly in first person
    this.canvas = canvas;
    this.camera = new THREE.PerspectiveCamera(62, aspect, 0.08, 5200);
    this.orbitControls = new OrbitControls(this.camera, canvas);
    this.orbitControls.enableDamping = true;
    this.orbitControls.dampingFactor = 0.08;
    this.orbitControls.maxPolarAngle = Math.PI * 0.485;
    this.orbitControls.enabled = false;

    canvas.addEventListener(
      'wheel',
      (e) => {
        if (this.mode === 'city_builder') {
          e.preventDefault();
          const factor = e.deltaY > 0 ? 1.16 : 1 / 1.16;
          this.cityZoomScale = clamp(this.cityZoomScale * factor, 0.08, 4.5);
        } else if (this.onFootActive && !this.onFootFirstPerson) {
          e.preventDefault();
          this.onFootZoom = clamp(this.onFootZoom + (e.deltaY > 0 ? 0.45 : -0.45), 2.0, 9.0);
        }
      },
      { passive: false }
    );

    canvas.addEventListener('contextmenu', (e) => {
      if (this.mode === 'city_builder' || this.onFootActive) {
        e.preventDefault();
      }
    });

    canvas.addEventListener('dblclick', () => {
      if (this.mode === 'city_builder') {
        this.cityYawOffset = 0;
        this.cityPitch = 0.99;
        this.cityZoomScale = 1.0;
      }
    });

    canvas.addEventListener('mousedown', (e) => {
      // With the pointer locked the mouse looks around freely; drag-look is only the fallback
      if (this.isPointerLocked()) return;
      if (this.mode === 'first_person' || this.mode === 'city_builder' || this.onFootActive) {
        if (e.button === 0 || e.button === 2) {
          this.isDraggingLook = true;
          this.lastMouseX = e.clientX;
          this.lastMouseY = e.clientY;
          canvas.style.cursor = 'grabbing';
        }
      }
    });
    window.addEventListener('mousemove', (e) => {
      let dx: number;
      let dy: number;
      if (this.isPointerLocked()) {
        dx = e.movementX;
        dy = e.movementY;
        // Some browsers emit one huge spike right after locking; ignore it
        if (Math.abs(dx) > 400 || Math.abs(dy) > 400) return;
        this.lastLookMove = performance.now();
      } else {
        if (!this.isDraggingLook) return;
        dx = e.clientX - this.lastMouseX;
        dy = e.clientY - this.lastMouseY;
        this.lastMouseX = e.clientX;
        this.lastMouseY = e.clientY;
      }

      if (this.mode === 'city_builder') {
        this.cityYawOffset -= dx * 0.006;
        this.cityPitch = clamp(this.cityPitch + dy * 0.005, 0.18, 1.48);
      } else if (this.onFootActive) {
        this.onFootYaw -= dx * 0.0055;
        if (this.onFootFirstPerson) {
          this.onFootPitch = clamp(this.onFootPitch - dy * 0.0045, -1.15, 1.15);
        } else {
          this.onFootPitch = clamp(this.onFootPitch + dy * 0.0045, -0.25, 1.15);
        }
      } else if (this.mode === 'first_person') {
        this.fpYawOffset = clamp(this.fpYawOffset - dx * 0.004, -1.25, 1.25);
        this.fpPitchOffset = clamp(this.fpPitchOffset - dy * 0.003, -0.35, 0.35);
      }
    });
    window.addEventListener('mouseup', () => {
      if (this.isDraggingLook) {
        this.isDraggingLook = false;
        canvas.style.cursor = '';
      }
    });
  }

  setMode(mode: CameraMode, focusPos?: THREE.Vector3): void {
    this.mode = mode;
    this.isDraggingLook = false;
    this.orbitControls.enabled = mode === 'orbit';
    this.orbitControls.enablePan = false;
    this.orbitControls.minDistance = 4;
    this.orbitControls.maxDistance = 120;
    this.orbitControls.maxPolarAngle = Math.PI * 0.485;
    void focusPos;

    if (mode !== 'first_person') {
      this.fpYawOffset = 0;
      this.fpPitchOffset = 0;
    }
  }

  private isPointerLocked(): boolean {
    return document.pointerLockElement === this.canvas;
  }

  /** True while the player is actively turning the view (drag, or recent free-look movement). */
  private isLooking(): boolean {
    return this.isDraggingLook || performance.now() - this.lastLookMove < 250;
  }

  getMode(): CameraMode {
    return this.mode;
  }

  cycleMode(focusPos?: THREE.Vector3): CameraMode {
    const order: CameraMode[] = ['chase', 'first_person', 'far', 'hood', 'city_builder', 'orbit'];
    const next = order[(order.indexOf(this.mode) + 1) % order.length];
    this.setMode(next, focusPos);
    return next;
  }

  setOnFootState(active: boolean, initialYaw = 0, firstPerson = false): void {
    this.onFootActive = active;
    this.onFootFirstPerson = firstPerson;
    this.isDraggingLook = false;
    if (active) {
      this.orbitControls.enabled = false;
      this.onFootYaw = initialYaw;
      this.onFootPitch = firstPerson ? 0 : 0.18;
    }
  }

  setOnFootFirstPerson(fp: boolean): void {
    this.onFootFirstPerson = fp;
    this.onFootPitch = fp ? 0 : 0.18;
  }

  isOnFootFirstPerson(): boolean {
    return this.onFootFirstPerson;
  }

  getOnFootYaw(): number {
    return this.onFootYaw;
  }

  snapToCar(carPos: THREE.Vector3, carYaw: number): void {
    const fwdX = Math.sin(carYaw);
    const fwdZ = Math.cos(carYaw);
    this.currentPos.set(carPos.x - fwdX * 4.8, carPos.y + 2.1, carPos.z - fwdZ * 4.8);
    this.currentLook.set(carPos.x + fwdX * 5.0, carPos.y + 1.15, carPos.z + fwdZ * 5.0);
    this.camera.position.copy(this.currentPos);
    this.camera.lookAt(this.currentLook);
  }

  update(
    dt: number,
    carRoot: THREE.Object3D,
    carPos: THREE.Vector3,
    carYaw: number,
    steerAngle: number,
    speedKmh: number,
    shake: number,
    heightfield: Heightfield | null
  ): void {
    const fwdX = Math.sin(carYaw);
    const fwdZ = Math.cos(carYaw);

    const targetFov =
      this.mode === 'city_builder'
        ? 46
        : this.mode === 'first_person'
          ? 66 + clamp(speedKmh / 175, 0, 1) * 5
          : this.mode === 'hood'
            ? 72
            : 60 + clamp(speedKmh / 175, 0, 1) * 14;
    // Boost widens the view up to 90 degrees
    const boostedFov =
      this.mode === 'city_builder' || this.mode === 'orbit' ? targetFov : lerp(targetFov, 90, this.boostAmount);
    this.camera.fov = lerp(this.camera.fov, boostedFov, clamp(dt * (this.boostAmount > 0.01 ? 3 : 4), 0, 1));
    this.camera.updateProjectionMatrix();

    if (this.mode === 'orbit') {
      this.orbitControls.target.set(carPos.x, carPos.y + 1.3, carPos.z);
      this.orbitControls.update();
      return;
    }

    if (this.mode === 'city_builder') {
      const radius = 210 * this.cityZoomScale;
      const viewYaw = carYaw + this.cityYawOffset;
      const vFwdX = Math.sin(viewYaw);
      const vFwdZ = Math.cos(viewYaw);
      const horizDist = Math.cos(this.cityPitch) * radius;
      const heightUp = Math.sin(this.cityPitch) * radius;

      // Subtle forward look-ahead when viewing from behind the car; centers on car when orbited
      const forwardLead = Math.min(45, 18 * this.cityZoomScale) * Math.max(0, Math.cos(this.cityYawOffset));

      const desiredPos = new THREE.Vector3(
        carPos.x - vFwdX * horizDist,
        carPos.y + heightUp,
        carPos.z - vFwdZ * horizDist
      );

      if (heightfield) {
        const groundH = heightfield.getHeight(desiredPos.x, desiredPos.z);
        const minClear = Math.min(4.0, Math.max(1.8, radius * 0.08));
        if (desiredPos.y < groundH + minClear) {
          desiredPos.y = groundH + minClear;
        }
      }

      const desiredLook = new THREE.Vector3(
        carPos.x + fwdX * forwardLead,
        carPos.y + 1.5,
        carPos.z + fwdZ * forwardLead
      );

      const followRate = this.isLooking() ? 15 : 6.5;
      this.currentPos.lerp(desiredPos, clamp(dt * followRate, 0, 1));
      this.currentLook.lerp(desiredLook, clamp(dt * 9.0, 0, 1));
      this.camera.position.copy(this.currentPos);
      this.camera.up.set(0, 1, 0);
      this.camera.lookAt(this.currentLook);
      return;
    }

    if (this.mode === 'first_person') {
      // Slowly re-center mouse look when released
      // Drift back to the road ahead once the mouse has been still for a moment
      if (!this.isDraggingLook && performance.now() - this.lastLookMove > 1200) {
        this.fpYawOffset = lerp(this.fpYawOffset, 0, clamp(dt * 3.5, 0, 1));
        this.fpPitchOffset = lerp(this.fpPitchOffset, 0, clamp(dt * 3.5, 0, 1));
      }

      // Rider eye position in scooter local space (centered above seat looking over handlebars, live LCD dash & windscreen!)
      carRoot.updateWorldMatrix(true, false);
      // Ducking (boost): eye drops 30 cm and moves a little forward over the bars
      const duck = clamp(this.boostAmount, 0, 1);
      const eyeLocal = new THREE.Vector3(0.0, 1.42 - 0.3 * duck, -0.14 + 0.1 * duck);
      const lookYaw = this.fpYawOffset + steerAngle * 0.25;
      const lookLocal = new THREE.Vector3(
        Math.sin(lookYaw) * 16,
        1.14 + Math.sin(this.fpPitchOffset) * 12,
        -0.14 + Math.cos(lookYaw) * 16
      );

      const eyeWorld = eyeLocal.applyMatrix4(carRoot.matrixWorld);
      const lookWorld = lookLocal.applyMatrix4(carRoot.matrixWorld);

      if (shake > 0.01) {
        eyeWorld.x += (Math.random() - 0.5) * shake * 0.12;
        eyeWorld.y += (Math.random() - 0.5) * shake * 0.09;
      }
      // Light, smooth buffeting while ducked; grows a bit with speed
      if (duck > 0.01) {
        this.duckShakeTime += dt;
        const t = this.duckShakeTime;
        const amp = duck * (0.6 + 0.4 * clamp(speedKmh / 175, 0, 1));
        const sx = Math.sin(t * 23.1) * 0.6 + Math.sin(t * 37.7 + 1.3) * 0.4;
        const sy = Math.sin(t * 29.3 + 0.7) * 0.6 + Math.sin(t * 17.9 + 2.1) * 0.4;
        eyeWorld.x += sx * 0.012 * amp;
        eyeWorld.y += sy * 0.01 * amp;
        lookWorld.x += sx * 0.07 * amp;
        lookWorld.y += sy * 0.06 * amp;
      }

      this.camera.position.copy(eyeWorld);
      this.camera.up.set(0, 1, 0);
      this.camera.lookAt(lookWorld);
      return;
    }

    let distBack = 4.65;
    let heightUp = 2.08;
    let lookAhead = 5.5;

    if (this.mode === 'far') {
      distBack = 8.0;
      heightUp = 3.6;
      lookAhead = 7.5;
    } else if (this.mode === 'hood') {
      distBack = -0.45;
      heightUp = 1.06;
      lookAhead = 18.0;
    }

    const desiredPos = new THREE.Vector3(
      carPos.x - fwdX * distBack,
      carPos.y + heightUp,
      carPos.z - fwdZ * distBack
    );

    if (heightfield) {
      const groundH = heightfield.getHeight(desiredPos.x, desiredPos.z);
      if (desiredPos.y < groundH + 1.35) {
        desiredPos.y = groundH + 1.35;
      }
    }

    const desiredLook = new THREE.Vector3(
      carPos.x + fwdX * lookAhead,
      carPos.y + (this.mode === 'hood' ? 1.35 : 1.55),
      carPos.z + fwdZ * lookAhead
    );

    const posAlpha = this.mode === 'hood' ? 1 : clamp(dt * 7.2, 0, 1);
    const lookAlpha = this.mode === 'hood' ? 1 : clamp(dt * 10.0, 0, 1);

    this.currentPos.lerp(desiredPos, posAlpha);
    this.currentLook.lerp(desiredLook, lookAlpha);

    this.camera.position.copy(this.currentPos);
    if (shake > 0.01) {
      this.camera.position.x += (Math.random() - 0.5) * shake * 0.6;
      this.camera.position.y += (Math.random() - 0.5) * shake * 0.45;
    }
    this.camera.lookAt(this.currentLook);
  }

  /** Updates 1st-person, 3rd-person over-the-shoulder, or City View camera while walking on foot. */
  updateOnFoot(
    dt: number,
    playerPos: THREE.Vector3,
    walkBob: number,
    heightfield: Heightfield | null
  ): void {
    if (this.mode === 'city_builder') {
      const dummyRoot = new THREE.Object3D();
      this.update(dt, dummyRoot, playerPos, this.onFootYaw, 0, 0, 0, heightfield);
      return;
    }

    const targetFov = this.onFootFirstPerson ? 68 : 62;
    this.camera.fov = lerp(this.camera.fov, targetFov, clamp(dt * 8, 0, 1));
    this.camera.updateProjectionMatrix();

    const fwdX = Math.sin(this.onFootYaw);
    const fwdZ = Math.cos(this.onFootYaw);

    if (this.onFootFirstPerson) {
      const eyeY = playerPos.y + 1.62 + walkBob * 0.85;
      const cosP = Math.cos(this.onFootPitch);
      const sinP = Math.sin(this.onFootPitch);
      this.camera.position.set(playerPos.x, eyeY, playerPos.z);
      this.camera.up.set(0, 1, 0);
      this.camera.lookAt(
        playerPos.x + fwdX * cosP * 14,
        eyeY + sinP * 14,
        playerPos.z + fwdZ * cosP * 14
      );
      this.currentPos.copy(this.camera.position);
      return;
    }

    // Smooth 3rd-person over-the-shoulder walking camera
    const horiz = Math.cos(this.onFootPitch) * this.onFootZoom;
    const vert = Math.sin(this.onFootPitch) * this.onFootZoom;
    const rightX = -Math.cos(this.onFootYaw);
    const rightZ = Math.sin(this.onFootYaw);

    const desiredPos = new THREE.Vector3(
      playerPos.x - fwdX * horiz + rightX * 0.35,
      playerPos.y + 1.65 + vert,
      playerPos.z - fwdZ * horiz + rightZ * 0.35
    );

    if (heightfield) {
      const groundH = heightfield.getHeight(desiredPos.x, desiredPos.z);
      if (desiredPos.y < groundH + 0.65) {
        desiredPos.y = groundH + 0.65;
      }
    }

    const desiredLook = new THREE.Vector3(
      playerPos.x + fwdX * 3.5 + rightX * 0.2,
      playerPos.y + 1.48,
      playerPos.z + fwdZ * 3.5 + rightZ * 0.2
    );

    const followRate = this.isLooking() ? 18 : 11;
    this.currentPos.lerp(desiredPos, clamp(dt * followRate, 0, 1));
    this.currentLook.lerp(desiredLook, clamp(dt * 14, 0, 1));
    this.camera.position.copy(this.currentPos);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(this.currentLook);
  }
}
