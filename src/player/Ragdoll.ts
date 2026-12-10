import * as THREE from 'three';
import { Heightfield } from '../map/ElevationLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { WorldSurfaceMap } from '../world/RoadMask';

/**
 * Verlet point-mass ragdoll for the scooter rider.
 * 15 particles (head, chest, pelvis, shoulders, elbows, hands, hips, knees, feet) joined by
 * distance constraints; the torso points are cross-braced so it stays a rigid block while
 * arms and legs flop freely. Particles collide with the ground (with friction), buildings,
 * props and traffic through the shared CollisionWorld.
 */

const enum P {
  Head,
  Chest,
  Pelvis,
  ShoulderL,
  ShoulderR,
  ElbowL,
  ElbowR,
  HandL,
  HandR,
  HipL,
  HipR,
  KneeL,
  KneeR,
  FootL,
  FootR,
}
const COUNT = 15;

/** Seated rider pose in scooter-local coordinates (matches ScooterMesh rider). */
const SEATED: Array<[number, number, number]> = [
  [0, 1.56, -0.1], // head
  [0, 1.36, -0.12], // chest
  [0, 0.92, -0.22], // pelvis
  [0.22, 1.36, -0.1], // shoulder L
  [-0.22, 1.36, -0.1], // shoulder R
  [0.27, 1.18, 0.18], // elbow L
  [-0.27, 1.18, 0.18], // elbow R
  [0.31, 1.04, 0.48], // hand L
  [-0.31, 1.04, 0.48], // hand R
  [0.12, 0.92, -0.2], // hip L
  [-0.12, 0.92, -0.2], // hip R
  [0.18, 0.8, 0.24], // knee L
  [-0.18, 0.8, 0.24], // knee R
  [0.19, 0.36, 0.25], // foot L
  [-0.19, 0.36, 0.25], // foot R
];

const RADIUS: number[] = [0.15, 0.13, 0.12, 0.08, 0.08, 0.06, 0.06, 0.05, 0.05, 0.08, 0.08, 0.07, 0.07, 0.06, 0.06];

const TORSO = [P.Head, P.Chest, P.Pelvis, P.ShoulderL, P.ShoulderR, P.HipL, P.HipR];
const LIMBS: Array<[P, P]> = [
  [P.ShoulderL, P.ElbowL],
  [P.ElbowL, P.HandL],
  [P.ShoulderR, P.ElbowR],
  [P.ElbowR, P.HandR],
  [P.HipL, P.KneeL],
  [P.KneeL, P.FootL],
  [P.HipR, P.KneeR],
  [P.KneeR, P.FootR],
];

export class RiderRagdoll {
  readonly root = new THREE.Group();
  private pos = new Float32Array(COUNT * 3);
  private prev = new Float32Array(COUNT * 3);
  private constraints: Array<[number, number, number]> = [];
  private active = false;
  private time = 0;
  private restTime = 0;

  private headMesh: THREE.Mesh;
  private torsoMesh: THREE.Mesh;
  private limbMeshes: THREE.Mesh[] = [];
  private endMeshes: Array<{ mesh: THREE.Mesh; p: P }> = [];
  private readonly pelvisOut = new THREE.Vector3();

