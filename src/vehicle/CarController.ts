import * as THREE from 'three';
import { SurfaceType, VehicleSnapshot } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { WorldSurfaceMap } from '../world/RoadMask';
import { clamp, lerp } from '../utils/math';
import { CarMeshHandle } from './CarMesh';

export interface CarInputs {
  throttle: number; // -1..1
  steer: number; // -1..1
  handbrake: boolean;
  /** Q held: pull the front wheel up (wheelie). */
  wheelie?: boolean;
  /** Shift held: rider ducks and spends boost. */
  boost?: boolean;
}

export type CrashKind = 'impact' | 'loop';

export interface CrashEvent {
  kind: CrashKind;
  /** Bike velocity just before the crash (the rider keeps this momentum). */
  velocity: THREE.Vector3;
  forward: THREE.Vector3;
}

export const BOOST_MAX = 100;
const BOOST_GAIN_WHEELIE = 10; // per second while the front wheel is up
const BOOST_DRAIN = 20; // per second while ducking
const BASE_TOP_KMH = 175;
const BOOST_TOP_BONUS_KMH = 30;
const CRASH_DELTA_KMH = 20;
/** Front-wheel angle (rad) past which the bike loops over backwards. */
export const WHEELIE_LIMIT = 1.2;
const WHEELIE_OFFSET = 0.68; // rear axle distance behind the bike origin
const COLLIDER_RADIUS = 0.44;
const RPM_IDLE = 1500;
const RPM_MAX = 8500;

/**
 * GTA San Andreas-style arcade driving physics for the scooter:
 * - Crisp, intuitive steering with strong stability (never spins out uncontrollably)
 * - Weighty cornering slip + satisfying, easily controlled Spacebar handbrake drifts & J-turns
 * - Real 3D ballistic gravity & San Fierro-style hill-crest jumps + landing compression
 * - Responsive physical body roll, brake nose-dive, launch squat & curb bounce on bodyGroup
 */
export class CarController {
  readonly mesh: CarMeshHandle;
  readonly particlePoints: THREE.Points;

  private pos = new THREE.Vector3();
  private vel = new THREE.Vector3();
  private yaw = 0;
  private yawRate = 0;
  private pitch = 0;
  private pitchRate = 0;
  private roll = 0;
  private rollRate = 0;
  private grounded = true;

  private steerAngle = 0;
  private rpm = RPM_IDLE;

  // Suspension body lean/dive/heave (sporty GTA SA sedan tuning)
  private bodyHeave = 0;
  private bodyHeaveVel = 0;
  private bodyPitch = 0;
  private bodyPitchVel = 0;
  private bodyRoll = 0;
  private bodyRollVel = 0;

  private impactShake = 0;
  private parkedOnKickstand = false;

  // Boost / wheelie / crash state
  private boost = BOOST_MAX;
  private boosting = false;
  private wheelie = 0;
  private wheelieRate = 0;
  private fallen = false;
  private crashEvent: CrashEvent | null = null;
  private impactEvent = 0;
  private fallRollVel = 0;
  private fallYawRate = 0;
  private fallPitchVel = 0;
  private lastGroundY = 0;
  private spawnPoint = { x: 0, y: 0, z: 0, yaw: 0 };

  // Tire smoke / dust particle ring buffer
  private readonly maxParticles = 180;
  private pPositions: Float32Array;
  private pLife: Float32Array;
  private pVel: Float32Array;
  private pCursor = 0;

  private readonly gravity = 16.5;

  constructor(mesh: CarMeshHandle, scene: THREE.Scene) {
    this.mesh = mesh;
    scene.add(mesh.root);

    this.pPositions = new Float32Array(this.maxParticles * 3);
    this.pLife = new Float32Array(this.maxParticles);
    this.pVel = new Float32Array(this.maxParticles * 3);
    const pGeo = new THREE.BufferGeometry();
    pGeo.setAttribute('position', new THREE.BufferAttribute(this.pPositions, 3));
    const pMat = new THREE.PointsMaterial({
      color: '#cfd4dc',
      size: 1.5,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
    });
    this.particlePoints = new THREE.Points(pGeo, pMat);
    this.particlePoints.frustumCulled = false;
    scene.add(this.particlePoints);
  }

