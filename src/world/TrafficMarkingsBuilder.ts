import * as THREE from 'three';
import earcut from 'earcut';
import {
  ChunkBounds,
  MapWorldData,
  RoadSegmentData,
  Vec2,
} from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { ProceduralTextures } from './ProceduralTextures';
import {
  buildHighDetailParkedVehicles,
  curbParkingSides,
  ParkedVehicleInstance,
  pickParkedVehicleTypeAndColor,
} from './ParkedVehicleFleet';
import { isLeftHandTraffic } from './DrivingSide';
import { WorldSurfaceMap } from './RoadMask';
import { detectAllRoundabouts } from './RoundaboutDetector';
import { patchMaterialWithWorldSatellite, SatelliteProjectionUniforms } from './SatelliteProjection';
import { createRng, distToSegmentSq, ensureCCW, hashString, pointInPolygon, polygonAreaSigned, polygonCentroid } from '../utils/math';

export interface TrafficDetailsHandle {
  group: THREE.Group;
  detailCount: number;
  update: (elapsed: number, nightFactor: number) => void;
  dispose: () => void;
}

interface RoadMatch {
  road: RoadSegmentData;
  cx: number;
  cz: number;
  ux: number;
  uz: number;
  nx: number;
  nz: number;
  distSq: number;
}

interface FlatGeoBatch {
  pos: number[];
  norm: number[];
  uv: number[];
  idx: number[];
}

function newFlatBatch(): FlatGeoBatch {
  return { pos: [], norm: [], uv: [], idx: [] };
}

/**
 * Builds all real-world OpenStreetMap "Roads, Traffic & Markings" 3D features:
 * - Signalized pedestrian crossing poles (from `highway=crossing` + `crossing=traffic_signals`)
 * - Speed bumps, humps, tables & refuge islands (from `traffic_calming=*`)
 * - Traffic signs: STOP, Give Way/Yield, and real OSM `maxspeed` limit signs
 * - Roundabout central curbed planter islands with directional chevron signs
 * - Surface parking lots with painted stall grids & parked cars (`amenity=parking`)
 * - Gas stations with branded canopies/pumps & EV charging stations (`amenity=fuel|charging_station`)
 * - Toll booths, striped lift gates & railroad level crossings (`barrier=toll_booth|lift_gate`, `railway=level_crossing`)
 */
