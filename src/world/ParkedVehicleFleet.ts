import * as THREE from 'three';
import { Heightfield } from '../map/ElevationLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { RoadSegmentData } from '../core/types';

export type ParkedVehicleKind =
  | 'ModernSedan'
  | 'CompactSUV'
  | 'DeliveryVan'
  | 'CityHatchback'
  | 'EstateWagon'
  | 'SportsCoupe'
  | 'PickupTruck'
  | 'CityTaxi'
  | 'BoxCargoTruck'
  | 'MotorScooter';

export interface ParkedVehicleInstance {
  x: number;
  y: number;
  z: number;
  yaw: number;
  color: THREE.Color;
  kind: ParkedVehicleKind;
}

const MODERN_CAR_PALETTE = [
  '#f2f4f7', // Pearl White
  '#d7dde4', // Metallic Silver
  '#8b95a3', // Slate Gray
  '#374151', // Graphite Charcoal
  '#161b24', // Obsidian Black
  '#1d4ed8', // Cobalt Blue
  '#1e3a5f', // Midnight Navy
  '#b91c1c', // Crimson Red
  '#7f1d1d', // Deep Burgundy
  '#166534', // Racing Green
  '#a16207', // Champagne Bronze
  '#475569', // Steel Blue-Gray
];

const COUPE_PALETTE = [
  '#dc2626', // Rosso Red
  '#2563eb', // Electric Blue
  '#f59e0b', // Solar Gold
  '#f8fafc', // Alpine White
  '#111827', // Stealth Black
  '#059669', // Emerald Metallic
];

const SCOOTER_PALETTE = ['#e11d48', '#1d4ed8', '#f8fafc', '#18181b', '#0d9488', '#ea580c'];

/** Picks a realistic urban/town vehicle archetype and authentic paint color. */
export function pickParkedVehicleTypeAndColor(
  rng: () => number,
  isParkingLot: boolean
): { kind: ParkedVehicleKind; color: THREE.Color } {
  const r = rng();
  let kind: ParkedVehicleKind;
  if (isParkingLot) {
    if (r < 0.24) kind = 'ModernSedan';
    else if (r < 0.46) kind = 'CompactSUV';
    else if (r < 0.64) kind = 'CityHatchback';
    else if (r < 0.74) kind = 'EstateWagon';
    else if (r < 0.82) kind = 'SportsCoupe';
    else if (r < 0.89) kind = 'PickupTruck';
    else if (r < 0.95) kind = 'DeliveryVan';
    else kind = 'CityTaxi';
  } else {
    // Street curbside mix: includes taxis, delivery vans, box trucks & Mediterranean scooters!
    if (r < 0.20) kind = 'ModernSedan';
    else if (r < 0.37) kind = 'CompactSUV';
    else if (r < 0.52) kind = 'CityHatchback';
    else if (r < 0.61) kind = 'EstateWagon';
    else if (r < 0.68) kind = 'DeliveryVan';
    else if (r < 0.75) kind = 'PickupTruck';
    else if (r < 0.81) kind = 'SportsCoupe';
    else if (r < 0.88) kind = 'CityTaxi';
    else if (r < 0.93) kind = 'BoxCargoTruck';
    else kind = 'MotorScooter';
  }

  let hex: string;
  if (kind === 'CityTaxi') {
    hex = '#facc15';
  } else if (kind === 'DeliveryVan') {
    hex = rng() < 0.78 ? '#f4f6f8' : '#cbd5e1';
  } else if (kind === 'BoxCargoTruck') {
    hex = rng() < 0.68 ? '#f1f5f9' : '#1d4ed8';
  } else if (kind === 'SportsCoupe') {
    hex = COUPE_PALETTE[Math.floor(rng() * COUPE_PALETTE.length)];
  } else if (kind === 'MotorScooter') {
    hex = SCOOTER_PALETTE[Math.floor(rng() * SCOOTER_PALETTE.length)];
  } else {
    hex = MODERN_CAR_PALETTE[Math.floor(rng() * MODERN_CAR_PALETTE.length)];
  }

  return { kind, color: new THREE.Color(hex) };
}

/** Narrowest lane live traffic is given (traffic cars are ~2.1-2.3 m wide including mirrors). */
export const TRAFFIC_MIN_LANE_WIDTH = 2.6;
/** Width of road taken by a row of curbside parked cars. */
export const CURB_PARKING_BAND = 2.1;

/** True when curbside parking may be generated along this road (shared by parking and traffic lanes). */
export function roadAllowsCurbParking(road: RoadSegmentData): boolean {
  return !(
    road.type === 'motorway' ||
    road.type === 'trunk' ||
    road.isBridge ||
    road.isRoundabout ||
    road.width < 6.4
  );
}

/**
 * Which curbs get parked cars: +1 = right of the road's point direction, -1 = left.
 * Consumes the road's parking RNG exactly the way the parking generator does, so live traffic
 * can call it with a freshly seeded RNG and get the same sides.
 */
export function curbParkingSides(road: RoadSegmentData, rRng: () => number): number[] {
  const sides = road.width >= 8.4 ? [-1, 1] : [rRng() < 0.5 ? -1 : 1];
  // Only park where the moving traffic lanes (>= 2.6 m each, cars are ~2.2 m wide) still fit
  const spare = road.width - Math.max(1, road.lanes) * TRAFFIC_MIN_LANE_WIDTH;
  if (spare >= 2 * CURB_PARKING_BAND) return sides;
  if (spare >= CURB_PARKING_BAND) return sides.length === 2 ? [sides[road.id.length % 2]] : sides;
  return [];
}

export interface VehicleGeoBundle {
  body: THREE.BufferGeometry; // Tinted per instance with glossy metallic clearcoat
  glass: THREE.BufferGeometry; // Deep tinted reflective automotive glass
  trim: THREE.BufferGeometry; // Matte black grille, bumpers, wheel wells, mirrors, cladding
  chrome: THREE.BufferGeometry; // Alloy wheel rims, roof rails, exhausts, door handles
  tires: THREE.BufferGeometry; // Detailed rubber tires
  headlights: THREE.BufferGeometry; // Left/right LED headlamps + front/rear plates
  taillights: THREE.BufferGeometry; // Left/right ruby LED taillights + 3rd brake light
  accent?: THREE.BufferGeometry; // Optional non-tinted white cargo box / taxi roof sign
  accentKind?: 'white_cargo' | 'taxi_beacon';
  colliderRadius: number;
}