  setSpawn(x: number, y: number, z: number, yaw: number): void {
    this.spawnPoint = { x, y, z, yaw };
    this.reset();
  }

  reset(): void {
    this.pos.set(this.spawnPoint.x, this.spawnPoint.y, this.spawnPoint.z);
    this.vel.set(0, 0, 0);
    this.yaw = this.spawnPoint.yaw;
    this.yawRate = 0;
    this.pitch = 0;
    this.pitchRate = 0;
    this.roll = 0;
    this.rollRate = 0;
    this.grounded = true;
    this.steerAngle = 0;
    this.bodyHeave = 0;
    this.bodyHeaveVel = 0;
    this.bodyPitch = 0;
    this.bodyPitchVel = 0;
    this.bodyRoll = 0;
    this.bodyRollVel = 0;
    this.rpm = RPM_IDLE;
    this.wheelie = 0;
    this.wheelieRate = 0;
    this.boosting = false;
    this.fallen = false;
    this.crashEvent = null;
    this.mesh.setRiderPose?.(0);
    this.syncTransform();
  }

  getRpm(): number {
    return this.rpm;
  }

  getBoost(): number {
    return this.boost;
  }

  isBoosting(): boolean {
    return this.boosting;
  }

  getWheelieAngle(): number {
    return this.wheelie;
  }

  isFallen(): boolean {
    return this.fallen;
  }

  getVelocity(): THREE.Vector3 {
    return this.vel;
  }

  /** Returns (and clears) the crash that happened during the last update, if any. */
  /** Strength (m/s into the obstacle) of a non-crash bump during the last update, 0 if none. */
  consumeImpact(): number {
    const v = this.impactEvent;
    this.impactEvent = 0;
    return v;
  }

  consumeCrash(): CrashEvent | null {
    const e = this.crashEvent;
    this.crashEvent = null;
    return e;
  }

  /** Picks the fallen bike back up onto its wheels where it lies. */
  standUp(): void {
    this.fallen = false;
    this.vel.set(0, 0, 0);
    this.pitch = 0;
    this.roll = 0;
    this.pitchRate = 0;
    this.rollRate = 0;
    this.yawRate = 0;
    this.wheelie = 0;
    this.wheelieRate = 0;
    this.bodyRoll = 0;
    this.bodyPitch = 0;
    this.pos.y = this.lastGroundY;
    this.grounded = true;
    this.syncTransform();
  }

  private crash(kind: CrashKind, preVel: THREE.Vector3): void {
    const speed = Math.hypot(preVel.x, preVel.z);
    this.crashEvent = {
      kind,
      velocity: preVel.clone(),
      forward: new THREE.Vector3(Math.sin(this.yaw), 0, Math.cos(this.yaw)),
    };
    this.fallen = true;
    this.boosting = false;
    this.steerAngle = 0;
    // The bike keeps sliding with its post-impact velocity and tips onto its side
    if (kind === 'loop') this.vel.multiplyScalar(0.75);
    this.vel.y = 1.2 + speed * 0.05;
    const side = Math.random() < 0.5 ? -1 : 1;
    this.fallRollVel = side * (2.4 + speed * 0.1);
    this.fallYawRate = (Math.random() - 0.5) * Math.min(7, speed * 0.3);
    // Loop-outs keep the nose-up angle and flip back; impacts pitch the nose down
    this.pitch = this.pitch - this.wheelie;
    this.fallPitchVel = kind === 'loop' ? -2.5 : Math.min(4, speed * 0.12);
    this.wheelie = 0;
    this.wheelieRate = 0;
    this.grounded = false;
    this.mesh.setRiderPose?.(0);
    this.mesh.setRiderVisible?.(false);
  }