export function buildTrafficDetails(
  worldData: MapWorldData,
  heightfield: Heightfield,
  surfaceMap: WorldSurfaceMap,
  collisionWorld: CollisionWorld,
  textures: ProceduralTextures,
  sizeMeters: number,
  satUniforms?: SatelliteProjectionUniforms,
  roadSatUniforms?: SatelliteProjectionUniforms,
  bounds?: ChunkBounds
): TrafficDetailsHandle {
  const group = new THREE.Group();
  group.name = 'TrafficAndRoadDetails';

  const inChunk = (x: number, z: number): boolean =>
    !bounds || (x >= bounds.minX && x < bounds.maxX && z >= bounds.minZ && z < bounds.maxZ);

  const rng = createRng(hashString(worldData.placeName) + 7717);
  const lhtWorld = isLeftHandTraffic(worldData.centerLat, worldData.centerLon);
  const halfBound = sizeMeters * 0.5 - 8;
  const drivableRoads = worldData.roads.filter(
    (r) => r.type !== 'footway' && r.type !== 'track' && r.points.length >= 2
  );

  const disposableGeos: THREE.BufferGeometry[] = [];
  const disposableMats: THREE.Material[] = [];
  const disposableTex: THREE.Texture[] = [];

  const trackGeo = <T extends THREE.BufferGeometry>(g: T): T => {
    disposableGeos.push(g);
    return g;
  };
  const trackMat = <T extends THREE.Material>(m: T): T => {
    disposableMats.push(m);
    return m;
  };
  const trackTex = <T extends THREE.Texture>(t: T): T => {
    disposableTex.push(t);
    return t;
  };

  let detailCount = 0;

  // Shared materials
  const steelMat = trackMat(new THREE.MeshStandardMaterial({ color: '#9ca3af', roughness: 0.36, metalness: 0.78 }));
  const darkMetalMat = trackMat(new THREE.MeshStandardMaterial({ color: '#1f2937', roughness: 0.45, metalness: 0.72 }));
  const concreteMat = trackMat(new THREE.MeshStandardMaterial({ color: '#a8b0ba', roughness: 0.92, metalness: 0.04 }));
  const grassIslandMat = trackMat(new THREE.MeshStandardMaterial({ color: '#4d8242', roughness: 0.94, metalness: 0.0 }));
  const whiteMat = trackMat(new THREE.MeshStandardMaterial({ color: '#f1f5f9', roughness: 0.55, metalness: 0.08 }));
  const yellowSafetyMat = trackMat(new THREE.MeshStandardMaterial({ color: '#facc15', roughness: 0.45, metalness: 0.1 }));
  const glassBoothMat = trackMat(
    new THREE.MeshPhysicalMaterial({
      color: '#bae6fd',
      roughness: 0.12,
      metalness: 0.1,
      transparent: true,
      opacity: 0.48,
    })
  );
  const canopyLedMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: '#f8fafc',
      emissiveIntensity: 0.35,
      roughness: 0.2,
    })
  );
  const evLedMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#22c55e',
      emissive: '#22c55e',
      emissiveIntensity: 1.4,
      roughness: 0.25,
    })
  );
  const redFlashMatA = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#ef4444',
      emissive: '#ef4444',
      emissiveIntensity: 1.6,
      roughness: 0.2,
    })
  );
  const redFlashMatB = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#ef4444',
      emissive: '#ef4444',
      emissiveIntensity: 0.15,
      roughness: 0.2,
    })
  );
  const pedWalkMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#22c55e',
      emissive: '#22c55e',
      emissiveIntensity: 0.2,
      roughness: 0.2,
    })
  );
  const pedStopMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#ef4444',
      emissive: '#ef4444',
      emissiveIntensity: 1.4,
      roughness: 0.2,
    })
  );

  if (satUniforms) {
    patchMaterialWithWorldSatellite(grassIslandMat, satUniforms, 0.85);
    patchMaterialWithWorldSatellite(concreteMat, satUniforms, 0.72);
  }

  const speedBumpTex = trackTex(createSpeedBumpTexture());
  const speedBumpMat = trackMat(
    new THREE.MeshStandardMaterial({
      map: speedBumpTex,
      roughness: 0.78,
      metalness: 0.05,
    })
  );

  const stripeGateTex = trackTex(createRedWhiteStripeTexture());
  const stripeGateMat = trackMat(
    new THREE.MeshStandardMaterial({
      map: stripeGateTex,
      roughness: 0.45,
      metalness: 0.15,
    })
  );

  const stopTex = trackTex(createStopOctagonTexture());
  const stopMat = trackMat(new THREE.MeshStandardMaterial({ map: stopTex, roughness: 0.42 }));
  const giveWayTex = trackTex(createGiveWayTexture());
  const giveWayMat = trackMat(new THREE.MeshStandardMaterial({ map: giveWayTex, roughness: 0.42 }));
  const chevronTex = trackTex(createRoundaboutChevronTexture());
  const chevronMat = trackMat(new THREE.MeshStandardMaterial({ map: chevronTex, roughness: 0.4 }));
  const speedLimitMats = new Map<number, THREE.MeshStandardMaterial>();
  const getSpeedLimitMat = (speed: number): THREE.MeshStandardMaterial => {
    let m = speedLimitMats.get(speed);
    if (!m) {
      const tex = trackTex(createSpeedLimitTexture(speed));
      m = trackMat(new THREE.MeshStandardMaterial({ map: tex, roughness: 0.4 }));
      speedLimitMats.set(speed, m);
    }
    return m;
  };

  const getCurbElevation = (x: number, z: number, road: RoadSegmentData, side: number): number => {
    const base = heightfield.getHeight(x, z);
    const hasSw = side > 0 ? road.sidewalkLeft : road.sidewalkRight;
    return hasSw ? base + 0.46 : base + 0.16;
  };

  // =========================================================================
  // 1. SIGNALIZED PEDESTRIAN CROSSING POLES
  // =========================================================================
  const pedSignalPositions: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  for (const cr of worldData.crossings ?? []) {
    if (cr.kind !== 'traffic_signals') continue;
    const match = findNearestRoad(cr.x, cr.z, drivableRoads, 12);
    if (!match) continue;
    const curbOff = match.road.width * 0.5 + 0.75;
    for (const side of [-1, 1]) {
      const px = match.cx + match.nx * curbOff * side;
      const pz = match.cz + match.nz * curbOff * side;
      if (Math.abs(px) > halfBound || Math.abs(pz) > halfBound) continue;
      if (collisionWorld.isInsideAnyBuilding(px, pz, 0.5)) continue;
      if (pedSignalPositions.some((p) => (p.x - px) ** 2 + (p.z - pz) ** 2 < 16)) continue;
      const py = getCurbElevation(match.cx, match.cz, match.road, side);
      const faceYaw = Math.atan2(-match.nx * side, -match.nz * side);
      pedSignalPositions.push({ x: px, y: py, z: pz, yaw: faceYaw });
    }
  }

  if (pedSignalPositions.length > 0) {
    detailCount += pedSignalPositions.length;
    const poleG = trackGeo(new THREE.CylinderGeometry(0.055, 0.068, 3.1, 10));
    poleG.translate(0, 1.55, 0);
    const boxG = trackGeo(new THREE.BoxGeometry(0.26, 0.62, 0.2));
    boxG.translate(0, 2.72, 0.09);
    const topLampG = trackGeo(new THREE.SphereGeometry(0.065, 10, 8));
    topLampG.translate(0, 2.86, 0.19);
    const botLampG = trackGeo(new THREE.SphereGeometry(0.065, 10, 8));
    botLampG.translate(0, 2.58, 0.19);

    addInstancedParts(
      group,
      'PedestrianSignals',
      pedSignalPositions,
      [
        { geo: poleG, mat: darkMetalMat },
        { geo: boxG, mat: darkMetalMat },
        { geo: topLampG, mat: pedStopMat, castShadow: false },
        { geo: botLampG, mat: pedWalkMat, castShadow: false },
      ],
      collisionWorld,
      0.22
    );
  }

  // =========================================================================
  // 2. SPEED BUMPS, HUMPS, TABLES & TRAFFIC ISLANDS
  // =========================================================================
  const calmingUsed: Vec2[] = [];
  const islandPositions: Array<{ x: number; y: number; z: number; yaw: number }> = [];

  for (const tc of worldData.trafficCalming ?? []) {
    const match = findNearestRoad(tc.x, tc.z, drivableRoads, 12);
    if (!match) continue;
    if (calmingUsed.some((p) => (p.x - match.cx) ** 2 + (p.z - match.cz) ** 2 < 25)) continue;
    calmingUsed.push({ x: match.cx, z: match.cz });

    const y = heightfield.getHeight(match.cx, match.cz) + 0.16;
    const roadYaw = Math.atan2(match.ux, match.uz);

    if (tc.kind === 'island') {
      islandPositions.push({ x: match.cx, y, z: match.cz, yaw: roadYaw });
    } else {
      const spanW = Math.max(2.6, match.road.width - 0.55);
      const lenAlong = tc.kind === 'table' ? 2.8 : tc.kind === 'hump' ? 1.55 : 0.62;
      const bumpH = tc.kind === 'table' ? 0.13 : tc.kind === 'hump' ? 0.14 : 0.11;

      const bumpGeo = trackGeo(createArchedSpeedBumpGeo(spanW, lenAlong, bumpH));
      const mesh = new THREE.Mesh(bumpGeo, speedBumpMat);
      mesh.position.set(match.cx, y, match.cz);
      mesh.rotation.y = roadYaw;
      mesh.receiveShadow = true;
      mesh.castShadow = true;
      group.add(mesh);
      detailCount++;
    }
  }

  if (islandPositions.length > 0) {
    detailCount += islandPositions.length;
    const islandBase = trackGeo(new THREE.BoxGeometry(1.35, 0.24, 4.0));
    islandBase.translate(0, 0.12, 0);
    const bol1 = trackGeo(new THREE.CylinderGeometry(0.09, 0.1, 0.85, 10));
    bol1.translate(0, 0.65, 1.55);
    const bol2 = trackGeo(new THREE.CylinderGeometry(0.09, 0.1, 0.85, 10));
    bol2.translate(0, 0.65, -1.55);
    const ref1 = trackGeo(new THREE.CylinderGeometry(0.1, 0.1, 0.16, 10));
    ref1.translate(0, 0.88, 1.55);
    const ref2 = trackGeo(new THREE.CylinderGeometry(0.1, 0.1, 0.16, 10));
    ref2.translate(0, 0.88, -1.55);

    addInstancedParts(
      group,
      'TrafficIslands',
      islandPositions,
      [
        { geo: islandBase, mat: concreteMat },
        { geo: bol1, mat: darkMetalMat },
        { geo: bol2, mat: darkMetalMat },
        { geo: ref1, mat: yellowSafetyMat, castShadow: false },
        { geo: ref2, mat: yellowSafetyMat, castShadow: false },
      ],
      collisionWorld,
      0.85
    );
  }

  // =========================================================================
  // 3. ROUNDABOUT CENTRAL ISLANDS & DIRECTIONAL CHEVRONS (TERRAIN-CONFORMING!)
  // =========================================================================
  const detectedRoundabouts = detectAllRoundabouts(drivableRoads);
  if (detectedRoundabouts.length > 0) {
    const chevronSignGeo = trackGeo(new THREE.BoxGeometry(0.95, 0.42, 0.05));
    const chevronPoleGeo = trackGeo(new THREE.CylinderGeometry(0.04, 0.045, 1.55, 8));

    for (const rb of detectedRoundabouts) {
      const innerR = rb.innerRadius - 0.1;
      if (innerR < 1.4 || innerR > 48) continue;
      if (Math.abs(rb.cx) > halfBound || Math.abs(rb.cz) > halfBound) continue;
      if (!inChunk(rb.cx, rb.cz)) continue;

      // Terrain-conforming concrete curb ring (with deep skirt down to -0.85m so zero air gap on hills)
      // + terrain-conforming domed grass planter top
      const { curbGeo, grassGeo } = buildTerrainRoundaboutIsland(rb.cx, rb.cz, innerR, heightfield);
      trackGeo(curbGeo);
      trackGeo(grassGeo);

      const curbMesh = new THREE.Mesh(curbGeo, concreteMat);
      curbMesh.receiveShadow = true;
      curbMesh.castShadow = true;
      group.add(curbMesh);

      const grassMesh = new THREE.Mesh(grassGeo, grassIslandMat);
      grassMesh.receiveShadow = true;
      group.add(grassMesh);

      collisionWorld.addCircle({
        kind: 'prop',
        x: rb.cx,
        z: rb.cz,
        radius: Math.max(1.1, innerR - 0.05),
        label: 'roundabout_island',
      });

      // 4 directional chevron signs on perimeter facing approaching traffic, each grounded to local slope!
      if (innerR >= 2.2) {
        const signR = Math.max(0.8, innerR - 0.65);
        for (let k = 0; k < 4; k++) {
          const a = (k / 4) * Math.PI * 2;
          const sx = rb.cx + Math.cos(a) * signR;
          const sz = rb.cz + Math.sin(a) * signR;
          const sy = heightfield.getHeight(sx, sz) + 0.16;
          const pole = new THREE.Mesh(chevronPoleGeo, steelMat);
          pole.position.set(sx, sy + 0.85, sz);
          pole.castShadow = true;
          group.add(pole);

          const board = new THREE.Mesh(chevronSignGeo, chevronMat);
          board.position.set(sx, sy + 1.55, sz);
          board.rotation.y = Math.atan2(Math.cos(a), Math.sin(a));
          board.castShadow = true;
          group.add(board);
        }
      }
      detailCount++;
    }
  }

  // =========================================================================
  // 4. TRAFFIC SIGNS: STOP, GIVE WAY & REAL OSM MAXSPEED SIGNS
  // =========================================================================
  const signPositionsUsed: Vec2[] = [];
  const stopTransforms: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  const giveWayTransforms: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  const speedTransformsByVal = new Map<number, Array<{ x: number; y: number; z: number; yaw: number }>>();

  const reserveSignSpot = (x: number, z: number, minGap = 6): boolean => {
    if (Math.abs(x) > halfBound || Math.abs(z) > halfBound) return false;
    if (!inChunk(x, z)) return false;
    if (collisionWorld.isInsideAnyBuilding(x, z, 0.45)) return false;
    const flags = surfaceMap.getFlagsAt(x, z);
    if (flags & (WorldSurfaceMap.FLAG_WATER | WorldSurfaceMap.FLAG_SEA)) return false;
    if (signPositionsUsed.some((p) => (p.x - x) ** 2 + (p.z - z) ** 2 < minGap * minGap)) return false;
    signPositionsUsed.push({ x, z });
    return true;
  };

  for (const s of worldData.trafficSigns ?? []) {
    const match = findNearestRoad(s.x, s.z, drivableRoads, 14);
    if (!match) continue;
    // Right-hand side of the road (-N in our convention where N = (-uz, ux) is left)
    const side = -1;
    const off = match.road.width * 0.5 + 0.72;
    const sx = match.cx + match.nx * off * side;
    const sz = match.cz + match.nz * off * side;
    if (!reserveSignSpot(sx, sz, 5.5)) continue;
    const sy = getCurbElevation(match.cx, match.cz, match.road, side);
    // Face approaching traffic (-U)
    const faceYaw = Math.atan2(-match.ux, -match.uz);
    if (s.kind === 'stop') stopTransforms.push({ x: sx, y: sy, z: sz, yaw: faceYaw });
    else if (s.kind === 'give_way') giveWayTransforms.push({ x: sx, y: sy, z: sz, yaw: faceYaw });
  }

  // Real OSM road `maxspeed` signs placed along roads that have explicit maxspeed tags
  for (const r of drivableRoads) {
    if (!r.maxSpeed || r.isRoundabout) continue;
    let distSinceSign = 85; // allow a sign near start of road
    for (let i = 0; i < r.points.length - 1; i++) {
      const a = r.points[i];
      const b = r.points[i + 1];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const len = Math.hypot(dx, dz);
      if (len < 6) {
        distSinceSign += len;
        continue;
      }
      distSinceSign += len;
      if (distSinceSign < 120) continue;

      const ux = dx / len;
      const uz = dz / len;
      const nx = -uz;
      const nz = ux;
      const cx = a.x + dx * 0.35;
      const cz = a.z + dz * 0.35;
      const side = -1;
      const off = r.width * 0.5 + 0.78;
      const sx = cx + nx * off * side;
      const sz = cz + nz * off * side;

      if (reserveSignSpot(sx, sz, 65)) {
        distSinceSign = 0;
        const sy = getCurbElevation(cx, cz, r, side);
        const faceYaw = Math.atan2(-ux, -uz);
        let list = speedTransformsByVal.get(r.maxSpeed);
        if (!list) {
          list = [];
          speedTransformsByVal.set(r.maxSpeed, list);
        }
        list.push({ x: sx, y: sy, z: sz, yaw: faceYaw });
      }
    }
  }

  const signPoleGeo = trackGeo(new THREE.CylinderGeometry(0.04, 0.046, 2.6, 10));
  signPoleGeo.translate(0, 1.3, 0);

  if (stopTransforms.length > 0) {
    detailCount += stopTransforms.length;
    const stopBoard = trackGeo(new THREE.BoxGeometry(0.76, 0.76, 0.04));
    stopBoard.translate(0, 2.38, 0.05);
    addInstancedParts(
      group,
      'OsmStopSigns',
      stopTransforms,
      [
        { geo: signPoleGeo, mat: steelMat },
        { geo: stopBoard, mat: stopMat },
      ],
      collisionWorld,
      0.18
    );
  }

  if (giveWayTransforms.length > 0) {
    detailCount += giveWayTransforms.length;
    const yieldBoard = trackGeo(new THREE.BoxGeometry(0.78, 0.72, 0.04));
    yieldBoard.translate(0, 2.38, 0.05);
    addInstancedParts(
      group,
      'OsmGiveWaySigns',
      giveWayTransforms,
      [
        { geo: signPoleGeo, mat: steelMat },
        { geo: yieldBoard, mat: giveWayMat },
      ],
      collisionWorld,
      0.18
    );
  }

  const speedBoardGeo = trackGeo(new THREE.BoxGeometry(0.68, 0.68, 0.04));
  speedBoardGeo.translate(0, 2.4, 0.05);
  for (const [speedVal, list] of speedTransformsByVal.entries()) {
    if (list.length === 0) continue;
    detailCount += list.length;
    addInstancedParts(
      group,
      `OsmSpeedSign_${speedVal}`,
      list,
      [
        { geo: signPoleGeo, mat: steelMat },
        { geo: speedBoardGeo, mat: getSpeedLimitMat(speedVal) },
      ],
      collisionWorld,
      0.18
    );
  }

  // =========================================================================
  // 5. SURFACE PARKING LOTS, PAINTED STALLS & CURBSIDE STREET PARKED VEHICLES
  // =========================================================================
  const parkingAsphaltBatch = newFlatBatch();
  const parkingLineBatch = newFlatBatch();
  const parkedCarTransforms: ParkedVehicleInstance[] = [];
  const streetDelineatorTransforms: Array<{ x: number; y: number; z: number; yaw: number }> = [];

  const MAX_PARKED_CARS = 360;

  for (const lot of worldData.parkingAreas ?? []) {
    if (lot.isGarage || lot.outer.length < 3) continue;
    const outer = ensureCCW(lot.outer);
    const area = Math.abs(polygonAreaSigned(outer));
    if (area < 18 || area > 90000) continue;

    // 5a. Paved asphalt surface via earcut
    const flat: number[] = [];
    for (const p of outer) flat.push(p.x, p.z);
    const tris = earcut(flat, [], 2);
    if (tris.length > 0) {
      const vBase = parkingAsphaltBatch.pos.length / 3;
      for (const p of outer) {
        const y = heightfield.getHeight(p.x, p.z) + 0.135;
        parkingAsphaltBatch.pos.push(p.x, y, p.z);
        parkingAsphaltBatch.norm.push(0, 1, 0);
        parkingAsphaltBatch.uv.push(p.x * 0.12, p.z * 0.12);
      }
      for (let t = 0; t < tris.length; t += 3) {
        parkingAsphaltBatch.idx.push(vBase + tris[t], vBase + tris[t + 2], vBase + tris[t + 1]);
      }
      detailCount++;
    }

    // 5b. Align stall grid to the longest edge of the parking polygon
    let bestLen = 0;
    let ux = 1;
    let uz = 0;
    for (let i = 0; i < outer.length; i++) {
      const a = outer[i];
      const b = outer[(i + 1) % outer.length];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const len = Math.hypot(dx, dz);
      if (len > bestLen) {
        bestLen = len;
        ux = dx / len;
        uz = dz / len;
      }
    }
    const vx = -uz;
    const vz = ux;
    const origin = polygonCentroid(outer);

    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const p of outer) {
      const du = (p.x - origin.x) * ux + (p.z - origin.z) * uz;
      const dv = (p.x - origin.x) * vx + (p.z - origin.z) * vz;
      if (du < minU) minU = du;
      if (du > maxU) maxU = du;
      if (dv < minV) minV = dv;
      if (dv > maxV) maxV = dv;
    }

    const stallW = 2.65;
    const stallD = 4.9;
    const bayStepV = 10.6; // stall (4.9m) + driving aisle (5.7m)
    const lotRng = createRng(hashString(lot.id));

    const toWorld = (u: number, v: number): Vec2 => ({
      x: origin.x + ux * u + vx * v,
      z: origin.z + uz * u + vz * v,
    });

    const isSafeParkingSpot = (wx: number, wz: number): boolean => {
      if (Math.abs(wx) > halfBound || Math.abs(wz) > halfBound) return false;
      if (!pointInPolygon(wx, wz, outer)) return false;
      const flags = surfaceMap.getFlagsAt(wx, wz);
      if (flags & (WorldSurfaceMap.FLAG_ROAD | WorldSurfaceMap.FLAG_WATER | WorldSurfaceMap.FLAG_SEA)) return false;
      if (collisionWorld.isInsideAnyBuilding(wx, wz, 1.2)) return false;
      return true;
    };

    for (let v = minV + 1.2; v + stallD <= maxV - 1.0; v += bayStepV) {
      for (let u = minU + 1.2; u + stallW <= maxU - 1.0; u += stallW) {
        const c = toWorld(u + stallW * 0.5, v + stallD * 0.5);
        const p0 = toWorld(u, v);
        const p1 = toWorld(u, v + stallD);
        const p2 = toWorld(u + stallW, v);
        const p3 = toWorld(u + stallW, v + stallD);

        if (!isSafeParkingSpot(c.x, c.z)) continue;
        if (!pointInPolygon(p0.x, p0.z, outer) || !pointInPolygon(p3.x, p3.z, outer)) continue;

        // Paint crisp stall divider lines (left edge + back line)
        appendGroundLineQuad(parkingLineBatch, p0, p1, 0.11, 0.16, heightfield);
        appendGroundLineQuad(parkingLineBatch, p0, p2, 0.11, 0.16, heightfield);

        // Place realistic parked car in ~42% of stalls
        if (parkedCarTransforms.length < MAX_PARKED_CARS && lotRng() < 0.42) {
          const tooClose = parkedCarTransforms.some((pc) => (pc.x - c.x) ** 2 + (pc.z - c.z) ** 2 < 2.2 * 2.2);
          if (!tooClose) {
            const cy = heightfield.getHeight(c.x, c.z) + 0.14;
            const noseDir = lotRng() < 0.65 ? 1 : -1;
            const yaw = Math.atan2(vx * noseDir, vz * noseDir) + (lotRng() - 0.5) * 0.08;
            const picked = pickParkedVehicleTypeAndColor(lotRng, true);
            parkedCarTransforms.push({ x: c.x, y: cy, z: c.z, yaw, color: picked.color, kind: picked.kind });
          }
        }
      }
    }
  }

  // 5c. Curbside Parked Vehicles Along Urban Streets + Orange/White Flexible Street Delineators
  const bCentroids = worldData.buildings.map((b) => polygonCentroid(b.outer));
  const isNearUrbanBuildings = (x: number, z: number): boolean => {
    if (bCentroids.length === 0) return false;
    const rSq = 65 * 65;
    for (let i = 0; i < bCentroids.length; i++) {
      const dx = bCentroids[i].x - x;
      const dz = bCentroids[i].z - z;
      if (dx * dx + dz * dz <= rSq) return true;
    }
    return false;
  };

  const roundaboutRoadIds = new Set<string>();
  for (const rb of detectedRoundabouts) {
    for (const id of rb.roadIds) roundaboutRoadIds.add(id);
  }

  const isNearCrossRoad = (x: number, z: number, ownRoadId: string, minDist: number): boolean => {
    const mSq = minDist * minDist;
    for (const other of drivableRoads) {
      if (other.id === ownRoadId) continue;
      for (let i = 0; i < other.points.length - 1; i++) {
        if (distToSegmentSq(x, z, other.points[i].x, other.points[i].z, other.points[i + 1].x, other.points[i + 1].z).distSq < mSq) {
          return true;
        }
      }
    }
    return false;
  };

  const crossingsList = worldData.crossings ?? [];
  const busStopsList = worldData.busStops ?? [];

  for (const road of drivableRoads) {
    if (parkedCarTransforms.length >= MAX_PARKED_CARS) break;
    if (
      road.type === 'motorway' ||
      road.type === 'trunk' ||
      road.isBridge ||
      road.isRoundabout ||
      roundaboutRoadIds.has(road.id) ||
      road.width < 6.4
    ) {
      continue;
    }

    const rRng = createRng(hashString(road.id) + 4129);
    // Wide urban roads (>= 8.4m) can park on both curbs; narrower streets (6.4..8.4m) park on one curb
    // so there is ALWAYS >= 4.6m of clear drivable center road for the player!
    const sides = curbParkingSides(road, rRng);
    const parkLatOffset = road.width * 0.5 - 1.12;

    for (let i = 0; i < road.points.length - 1; i++) {
      const a = road.points[i];
      const b = road.points[i + 1];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const len = Math.hypot(dx, dz);
      if (len < 12) continue;

      const ux = dx / len;
      const uz = dz / len;
      const nx = -uz;
      const nz = ux;
      const roadYaw = Math.atan2(ux, uz);

      for (const side of sides) {
        let sDist = 7.5 + rRng() * 3.5;
        let placedInCluster = 0;

        while (sDist <= len - 7.5 && parkedCarTransforms.length < MAX_PARKED_CARS) {
          const cx = a.x + ux * sDist;
          const cz = a.z + uz * sDist;
          const px = cx + nx * parkLatOffset * side;
          const pz = cz + nz * parkLatOffset * side;

          const stepGap = 6.2 + rRng() * 2.8;
          sDist += stepGap;

          if (!inChunk(px, pz) || Math.abs(px) > halfBound || Math.abs(pz) > halfBound) continue;
          if (!isNearUrbanBuildings(px, pz)) continue;
          if (rRng() > 0.62) {
            placedInCluster = 0;
            continue;
          }
          if (isNearCrossRoad(px, pz, road.id, road.width * 0.5 + 8.5)) continue;
          if (crossingsList.some((cr) => (cr.x - px) ** 2 + (cr.z - pz) ** 2 < 8.0 * 8.0)) continue;
          if (busStopsList.some((bs) => (bs.x - px) ** 2 + (bs.z - pz) ** 2 < 11.0 * 11.0)) continue;
          if (detectedRoundabouts.some((rb) => (rb.cx - px) ** 2 + (rb.cz - pz) ** 2 < (rb.outerRadius + 9) ** 2)) continue;
          if (collisionWorld.isInsideAnyBuilding(px, pz, 1.3)) continue;
          if (parkedCarTransforms.some((pc) => (pc.x - px) ** 2 + (pc.z - pz) ** 2 < 5.6 * 5.6)) continue;

          const py = heightfield.getHeight(px, pz) + 0.16;
          // (nx, nz) is the RIGHT-hand normal of the road direction, so side +1 is the right curb.
          // Right-hand traffic: right curb faces +U, left curb faces -U (unless one-way).
          // Left-hand-traffic countries mirror this.
          const leftCurb = side < 0;
          const facesAgainst = !road.oneway && (lhtWorld ? !leftCurb : leftCurb);
          const faceYaw = (facesAgainst ? roadYaw + Math.PI : roadYaw) + (rRng() - 0.5) * 0.05;
          const picked = pickParkedVehicleTypeAndColor(rRng, false);
          parkedCarTransforms.push({ x: px, y: py, z: pz, yaw: faceYaw, color: picked.color, kind: picked.kind });

          // Place orange/white reflective street delineator bollard at the start of curbside parking clusters
          if (placedInCluster === 0 && rRng() < 0.55) {
            const dxPost = cx - ux * 2.9 + nx * (parkLatOffset - 0.95) * side;
            const dzPost = cz - uz * 2.9 + nz * (parkLatOffset - 0.95) * side;
            if (inChunk(dxPost, dzPost)) {
              streetDelineatorTransforms.push({
                x: dxPost,
                y: heightfield.getHeight(dxPost, dzPost) + 0.16,
                z: dzPost,
                yaw: roadYaw,
              });
            }
          }
          placedInCluster++;
        }
      }
    }
  }

  if (streetDelineatorTransforms.length > 0) {
    detailCount += streetDelineatorTransforms.length;
    const orangeDelineatorTex = trackTex(createOrangeDelineatorTexture());
    const delinMat = trackMat(new THREE.MeshStandardMaterial({ map: orangeDelineatorTex, roughness: 0.42 }));
    const baseG = trackGeo(new THREE.CylinderGeometry(0.11, 0.13, 0.05, 10));
    baseG.translate(0, 0.025, 0);
    const postG = trackGeo(new THREE.CylinderGeometry(0.042, 0.046, 0.78, 10));
    postG.translate(0, 0.42, 0);
    addInstancedParts(
      group,
      'UrbanStreetDelineators',
      streetDelineatorTransforms,
      [
        { geo: baseG, mat: darkMetalMat },
        { geo: postG, mat: delinMat },
      ]
    );
  }

  if (parkingAsphaltBatch.idx.length > 0) {
    const pAsphaltMat = trackMat(
      new THREE.MeshStandardMaterial({
        map: textures.asphaltMap,
        roughnessMap: textures.asphaltRoughness,
        color: '#8c949e',
        roughness: 0.96,
        metalness: 0.0,
        envMapIntensity: 0.2,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      })
    );
    if (roadSatUniforms) {
      patchMaterialWithWorldSatellite(pAsphaltMat, roadSatUniforms, 0.94);
    }
    const g = trackGeo(flatBatchToGeo(parkingAsphaltBatch));
    const m = new THREE.Mesh(g, pAsphaltMat);
    m.receiveShadow = true;
    m.name = 'OsmParkingSurfaces';
    group.add(m);
  }

  if (parkingLineBatch.idx.length > 0) {
    const pLineMat = trackMat(
      new THREE.MeshStandardMaterial({
        color: '#e5ebf2',
        roughness: 0.88,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      })
    );
    if (roadSatUniforms) {
      patchMaterialWithWorldSatellite(pLineMat, roadSatUniforms, 0.6);
    }
    const g = trackGeo(flatBatchToGeo(parkingLineBatch));
    const m = new THREE.Mesh(g, pLineMat);
    m.receiveShadow = true;
    m.name = 'OsmParkingStallLines';
    group.add(m);
  }

  if (parkedCarTransforms.length > 0) {
    detailCount += parkedCarTransforms.length;
    buildHighDetailParkedVehicles(group, parkedCarTransforms, heightfield, collisionWorld, trackGeo, trackMat);
  }

  // =========================================================================
  // 6. GAS STATIONS (FUEL CANOPIES + PUMPS) & EV CHARGING STATIONS
  // =========================================================================
  const fuelPlaced: Vec2[] = [];
  // Prefer polygon fuel ways over duplicate node tags
  const sortedStations = [...(worldData.fuelStations ?? [])].sort(
    (a, b) => (b.outer ? 1 : 0) - (a.outer ? 1 : 0)
  );

  const evChargerTransforms: Array<{ x: number; y: number; z: number; yaw: number }> = [];

  for (const st of sortedStations) {
    if (Math.abs(st.x) > halfBound || Math.abs(st.z) > halfBound) continue;
    const minDist = st.kind === 'fuel' ? 24 : 8;
    if (fuelPlaced.some((p) => (p.x - st.x) ** 2 + (p.z - st.z) ** 2 < minDist * minDist)) continue;
    fuelPlaced.push({ x: st.x, z: st.z });

    const match = findNearestRoad(st.x, st.z, drivableRoads, 38);
    const yaw = match ? Math.atan2(match.ux, match.uz) : rng() * Math.PI;
    const baseY = heightfield.getHeight(st.x, st.z) + 0.14;

    if (st.kind === 'charging_station') {
      const ux = Math.sin(yaw);
      const uz = Math.cos(yaw);
      for (let k = -1; k <= 1; k++) {
        const cx = st.x + ux * k * 2.2;
        const cz = st.z + uz * k * 2.2;
        if (collisionWorld.isInsideAnyBuilding(cx, cz, 0.5)) continue;
        evChargerTransforms.push({ x: cx, y: heightfield.getHeight(cx, cz) + 0.14, z: cz, yaw });
      }
      continue;
    }

    // Build Fuel Station Canopy + Columns + Pump Islands
    let canopyW = 12.5;
    let canopyD = 7.4;
    if (st.outer && st.outer.length >= 3) {
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const p of st.outer) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }
      canopyW = THREE.MathUtils.clamp(Math.max(maxX - minX, maxZ - minZ), 9.0, 20.0);
      canopyD = THREE.MathUtils.clamp(Math.min(maxX - minX, maxZ - minZ), 6.2, 13.0);
    }

    const brandHex = pickFuelBrandColor(st.brand, rng);
    const brandMat = trackMat(new THREE.MeshStandardMaterial({ color: brandHex, roughness: 0.35, metalness: 0.15 }));

    const stGroup = new THREE.Group();
    stGroup.position.set(st.x, baseY, st.z);
    stGroup.rotation.y = yaw;

    // Canopy roof & brand fascia
    const roofMesh = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(canopyW, 0.58, canopyD)), whiteMat);
    roofMesh.position.y = 4.95;
    roofMesh.castShadow = true;
    roofMesh.receiveShadow = true;
    stGroup.add(roofMesh);

    const fasciaMesh = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(canopyW + 0.08, 0.36, canopyD + 0.08)), brandMat);
    fasciaMesh.position.y = 5.08;
    stGroup.add(fasciaMesh);

    // LED ceiling lights under canopy
    const ledStrip = new THREE.Mesh(
      trackGeo(new THREE.BoxGeometry(canopyW * 0.72, 0.06, canopyD * 0.55)),
      canopyLedMat
    );
    ledStrip.position.y = 4.64;
    stGroup.add(ledStrip);

    // 4 structural columns + 2 pump islands
    const colOffX = canopyW * 0.32;
    const colOffZ = canopyD * 0.28;
    const colGeo = trackGeo(new THREE.BoxGeometry(0.42, 4.7, 0.42));
    const islandGeo = trackGeo(new THREE.BoxGeometry(3.2, 0.2, 1.15));
    const pumpGeo = trackGeo(new THREE.BoxGeometry(0.85, 1.85, 0.58));

    const sinY = Math.sin(yaw);
    const cosY = Math.cos(yaw);

    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const col = new THREE.Mesh(colGeo, whiteMat);
        col.position.set(sx * colOffX, 2.35, sz * colOffZ);
        col.castShadow = true;
        stGroup.add(col);

        const wx = st.x + sx * colOffX * cosY + sz * colOffZ * sinY;
        const wz = st.z - sx * colOffX * sinY + sz * colOffZ * cosY;
        collisionWorld.addCircle({ kind: 'prop', x: wx, z: wz, radius: 0.45, label: 'fuel_pillar' });
      }
    }

    for (const sz of [-colOffZ, colOffZ]) {
      const isl = new THREE.Mesh(islandGeo, concreteMat);
      isl.position.set(0, 0.1, sz);
      isl.receiveShadow = true;
      stGroup.add(isl);

      for (const px of [-0.9, 0.9]) {
        const pump = new THREE.Mesh(pumpGeo, brandMat);
        pump.position.set(px, 1.12, sz);
        pump.castShadow = true;
        stGroup.add(pump);

        const screen = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.62, 0.45, 0.62)), darkMetalMat);
        screen.position.set(px, 1.48, sz);
        stGroup.add(screen);
      }

      const wx = st.x + sz * sinY;
      const wz = st.z + sz * cosY;
      collisionWorld.addCircle({ kind: 'prop', x: wx, z: wz, radius: 1.05, label: 'fuel_pump' });
    }

    group.add(stGroup);
    detailCount++;
  }

  if (evChargerTransforms.length > 0) {
    detailCount += evChargerTransforms.length;
    const bodyG = trackGeo(new THREE.BoxGeometry(0.62, 1.82, 0.42));
    bodyG.translate(0, 0.91, 0);
    const screenG = trackGeo(new THREE.BoxGeometry(0.46, 0.42, 0.45));
    screenG.translate(0, 1.32, 0);
    const ledG = trackGeo(new THREE.BoxGeometry(0.56, 0.1, 0.45));
    ledG.translate(0, 1.7, 0);
    addInstancedParts(
      group,
      'EvChargers',
      evChargerTransforms,
      [
        { geo: bodyG, mat: whiteMat },
        { geo: screenG, mat: darkMetalMat },
        { geo: ledG, mat: evLedMat, castShadow: false },
      ],
      collisionWorld,
      0.45
    );
  }

  // =========================================================================
  // 7. TOLL BOOTHS, LIFT GATES & RAILROAD LEVEL CROSSINGS
  // =========================================================================
  const liftGateTransforms: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  const levelCrossTransforms: Array<{ x: number; y: number; z: number; yaw: number }> = [];

  for (const rc of worldData.roadControls ?? []) {
    if (Math.abs(rc.x) > halfBound || Math.abs(rc.z) > halfBound) continue;
    const match = findNearestRoad(rc.x, rc.z, drivableRoads, 16);
    const cx = match ? match.cx : rc.x;
    const cz = match ? match.cz : rc.z;
    const ux = match ? match.ux : 0;
    const uz = match ? match.uz : 1;
    const nx = -uz;
    const nz = ux;
    const roadW = match ? match.road.width : 7.0;
    const roadYaw = Math.atan2(ux, uz);
    const y = heightfield.getHeight(cx, cz) + 0.16;

    if (rc.kind === 'lift_gate') {
      const gx = cx - nx * (roadW * 0.5 + 0.45);
      const gz = cz - nz * (roadW * 0.5 + 0.45);
      liftGateTransforms.push({ x: gx, y, z: gz, yaw: roadYaw });
    } else if (rc.kind === 'level_crossing') {
      const lx = cx - nx * (roadW * 0.5 + 0.9);
      const lz = cz - nz * (roadW * 0.5 + 0.9);
      levelCrossTransforms.push({ x: lx, y, z: lz, yaw: roadYaw });
    } else if (rc.kind === 'toll_booth') {
      const tollGroup = new THREE.Group();
      tollGroup.position.set(cx, y, cz);
      tollGroup.rotation.y = roadYaw;

      const spanW = Math.max(8.5, roadW + 3.2);
      const canopy = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(spanW, 0.55, 4.4)), whiteMat);
      canopy.position.y = 4.65;
      canopy.castShadow = true;
      tollGroup.add(canopy);

      const stripe = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(spanW + 0.08, 0.24, 4.48)), yellowSafetyMat);
      stripe.position.y = 4.82;
      tollGroup.add(stripe);

      // Side attendant booth + opposite support pillar
      const boothX = spanW * 0.5 - 1.05;
      const boothBase = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(1.5, 1.1, 2.5)), darkMetalMat);
      boothBase.position.set(boothX, 0.55, 0);
      boothBase.castShadow = true;
      tollGroup.add(boothBase);

      const boothGlass = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(1.42, 1.3, 2.4)), glassBoothMat);
      boothGlass.position.set(boothX, 1.75, 0);
      tollGroup.add(boothGlass);

      const boothTop = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(1.55, 2.0, 2.55)), whiteMat);
      boothTop.position.set(boothX, 3.4, 0);
      tollGroup.add(boothTop);

      const oppPillar = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.55, 4.5, 0.65)), whiteMat);
      oppPillar.position.set(-boothX, 2.25, 0);
      oppPillar.castShadow = true;
      tollGroup.add(oppPillar);

      group.add(tollGroup);
      detailCount++;
    }
  }

  if (liftGateTransforms.length > 0) {
    detailCount += liftGateTransforms.length;
    const motorBox = trackGeo(new THREE.BoxGeometry(0.45, 1.05, 0.45));
    motorBox.translate(0, 0.525, 0);
    // Boom arm raised cleanly at ~52 deg so player car can pass underneath while seeing the striped barrier
    const boomArm = trackGeo(new THREE.BoxGeometry(3.6, 0.1, 0.08));
    boomArm.translate(1.8, 0, 0);
    boomArm.rotateZ(0.92);
    boomArm.translate(0, 0.88, 0);

    addInstancedParts(
      group,
      'OsmLiftGates',
      liftGateTransforms,
      [
        { geo: motorBox, mat: yellowSafetyMat },
        { geo: boomArm, mat: stripeGateMat },
      ],
      collisionWorld,
      0.35
    );
  }

  if (levelCrossTransforms.length > 0) {
    detailCount += levelCrossTransforms.length;
    const postG = trackGeo(new THREE.CylinderGeometry(0.06, 0.075, 3.4, 10));
    postG.translate(0, 1.7, 0);
    // St. Andrew's Cross (X)
    const armA = trackGeo(new THREE.BoxGeometry(1.25, 0.16, 0.05));
    armA.rotateZ(Math.PI * 0.25);
    armA.translate(0, 2.85, 0.07);
    const armB = trackGeo(new THREE.BoxGeometry(1.25, 0.16, 0.05));
    armB.rotateZ(-Math.PI * 0.25);
    armB.translate(0, 2.85, 0.07);
    const barG = trackGeo(new THREE.BoxGeometry(0.92, 0.22, 0.12));
    barG.translate(0, 2.18, 0.08);
    const lampL = trackGeo(new THREE.SphereGeometry(0.09, 10, 8));
    lampL.translate(-0.28, 2.18, 0.15);
    const lampR = trackGeo(new THREE.SphereGeometry(0.09, 10, 8));
    lampR.translate(0.28, 2.18, 0.15);

    addInstancedParts(
      group,
      'OsmLevelCrossings',
      levelCrossTransforms,
      [
        { geo: postG, mat: stripeGateMat },
        { geo: armA, mat: stripeGateMat },
        { geo: armB, mat: stripeGateMat },
        { geo: barG, mat: darkMetalMat },
        { geo: lampL, mat: redFlashMatA, castShadow: false },
        { geo: lampR, mat: redFlashMatB, castShadow: false },
      ],
      collisionWorld,
      0.28
    );
  }

  return {
    group,
    detailCount,
    update(elapsed: number, nightFactor: number) {
      canopyLedMat.emissiveIntensity = 0.3 + nightFactor * 1.9;
      evLedMat.emissiveIntensity = 1.0 + nightFactor * 1.2;

      // Alternate railroad level-crossing twin red lamps
      const flashA = Math.sin(elapsed * 5.2) > 0;
      redFlashMatA.emissiveIntensity = flashA ? 2.2 : 0.12;
      redFlashMatB.emissiveIntensity = flashA ? 0.12 : 2.2;

      // Sync pedestrian crossing signal with 12s urban cycle
      const cycle = elapsed % 12;
      const walk = cycle >= 6.5;
      pedWalkMat.emissiveIntensity = walk ? 1.8 : 0.08;
      pedStopMat.emissiveIntensity = walk ? 0.08 : 1.8;
    },
    dispose() {
      disposableGeos.forEach((g) => g.dispose());
      disposableMats.forEach((m) => m.dispose());
      disposableTex.forEach((t) => t.dispose());
    },
  };
}

