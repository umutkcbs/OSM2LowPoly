import * as THREE from 'three';
import { SurfaceType } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { WorldSurfaceMap } from '../world/RoadMask';
import { clamp, lerp } from '../utils/math';

export interface PlayerInputs {
  forward: number; // -1..1
  strafe: number; // -1 (left) .. +1 (right)
  sprint: boolean;
  jump: boolean;
}

export interface PlayerSnapshot {
  x: number;
  y: number;
  z: number;
  yaw: number;
  speedKmh: number;
  sprinting: boolean;
  surface: SurfaceType;
  walkBob: number;
}

/**
 * Articulated 3D on-foot pedestrian character controller with walking/sprinting animations,
 * smooth curb/stair stepping, jump physics, and full building/prop/parked-car collision.
 */
export class PlayerController {
  readonly root = new THREE.Group();
  private readonly torsoGroup = new THREE.Group();
  private readonly leftArmPivot = new THREE.Group();
  private readonly rightArmPivot = new THREE.Group();
  private readonly leftLegPivot = new THREE.Group();
  private readonly rightLegPivot = new THREE.Group();

  private pos = new THREE.Vector3();
  private yaw = 0;
  private velY = 0;
  private grounded = true;
  private groundY = 0;
  private walkPhase = 0;
  private currentSpeed = 0;
  private active = false;

  constructor(scene: THREE.Scene) {
    this.root.name = 'PlayerCharacter';
    this.buildCharacterMesh();
    this.root.visible = false;
    scene.add(this.root);
  }