/**
 * Builds all 10 high-detail sculpted, clearcoat-painted, slope-grounded instanced vehicle archetypes:
 * Reworked (3): ModernSedan, CompactSUV, DeliveryVan
 * New (7): CityHatchback, EstateWagon, SportsCoupe, PickupTruck, CityTaxi, BoxCargoTruck, MotorScooter
 */
export function buildHighDetailParkedVehicles(
  group: THREE.Group,
  vehicles: ParkedVehicleInstance[],
  heightfield: Heightfield,
  collisionWorld: CollisionWorld,
  trackGeo: <T extends THREE.BufferGeometry>(g: T) => T,
  trackMat: <T extends THREE.Material>(m: T) => T
): void {
  if (vehicles.length === 0) return;

  const { paintMat, glassMat, trimMat, chromeMat, tireMat, headMat, tailMat, cargoWhiteMat, taxiBeaconMat } =
    createVehicleMaterials(trackMat);

  // Bucket instances by vehicle kind
  const byKind = new Map<ParkedVehicleKind, ParkedVehicleInstance[]>();
  for (const v of vehicles) {
    let arr = byKind.get(v.kind);
    if (!arr) {
      arr = [];
      byKind.set(v.kind, arr);
    }
    arr.push(v);
  }

  const upVec = new THREE.Vector3();
  const fwdVec = new THREE.Vector3();
  const rightVec = new THREE.Vector3();
  const basisMat = new THREE.Matrix4();
  const instMat = new THREE.Matrix4();

  for (const [kind, list] of byKind.entries()) {
    if (list.length === 0) continue;
    const bundle = buildArchetypeBundle(kind);

    const layers: Array<{ geo: THREE.BufferGeometry; mat: THREE.Material; tinted?: boolean; suffix: string }> = [
      { geo: trackGeo(bundle.body), mat: paintMat, tinted: true, suffix: 'Body' },
      { geo: trackGeo(bundle.glass), mat: glassMat, suffix: 'Glass' },
      { geo: trackGeo(bundle.trim), mat: trimMat, suffix: 'Trim' },
      { geo: trackGeo(bundle.chrome), mat: chromeMat, suffix: 'Chrome' },
      { geo: trackGeo(bundle.tires), mat: tireMat, suffix: 'Tires' },
      { geo: trackGeo(bundle.headlights), mat: headMat, suffix: 'Headlights' },
      { geo: trackGeo(bundle.taillights), mat: tailMat, suffix: 'Taillights' },
    ];
    if (bundle.accent) {
      layers.push({
        geo: trackGeo(bundle.accent),
        mat: bundle.accentKind === 'taxi_beacon' ? taxiBeaconMat : cargoWhiteMat,
        suffix: 'Accent',
      });
    }

    const meshes = layers.map((layer) => {
      const inst = new THREE.InstancedMesh(layer.geo, layer.mat, list.length);
      inst.name = `Vehicle_${kind}_${layer.suffix}`;
      inst.castShadow = layer.suffix === 'Body' || layer.suffix === 'Accent' || layer.suffix === 'Tires';
      inst.receiveShadow = true;
      return { inst, tinted: !!layer.tinted };
    });

    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      // Ground & tilt every parked vehicle to exact local road slope so all 4 tires sit flush!
      const n = heightfield.getNormal(c.x, c.z);
      upVec.set(n.nx, Math.max(0.75, n.ny), n.nz).normalize();
      fwdVec.set(Math.sin(c.yaw), 0, Math.cos(c.yaw));
      // Project forward onto slope tangent plane
      fwdVec.addScaledVector(upVec, -fwdVec.dot(upVec)).normalize();
      rightVec.crossVectors(upVec, fwdVec).normalize();
      basisMat.makeBasis(rightVec, upVec, fwdVec);
      instMat.copy(basisMat);
      instMat.setPosition(c.x, c.y, c.z);

      for (const m of meshes) {
        m.inst.setMatrixAt(i, instMat);
        if (m.tinted) m.inst.setColorAt(i, c.color);
      }

      collisionWorld.addCircle({
        kind: 'prop',
        x: c.x,
        z: c.z,
        radius: bundle.colliderRadius,
        label: `parked_${kind}`,
      });
    }

    for (const m of meshes) {
      m.inst.instanceMatrix.needsUpdate = true;
      if (m.inst.instanceColor) m.inst.instanceColor.needsUpdate = true;
      group.add(m.inst);
    }
  }
}

export interface VehicleMaterialSet {
  paintMat: THREE.MeshPhysicalMaterial;
  glassMat: THREE.MeshPhysicalMaterial;
  trimMat: THREE.MeshStandardMaterial;
  chromeMat: THREE.MeshStandardMaterial;
  tireMat: THREE.MeshStandardMaterial;
  headMat: THREE.MeshStandardMaterial;
  tailMat: THREE.MeshStandardMaterial;
  cargoWhiteMat: THREE.MeshStandardMaterial;
  taxiBeaconMat: THREE.MeshStandardMaterial;
}

/** Shared high-quality automotive PBR materials (used by parked cars and live traffic). */
export function createVehicleMaterials(
  trackMat: <T extends THREE.Material>(m: T) => T = (m) => m
): VehicleMaterialSet {
  const paintMat = trackMat(
    new THREE.MeshPhysicalMaterial({
      color: '#ffffff',
      roughness: 0.26,
      metalness: 0.36,
      clearcoat: 0.92,
      clearcoatRoughness: 0.12,
    })
  );
  const glassMat = trackMat(
    new THREE.MeshPhysicalMaterial({
      color: '#0e1722',
      roughness: 0.08,
      metalness: 0.72,
      clearcoat: 1.0,
      clearcoatRoughness: 0.06,
    })
  );
  const trimMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#1a1e24',
      roughness: 0.82,
      metalness: 0.12,
    })
  );
  const chromeMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#d4dde8',
      roughness: 0.22,
      metalness: 0.88,
    })
  );
  const tireMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#14161a',
      roughness: 0.92,
      metalness: 0.04,
    })
  );
  const headMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#f1f5f9',
      emissive: '#dbeafe',
      emissiveIntensity: 0.14,
      roughness: 0.14,
      metalness: 0.25,
    })
  );
  const tailMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#dc2626',
      emissive: '#991b1b',
      emissiveIntensity: 0.32,
      roughness: 0.18,
      metalness: 0.2,
    })
  );
  const cargoWhiteMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#eceff4',
      roughness: 0.56,
      metalness: 0.14,
    })
  );
  const taxiBeaconMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#fef08a',
      emissive: '#facc15',
      emissiveIntensity: 0.65,
      roughness: 0.25,
    })
  );

  return { paintMat, glassMat, trimMat, chromeMat, tireMat, headMat, tailMat, cargoWhiteMat, taxiBeaconMat };
}