function findNearestRoad(
  x: number,
  z: number,
  roads: RoadSegmentData[],
  maxDist: number
): RoadMatch | null {
  let bestDistSq = maxDist * maxDist;
  let best: RoadMatch | null = null;

  for (const r of roads) {
    for (let i = 0; i < r.points.length - 1; i++) {
      const a = r.points[i];
      const b = r.points[i + 1];
      const hit = distToSegmentSq(x, z, a.x, a.z, b.x, b.z);
      if (hit.distSq < bestDistSq) {
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const len = Math.hypot(dx, dz);
        if (len < 0.2) continue;
        const ux = dx / len;
        const uz = dz / len;
        bestDistSq = hit.distSq;
        best = {
          road: r,
          cx: hit.cx,
          cz: hit.cz,
          ux,
          uz,
          nx: -uz,
          nz: ux,
          distSq: hit.distSq,
        };
      }
    }
  }
  return best;
}

function addInstancedParts(
  group: THREE.Group,
  name: string,
  items: Array<{ x: number; y: number; z: number; yaw: number }>,
  parts: Array<{ geo: THREE.BufferGeometry; mat: THREE.Material; castShadow?: boolean }>,
  collisionWorld?: CollisionWorld,
  colliderRadius = 0
): void {
  const dummy = new THREE.Object3D();
  for (let p = 0; p < parts.length; p++) {
    const inst = new THREE.InstancedMesh(parts[p].geo, parts[p].mat, items.length);
    inst.name = `${name}_${p}`;
    inst.castShadow = parts[p].castShadow ?? true;
    inst.receiveShadow = true;
    for (let i = 0; i < items.length; i++) {
      dummy.position.set(items[i].x, items[i].y, items[i].z);
      dummy.rotation.set(0, items[i].yaw, 0);
      dummy.scale.setScalar(1);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
    }
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
  }
  if (collisionWorld && colliderRadius > 0) {
    for (const it of items) {
      collisionWorld.addCircle({ kind: 'prop', x: it.x, z: it.z, radius: colliderRadius, label: name });
    }
  }
}

function createOrangeDelineatorTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#ea580c';
  ctx.fillRect(0, 0, 64, 128);
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 22, 64, 18);
  ctx.fillRect(0, 58, 64, 18);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createArchedSpeedBumpGeo(width: number, length: number, height: number): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  const hl = length * 0.5;
  shape.moveTo(-hl, 0);
  shape.quadraticCurveTo(0, height * 1.9, hl, 0);
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, { depth: width, bevelEnabled: false, curveSegments: 8 });
  geo.rotateY(Math.PI * 0.5);
  geo.translate(-width * 0.5, 0, 0);
  return geo;
}

function appendGroundLineQuad(
  buf: FlatGeoBatch,
  a: Vec2,
  b: Vec2,
  width: number,
  yOffset: number,
  heightfield: Heightfield
): void {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len = Math.hypot(dx, dz);
  if (len < 0.2) return;
  const nx = (-dz / len) * (width * 0.5);
  const nz = (dx / len) * (width * 0.5);

  const v = buf.pos.length / 3;
  const ya = heightfield.getHeight(a.x, a.z) + yOffset;
  const yb = heightfield.getHeight(b.x, b.z) + yOffset;
  buf.pos.push(
    a.x + nx, ya, a.z + nz,
    a.x - nx, ya, a.z - nz,
    b.x + nx, yb, b.z + nz,
    b.x - nx, yb, b.z - nz
  );
  buf.norm.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
  buf.uv.push(0, 0, 1, 0, 0, 1, 1, 1);
  buf.idx.push(v, v + 2, v + 1, v + 1, v + 2, v + 3);
}