  /** Tumbling / sliding of a crashed bike until it lies still on its side. */
  private updateFallen(
    dt: number,
    heightfield: Heightfield,
    surfaceMap: WorldSurfaceMap,
    collisionWorld: CollisionWorld
  ): VehicleSnapshot {
    const h = Math.min(dt, 0.045);
    const groundY = this.sampleGroundY(this.pos.x, this.pos.z, heightfield, surfaceMap);
    this.lastGroundY = groundY;
    const side = this.roll >= 0 ? 1 : -1;
    const lift = 0.3 * Math.abs(Math.sin(this.roll));

    this.vel.y -= this.gravity * h;
    this.pos.addScaledVector(this.vel, h);
    const onGround = this.pos.y <= groundY + lift + 0.01;
    if (onGround) {
      this.pos.y = groundY + lift;
      this.vel.y = this.vel.y < -2.5 ? -this.vel.y * 0.25 : Math.max(0, this.vel.y);
      // Coulomb friction of a bike scraping along on its side
      const sp = Math.hypot(this.vel.x, this.vel.z);
      const keep = sp > 1e-4 ? Math.max(0, sp - 7.5 * h) / sp : 0;
      this.vel.x *= keep;
      this.vel.z *= keep;
      this.fallYawRate *= Math.exp(-3.5 * h);
      // Settle on its side, pitch back to level
      this.fallRollVel += ((side * 1.32 - this.roll) * 40 - this.fallRollVel * 6) * h;
      this.fallPitchVel += (-this.pitch * 40 - this.fallPitchVel * 7) * h;
    } else {
      this.fallPitchVel *= Math.exp(-0.5 * h);
    }
    this.roll = clamp(this.roll + this.fallRollVel * h, -1.6, 1.6);
    this.pitch = clamp(this.pitch + this.fallPitchVel * h, -1.4, 1.4);
    this.yaw += this.fallYawRate * h;

    const hit = collisionWorld.resolveVehicle(this.pos.x, this.pos.z, this.pos.x, this.pos.z, 0.6);
    if (hit) {
      this.pos.x += hit.pushX;
      this.pos.z += hit.pushZ;
      const vn = this.vel.x * hit.normalX + this.vel.z * hit.normalZ;
      if (vn < 0) {
        this.vel.x -= 1.3 * vn * hit.normalX;
        this.vel.z -= 1.3 * vn * hit.normalZ;
      }
    }

    this.bodyRoll = lerp(this.bodyRoll, 0, clamp(h * 8, 0, 1));
    this.bodyPitch = lerp(this.bodyPitch, 0, clamp(h * 8, 0, 1));
    this.bodyHeave = 0;
    this.syncTransform();
    this.mesh.updateMotion(0, 0, 0, 0);
    this.mesh.setLights(false, false, false, 0);
    const speedKmh = Math.round(Math.hypot(this.vel.x, this.vel.z) * 3.6);
    return {
      x: this.pos.x,
      y: this.pos.y,
      z: this.pos.z,
      yaw: this.yaw,
      pitch: this.pitch,
      roll: this.roll,
      speedKmh,
      rpm: 0,
      steerAngle: 0,
      drifting: false,
      braking: false,
      surface: surfaceMap.getSurfaceType(this.pos.x, this.pos.z, heightfield.getSlope(this.pos.x, this.pos.z)),
    };
  }

  getPosition(): THREE.Vector3 {
    return this.pos;
  }

  getYaw(): number {
    return this.yaw;
  }

  getPitch(): number {
    return this.pitch;
  }

  getRoll(): number {
    return this.roll;
  }

  getSteerAngle(): number {
    return this.steerAngle;
  }

  getImpactShake(): number {
    return this.impactShake;
  }

  setParkedOnKickstand(parked: boolean): void {
    this.parkedOnKickstand = parked;
  }

  private sampleGroundY(x: number, z: number, heightfield: Heightfield, surfaceMap: WorldSurfaceMap): number {
    const base = heightfield.getHeight(x, z);
    const flags = surfaceMap.getFlagsAt(x, z);
    if (flags & WorldSurfaceMap.FLAG_ROAD) return base + 0.16;
    if (flags & WorldSurfaceMap.FLAG_SIDEWALK) return base + 0.46;
    if (flags & WorldSurfaceMap.FLAG_SEA) return Math.max(base, surfaceMap.seaLevel - 2.2);
    return base;
  }