  constructor(scene: THREE.Scene) {
    this.root.name = 'RiderRagdoll';
    this.root.visible = false;
    scene.add(this.root);

    const jacket = new THREE.MeshStandardMaterial({ color: '#1e3a5f', roughness: 0.78 });
    const pants = new THREE.MeshStandardMaterial({ color: '#272c35', roughness: 0.85 });
    const leather = new THREE.MeshStandardMaterial({ color: '#15171b', roughness: 0.6 });
    const helmet = new THREE.MeshPhysicalMaterial({ color: '#f8fafc', roughness: 0.16, clearcoat: 1 });

    this.headMesh = new THREE.Mesh(new THREE.SphereGeometry(0.16, 16, 12), helmet);
    this.torsoMesh = new THREE.Mesh(new THREE.BoxGeometry(0.4, 1, 0.24), jacket);
    this.headMesh.castShadow = true;
    this.torsoMesh.castShadow = true;
    this.root.add(this.headMesh, this.torsoMesh);

    // Unit-length limb (along +Y), scaled to bone length each frame
    for (let i = 0; i < LIMBS.length; i++) {
      const isLeg = i >= 4;
      const geo = new THREE.CylinderGeometry(isLeg ? 0.075 : 0.055, isLeg ? 0.065 : 0.05, 1, 8);
      const m = new THREE.Mesh(geo, isLeg ? pants : jacket);
      m.castShadow = true;
      this.limbMeshes.push(m);
      this.root.add(m);
    }
    for (const p of [P.HandL, P.HandR]) {
      const m = new THREE.Mesh(new THREE.SphereGeometry(0.055, 8, 8), leather);
      this.endMeshes.push({ mesh: m, p });
      this.root.add(m);
    }
    for (const p of [P.FootL, P.FootR]) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.1, 0.24), leather);
      this.endMeshes.push({ mesh: m, p });
      this.root.add(m);
    }
  }

  isActive(): boolean {
    return this.active;
  }

  /**
   * Throws the rider off the bike.
   * @param bikeMatrix world matrix of the scooter body (seated pose is transformed by it)
   * @param vel launch velocity (m/s), typically the bike velocity just before the crash
   * @param pitchKick extra forward (+) / backward (-) speed for the upper body to make it tumble
   */
  start(bikeMatrix: THREE.Matrix4, vel: THREE.Vector3, fwd: THREE.Vector3, pitchKick: number): void {
    const v = new THREE.Vector3();
    const dt = 1 / 120;
    for (let i = 0; i < COUNT; i++) {
      v.set(SEATED[i][0], SEATED[i][1], SEATED[i][2]).applyMatrix4(bikeMatrix);
      this.pos[i * 3] = v.x;
      this.pos[i * 3 + 1] = v.y;
      this.pos[i * 3 + 2] = v.z;
      // Upper body gets the kick so the rider rotates over the bars (or off the back)
      const upper = i <= P.HandR ? 1 : 0.25;
      const vx = vel.x + fwd.x * pitchKick * upper + (Math.random() - 0.5) * 0.6;
      const vy = vel.y + 2.2 + upper * 0.8;
      const vz = vel.z + fwd.z * pitchKick * upper + (Math.random() - 0.5) * 0.6;
      this.prev[i * 3] = v.x - vx * dt;
      this.prev[i * 3 + 1] = v.y - vy * dt;
      this.prev[i * 3 + 2] = v.z - vz * dt;
    }
    // Rest lengths from the seated pose
    this.constraints = [];
    const len = (a: number, b: number) =>
      Math.hypot(
        this.pos[a * 3] - this.pos[b * 3],
        this.pos[a * 3 + 1] - this.pos[b * 3 + 1],
        this.pos[a * 3 + 2] - this.pos[b * 3 + 2]
      );
    for (let i = 0; i < TORSO.length; i++) {
      for (let j = i + 1; j < TORSO.length; j++) this.constraints.push([TORSO[i], TORSO[j], len(TORSO[i], TORSO[j])]);
    }
    for (const [a, b] of LIMBS) this.constraints.push([a, b, len(a, b)]);
    // Soft "don't fold through the body" braces
    this.constraints.push([P.HandL, P.HandR, -0.25]);
    this.constraints.push([P.FootL, P.FootR, -0.2]);
    this.active = true;
    this.time = 0;
    this.restTime = 0;
    this.root.visible = true;
    this.syncMeshes();
  }

  stop(): void {
    this.active = false;
    this.root.visible = false;
  }

  getPelvis(): THREE.Vector3 {
    return this.pelvisOut.set(this.pos[P.Pelvis * 3], this.pos[P.Pelvis * 3 + 1], this.pos[P.Pelvis * 3 + 2]);
  }

  /** Facing of the body (pelvis -> head projected on the ground), for standing back up. */
  getYaw(): number {
    const dx = this.pos[P.Head * 3] - this.pos[P.Pelvis * 3];
    const dz = this.pos[P.Head * 3 + 2] - this.pos[P.Pelvis * 3 + 2];
    return Math.atan2(dx, dz);
  }

  /** Steps the simulation; returns true once the body has come to rest. */
  update(dt: number, heightfield: Heightfield, surfaceMap: WorldSurfaceMap, collisionWorld: CollisionWorld): boolean {
    if (!this.active) return false;
    const steps = Math.max(1, Math.min(8, Math.round(dt * 120)));
    const h = dt / steps;
    let maxSpeed = 0;
    for (let s = 0; s < steps; s++) maxSpeed = this.step(h, heightfield, surfaceMap, collisionWorld);
    this.time += dt;
    if (maxSpeed < 0.35) this.restTime += dt;
    else this.restTime = 0;
    this.syncMeshes();
    return (this.time > 1.6 && this.restTime > 0.9) || this.time > 7;
  }

  private groundY(x: number, z: number, heightfield: Heightfield, surfaceMap: WorldSurfaceMap): number {
    const base = heightfield.getHeight(x, z);
    const flags = surfaceMap.getFlagsAt(x, z);
    if (flags & WorldSurfaceMap.FLAG_SIDEWALK) return base + 0.46;
    if (flags & WorldSurfaceMap.FLAG_ROAD) return base + 0.16;
    return base;
  }

  private step(h: number, heightfield: Heightfield, surfaceMap: WorldSurfaceMap, collisionWorld: CollisionWorld): number {
    const p = this.pos;
    const q = this.prev;
    const g = 16.5;
    let maxSpeed = 0;
    // Integrate
    for (let i = 0; i < COUNT; i++) {
      const k = i * 3;
      const vx = (p[k] - q[k]) * 0.998;
      const vy = (p[k + 1] - q[k + 1]) * 0.998;
      const vz = (p[k + 2] - q[k + 2]) * 0.998;
      q[k] = p[k];
      q[k + 1] = p[k + 1];
      q[k + 2] = p[k + 2];
      p[k] += vx;
      p[k + 1] += vy - g * h * h;
      p[k + 2] += vz;
    }
    // Constraints
    for (let it = 0; it < 10; it++) {
      for (const [a, b, rest] of this.constraints) {
        const ka = a * 3;
        const kb = b * 3;
        const dx = p[kb] - p[ka];
        const dy = p[kb + 1] - p[ka + 1];
        const dz = p[kb + 2] - p[ka + 2];
        const d = Math.hypot(dx, dy, dz) || 1e-6;
        // negative rest = minimum separation only
        if (rest < 0 && d >= -rest) continue;
        const target = Math.abs(rest);
        const corr = ((d - target) / d) * 0.5;
        p[ka] += dx * corr;
        p[ka + 1] += dy * corr;
        p[ka + 2] += dz * corr;
        p[kb] -= dx * corr;
        p[kb + 1] -= dy * corr;
        p[kb + 2] -= dz * corr;
      }
      // Ground & world collisions inside the solver loop so constraints can't push through
      for (let i = 0; i < COUNT; i++) {
        const k = i * 3;
        const gy = this.groundY(p[k], p[k + 2], heightfield, surfaceMap) + RADIUS[i];
        if (p[k + 1] < gy) p[k + 1] = gy;
        if (it === 9 && p[k + 1] <= gy + 0.005) {
          // Coulomb sliding friction (~0.6 g) applied once per step + a tiny bounce
          const dxs = p[k] - q[k];
          const dzs = p[k + 2] - q[k + 2];
          const disp = Math.hypot(dxs, dzs);
          const keep = disp > 1e-7 ? Math.max(0, disp - 9.5 * h * h) / disp : 0;
          q[k] = p[k] - dxs * keep * 0.995;
          q[k + 2] = p[k + 2] - dzs * keep * 0.995;
          if (q[k + 1] > p[k + 1]) q[k + 1] = p[k + 1] + (q[k + 1] - p[k + 1]) * -0.2;
        }
        if (it === 9) {
          const hit = collisionWorld.resolveVehicle(p[k], p[k + 2], p[k], p[k + 2], RADIUS[i] + 0.04);
          if (hit) {
            p[k] += hit.pushX;
            p[k + 2] += hit.pushZ;
            // walls soak up most of the horizontal momentum
            q[k] = p[k] - (p[k] - q[k]) * 0.25;
            q[k + 2] = p[k + 2] - (p[k + 2] - q[k + 2]) * 0.25;
          }
        }
      }
    }
    for (let i = 0; i < COUNT; i++) {
      const k = i * 3;
      const sp = Math.hypot(p[k] - q[k], p[k + 1] - q[k + 1], p[k + 2] - q[k + 2]) / h;
      if (sp > maxSpeed) maxSpeed = sp;
    }
    return maxSpeed;
  }

  private tmpA = new THREE.Vector3();
  private tmpB = new THREE.Vector3();
  private tmpC = new THREE.Vector3();
  private up = new THREE.Vector3(0, 1, 0);
  private basis = new THREE.Matrix4();

  private pt(i: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.pos[i * 3], this.pos[i * 3 + 1], this.pos[i * 3 + 2]);
  }

  private syncMeshes(): void {
    this.pt(P.Head, this.tmpA);
    this.headMesh.position.copy(this.tmpA);

    // Torso: up = pelvis -> chest, right = shoulderR -> shoulderL
    const pelvis = this.pt(P.Pelvis, new THREE.Vector3());
    const chest = this.pt(P.Chest, new THREE.Vector3());
    const yAxis = this.tmpA.subVectors(chest, pelvis);
    const torsoLen = Math.max(0.2, yAxis.length());
    yAxis.normalize();
    const xAxis = this.pt(P.ShoulderL, this.tmpB).sub(this.pt(P.ShoulderR, this.tmpC));
    xAxis.addScaledVector(yAxis, -xAxis.dot(yAxis)).normalize();
    if (xAxis.lengthSq() < 1e-6) xAxis.set(1, 0, 0);
    const zAxis = this.tmpC.crossVectors(xAxis, yAxis).normalize();
    this.basis.makeBasis(xAxis, yAxis, zAxis);
    this.torsoMesh.quaternion.setFromRotationMatrix(this.basis);
    this.torsoMesh.scale.set(1, torsoLen + 0.12, 1);
    this.torsoMesh.position.addVectors(pelvis, chest).multiplyScalar(0.5);

    for (let i = 0; i < LIMBS.length; i++) {
      const [a, b] = LIMBS[i];
      const pa = this.pt(a, this.tmpA);
      const pb = this.pt(b, this.tmpB);
      const m = this.limbMeshes[i];
      m.position.addVectors(pa, pb).multiplyScalar(0.5);
      const dir = this.tmpC.subVectors(pb, pa);
      const l = dir.length();
      m.scale.set(1, Math.max(0.05, l), 1);
      if (l > 1e-5) m.quaternion.setFromUnitVectors(this.up, dir.multiplyScalar(1 / l));
    }
    for (const e of this.endMeshes) this.pt(e.p, e.mesh.position);
  }
}