// =============================================================================
// SCULPTED GEOMETRY BUILDERS FOR ALL 10 ARCHETYPES
// =============================================================================

export function buildArchetypeBundle(kind: ParkedVehicleKind): VehicleGeoBundle {
  switch (kind) {
    case 'ModernSedan':
      return buildFourWheelVehicle({
        halfW: 0.90,
        bodyProfile: [
          [-2.14, 0.34], [-2.18, 0.62], [-2.08, 0.88], [-1.52, 0.93],
          [-1.08, 1.36], [0.46, 1.38], [1.08, 0.94], [2.04, 0.83],
          [2.18, 0.64], [2.15, 0.34],
        ],
        glassProfile: [
          [-1.42, 0.92], [-1.02, 1.31], [0.42, 1.33], [1.01, 0.92],
        ],
        glassWidthScale: 0.84,
        wheelRadius: 0.33,
        wheelWidth: 0.22,
        frontAxleZ: 1.35,
        rearAxleZ: -1.32,
        frontZ: 2.18,
        rearZ: -2.18,
        lightY: 0.68,
        tailY: 0.74,
        mirrorZ: 0.68,
        mirrorY: 0.98,
        hasRoofRails: false,
        hasSpoiler: false,
        hasCladding: false,
        hasDualExhaust: false,
        colliderRadius: 1.42,
      });

    case 'CompactSUV':
      return buildFourWheelVehicle({
        halfW: 0.95,
        bodyProfile: [
          [-2.12, 0.40], [-2.18, 0.74], [-2.04, 1.04], [-1.74, 1.58],
          [0.52, 1.62], [1.06, 1.12], [2.02, 1.02], [2.18, 0.76],
          [2.14, 0.40],
        ],
        glassProfile: [
          [-1.94, 1.06], [-1.68, 1.52], [0.48, 1.55], [0.99, 1.10],
        ],
        glassWidthScale: 0.85,
        wheelRadius: 0.38,
        wheelWidth: 0.25,
        frontAxleZ: 1.36,
        rearAxleZ: -1.32,
        frontZ: 2.18,
        rearZ: -2.18,
        lightY: 0.84,
        tailY: 0.92,
        mirrorZ: 0.64,
        mirrorY: 1.14,
        hasRoofRails: true,
        roofRailY: 1.66,
        roofRailZ0: -1.55,
        roofRailZ1: 0.38,
        hasSpoiler: true,
        spoilerY: 1.58,
        spoilerZ: -1.84,
        hasCladding: true,
        hasDualExhaust: true,
        colliderRadius: 1.48,
      });

    case 'DeliveryVan':
      return buildDeliveryVan();

    case 'CityHatchback':
      return buildFourWheelVehicle({
        halfW: 0.87,
        bodyProfile: [
          [-1.92, 0.32], [-1.96, 0.64], [-1.82, 0.92], [-1.58, 1.40],
          [0.36, 1.42], [0.96, 0.96], [1.82, 0.84], [1.96, 0.62],
          [1.92, 0.32],
        ],
        glassProfile: [
          [-1.74, 0.94], [-1.52, 1.35], [0.32, 1.37], [0.89, 0.94],
        ],
        glassWidthScale: 0.84,
        wheelRadius: 0.31,
        wheelWidth: 0.21,
        frontAxleZ: 1.22,
        rearAxleZ: -1.20,
        frontZ: 1.96,
        rearZ: -1.96,
        lightY: 0.66,
        tailY: 0.78,
        mirrorZ: 0.56,
        mirrorY: 0.98,
        hasRoofRails: false,
        hasSpoiler: true,
        spoilerY: 1.41,
        spoilerZ: -1.66,
        hasCladding: false,
        hasDualExhaust: false,
        colliderRadius: 1.32,
      });

    case 'EstateWagon':
      return buildFourWheelVehicle({
        halfW: 0.91,
        bodyProfile: [
          [-2.32, 0.34], [-2.36, 0.66], [-2.22, 0.94], [-1.92, 1.42],
          [0.48, 1.44], [1.10, 0.96], [2.14, 0.84], [2.28, 0.64],
          [2.24, 0.34],
        ],
        glassProfile: [
          [-2.14, 0.95], [-1.86, 1.36], [0.44, 1.38], [1.02, 0.94],
        ],
        glassWidthScale: 0.84,
        wheelRadius: 0.34,
        wheelWidth: 0.22,
        frontAxleZ: 1.42,
        rearAxleZ: -1.40,
        frontZ: 2.28,
        rearZ: -2.36,
        lightY: 0.68,
        tailY: 0.78,
        mirrorZ: 0.70,
        mirrorY: 1.0,
        hasRoofRails: true,
        roofRailY: 1.48,
        roofRailZ0: -1.82,
        roofRailZ1: 0.36,
        hasSpoiler: true,
        spoilerY: 1.42,
        spoilerZ: -2.0,
        hasCladding: false,
        hasDualExhaust: true,
        colliderRadius: 1.50,
      });

    case 'SportsCoupe':
      return buildFourWheelVehicle({
        halfW: 0.94,
        bodyProfile: [
          [-2.14, 0.26], [-2.18, 0.58], [-2.06, 0.84], [-1.42, 0.88],
          [-0.64, 1.24], [0.36, 1.25], [1.08, 0.84], [2.06, 0.72],
          [2.22, 0.52], [2.18, 0.26],
        ],
        glassProfile: [
          [-1.34, 0.86], [-0.62, 1.19], [0.32, 1.20], [1.00, 0.83],
        ],
        glassWidthScale: 0.80,
        wheelRadius: 0.34,
        wheelWidth: 0.26,
        frontAxleZ: 1.38,
        rearAxleZ: -1.32,
        frontZ: 2.22,
        rearZ: -2.18,
        lightY: 0.58,
        tailY: 0.68,
        mirrorZ: 0.62,
        mirrorY: 0.88,
        hasRoofRails: false,
        hasSpoiler: true,
        spoilerY: 0.92,
        spoilerZ: -2.02,
        hasCladding: false,
        hasDualExhaust: true,
        colliderRadius: 1.44,
      });

    case 'PickupTruck':
      return buildPickupTruck();

    case 'CityTaxi': {
      const sedan = buildFourWheelVehicle({
        halfW: 0.90,
        bodyProfile: [
          [-2.14, 0.34], [-2.18, 0.62], [-2.08, 0.88], [-1.52, 0.93],
          [-1.08, 1.36], [0.46, 1.38], [1.08, 0.94], [2.04, 0.83],
          [2.18, 0.64], [2.15, 0.34],
        ],
        glassProfile: [
          [-1.42, 0.92], [-1.02, 1.31], [0.42, 1.33], [1.01, 0.92],
        ],
        glassWidthScale: 0.84,
        wheelRadius: 0.33,
        wheelWidth: 0.22,
        frontAxleZ: 1.35,
        rearAxleZ: -1.32,
        frontZ: 2.18,
        rearZ: -2.18,
        lightY: 0.68,
        tailY: 0.74,
        mirrorZ: 0.68,
        mirrorY: 0.98,
        hasRoofRails: false,
        hasSpoiler: false,
        hasCladding: false,
        hasDualExhaust: false,
        colliderRadius: 1.42,
      });
      // Illuminated rooftop TAXI beacon + checkered side accent strip
      const beacon = new THREE.BoxGeometry(0.56, 0.17, 0.24);
      beacon.translate(0, 1.49, -0.18);
      const beaconBase = new THREE.BoxGeometry(0.62, 0.04, 0.28);
      beaconBase.translate(0, 1.40, -0.18);
      sedan.trim = mergeGeos([sedan.trim, beaconBase]);
      sedan.accent = beacon;
      sedan.accentKind = 'taxi_beacon';
      return sedan;
    }

    case 'BoxCargoTruck':
      return buildBoxCargoTruck();

    case 'MotorScooter':
      return buildMotorScooter();
  }
}