  private buildCharacterMesh(): void {
    const skinMat = new THREE.MeshStandardMaterial({ color: '#e6b89c', roughness: 0.72 });
    const hairMat = new THREE.MeshStandardMaterial({ color: '#261e18', roughness: 0.85 });
    const jacketMat = new THREE.MeshStandardMaterial({ color: '#1e3a5f', roughness: 0.78 });
    const shirtMat = new THREE.MeshStandardMaterial({ color: '#e2e8f0', roughness: 0.82 });
    const pantsMat = new THREE.MeshStandardMaterial({ color: '#272c35', roughness: 0.84 });
    const shoeMat = new THREE.MeshStandardMaterial({ color: '#f1f5f9', roughness: 0.65 });

    // Torso & head assembly (sits atop hip height y = 0.86)
    this.torsoGroup.position.set(0, 0.86, 0);
    this.root.add(this.torsoGroup);

    const chest = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.56, 0.24), jacketMat);
    chest.position.set(0, 0.28, 0);
    chest.castShadow = true;
    this.torsoGroup.add(chest);

    const shirtFront = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.48, 0.25), shirtMat);
    shirtFront.position.set(0, 0.27, 0.005);
    this.torsoGroup.add(shirtFront);

    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.065, 0.09, 10), skinMat);
    neck.position.set(0, 0.60, 0);
    this.torsoGroup.add(neck);

    const head = new THREE.Mesh(new THREE.SphereGeometry(0.135, 14, 12), skinMat);
    head.position.set(0, 0.75, 0.01);
    head.scale.set(0.92, 1.04, 0.96);
    head.castShadow = true;
    this.torsoGroup.add(head);

    const hair = new THREE.Mesh(
      new THREE.SphereGeometry(0.142, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.58),
      hairMat
    );
    hair.position.set(0, 0.77, -0.005);
    hair.scale.set(0.94, 1.02, 0.98);
    hair.castShadow = true;
    this.torsoGroup.add(hair);

    // Articulated arms
    const makeArm = (pivot: THREE.Group, xOff: number) => {
      pivot.position.set(xOff, 0.52, 0);
      const upper = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.44, 0.13), jacketMat);
      upper.position.set(0, -0.22, 0);
      upper.castShadow = true;
      pivot.add(upper);
      const hand = new THREE.Mesh(new THREE.BoxGeometry(0.10, 0.12, 0.10), skinMat);
      hand.position.set(0, -0.49, 0);
      pivot.add(hand);
      this.torsoGroup.add(pivot);
    };
    makeArm(this.leftArmPivot, 0.27);
    makeArm(this.rightArmPivot, -0.27);

    // Articulated legs
    const makeLeg = (pivot: THREE.Group, xOff: number) => {
      pivot.position.set(xOff, 0.86, 0);
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.74, 0.17), pantsMat);
      leg.position.set(0, -0.37, 0);
      leg.castShadow = true;
      pivot.add(leg);
      const shoe = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.12, 0.26), shoeMat);
      shoe.position.set(0, -0.80, 0.04);
      shoe.castShadow = true;
      pivot.add(shoe);
      this.root.add(pivot);
    };
    makeLeg(this.leftLegPivot, 0.11);
    makeLeg(this.rightLegPivot, -0.11);
  }

  spawnAt(x: number, y: number, z: number, yaw: number): void {
    this.pos.set(x, y, z);
    this.groundY = y;
    this.yaw = yaw;
    this.velY = 0;
    this.grounded = true;
    this.walkPhase = 0;
    this.currentSpeed = 0;
    this.active = true;
    this.root.visible = true;
    this.root.position.copy(this.pos);
    this.root.rotation.set(0, this.yaw, 0);
  }

  deactivate(): void {
    this.active = false;
    this.root.visible = false;
    this.currentSpeed = 0;
    this.velY = 0;
  }

  isActive(): boolean {
    return this.active;
  }

  setVisible(visible: boolean): void {
    this.root.visible = this.active && visible;
  }

  getPosition(): THREE.Vector3 {
    return this.pos;
  }

  getYaw(): number {
    return this.yaw;
  }

  /** Computes ground elevation for a pedestrian (hugging roads, raised 30cm sidewalks, plazas, and natural terrain). */
  static getWalkSurfaceY(x: number, z: number, heightfield: Heightfield, surfaceMap: WorldSurfaceMap): number {
    const base = heightfield.getHeight(x, z);
    const flags = surfaceMap.getFlagsAt(x, z);
    if (flags & WorldSurfaceMap.FLAG_SIDEWALK) return base + 0.46;
    if (flags & WorldSurfaceMap.FLAG_ROAD) return base + 0.16;
    if (flags & WorldSurfaceMap.FLAG_PLAZA) return base + 0.13;
    return base;
  }

  update(
    dt: number,
    inputs: PlayerInputs,
    cameraYaw: number,
    heightfield: Heightfield,
    surfaceMap: WorldSurfaceMap,
    collisionWorld: CollisionWorld,
    parkedCarPos: THREE.Vector3,
    parkedCarYaw: number
  ): PlayerSnapshot {
    const safeDt = Math.min(dt, 0.05);

    // Move relative to the camera's forward/right axes
    const fwdX = Math.sin(cameraYaw);
    const fwdZ = Math.cos(cameraYaw);
    // In Three.js (+Y up), right vector = fwd x up = (cos(yaw), 0, -sin(yaw))
    // Wait: fwd = (sin, 0, cos), up = (0, 1, 0) -> fwd x up = (-cos, 0, +sin)!!
    // Check: (sin, 0, cos) x (0, 1, 0) = (-cos, 0, +sin) = RIGHT!
    const rightX = -Math.cos(cameraYaw);
    const rightZ = Math.sin(cameraYaw);

    let moveX = fwdX * inputs.forward + rightX * inputs.strafe;
    let moveZ = fwdZ * inputs.forward + rightZ * inputs.strafe;
    const moveMag = Math.hypot(moveX, moveZ);
    if (moveMag > 1e-4) {
      moveX /= moveMag;
      moveZ /= moveMag;
    }

    const targetSpeed = moveMag > 0.05 ? (inputs.sprint ? 8.4 : 4.6) : 0;
    this.currentSpeed = lerp(this.currentSpeed, targetSpeed, clamp(safeDt * 12, 0, 1));

    const prevX = this.pos.x;
    const prevZ = this.pos.z;
    let nextX = this.pos.x + moveX * this.currentSpeed * safeDt;
    let nextZ = this.pos.z + moveZ * this.currentSpeed * safeDt;

    // Prevent walking into deep sea / water bodies
    const nextFlags = surfaceMap.getFlagsAt(nextX, nextZ);
    if (nextFlags & (WorldSurfaceMap.FLAG_SEA | WorldSurfaceMap.FLAG_WATER)) {
      const nextH = heightfield.getHeight(nextX, nextZ);
      if (surfaceMap.hasSea && nextH < surfaceMap.seaLevel - 0.35) {
        nextX = prevX;
        nextZ = prevZ;
        this.currentSpeed *= 0.2;
      }
    }

    // Collide with buildings, walls, trees, parked fleet vehicles & world boundaries
    const hit = collisionWorld.resolveVehicle(nextX, nextZ, nextX, nextZ, 0.36);
    if (hit) {
      nextX += hit.pushX;
      nextZ += hit.pushZ;
    }

    // Collide smoothly with the player's own parked Scooter Motorcycle
    const carFwdX = Math.sin(parkedCarYaw);
    const carFwdZ = Math.cos(parkedCarYaw);
    const carRadius = 0.44 + 0.36;
    for (const off of [0.55, -0.55]) {
      const cx = parkedCarPos.x + carFwdX * off;
      const cz = parkedCarPos.z + carFwdZ * off;
      const dx = nextX - cx;
      const dz = nextZ - cz;
      const d = Math.hypot(dx, dz);
      if (d < carRadius && d > 1e-4) {
        const push = carRadius - d;
        nextX += (dx / d) * push;
        nextZ += (dz / d) * push;
      }
    }

    this.pos.x = nextX;
    this.pos.z = nextZ;

    // Vertical stepping & jump physics
    const targetGround = PlayerController.getWalkSurfaceY(this.pos.x, this.pos.z, heightfield, surfaceMap);
    this.groundY = lerp(this.groundY, targetGround, clamp(safeDt * 18, 0, 1));

    if (this.grounded && inputs.jump) {
      this.velY = 5.4;
      this.grounded = false;
    }

    if (!this.grounded) {
      this.velY -= 15.0 * safeDt;
      this.pos.y += this.velY * safeDt;
      if (this.pos.y <= targetGround) {
        this.pos.y = targetGround;
        this.velY = 0;
        this.grounded = true;
      }
    } else {
      this.pos.y = this.groundY;
    }

    // Smoothly turn character toward walking direction
    if (moveMag > 0.05) {
      const targetYaw = Math.atan2(moveX, moveZ);
      let delta = targetYaw - this.yaw;
      while (delta > Math.PI) delta -= Math.PI * 2;
      while (delta < -Math.PI) delta += Math.PI * 2;
      this.yaw += delta * clamp(safeDt * 12, 0, 1);
    }

    // Procedural walk/sprint limb animation & subtle vertical stride bob
    const actualSpeed = Math.hypot(this.pos.x - prevX, this.pos.z - prevZ) / Math.max(0.001, safeDt);
    let walkBob = 0;
    if (actualSpeed > 0.25 && this.grounded) {
      const freq = inputs.sprint ? 12.5 : 8.5;
      this.walkPhase += safeDt * freq;
      const swing = Math.sin(this.walkPhase) * (inputs.sprint ? 0.72 : 0.48);
      this.leftLegPivot.rotation.x = swing;
      this.rightLegPivot.rotation.x = -swing;
      this.leftArmPivot.rotation.x = -swing * 0.82;
      this.rightArmPivot.rotation.x = swing * 0.82;
      walkBob = Math.abs(Math.sin(this.walkPhase)) * (inputs.sprint ? 0.065 : 0.04);
      this.torsoGroup.position.y = 0.86 + walkBob;
    } else {
      this.leftLegPivot.rotation.x = lerp(this.leftLegPivot.rotation.x, 0, clamp(safeDt * 12, 0, 1));
      this.rightLegPivot.rotation.x = lerp(this.rightLegPivot.rotation.x, 0, clamp(safeDt * 12, 0, 1));
      this.leftArmPivot.rotation.x = lerp(this.leftArmPivot.rotation.x, 0, clamp(safeDt * 12, 0, 1));
      this.rightArmPivot.rotation.x = lerp(this.rightArmPivot.rotation.x, 0, clamp(safeDt * 12, 0, 1));
      this.torsoGroup.position.y = lerp(this.torsoGroup.position.y, 0.86, clamp(safeDt * 12, 0, 1));
    }

    this.root.position.copy(this.pos);
    this.root.rotation.set(0, this.yaw, 0);

    return {
      x: this.pos.x,
      y: this.pos.y,
      z: this.pos.z,
      yaw: cameraYaw,
      speedKmh: Math.round(actualSpeed * 3.6),
      sprinting: inputs.sprint && actualSpeed > 5.0,
      surface: surfaceMap.getSurfaceType(this.pos.x, this.pos.z, heightfield.getSlope(this.pos.x, this.pos.z)),
      walkBob,
    };
  }
}