function flatBatchToGeo(batch: FlatGeoBatch): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(batch.pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(batch.norm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(batch.uv, 2));
  g.setIndex(batch.idx);
  return g;
}

function pickFuelBrandColor(brand: string | undefined, rng: () => number): string {
  const b = (brand || '').toLowerCase();
  if (b.includes('bp') || b.includes('petrobras')) return '#16a34a';
  if (b.includes('shell')) return '#eab308';
  if (b.includes('opet') || b.includes('chevron') || b.includes('aral') || b.includes('esso')) return '#2563eb';
  if (b.includes('total') || b.includes('petrol ofisi') || b.includes('texaco') || b.includes('exxon')) return '#dc2626';
  const pool = ['#dc2626', '#2563eb', '#eab308', '#16a34a', '#ea580c'];
  return pool[Math.floor(rng() * pool.length)];
}

function createSpeedBumpTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#1e293b';
  ctx.fillRect(0, 0, 256, 128);
  ctx.fillStyle = '#facc15';
  for (let x = 0; x < 256; x += 64) {
    ctx.fillRect(x, 0, 32, 128);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 1);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createRedWhiteStripeTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 64;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, 256, 64);
  ctx.fillStyle = '#dc2626';
  for (let x = -64; x < 320; x += 64) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x + 32, 0);
    ctx.lineTo(x + 12, 64);
    ctx.lineTo(x - 20, 64);
    ctx.closePath();
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 1);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createStopOctagonTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#b91c1c';
  ctx.fillRect(0, 0, 256, 256);

  const drawOct = (r: number) => {
    ctx.beginPath();
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
      const x = 128 + Math.cos(a) * r;
      const y = 128 + Math.sin(a) * r;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
  };
  drawOct(120);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  drawOct(106);
  ctx.fillStyle = '#dc2626';
  ctx.fill();

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 64px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('STOP', 128, 132);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createGiveWayTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#dc2626';
  ctx.fillRect(0, 0, 256, 256);

  ctx.beginPath();
  ctx.moveTo(16, 24);
  ctx.lineTo(240, 24);
  ctx.lineTo(128, 234);
  ctx.closePath();
  ctx.fillStyle = '#dc2626';
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(52, 48);
  ctx.lineTo(204, 48);
  ctx.lineTo(128, 190);
  ctx.closePath();
  ctx.fillStyle = '#ffffff';
  ctx.fill();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createSpeedLimitTexture(speed: number): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, 256, 256);

  ctx.beginPath();
  ctx.arc(128, 128, 114, 0, Math.PI * 2);
  ctx.fillStyle = '#dc2626';
  ctx.fill();

  ctx.beginPath();
  ctx.arc(128, 128, 88, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();

  ctx.fillStyle = '#0f172a';
  ctx.font = speed >= 100 ? 'bold 84px sans-serif' : 'bold 100px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(speed), 128, 134);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createRoundaboutChevronTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#1d4ed8';
  ctx.fillRect(0, 0, 256, 128);
  ctx.fillStyle = '#ffffff';
  for (let i = 0; i < 3; i++) {
    const x = 36 + i * 74;
    ctx.beginPath();
    ctx.moveTo(x, 18);
    ctx.lineTo(x + 34, 18);
    ctx.lineTo(x + 62, 64);
    ctx.lineTo(x + 34, 110);
    ctx.lineTo(x, 110);
    ctx.lineTo(x + 28, 64);
    ctx.closePath();
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Builds a terrain-conforming roundabout central island (concrete curb ring with deep skirt
 * + domed grass center) that hugs inclined hillside terrain with zero floating gaps.
 */
function buildTerrainRoundaboutIsland(
  cx: number,
  cz: number,
  innerR: number,
  heightfield: Heightfield
): { curbGeo: THREE.BufferGeometry; grassGeo: THREE.BufferGeometry } {
  const segs = 36;
  const curbW = Math.min(0.42, Math.max(0.24, innerR * 0.08));
  const outerRimR = innerR;
  const outerBaseR = innerR + 0.24;
  const grassR = Math.max(0.65, innerR - curbW);
  const roadBaseOffset = 0.16;
  const curbTopH = 0.34;
  const skirtDepth = 0.95; // deep skirt into slope so zero air gap even on steep inclines

  // --- 1. Concrete curb ring (outer beveled skirt + top concrete collar) ---
  const cPos: number[] = [];
  const cNorm: number[] = [];
  const cUv: number[] = [];
  const cIdx: number[] = [];

  // Ring layout per angle i: 0 = outerBottom, 1 = outerTop, 2 = innerTop (grass edge)
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const u = (i / segs) * outerRimR * 2;

    const bx = cx + ca * outerBaseR;
    const bz = cz + sa * outerBaseR;
    const tx = cx + ca * outerRimR;
    const tz = cz + sa * outerRimR;
    const ix = cx + ca * grassR;
    const iz = cz + sa * grassR;

    const hOut = heightfield.getHeight(tx, tz) + roadBaseOffset;
    const hBase = heightfield.getHeight(bx, bz) + roadBaseOffset;
    const hIn = heightfield.getHeight(ix, iz) + roadBaseOffset;

    cPos.push(
      bx, Math.min(hOut, hBase) - skirtDepth, bz,
      tx, hOut + curbTopH, tz,
      ix, hIn + curbTopH, iz
    );
    cNorm.push(
      ca, 0.2, sa,
      ca * 0.5, 0.86, sa * 0.5,
      0, 1, 0
    );
    cUv.push(u, 0, u, 0.5, u, 1);

    if (i < segs) {
      const v0 = i * 3;
      const v1 = (i + 1) * 3;
      // Outer skirt (+T x -Y = +R outward): top(i) -> top(i+1) -> bot(i)
      cIdx.push(v0 + 1, v1 + 1, v0, v1 + 1, v1, v0);
      // Top concrete collar (+T x +R = +Y upward): inner(i) -> inner(i+1) -> outer(i)
      cIdx.push(v0 + 2, v1 + 2, v0 + 1, v0 + 1, v1 + 2, v1 + 1);
    }
  }

  const curbGeo = new THREE.BufferGeometry();
  curbGeo.setAttribute('position', new THREE.Float32BufferAttribute(cPos, 3));
  curbGeo.setAttribute('normal', new THREE.Float32BufferAttribute(cNorm, 3));
  curbGeo.setAttribute('uv', new THREE.Float32BufferAttribute(cUv, 2));
  curbGeo.setIndex(cIdx);
  curbGeo.computeVertexNormals();

  // --- 2. Terrain-conforming domed grass planter top (center + 2 concentric rings) ---
  const gPos: number[] = [];
  const gNorm: number[] = [];
  const gUv: number[] = [];
  const gIdx: number[] = [];

  const hCenter = heightfield.getHeight(cx, cz) + roadBaseOffset + curbTopH + 0.22;
  gPos.push(cx, hCenter, cz);
  gNorm.push(0, 1, 0);
  gUv.push(0.5, 0.5);

  const ringFracs = [0.52, 1.0];
  const ringDomeH = [curbTopH + 0.14, curbTopH + 0.01];
  const ringStarts: number[] = [];

  for (let rIdx = 0; rIdx < ringFracs.length; rIdx++) {
    ringStarts.push(gPos.length / 3);
    const rad = grassR * ringFracs[rIdx];
    const domeH = ringDomeH[rIdx];
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const px = cx + ca * rad;
      const pz = cz + sa * rad;
      const py = heightfield.getHeight(px, pz) + roadBaseOffset + domeH;
      const n = heightfield.getNormal(px, pz);
      gPos.push(px, py, pz);
      gNorm.push(n.nx, n.ny, n.nz);
      gUv.push(0.5 + ca * 0.5 * ringFracs[rIdx], 0.5 + sa * 0.5 * ringFracs[rIdx]);
    }
  }

  // Center fan -> ring 0 (+Y upward winding: center -> next -> curr)
  const r0Start = ringStarts[0];
  for (let i = 0; i < segs; i++) {
    gIdx.push(0, r0Start + i + 1, r0Start + i);
  }
  // Ring 0 -> ring 1 (+T x +R = +Y upward)
  const r1Start = ringStarts[1];
  for (let i = 0; i < segs; i++) {
    const a0 = r0Start + i;
    const a1 = r0Start + i + 1;
    const b0 = r1Start + i;
    const b1 = r1Start + i + 1;
    gIdx.push(a0, a1, b0, b0, a1, b1);
  }

  const grassGeo = new THREE.BufferGeometry();
  grassGeo.setAttribute('position', new THREE.Float32BufferAttribute(gPos, 3));
  grassGeo.setAttribute('normal', new THREE.Float32BufferAttribute(gNorm, 3));
  grassGeo.setAttribute('uv', new THREE.Float32BufferAttribute(gUv, 2));
  grassGeo.setIndex(gIdx);
  grassGeo.computeVertexNormals();

  return { curbGeo, grassGeo };
}