interface FourWheelSpec {
  halfW: number;
  bodyProfile: Array<[number, number]>;
  glassProfile: Array<[number, number]>;
  glassWidthScale: number;
  wheelRadius: number;
  wheelWidth: number;
  frontAxleZ: number;
  rearAxleZ: number;
  frontZ: number;
  rearZ: number;
  lightY: number;
  tailY: number;
  mirrorZ: number;
  mirrorY: number;
  hasRoofRails: boolean;
  roofRailY?: number;
  roofRailZ0?: number;
  roofRailZ1?: number;
  hasSpoiler: boolean;
  spoilerY?: number;
  spoilerZ?: number;
  hasCladding: boolean;
  hasDualExhaust: boolean;
  colliderRadius: number;
}

function buildFourWheelVehicle(s: FourWheelSpec): VehicleGeoBundle {
  const bodyParts: THREE.BufferGeometry[] = [];
  const glassParts: THREE.BufferGeometry[] = [];
  const trimParts: THREE.BufferGeometry[] = [];
  const chromeParts: THREE.BufferGeometry[] = [];
  const tireParts: THREE.BufferGeometry[] = [];
  const headParts: THREE.BufferGeometry[] = [];
  const tailParts: THREE.BufferGeometry[] = [];

  const fullW = s.halfW * 2;
  // 1. Sculpted beveled side-profile body shell
  bodyParts.push(extrudeProfileAlongX(s.bodyProfile, fullW - 0.14, 0.07, 0.05));

  // 2. Tapered greenhouse glass (slightly narrower than body for authentic tumblehome + sleek wraparound)
  const glassW = fullW * s.glassWidthScale;
  glassParts.push(extrudeProfileAlongX(s.glassProfile, glassW, 0.03, 0.02));
  // Subtle roof skin cap on top of glass so top reads as painted metal roof
  const roofCap = new THREE.BoxGeometry(glassW - 0.06, 0.05, Math.abs(s.glassProfile[2][0] - s.glassProfile[1][0]) * 0.92);
  roofCap.translate(0, Math.max(s.glassProfile[1][1], s.glassProfile[2][1]) + 0.025, (s.glassProfile[1][0] + s.glassProfile[2][0]) * 0.5);
  bodyParts.push(roofCap);

  // 3. Dark B-pillars on left & right sides
  const pillarY = (s.glassProfile[0][1] + s.glassProfile[1][1]) * 0.5;
  const pillarH = Math.abs(s.glassProfile[1][1] - s.glassProfile[0][1]) * 0.85;
  const pillarZ = (s.glassProfile[1][0] + s.glassProfile[2][0]) * 0.5;
  for (const side of [-1, 1]) {
    const bp = new THREE.BoxGeometry(0.05, pillarH, 0.12);
    bp.translate(side * (glassW * 0.5 + 0.015), pillarY, pillarZ);
    trimParts.push(bp);
  }

  // 4. Sculpted front radiator grille, lower air dam, front/rear bumpers & side rocker sills
  const grille = new THREE.BoxGeometry(fullW * 0.50, 0.22, 0.08);
  grille.translate(0, s.lightY - 0.04, s.frontZ - 0.02);
  trimParts.push(grille);
  const grilleChrome = new THREE.BoxGeometry(fullW * 0.53, 0.035, 0.09);
  grilleChrome.translate(0, s.lightY + 0.07, s.frontZ - 0.015);
  chromeParts.push(grilleChrome);

  const lowerIntake = new THREE.BoxGeometry(fullW * 0.68, 0.13, 0.09);
  lowerIntake.translate(0, s.bodyProfile[0][1] + 0.09, s.frontZ - 0.03);
  trimParts.push(lowerIntake);

  const rearDiffuser = new THREE.BoxGeometry(fullW * 0.76, 0.16, 0.10);
  rearDiffuser.translate(0, s.bodyProfile[0][1] + 0.08, s.rearZ + 0.03);
  trimParts.push(rearDiffuser);

  // Side rocker trim + optional SUV black fender cladding
  const sillLen = Math.abs(s.frontAxleZ - s.rearAxleZ) - s.wheelRadius * 2.05;
  if (sillLen > 0.4) {
    for (const side of [-1, 1]) {
      const sill = new THREE.BoxGeometry(0.08, s.hasCladding ? 0.18 : 0.10, sillLen);
      sill.translate(side * (s.halfW - 0.02), s.bodyProfile[0][1] + 0.06, (s.frontAxleZ + s.rearAxleZ) * 0.5);
      trimParts.push(sill);
    }
  }

  // 5. Left & right wing mirrors (painted cap + matte stalk)
  for (const side of [-1, 1]) {
    const stalk = new THREE.BoxGeometry(0.14, 0.05, 0.08);
    stalk.translate(side * (s.halfW + 0.03), s.mirrorY, s.mirrorZ);
    trimParts.push(stalk);
    const cap = new THREE.BoxGeometry(0.16, 0.10, 0.13);
    cap.translate(side * (s.halfW + 0.10), s.mirrorY + 0.02, s.mirrorZ - 0.01);
    bodyParts.push(cap);

    // Chrome door handles
    const handleF = new THREE.BoxGeometry(0.04, 0.035, 0.15);
    handleF.translate(side * (s.halfW - 0.01), s.lightY + 0.16, 0.18);
    chromeParts.push(handleF);
    const handleR = new THREE.BoxGeometry(0.04, 0.035, 0.15);
    handleR.translate(side * (s.halfW - 0.01), s.lightY + 0.16, -0.62);
    chromeParts.push(handleR);
  }

  // 6. Individual left & right LED headlights + ruby LED taillights + license plates + 3rd brake light
  for (const side of [-1, 1]) {
    const hl = new THREE.BoxGeometry(0.36, 0.14, 0.10);
    hl.translate(side * (s.halfW - 0.25), s.lightY, s.frontZ - 0.03);
    headParts.push(hl);

    const tl = new THREE.BoxGeometry(0.42, 0.14, 0.09);
    tl.translate(side * (s.halfW - 0.27), s.tailY, s.rearZ + 0.03);
    tailParts.push(tl);
  }
  const plateF = new THREE.BoxGeometry(0.46, 0.11, 0.04);
  plateF.translate(0, s.lightY - 0.20, s.frontZ + 0.01);
  headParts.push(plateF);
  const plateR = new THREE.BoxGeometry(0.46, 0.11, 0.04);
  plateR.translate(0, s.tailY - 0.18, s.rearZ - 0.01);
  headParts.push(plateR);

  // Exhaust tip(s)
  const exhOffsets = s.hasDualExhaust ? [-s.halfW * 0.56, s.halfW * 0.56] : [s.halfW * 0.52];
  for (const ex of exhOffsets) {
    const exh = new THREE.CylinderGeometry(0.045, 0.045, 0.16, 8);
    exh.rotateX(Math.PI * 0.5);
    exh.translate(ex, s.bodyProfile[0][1] + 0.02, s.rearZ + 0.01);
    chromeParts.push(exh);
  }

  // Optional roof rails (SUV / Estate Wagon)
  if (s.hasRoofRails && s.roofRailY !== undefined && s.roofRailZ0 !== undefined && s.roofRailZ1 !== undefined) {
    const railLen = Math.abs(s.roofRailZ1 - s.roofRailZ0);
    const railMid = (s.roofRailZ0 + s.roofRailZ1) * 0.5;
    for (const side of [-1, 1]) {
      const rail = new THREE.BoxGeometry(0.045, 0.045, railLen);
      rail.translate(side * (glassW * 0.44), s.roofRailY, railMid);
      chromeParts.push(rail);
    }
  }

  // Optional rear spoiler
  if (s.hasSpoiler && s.spoilerY !== undefined && s.spoilerZ !== undefined) {
    const sp = new THREE.BoxGeometry(fullW * 0.78, 0.06, 0.22);
    sp.translate(0, s.spoilerY, s.spoilerZ);
    bodyParts.push(sp);
  }

  // 7. 4 sculpted wheels (tire + wheel-well arch + metallic 5-spoke alloy rim + dark hub)
  addFourDetailedWheels(
    tireParts,
    chromeParts,
    trimParts,
    s.halfW - 0.04,
    s.frontAxleZ,
    s.rearAxleZ,
    s.wheelRadius,
    s.wheelWidth,
    s.hasCladding
  );

  return {
    body: mergeGeos(bodyParts),
    glass: mergeGeos(glassParts),
    trim: mergeGeos(trimParts),
    chrome: mergeGeos(chromeParts),
    tires: mergeGeos(tireParts),
    headlights: mergeGeos(headParts),
    taillights: mergeGeos(tailParts),
    colliderRadius: s.colliderRadius,
  };
}