  update(
    dt: number,
    inputs: CarInputs,
    heightfield: Heightfield,
    surfaceMap: WorldSurfaceMap,
    collisionWorld: CollisionWorld,
    headlightsMode: 'auto' | 'on' | 'off',
    nightFactor: number
  ): VehicleSnapshot {
    const stepDt = Math.min(dt, 0.045);
    this.impactShake = Math.max(0, this.impactShake - stepDt * 3.5);
    if (this.fallen) return this.updateFallen(dt, heightfield, surfaceMap, collisionWorld);

    const fwdX = Math.sin(this.yaw);
    const fwdZ = Math.cos(this.yaw);
    const leftX = Math.cos(this.yaw); // local +X (car's left)
    const leftZ = -Math.sin(this.yaw);

    const vFwd = this.vel.x * fwdX + this.vel.z * fwdZ;
    const horizSpeed = Math.hypot(this.vel.x, this.vel.z);

    const slope = heightfield.getSlope(this.pos.x, this.pos.z);
    const surface: SurfaceType = surfaceMap.getSurfaceType(this.pos.x, this.pos.z, slope);

    // Sample terrain heights under scooter 2-wheel wheelbase
    const groundY = this.sampleGroundY(this.pos.x, this.pos.z, heightfield, surfaceMap);
    const hFront = this.sampleGroundY(this.pos.x + fwdX * 0.74, this.pos.z + fwdZ * 0.74, heightfield, surfaceMap);
    const hRear = this.sampleGroundY(this.pos.x - fwdX * 0.68, this.pos.z - fwdZ * 0.68, heightfield, surfaceMap);
    const hPlusX = this.sampleGroundY(this.pos.x + leftX * 0.45, this.pos.z + leftZ * 0.45, heightfield, surfaceMap);
    const hMinusX = this.sampleGroundY(this.pos.x - leftX * 0.45, this.pos.z - leftZ * 0.45, heightfield, surfaceMap);

    this.lastGroundY = groundY;
    const groundPitch = Math.atan2(hRear - hFront, 1.42);
    const groundRoll = Math.atan2(hPlusX - hMinusX, 0.90);

    // Ballistic gravity & San Fierro-style hill jumps
    const wasGrounded = this.grounded;
    if (this.grounded) {
      const slopeVy = -Math.sin(groundPitch) * vFwd;
      const heightGap = this.pos.y - groundY;
      if (heightGap > 0.32 && this.vel.y > slopeVy + 1.1) {
        this.grounded = false;
      } else {
        const curbStep = groundY - this.pos.y;
        if (curbStep > 0.14 && horizSpeed > 5.5) {
          // Punchy suspension kick when mounting a 30cm sidewalk curb
          this.bodyHeaveVel -= Math.min(curbStep * 6.5, 2.2);
          this.bodyPitchVel -= Math.min(curbStep * 2.4, 0.9);
          this.vel.y = Math.max(this.vel.y, Math.min(curbStep * horizSpeed * 0.3, 3.2));
        }
        this.pos.y = groundY;
        this.vel.y = Math.max(this.vel.y, slopeVy);
      }
    }

    if (!this.grounded) {
      this.vel.y -= this.gravity * stepDt;
      this.pos.y += this.vel.y * stepDt;
      if (this.pos.y <= groundY) {
        const impactVy = -this.vel.y;
        this.pos.y = groundY;
        this.vel.y = 0;
        this.grounded = true;
        if (!wasGrounded && impactVy > 2.0) {
          this.bodyHeaveVel -= clamp(impactVy * 0.3, 0.3, 2.2);
          this.bodyPitchVel += clamp(impactVy * 0.12, 0.08, 0.85);
          this.impactShake = Math.max(this.impactShake, clamp(impactVy / 16, 0.06, 0.55));
        }
      }
    }

    // Surface handling parameters (tuned so flat asphalt cleanly reaches 175 km/h = 48.62 m/s)
    let lateralGrip = 6.2;
    let accelPower = 18.8;
    let dragCoeff = 0.08;

    if (surface === 'Sidewalk') {
      lateralGrip = 5.6;
      dragCoeff = 0.14;
    } else if (surface === 'Grass') {
      lateralGrip = 3.2;
      accelPower = 14.5;
      dragCoeff = 0.45;
    } else if (surface === 'Sand') {
      lateralGrip = 2.6;
      accelPower = 12.5;
      dragCoeff = 0.85;
    } else if (surface === 'Shallow Water' || surface === 'Sea') {
      lateralGrip = 2.2;
      accelPower = 9.0;
      dragCoeff = 2.0;
    } else if (surface === 'Steep Slope') {
      lateralGrip = 3.0;
      dragCoeff = 0.5;
    }

    // ---- Boost: Shift ducks the rider and spends 20 boost/s for 2x acceleration and +30 km/h ----
    const ridden = !this.parkedOnKickstand;
    this.boosting = ridden && !!inputs.boost && this.boost > 0;
    if (this.boosting) {
      this.boost = Math.max(0, this.boost - BOOST_DRAIN * stepDt);
      accelPower *= 2;
    }
    this.mesh.setRiderPose?.(this.boosting ? 1 : 0);

    // ---- Wheelie: Q lifts the front wheel; gravity pulls it down; past the limit it loops ----
    const canWheelie = ridden && this.grounded && vFwd > 2.0;
    const lifting = canWheelie && !!inputs.wheelie;
    if (this.wheelie > 0 || lifting) {
      let torque = -9.0 * Math.cos(this.wheelie) - 2.0 * this.wheelieRate;
      if (lifting) torque += 10.0;
      if (inputs.throttle > 0.05) torque += 1.5 * inputs.throttle; // power keeps the nose up
      if (inputs.throttle < -0.05) torque -= 7.0; // rear brake drops it
      if (!canWheelie) torque -= 6.0;
      this.wheelieRate += torque * stepDt;
      this.wheelie += this.wheelieRate * stepDt;
      if (this.wheelie <= 0) {
        if (this.wheelieRate < -1.5) {
          this.bodyHeaveVel -= Math.min(-this.wheelieRate * 0.4, 1.6);
          this.impactShake = Math.max(this.impactShake, 0.12);
        }
        this.wheelie = 0;
        this.wheelieRate = 0;
      } else if (this.wheelie > WHEELIE_LIMIT) {
        this.crash('loop', this.vel);
        return this.updateFallen(dt, heightfield, surfaceMap, collisionWorld);
      }
    }
    const wheeling = this.wheelie > 0.08;
    if (wheeling && ridden) this.boost = Math.min(BOOST_MAX, this.boost + BOOST_GAIN_WHEELIE * stepDt);

    // Crisp, speed-tuned GTA SA steering rack (only a third of the lock on the back wheel)
    const maxSteer = lerp(0.56, 0.28, clamp(horizSpeed / 44, 0, 1)) * (wheeling ? 0.35 : 1);
    const targetSteer = inputs.steer * maxSteer;
    const steerRate = Math.abs(inputs.steer) > 0.05 ? 8.5 : 10.5;
    this.steerAngle = lerp(this.steerAngle, targetSteer, clamp(stepDt * steerRate, 0, 1));

    const braking =
      (inputs.throttle < -0.1 && vFwd > 0.5) ||
      (inputs.throttle > 0.1 && vFwd < -0.5) ||
      inputs.handbrake;
    const reversing = inputs.throttle < -0.1 && vFwd <= 0.5;

    let longAccel = 0;
    let latAccelBody = 0;

    if (this.grounded) {
      const noThrottle = Math.abs(inputs.throttle) < 0.05;
      const shouldHoldStop =
        (noThrottle && horizSpeed < 1.35) || (inputs.handbrake && horizSpeed < 1.8);

      if (shouldHoldStop) {
        // Auto-hold brake when stopped: eliminates unwanted rolling back/forth on slopes!
        this.vel.x = 0;
        this.vel.z = 0;
        this.yawRate = 0;
        longAccel = 0;
        latAccelBody = 0;
      } else {
        // Acceleration & braking
        const maxFwdSpeed = (BASE_TOP_KMH + (this.boosting ? BOOST_TOP_BONUS_KMH : 0)) / 3.6;
        if (inputs.handbrake) {
          longAccel = -Math.sign(vFwd) * Math.min(Math.abs(vFwd) * 4.5, 16.0);
        } else if (inputs.throttle > 0.05) {
          if (vFwd < -0.5) {
            longAccel = inputs.throttle * 26.0; // braking from reverse
          } else {
            const speedFalloff = lerp(1.0, 0.54, clamp(vFwd / maxFwdSpeed, 0, 1));
            longAccel = inputs.throttle * accelPower * speedFalloff;
          }
        } else if (inputs.throttle < -0.05) {
          longAccel = vFwd > 0.5 ? inputs.throttle * 27.0 : inputs.throttle * 12.0;
        } else if (Math.abs(vFwd) < 4.5) {
          // Gentle coasting engine-braking at low speed so car settles smoothly to 0 km/h
          longAccel = -Math.sign(vFwd) * 2.8;
        }

        // Gravity along hill slope (damped near stop so car won't fight the driver at crawl speed) + aero/rolling drag
        const slopeScale = clamp((horizSpeed - 0.6) / 3.0, 0, 1);
        const slopeAccel = -this.gravity * Math.sin(groundPitch) * slopeScale;
        let nextFwd = vFwd + (longAccel + slopeAccel) * stepDt;

        // Prevent overshooting through zero when coasting or braking to a stop
        if (noThrottle && Math.sign(nextFwd) !== Math.sign(vFwd)) {
          nextFwd = 0;
        } else if (inputs.throttle < -0.05 && vFwd > 0.5 && nextFwd < 0) {
          nextFwd = 0;
        } else if (inputs.throttle > 0.05 && vFwd < -0.5 && nextFwd > 0) {
          nextFwd = 0;
        }

        nextFwd *= Math.exp(-(dragCoeff + Math.abs(vFwd) * 0.0022) * stepDt);
        // Above the current top speed (boost just ended): bleed it off instead of snapping down
        if (nextFwd > maxFwdSpeed) nextFwd = Math.max(maxFwdSpeed, Math.min(nextFwd, vFwd) - 4.0 * stepDt);
        nextFwd = Math.max(nextFwd, -15);

        // Controlled GTA SA yaw dynamics: smooth target yawRate with inertia (never spins out wildly!)
        const steerDir = nextFwd >= -0.25 ? 1 : -1;
        const speedTurnFactor = clamp(horizSpeed / 4.8, 0, 1);
        const handbrakeTurnBoost = inputs.handbrake ? 1.48 : 1.0;
        const targetYawRate = this.steerAngle * 3.35 * speedTurnFactor * steerDir * handbrakeTurnBoost;

        const yawResponsiveness = inputs.handbrake ? 5.2 : 8.5;
        this.yawRate = lerp(this.yawRate, targetYawRate, clamp(stepDt * yawResponsiveness, 0, 1));
        this.yaw += this.yawRate * stepDt;

        // Lateral velocity & controlled GTA SA drift slip
        const effectiveGrip = inputs.handbrake ? lateralGrip * 0.24 : lateralGrip;
        const slopeLatAccel = -this.gravity * Math.sin(groundRoll) * slopeScale;

        // Recompute new heading basis after yaw step
        const nFwdX = Math.sin(this.yaw);
        const nFwdZ = Math.cos(this.yaw);
        const nLeftX = Math.cos(this.yaw);
        const nLeftZ = -Math.sin(this.yaw);

        // Project old velocity into new frame (creates natural lateral momentum when turning!)
        const projFwd = this.vel.x * nFwdX + this.vel.z * nFwdZ;
        const projLeft = this.vel.x * nLeftX + this.vel.z * nLeftZ;

        const finalFwd = lerp(projFwd, nextFwd, clamp(stepDt * 18, 0, 1));
        const nextLeft = (projLeft + slopeLatAccel * stepDt) * Math.exp(-effectiveGrip * stepDt);

        // Lateral g-force felt by suspension body roll
        latAccelBody = clamp(this.yawRate * finalFwd, -14, 14);

        this.vel.x = nFwdX * finalFwd + nLeftX * nextLeft;
        this.vel.z = nFwdZ * finalFwd + nLeftZ * nextLeft;
      }

      // Ground slope alignment
      this.pitch = lerp(this.pitch, groundPitch, clamp(stepDt * 12, 0, 1));
      this.roll = lerp(this.roll, groundRoll, clamp(stepDt * 12, 0, 1));
      this.pitchRate = (groundPitch - this.pitch) * 3.5;
      this.rollRate = (groundRoll - this.roll) * 3.5;
    } else {
      // Airborne momentum (San Fierro jump feel!)
      this.vel.x *= Math.exp(-0.15 * stepDt);
      this.vel.z *= Math.exp(-0.15 * stepDt);
      this.yawRate *= Math.exp(-1.2 * stepDt);
      this.yaw += this.yawRate * stepDt;
      this.pitchRate += 0.28 * stepDt;
      this.pitch = clamp(this.pitch + this.pitchRate * stepDt, -0.55, 0.55);
      this.roll = clamp(this.roll + this.rollRate * stepDt, -0.45, 0.45);
    }

    // Integrate horizontal motion
    this.pos.x += this.vel.x * stepDt;
    this.pos.z += this.vel.z * stepDt;

    // Resolve collisions cleanly with nimble scooter capsule (lets you weave cleanly past parked cars!)
    const nFwdX = Math.sin(this.yaw);
    const nFwdZ = Math.cos(this.yaw);
    // Wheelies make the bike 30% narrower to collisions
    const colRadius = COLLIDER_RADIUS * (this.wheelie > 0.08 ? 0.7 : 1);
    const hit = collisionWorld.resolveVehicle(
      this.pos.x + nFwdX * 0.62,
      this.pos.z + nFwdZ * 0.62,
      this.pos.x - nFwdX * 0.62,
      this.pos.z - nFwdZ * 0.62,
      colRadius
    );
    const preHitVel = hit ? this.vel.clone() : null;

    if (hit) {
      this.pos.x += hit.pushX;
      this.pos.z += hit.pushZ;

      const vn = this.vel.x * hit.normalX + this.vel.z * hit.normalZ;
      if (vn < 0) {
        const restitution = hit.kind === 'boundary' ? 0.35 : 0.26;
        this.vel.x -= (1 + restitution) * vn * hit.normalX;
        this.vel.z -= (1 + restitution) * vn * hit.normalZ;
        this.vel.x *= 0.86;
        this.vel.z *= 0.86;

        const cross = nFwdX * hit.normalZ - nFwdZ * hit.normalX;
        this.yawRate += clamp(cross * -vn * 0.06, -0.9, 0.9);
        this.bodyPitchVel += clamp(-vn * 0.09, 0, 1.2);
        this.impactShake = Math.max(this.impactShake, clamp(-vn / 16, 0.08, 0.75));
        if (-vn > 1.2) this.impactEvent = Math.max(this.impactEvent, -vn);
      }
      // A hit that changes the bike's speed by more than 20 km/h throws the rider off
      if (preHitVel && ridden) {
        const before = Math.hypot(preHitVel.x, preHitVel.z);
        const after = Math.hypot(this.vel.x, this.vel.z);
        if (Math.abs(before - after) * 3.6 > CRASH_DELTA_KMH) {
          this.impactShake = 0.9;
          this.crash('impact', preHitVel);
          return this.updateFallen(dt, heightfield, surfaceMap, collisionWorld);
        }
      }
    }

    // Authentic Scooter Motorcycle lean-into-turns banking (negative Z roll leans left into left turns!)
    // When dismounted on kickstand, rest gently at -0.10 rad (~6 deg) onto the left side stand.
    const targetBodyRoll = this.parkedOnKickstand
      ? -0.10
      : clamp(-latAccelBody * 0.036, -0.44, 0.44);
    const targetBodyPitch = clamp(-longAccel * 0.005, -0.09, 0.095);

    this.bodyRollVel += ((targetBodyRoll - this.bodyRoll) * 44 - this.bodyRollVel * 8.5) * stepDt;
    this.bodyRoll = clamp(this.bodyRoll + this.bodyRollVel * stepDt, -0.48, 0.48);

    this.bodyPitchVel += ((targetBodyPitch - this.bodyPitch) * 48 - this.bodyPitchVel * 7.5) * stepDt;
    this.bodyPitch = clamp(this.bodyPitch + this.bodyPitchVel * stepDt, -0.11, 0.11);

    this.bodyHeaveVel += (-this.bodyHeave * 56 - this.bodyHeaveVel * 8.2) * stepDt;
    this.bodyHeave = clamp(this.bodyHeave + this.bodyHeaveVel * stepDt, -0.12, 0.12);

    this.syncTransform();

    // Scooter CVT: no gears. Throttle sets the revs, speed adds a little on top, so the
    // note rises smoothly with no shift steps.
    const speedMag = Math.hypot(this.vel.x, this.vel.z);
    const speedKmh = Math.round(speedMag * 3.6);
    const thr = Math.max(0, inputs.throttle);
    const speedFrac = clamp(speedKmh / (BASE_TOP_KMH + BOOST_TOP_BONUS_KMH), 0, 1);
    let targetRpm = RPM_IDLE + (RPM_MAX - RPM_IDLE) * clamp(0.3 * speedFrac + thr * (0.45 + 0.3 * speedFrac), 0, 1);
    if (this.boosting) targetRpm += 500;
    targetRpm = clamp(targetRpm, RPM_IDLE, RPM_MAX);
    this.rpm = lerp(this.rpm, targetRpm, clamp(stepDt * 6, 0, 1));

    const signedFwd = this.vel.x * nFwdX + this.vel.z * nFwdZ;
    this.mesh.updateMotion((signedFwd * stepDt) / 0.32, this.steerAngle, speedKmh, this.rpm);
    const lightsOn =
      headlightsMode === 'on' || (headlightsMode === 'auto' && nightFactor > 0.22);
    this.mesh.setLights(lightsOn, braking, reversing, nightFactor);

    const nLeftX = Math.cos(this.yaw);
    const nLeftZ = -Math.sin(this.yaw);
    const curLat = Math.abs(this.vel.x * nLeftX + this.vel.z * nLeftZ);
    const drifting = this.grounded && speedMag > 4.5 && (curLat > 2.6 || (inputs.handbrake && speedMag > 5.5));
    const emitDust =
      this.grounded &&
      (drifting || (surface !== 'Asphalt' && surface !== 'Sidewalk' && speedKmh > 22));
    this.updateParticles(stepDt, emitDust, nFwdX, nFwdZ, nLeftX, nLeftZ);

    return {
      x: this.pos.x,
      y: this.pos.y,
      z: this.pos.z,
      yaw: this.yaw,
      pitch: this.pitch + this.bodyPitch,
      roll: this.roll + this.bodyRoll,
      speedKmh,
      rpm: Math.round(this.rpm),
      steerAngle: this.steerAngle,
      drifting,
      braking,
      surface,
    };
  }