function buildDeliveryVan(): VehicleGeoBundle {
  const bodyParts: THREE.BufferGeometry[] = [];
  const glassParts: THREE.BufferGeometry[] = [];
  const trimParts: THREE.BufferGeometry[] = [];
  const chromeParts: THREE.BufferGeometry[] = [];
  const tireParts: THREE.BufferGeometry[] = [];
  const headParts: THREE.BufferGeometry[] = [];
  const tailParts: THREE.BufferGeometry[] = [];

  const halfW = 0.98;
  const fullW = halfW * 2;
  // Authentic European high-roof commercial van (Sprinter / Transit silhouette)
  const vanProfile: Array<[number, number]> = [
    [-2.48, 0.38], [-2.52, 0.78], [-2.46, 2.18], [-2.28, 2.26],
    [1.12, 2.24], [1.66, 1.48], [2.26, 1.24], [2.44, 0.92],
    [2.44, 0.38],
  ];
  bodyParts.push(extrudeProfileAlongX(vanProfile, fullW - 0.14, 0.07, 0.05));

  // Panoramic front windshield + cab side windows ONLY (solid cargo panel sides in rear!)
  const cabGlass: Array<[number, number]> = [
    [0.52, 1.32], [0.58, 2.04], [1.14, 2.08], [1.68, 1.44], [1.58, 1.32],
  ];
  glassParts.push(extrudeProfileAlongX(cabGlass, fullW - 0.08, 0.02, 0.02));

  // Heavy black plastic front/rear bumpers, lower side rubbing strips & rear door seam
  const frontBumper = new THREE.BoxGeometry(fullW + 0.02, 0.34, 0.24);
  frontBumper.translate(0, 0.54, 2.38);
  trimParts.push(frontBumper);
  const rearBumper = new THREE.BoxGeometry(fullW + 0.02, 0.32, 0.22);
  rearBumper.translate(0, 0.54, -2.44);
  trimParts.push(rearBumper);
  const grille = new THREE.BoxGeometry(1.16, 0.30, 0.08);
  grille.translate(0, 0.92, 2.43);
  trimParts.push(grille);
  const rearSeam = new THREE.BoxGeometry(0.04, 1.46, 0.04);
  rearSeam.translate(0, 1.44, -2.51);
  trimParts.push(rearSeam);

  for (const side of [-1, 1]) {
    const rub = new THREE.BoxGeometry(0.06, 0.22, 3.0);
    rub.translate(side * (halfW - 0.01), 0.72, -0.55);
    trimParts.push(rub);
    // Tall commercial wing mirrors
    const mStalk = new THREE.BoxGeometry(0.18, 0.05, 0.06);
    mStalk.translate(side * (halfW + 0.05), 1.42, 1.24);
    trimParts.push(mStalk);
    const mHead = new THREE.BoxGeometry(0.14, 0.26, 0.11);
    mHead.translate(side * (halfW + 0.14), 1.46, 1.22);
    trimParts.push(mHead);

    // Headlights + tall vertical van taillights
    const hl = new THREE.BoxGeometry(0.36, 0.22, 0.08);
    hl.translate(side * 0.72, 0.94, 2.42);
    headParts.push(hl);
    const tl = new THREE.BoxGeometry(0.18, 0.62, 0.08);
    tl.translate(side * 0.84, 1.18, -2.50);
    tailParts.push(tl);
  }
  const plateF = new THREE.BoxGeometry(0.48, 0.12, 0.04);
  plateF.translate(0, 0.56, 2.51);
  headParts.push(plateF);
  const plateR = new THREE.BoxGeometry(0.48, 0.12, 0.04);
  plateR.translate(-0.34, 0.94, -2.53);
  headParts.push(plateR);

  addFourDetailedWheels(tireParts, chromeParts, trimParts, halfW - 0.05, 1.56, -1.48, 0.37, 0.24, true);

  return {
    body: mergeGeos(bodyParts),
    glass: mergeGeos(glassParts),
    trim: mergeGeos(trimParts),
    chrome: mergeGeos(chromeParts),
    tires: mergeGeos(tireParts),
    headlights: mergeGeos(headParts),
    taillights: mergeGeos(tailParts),
    colliderRadius: 1.62,
  };
}

function buildPickupTruck(): VehicleGeoBundle {
  const bodyParts: THREE.BufferGeometry[] = [];
  const glassParts: THREE.BufferGeometry[] = [];
  const trimParts: THREE.BufferGeometry[] = [];
  const chromeParts: THREE.BufferGeometry[] = [];
  const tireParts: THREE.BufferGeometry[] = [];
  const headParts: THREE.BufferGeometry[] = [];
  const tailParts: THREE.BufferGeometry[] = [];

  const halfW = 0.98;
  const fullW = halfW * 2;
  // Crew-cab pickup profile with recessed open rear cargo bed
  const cabAndLower: Array<[number, number]> = [
    [-2.48, 0.44], [-2.52, 1.12], [-0.52, 1.14], [-0.46, 1.72],
    [0.86, 1.74], [1.34, 1.18], [2.28, 1.12], [2.46, 0.84],
    [2.42, 0.44],
  ];
  bodyParts.push(extrudeProfileAlongX(cabAndLower, fullW - 0.14, 0.07, 0.05));

  // Dark recessed bedliner floor + side bed rails
  const bedliner = new THREE.BoxGeometry(fullW - 0.34, 0.08, 1.78);
  bedliner.translate(0, 1.15, -1.52);
  trimParts.push(bedliner);

  // Cab glass
  const cabGlass: Array<[number, number]> = [
    [-0.44, 1.18], [-0.40, 1.65], [0.80, 1.67], [1.26, 1.18],
  ];
  glassParts.push(extrudeProfileAlongX(cabGlass, fullW * 0.84, 0.03, 0.02));

  // Steel roll-bar rack behind cab
  const rollTop = new THREE.CylinderGeometry(0.045, 0.045, fullW - 0.36, 8);
  rollTop.rotateZ(Math.PI * 0.5);
  rollTop.translate(0, 1.72, -0.62);
  trimParts.push(rollTop);
  for (const side of [-1, 1]) {
    const leg = new THREE.CylinderGeometry(0.045, 0.045, 0.62, 8);
    leg.translate(side * (halfW - 0.20), 1.42, -0.62);
    trimParts.push(leg);
    const diag = new THREE.CylinderGeometry(0.04, 0.04, 0.78, 8);
    diag.rotateX(0.68);
    diag.translate(side * (halfW - 0.20), 1.42, -0.92);
    trimParts.push(diag);

    // Side step boards
    const step = new THREE.BoxGeometry(0.18, 0.06, 1.85);
    step.translate(side * (halfW + 0.04), 0.38, 0.15);
    chromeParts.push(step);

    // Wing mirrors
    const mirror = new THREE.BoxGeometry(0.16, 0.14, 0.12);
    mirror.translate(side * (halfW + 0.10), 1.24, 0.92);
    trimParts.push(mirror);

    // Headlights & vertical taillights
    const hl = new THREE.BoxGeometry(0.38, 0.18, 0.09);
    hl.translate(side * 0.70, 0.96, 2.43);
    headParts.push(hl);
    const tl = new THREE.BoxGeometry(0.18, 0.40, 0.08);
    tl.translate(side * 0.84, 0.92, -2.50);
    tailParts.push(tl);
  }

  // Bold chrome front grille + heavy steel front/rear bumpers
  const grille = new THREE.BoxGeometry(1.06, 0.34, 0.10);
  grille.translate(0, 0.94, 2.43);
  chromeParts.push(grille);
  const fBump = new THREE.BoxGeometry(fullW + 0.04, 0.22, 0.20);
  fBump.translate(0, 0.56, 2.44);
  trimParts.push(fBump);
  const rBump = new THREE.BoxGeometry(fullW + 0.04, 0.22, 0.20);
  rBump.translate(0, 0.56, -2.48);
  chromeParts.push(rBump);

  addFourDetailedWheels(tireParts, chromeParts, trimParts, halfW - 0.04, 1.56, -1.48, 0.42, 0.28, true);

  return {
    body: mergeGeos(bodyParts),
    glass: mergeGeos(glassParts),
    trim: mergeGeos(trimParts),
    chrome: mergeGeos(chromeParts),
    tires: mergeGeos(tireParts),
    headlights: mergeGeos(headParts),
    taillights: mergeGeos(tailParts),
    colliderRadius: 1.64,
  };
}