  private syncTransform(): void {
    // Wheelie pivots the whole bike about the rear axle contact point
    const w = this.wheelie;
    const back = WHEELIE_OFFSET * (1 - Math.cos(w));
    this.mesh.root.position.set(
      this.pos.x - Math.sin(this.yaw) * back,
      this.pos.y + WHEELIE_OFFSET * Math.sin(w),
      this.pos.z - Math.cos(this.yaw) * back
    );
    this.mesh.root.rotation.order = 'YXZ';
    this.mesh.root.rotation.set(this.pitch - w, this.yaw, this.roll);

    this.mesh.bodyGroup.position.y = this.bodyHeave;
    this.mesh.bodyGroup.rotation.order = 'YXZ';
    this.mesh.bodyGroup.rotation.set(this.bodyPitch, 0, this.bodyRoll);
  }

  private updateParticles(
    dt: number,
    emit: boolean,
    fwdX: number,
    fwdZ: number,
    leftX: number,
    leftZ: number
  ): void {
    if (emit) {
      const idx = this.pCursor;
      this.pCursor = (this.pCursor + 1) % this.maxParticles;
      this.pPositions[idx * 3] = this.pos.x - fwdX * 0.74 + (Math.random() - 0.5) * 0.14;
      this.pPositions[idx * 3 + 1] = this.pos.y + 0.14;
      this.pPositions[idx * 3 + 2] = this.pos.z - fwdZ * 0.74 + (Math.random() - 0.5) * 0.14;
      this.pVel[idx * 3] = (Math.random() - 0.5) * 1.1;
      this.pVel[idx * 3 + 1] = 0.6 + Math.random() * 1.0;
      this.pVel[idx * 3 + 2] = (Math.random() - 0.5) * 1.1;
      this.pLife[idx] = 0.55;
      void leftX;
      void leftZ;
    }

    for (let i = 0; i < this.maxParticles; i++) {
      if (this.pLife[i] > 0) {
        this.pLife[i] -= dt;
        this.pPositions[i * 3] += this.pVel[i * 3] * dt;
        this.pPositions[i * 3 + 1] += this.pVel[i * 3 + 1] * dt;
        this.pPositions[i * 3 + 2] += this.pVel[i * 3 + 2] * dt;
        if (this.pLife[i] <= 0) {
          this.pPositions[i * 3 + 1] = -9999;
        }
      }
    }
    (this.particlePoints.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
  }

  dispose(): void {
    this.particlePoints.geometry.dispose();
    (this.particlePoints.material as THREE.Material).dispose();
  }
}