function buildBoxCargoTruck(): VehicleGeoBundle {
  const bodyParts: THREE.BufferGeometry[] = [];
  const glassParts: THREE.BufferGeometry[] = [];
  const trimParts: THREE.BufferGeometry[] = [];
  const chromeParts: THREE.BufferGeometry[] = [];
  const tireParts: THREE.BufferGeometry[] = [];
  const headParts: THREE.BufferGeometry[] = [];
  const tailParts: THREE.BufferGeometry[] = [];
  const cargoParts: THREE.BufferGeometry[] = [];

  const cabHalfW = 0.98;
  // Forward-control flat-front urban delivery cab (Isuzu/Iveco style)
  const cabProfile: Array<[number, number]> = [
    [0.86, 0.50], [0.86, 2.28], [2.24, 2.28], [2.46, 1.48],
    [2.52, 0.88], [2.48, 0.50],
  ];
  bodyParts.push(extrudeProfileAlongX(cabProfile, cabHalfW * 2 - 0.12, 0.06, 0.04));

  const cabGlass: Array<[number, number]> = [
    [1.18, 1.42], [1.18, 2.10], [2.22, 2.12], [2.42, 1.42],
  ];
  glassParts.push(extrudeProfileAlongX(cabGlass, cabHalfW * 2 - 0.04, 0.02, 0.02));

  // Insulated white box cargo body behind cab
  const cargoBox = new THREE.BoxGeometry(2.14, 2.10, 3.56);
  cargoBox.translate(0, 1.98, -0.96);
  cargoParts.push(cargoBox);
  // Subtle roof wind deflector fairing on cab
  const fairing = new THREE.BoxGeometry(1.72, 0.36, 0.92);
  fairing.rotateX(0.32);
  fairing.translate(0, 2.42, 1.48);
  cargoParts.push(fairing);

  // Steel chassis rails, side underrun guards, bumpers, grille & commercial mirrors
  const chassis = new THREE.BoxGeometry(1.64, 0.24, 4.9);
  chassis.translate(0, 0.72, -0.15);
  trimParts.push(chassis);
  const fBump = new THREE.BoxGeometry(2.04, 0.28, 0.22);
  fBump.translate(0, 0.60, 2.48);
  trimParts.push(fBump);
  const rGuard = new THREE.BoxGeometry(2.04, 0.18, 0.14);
  rGuard.translate(0, 0.62, -2.72);
  trimParts.push(rGuard);
  const grille = new THREE.BoxGeometry(1.28, 0.34, 0.08);
  grille.translate(0, 1.06, 2.50);
  trimParts.push(grille);

  for (const side of [-1, 1]) {
    const underrun = new THREE.BoxGeometry(0.06, 0.22, 1.85);
    underrun.translate(side * 0.96, 0.56, -0.45);
    chromeParts.push(underrun);
    const mirror = new THREE.BoxGeometry(0.14, 0.32, 0.12);
    mirror.translate(side * (cabHalfW + 0.18), 1.62, 2.28);
    trimParts.push(mirror);
    const hl = new THREE.BoxGeometry(0.34, 0.20, 0.08);
    hl.translate(side * 0.76, 0.88, 2.51);
    headParts.push(hl);
    const tl = new THREE.BoxGeometry(0.34, 0.16, 0.08);
    tl.translate(side * 0.78, 0.82, -2.74);
    tailParts.push(tl);
  }

  addFourDetailedWheels(tireParts, chromeParts, trimParts, 0.95, 1.72, -1.48, 0.42, 0.28, false);

  return {
    body: mergeGeos(bodyParts),
    glass: mergeGeos(glassParts),
    trim: mergeGeos(trimParts),
    chrome: mergeGeos(chromeParts),
    tires: mergeGeos(tireParts),
    headlights: mergeGeos(headParts),
    taillights: mergeGeos(tailParts),
    accent: mergeGeos(cargoParts),
    accentKind: 'white_cargo',
    colliderRadius: 1.75,
  };
}

function buildMotorScooter(): VehicleGeoBundle {
  const bodyParts: THREE.BufferGeometry[] = [];
  const glassParts: THREE.BufferGeometry[] = [];
  const trimParts: THREE.BufferGeometry[] = [];
  const chromeParts: THREE.BufferGeometry[] = [];
  const tireParts: THREE.BufferGeometry[] = [];
  const headParts: THREE.BufferGeometry[] = [];
  const tailParts: THREE.BufferGeometry[] = [];

  // Front fairing leg shield + rear curved scooter body cowl
  const frontShield = new THREE.BoxGeometry(0.46, 0.68, 0.24);
  frontShield.rotateX(-0.26);
  frontShield.translate(0, 0.66, 0.52);
  bodyParts.push(frontShield);

  const rearBody = new THREE.BoxGeometry(0.44, 0.40, 0.86);
  rearBody.translate(0, 0.56, -0.34);
  bodyParts.push(rearBody);

  const frontFender = new THREE.BoxGeometry(0.18, 0.12, 0.36);
  frontFender.translate(0, 0.42, 0.68);
  bodyParts.push(frontFender);

  // Tiny smoked windscreen above handlebars
  const screen = new THREE.BoxGeometry(0.34, 0.26, 0.04);
  screen.rotateX(-0.32);
  screen.translate(0, 1.18, 0.44);
  glassParts.push(screen);

  // Floorboard, dark contoured seat, handlebars, rear top-case delivery box & exhaust muffler
  const floor = new THREE.BoxGeometry(0.42, 0.08, 0.58);
  floor.translate(0, 0.30, 0.10);
  trimParts.push(floor);
  const seat = new THREE.BoxGeometry(0.36, 0.16, 0.72);
  seat.translate(0, 0.80, -0.26);
  trimParts.push(seat);
  const topBox = new THREE.BoxGeometry(0.38, 0.30, 0.36);
  topBox.translate(0, 0.96, -0.78);
  trimParts.push(topBox);
  const handlebar = new THREE.CylinderGeometry(0.022, 0.022, 0.68, 8);
  handlebar.rotateZ(Math.PI * 0.5);
  handlebar.translate(0, 1.04, 0.42);
  chromeParts.push(handlebar);
  const fork = new THREE.CylinderGeometry(0.032, 0.028, 0.78, 8);
  fork.rotateX(-0.28);
  fork.translate(0, 0.64, 0.58);
  chromeParts.push(fork);
  const muffler = new THREE.CylinderGeometry(0.055, 0.055, 0.56, 8);
  muffler.rotateX(Math.PI * 0.5 - 0.14);
  muffler.translate(0.22, 0.34, -0.46);
  chromeParts.push(muffler);

  // Round scooter headlight + rear ruby taillight
  const hl = new THREE.CylinderGeometry(0.085, 0.085, 0.08, 12);
  hl.rotateX(Math.PI * 0.5);
  hl.translate(0, 0.96, 0.58);
  headParts.push(hl);
  const tl = new THREE.BoxGeometry(0.18, 0.10, 0.06);
  tl.translate(0, 0.68, -0.78);
  tailParts.push(tl);

  // Twin scooter wheels (front + rear) with metallic alloy hubs
  for (const wz of [0.68, -0.58]) {
    const tire = new THREE.CylinderGeometry(0.24, 0.24, 0.13, 14);
    tire.rotateZ(Math.PI * 0.5);
    tire.translate(0, 0.24, wz);
    tireParts.push(tire);
    const rim = new THREE.CylinderGeometry(0.14, 0.14, 0.14, 10);
    rim.rotateZ(Math.PI * 0.5);
    rim.translate(0, 0.24, wz);
    chromeParts.push(rim);
  }

  return {
    body: mergeGeos(bodyParts),
    glass: mergeGeos(glassParts),
    trim: mergeGeos(trimParts),
    chrome: mergeGeos(chromeParts),
    tires: mergeGeos(tireParts),
    headlights: mergeGeos(headParts),
    taillights: mergeGeos(tailParts),
    colliderRadius: 0.72,
  };
}

// =============================================================================
// GEOMETRY HELPERS
// =============================================================================

/**
 * Extrudes a 2D automotive side-profile [(z, y), ...] symmetrically across the vehicle's X width
 * with smooth chamfered bevels so vehicle bodies look genuinely sculpted rather than boxy.
 */
function extrudeProfileAlongX(
  pts: Array<[number, number]>,
  width: number,
  bevelThickness: number,
  bevelSize: number
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    shape.lineTo(pts[i][0], pts[i][1]);
  }
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: width,
    bevelEnabled: true,
    bevelThickness,
    bevelSize,
    bevelSegments: 2,
    curveSegments: 4,
  });
  geo.translate(0, 0, -width * 0.5);
  // Rotate -90 deg around Y: original +X (profile z) -> +Z (forward), original Z (width) -> X!
  geo.rotateY(-Math.PI * 0.5);
  return geo;
}

/** Appends 4 detailed rubber tires + metallic 5-spoke alloy rims + recessed dark wheel wells. */
function addFourDetailedWheels(
  tireParts: THREE.BufferGeometry[],
  chromeParts: THREE.BufferGeometry[],
  trimParts: THREE.BufferGeometry[],
  wheelX: number,
  frontZ: number,
  rearZ: number,
  radius: number,
  width: number,
  withArchCladding: boolean
): void {
  const positions: Array<[number, number]> = [
    [-wheelX, frontZ],
    [wheelX, frontZ],
    [-wheelX, rearZ],
    [wheelX, rearZ],
  ];

  for (const [wx, wz] of positions) {
    const side = wx < 0 ? -1 : 1;
    // Rubber tire
    const tire = new THREE.CylinderGeometry(radius, radius, width, 16);
    tire.rotateZ(Math.PI * 0.5);
    tire.translate(wx, radius, wz);
    tireParts.push(tire);

    // Metallic alloy outer rim barrel
    const rim = new THREE.CylinderGeometry(radius * 0.64, radius * 0.64, width + 0.015, 12);
    rim.rotateZ(Math.PI * 0.5);
    rim.translate(wx, radius, wz);
    chromeParts.push(rim);

    // Dark recessed center brake hub
    const hub = new THREE.CylinderGeometry(radius * 0.24, radius * 0.24, width + 0.028, 10);
    hub.rotateZ(Math.PI * 0.5);
    hub.translate(wx, radius, wz);
    trimParts.push(hub);

    // Dark inner wheel well liner backing over the top half of the wheel
    const well = new THREE.CylinderGeometry(radius * 1.12, radius * 1.12, width * 0.85, 12, 1, false, 0, Math.PI);
    well.rotateZ(Math.PI * 0.5);
    well.translate(wx - side * 0.06, radius + 0.04, wz);
    trimParts.push(well);

    // Optional SUV/van dark fender arch cladding eyebrow
    if (withArchCladding) {
      const arch = new THREE.TorusGeometry(radius * 1.08, 0.048, 6, 12, Math.PI);
      arch.rotateY(Math.PI * 0.5);
      arch.translate(wx + side * (width * 0.44), radius + 0.02, wz);
      trimParts.push(arch);
    }
  }
}

/** Merges multiple geometries into one single non-indexed BufferGeometry (zero external deps). */
function mergeGeos(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  if (geos.length === 0) return new THREE.BufferGeometry();
  const prepared: THREE.BufferGeometry[] = [];
  let totalVerts = 0;

  for (const raw of geos) {
    const g = raw.index ? raw.toNonIndexed() : raw.clone();
    if (!g.attributes.normal) g.computeVertexNormals();
    totalVerts += g.attributes.position.count;
    prepared.push(g);
    raw.dispose();
  }

  const pos = new Float32Array(totalVerts * 3);
  const norm = new Float32Array(totalVerts * 3);
  let offset = 0;

  for (const g of prepared) {
    const pAttr = g.attributes.position;
    const nAttr = g.attributes.normal;
    pos.set(pAttr.array as Float32Array, offset);
    norm.set(nAttr.array as Float32Array, offset);
    offset += pAttr.count * 3;
    g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  return merged;
}
