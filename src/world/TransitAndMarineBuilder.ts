import * as THREE from 'three';
import earcut from 'earcut';
import {
  MapWorldData,
  RoadSegmentData,
  Vec2,
} from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { WorldSurfaceMap } from './RoadMask';
import { patchMaterialWithWorldSatellite, SatelliteProjectionUniforms } from './SatelliteProjection';
import { createRng, distToSegmentSq, ensureCCW, hashString, pointInPolygon, polygonAreaSigned, polygonCentroid } from '../utils/math';

export interface TransitAndMarineHandle {
  group: THREE.Group;
  detailCount: number;
  update: (elapsed: number, nightFactor: number) => void;
  dispose: () => void;
}

interface MeshBatch {
  pos: number[];
  norm: number[];
  uv: number[];
  idx: number[];
}

function newBatch(): MeshBatch {
  return { pos: [], norm: [], uv: [], idx: [] };
}

interface BoatInstanceInfo {
  x: number;
  baseY: number;
  z: number;
  yaw: number;
  scale: number;
  phase: number;
  hasMast: boolean;
  hullColor: THREE.Color;
  stripeColor: THREE.Color;
}

/**
 * Builds real-world OpenStreetMap:
 * 1. Bus stops & shelters (`highway=bus_stop`, `public_transport=platform`) with curved glass canopies,
 *    benches, backlit timetable boards, blue BUS totems, and yellow road bay markings.
 * 2. Piers, docks, breakwaters, groynes & marinas (`man_made=pier|breakwater|groyne`, `waterway=dock`,
 *    `leisure=marina`) with timber/concrete decks, seabed pilings, mooring bollards, harbor beacon towers,
 *    and gently bobbing moored boats & sailboats.
 */
export function buildTransitAndMarine(
  worldData: MapWorldData,
  heightfield: Heightfield,
  surfaceMap: WorldSurfaceMap,
  collisionWorld: CollisionWorld,
  sizeMeters: number,
  satUniforms?: SatelliteProjectionUniforms,
  roadSatUniforms?: SatelliteProjectionUniforms
): TransitAndMarineHandle {
  const group = new THREE.Group();
  group.name = 'TransitAndMarine';

  const rng = createRng(hashString(worldData.placeName) + 5519);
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
  const darkMetalMat = trackMat(new THREE.MeshStandardMaterial({ color: '#1f2937', roughness: 0.42, metalness: 0.78 }));
  const steelMat = trackMat(new THREE.MeshStandardMaterial({ color: '#9ca3af', roughness: 0.36, metalness: 0.8 }));
  const woodBenchMat = trackMat(new THREE.MeshStandardMaterial({ color: '#8f5d3e', roughness: 0.8 }));
  const glassMat = trackMat(
    new THREE.MeshPhysicalMaterial({
      color: '#93c5fd',
      roughness: 0.1,
      metalness: 0.1,
      clearcoat: 1.0,
      transparent: true,
      opacity: 0.38,
    })
  );
  const busAdBacklightMat = trackMat(
    new THREE.MeshStandardMaterial({
      map: trackTex(createBusTimetableTexture()),
      emissive: '#fef3c7',
      emissiveIntensity: 0.25,
      roughness: 0.3,
    })
  );
  const busSignMat = trackMat(
    new THREE.MeshStandardMaterial({
      map: trackTex(createBusSignTexture()),
      roughness: 0.38,
    })
  );
  const busBayLineMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#facc15',
      roughness: 0.86,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    })
  );
  if (roadSatUniforms) {
    patchMaterialWithWorldSatellite(busBayLineMat, roadSatUniforms, 0.5);
  }

  // Marine materials
  const pierWoodTex = trackTex(createPierPlankTexture());
  const pierWoodMat = trackMat(
    new THREE.MeshStandardMaterial({
      map: pierWoodTex,
      roughness: 0.88,
      metalness: 0.04,
    })
  );
  const pierConcreteMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#9ba3ad',
      roughness: 0.92,
      metalness: 0.04,
    })
  );
  const breakwaterStoneTex = trackTex(createBreakwaterStoneTexture());
  const breakwaterMat = trackMat(
    new THREE.MeshStandardMaterial({
      map: breakwaterStoneTex,
      roughness: 0.96,
      metalness: 0.02,
    })
  );
  if (satUniforms) {
    patchMaterialWithWorldSatellite(pierConcreteMat, satUniforms, 0.78);
    patchMaterialWithWorldSatellite(breakwaterMat, satUniforms, 0.65);
  }

  const pilingWoodMat = trackMat(new THREE.MeshStandardMaterial({ color: '#4c3a2b', roughness: 0.94 }));
  const bollardIronMat = trackMat(new THREE.MeshStandardMaterial({ color: '#27272a', roughness: 0.55, metalness: 0.72 }));
  const pierLampGlowMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#fef3c7',
      emissive: '#fbbf24',
      emissiveIntensity: 0.2,
      roughness: 0.2,
    })
  );
  const beaconRedMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#ef4444',
      emissive: '#ef4444',
      emissiveIntensity: 1.5,
      roughness: 0.2,
    })
  );
  const beaconGreenMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#22c55e',
      emissive: '#22c55e',
      emissiveIntensity: 1.5,
      roughness: 0.2,
    })
  );
  const beaconTowerRedTex = trackTex(createBeaconTowerTexture('#dc2626'));
  const beaconTowerGreenTex = trackTex(createBeaconTowerTexture('#16a34a'));
  const beaconTowerRedMat = trackMat(new THREE.MeshStandardMaterial({ map: beaconTowerRedTex, roughness: 0.45 }));
  const beaconTowerGreenMat = trackMat(new THREE.MeshStandardMaterial({ map: beaconTowerGreenTex, roughness: 0.45 }));

  // =========================================================================
  // 1. REAL OSM BUS STOPS & SHELTERS
  // =========================================================================
  const shelterTransforms: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  const poleStopTransforms: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  const poleBenchTransforms: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  const busBayBatch = newBatch();

  // Sort sheltered/platform stops first so deduplication prefers richer stops
  const sortedStops = [...(worldData.busStops ?? [])].sort((a, b) => {
    const scoreA = (a.hasShelter ? 2 : 0) + (a.name ? 1 : 0);
    const scoreB = (b.hasShelter ? 2 : 0) + (b.name ? 1 : 0);
    return scoreB - scoreA;
  });

  const placedStops: Vec2[] = [];

  for (const stop of sortedStops) {
    if (Math.abs(stop.x) > halfBound || Math.abs(stop.z) > halfBound) continue;
    if (placedStops.some((p) => (p.x - stop.x) ** 2 + (p.z - stop.z) ** 2 < 12 * 12)) continue;

    // Snap onto the sidewalk edge of the nearest drivable road
    let bestDistSq = 22 * 22;
    let bestRoad: RoadSegmentData | null = null;
    let bestCx = stop.x;
    let bestCz = stop.z;
    let bestUx = 1;
    let bestUz = 0;

    for (const r of drivableRoads) {
      for (let i = 0; i < r.points.length - 1; i++) {
        const a = r.points[i];
        const b = r.points[i + 1];
        const hit = distToSegmentSq(stop.x, stop.z, a.x, a.z, b.x, b.z);
        if (hit.distSq < bestDistSq) {
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const len = Math.hypot(dx, dz);
          if (len < 0.2) continue;
          bestDistSq = hit.distSq;
          bestRoad = r;
          bestCx = hit.cx;
          bestCz = hit.cz;
          bestUx = dx / len;
          bestUz = dz / len;
        }
      }
    }

    let px = stop.x;
    let pz = stop.z;
    let py = heightfield.getHeight(px, pz);
    let faceYaw = 0;

    if (bestRoad) {
      const nx = -bestUz;
      const nz = bestUx;
      const sideDot = (stop.x - bestCx) * nx + (stop.z - bestCz) * nz;
      const side = sideDot >= 0 ? 1 : -1;
      const curbOff = bestRoad.width * 0.5 + (stop.hasShelter ? 1.25 : 0.78);
      px = bestCx + nx * curbOff * side;
      pz = bestCz + nz * curbOff * side;
      const hasSw = side > 0 ? bestRoad.sidewalkLeft : bestRoad.sidewalkRight;
      py = heightfield.getHeight(bestCx, bestCz) + (hasSw ? 0.46 : 0.16);
      // Local +Z of shelter faces toward the road
      faceYaw = Math.atan2(-nx * side, -nz * side);

      // Paint yellow dashed curb-edge bus bay marking on the asphalt
      const bayLat = bestRoad.width * 0.5 - 0.35;
      const bx0 = bestCx + nx * bayLat * side - bestUx * 4.8;
      const bz0 = bestCz + nz * bayLat * side - bestUz * 4.8;
      const bx1 = bestCx + nx * bayLat * side + bestUx * 4.8;
      const bz1 = bestCz + nz * bayLat * side + bestUz * 4.8;
      appendFlatLineQuad(busBayBatch, { x: bx0, z: bz0 }, { x: bx1, z: bz1 }, 0.22, 0.185, heightfield);
    } else {
      const flags = surfaceMap.getFlagsAt(px, pz);
      if (flags & WorldSurfaceMap.FLAG_SIDEWALK) py += 0.46;
      else if (flags & WorldSurfaceMap.FLAG_ROAD) py += 0.16;
    }

    const flags = surfaceMap.getFlagsAt(px, pz);
    if (flags & (WorldSurfaceMap.FLAG_WATER | WorldSurfaceMap.FLAG_SEA)) continue;
    if (collisionWorld.isInsideAnyBuilding(px, pz, 0.55)) continue;

    placedStops.push({ x: px, z: pz });

    if (stop.hasShelter) {
      shelterTransforms.push({ x: px, y: py, z: pz, yaw: faceYaw });
    } else {
      poleStopTransforms.push({ x: px, y: py, z: pz, yaw: faceYaw });
      if (stop.hasBench) {
        const rightX = Math.cos(faceYaw);
        const rightZ = -Math.sin(faceYaw);
        poleBenchTransforms.push({ x: px + rightX * 1.4, y: py, z: pz + rightZ * 1.4, yaw: faceYaw });
      }
    }
  }

  if (busBayBatch.idx.length > 0) {
    const m = new THREE.Mesh(trackGeo(batchToGeo(busBayBatch)), busBayLineMat);
    m.receiveShadow = true;
    m.name = 'OsmBusBayMarkings';
    group.add(m);
  }

  if (shelterTransforms.length > 0) {
    detailCount += shelterTransforms.length;
    const roofArc = new THREE.Shape();
    roofArc.moveTo(-0.92, 0);
    roofArc.quadraticCurveTo(0, 0.3, 0.92, 0.08);
    roofArc.lineTo(0.92, 0.16);
    roofArc.quadraticCurveTo(0, 0.38, -0.92, 0.07);
    roofArc.closePath();
    const shelterRoof = trackGeo(
      new THREE.ExtrudeGeometry(roofArc, { depth: 3.85, bevelEnabled: true, bevelSize: 0.02, bevelThickness: 0.02, bevelSegments: 2 })
    );
    shelterRoof.rotateY(Math.PI * 0.5);
    shelterRoof.translate(-1.925, 2.42, 0);

    const postL = trackGeo(new THREE.CylinderGeometry(0.055, 0.06, 2.48, 10));
    postL.translate(-1.82, 1.24, -0.72);
    const postM = trackGeo(new THREE.CylinderGeometry(0.055, 0.06, 2.48, 10));
    postM.translate(0, 1.24, -0.72);
    const postR = trackGeo(new THREE.CylinderGeometry(0.055, 0.06, 2.48, 10));
    postR.translate(1.82, 1.24, -0.72);
    const backGlass = trackGeo(new THREE.BoxGeometry(3.58, 2.28, 0.05));
    backGlass.translate(0, 1.22, -0.72);
    const sideGlass = trackGeo(new THREE.BoxGeometry(0.05, 2.28, 1.32));
    sideGlass.translate(-1.82, 1.22, -0.06);
    // Illuminated ad/timetable lightbox on the right side
    const adFrame = trackGeo(new THREE.BoxGeometry(0.18, 2.25, 1.26));
    adFrame.translate(1.82, 1.2, -0.06);
    const adFace = trackGeo(new THREE.BoxGeometry(0.21, 1.65, 1.04));
    adFace.translate(1.82, 1.28, -0.06);
    // Warm timber bench inside shelter
    const benchSeat = trackGeo(new THREE.BoxGeometry(2.15, 0.07, 0.44));
    benchSeat.translate(-0.25, 0.48, -0.34);
    const benchLeg1 = trackGeo(new THREE.BoxGeometry(0.08, 0.46, 0.36));
    benchLeg1.translate(-1.05, 0.23, -0.34);
    const benchLeg2 = trackGeo(new THREE.BoxGeometry(0.08, 0.46, 0.36));
    benchLeg2.translate(0.55, 0.23, -0.34);
    // Iconic blue BUS stop totem pole on right end
    const totemPole = trackGeo(new THREE.CylinderGeometry(0.045, 0.05, 3.05, 10));
    totemPole.translate(2.18, 1.525, 0.48);
    const totemSign = trackGeo(new THREE.BoxGeometry(0.46, 0.62, 0.07));
    totemSign.translate(2.18, 2.75, 0.48);

    addInstancedParts(
      group,
      'OsmBusShelters',
      shelterTransforms,
      [
        { geo: shelterRoof, mat: darkMetalMat },
        { geo: postL, mat: darkMetalMat },
        { geo: postM, mat: darkMetalMat },
        { geo: postR, mat: darkMetalMat },
        { geo: backGlass, mat: glassMat },
        { geo: sideGlass, mat: glassMat },
        { geo: adFrame, mat: darkMetalMat },
        { geo: adFace, mat: busAdBacklightMat, castShadow: false },
        { geo: benchSeat, mat: woodBenchMat },
        { geo: benchLeg1, mat: darkMetalMat },
        { geo: benchLeg2, mat: darkMetalMat },
        { geo: totemPole, mat: steelMat },
        { geo: totemSign, mat: busSignMat },
      ],
      collisionWorld,
      1.25
    );
  }

  if (poleStopTransforms.length > 0) {
    detailCount += poleStopTransforms.length;
    const poleG = trackGeo(new THREE.CylinderGeometry(0.045, 0.052, 2.95, 10));
    poleG.translate(0, 1.475, 0);
    const signG = trackGeo(new THREE.BoxGeometry(0.46, 0.62, 0.07));
    signG.translate(0, 2.68, 0);
    const schedBox = trackGeo(new THREE.BoxGeometry(0.32, 0.52, 0.09));
    schedBox.translate(0, 1.55, 0.06);

    addInstancedParts(
      group,
      'OsmBusStopPoles',
      poleStopTransforms,
      [
        { geo: poleG, mat: steelMat },
        { geo: signG, mat: busSignMat },
        { geo: schedBox, mat: busAdBacklightMat, castShadow: false },
      ],
      collisionWorld,
      0.24
    );
  }

  if (poleBenchTransforms.length > 0) {
    const seatG = trackGeo(new THREE.BoxGeometry(1.75, 0.07, 0.42));
    seatG.translate(0, 0.46, 0);
    const backG = trackGeo(new THREE.BoxGeometry(1.75, 0.34, 0.06));
    backG.translate(0, 0.72, -0.2);
    const l1 = trackGeo(new THREE.BoxGeometry(0.08, 0.45, 0.36));
    l1.translate(-0.72, 0.225, 0);
    const l2 = trackGeo(new THREE.BoxGeometry(0.08, 0.45, 0.36));
    l2.translate(0.72, 0.225, 0);
    addInstancedParts(
      group,
      'OsmBusStopBenches',
      poleBenchTransforms,
      [
        { geo: seatG, mat: woodBenchMat },
        { geo: backG, mat: woodBenchMat },
        { geo: l1, mat: darkMetalMat },
        { geo: l2, mat: darkMetalMat },
      ],
      collisionWorld,
      0.6
    );
  }

  // =========================================================================
  // 2. REAL OSM PIERS, DOCKS, BREAKWATERS, GROYNES & MARINAS
  // =========================================================================
  const woodPierBatch = newBatch();
  const concretePierBatch = newBatch();
  const breakwaterBatch = newBatch();
  const pilings: Array<{ x: number; y: number; z: number; h: number }> = [];
  const mooringBollards: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  const pierLamps: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  const beacons: Array<{ x: number; y: number; z: number; isPort: boolean }> = [];
  const boats: BoatInstanceInfo[] = [];

  const MAX_BOATS = 140;
  const boatHullPalette = ['#f8fafc', '#f1f5f9', '#e2e8f0', '#fefce8', '#ffffff'];
  const boatStripePalette = ['#1d4ed8', '#dc2626', '#0f766e', '#1e293b', '#0369a1', '#b45309'];

  const getWaterSurfaceY = (x: number, z: number): number => {
    const h = heightfield.getHeight(x, z);
    if (surfaceMap.hasSea) {
      const flags = surfaceMap.getFlagsAt(x, z);
      if ((flags & WorldSurfaceMap.FLAG_SEA) !== 0 || h < surfaceMap.seaLevel + 0.5) {
        return surfaceMap.seaLevel;
      }
    }
    return h;
  };

  const isOverWater = (x: number, z: number): boolean => {
    if (Math.abs(x) > halfBound || Math.abs(z) > halfBound) return false;
    const flags = surfaceMap.getFlagsAt(x, z);
    if (flags & (WorldSurfaceMap.FLAG_ROAD | WorldSurfaceMap.FLAG_SIDEWALK)) return false;
    if (collisionWorld.isInsideAnyBuilding(x, z, 2.2)) return false;
    if (flags & (WorldSurfaceMap.FLAG_SEA | WorldSurfaceMap.FLAG_WATER)) return true;
    return surfaceMap.hasSea && heightfield.getHeight(x, z) < surfaceMap.seaLevel - 0.15;
  };

  const tryAddBoat = (x: number, z: number, yaw: number, scale: number) => {
    if (boats.length >= MAX_BOATS) return;
    if (!isOverWater(x, z)) return;
    if (boats.some((b) => (b.x - x) ** 2 + (b.z - z) ** 2 < 5.6 * 5.6)) return;
    const baseY = getWaterSurfaceY(x, z);
    boats.push({
      x,
      baseY,
      z,
      yaw,
      scale,
      phase: rng() * Math.PI * 2,
      hasMast: rng() < 0.46,
      hullColor: new THREE.Color(boatHullPalette[Math.floor(rng() * boatHullPalette.length)]),
      stripeColor: new THREE.Color(boatStripePalette[Math.floor(rng() * boatStripePalette.length)]),
    });
  };

  for (const ms of worldData.marineStructures ?? []) {
    if (ms.points.length < 2) continue;

    if (ms.kind === 'marina') {
      if (ms.points.length < 3) continue;
      const outer = ensureCCW(ms.points);
      const area = Math.abs(polygonAreaSigned(outer));
      if (area < 120) continue;

      // Orient boat berths along the marina's longest edge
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

      const mRng = createRng(hashString(ms.id));
      for (let v = minV + 5; v <= maxV - 5; v += 16) {
        for (let u = minU + 4; u <= maxU - 4; u += 6.8) {
          if (boats.length >= MAX_BOATS) break;
          if (mRng() > 0.58) continue;
          const bx = origin.x + ux * u + vx * v;
          const bz = origin.z + uz * u + vz * v;
          if (!pointInPolygon(bx, bz, outer)) continue;
          const dir = mRng() < 0.5 ? 1 : -1;
          const yaw = Math.atan2(vx * dir, vz * dir) + (mRng() - 0.5) * 0.14;
          tryAddBoat(bx, bz, yaw, 0.78 + mRng() * 0.62);
        }
      }
      detailCount++;
      continue;
    }

    if (ms.kind === 'breakwater' || ms.kind === 'groyne') {
      const topH = ms.kind === 'breakwater' ? 1.85 : 1.05;
      const botDepth = 4.2;

      if (ms.isPolygon && ms.points.length >= 3) {
        const outer = ensureCCW(ms.points);
        const waterY = getWaterSurfaceY(outer[0].x, outer[0].z);
        appendExtrudedPolygonDeck(breakwaterBatch, outer, waterY - botDepth, waterY + topH);
      } else {
        const pts = resampleLine(ms.points, 5.0);
        appendTrapezoidEmbankment(breakwaterBatch, pts, ms.width, topH, botDepth, getWaterSurfaceY);

        // Place harbor navigation beacon tower at the seaward tip of breakwaters > 18m long
        let totalLen = 0;
        for (let i = 0; i < pts.length - 1; i++) {
          totalLen += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].z - pts[i].z);
        }
        if (ms.kind === 'breakwater' && totalLen >= 18) {
          const pStart = pts[0];
          const pEnd = pts[pts.length - 1];
          const hStart = heightfield.getHeight(pStart.x, pStart.z);
          const hEnd = heightfield.getHeight(pEnd.x, pEnd.z);
          const tip = hEnd <= hStart ? pEnd : pStart;
          if (Math.abs(tip.x) <= halfBound && Math.abs(tip.z) <= halfBound) {
            const wy = getWaterSurfaceY(tip.x, tip.z);
            beacons.push({ x: tip.x, y: wy + topH, z: tip.z, isPort: beacons.length % 2 === 0 });
          }
        }
      }
      detailCount++;
      continue;
    }

    // Pier or Dock (`pier` / `dock`)
    const isConcrete =
      ms.kind === 'dock' ||
      (ms.material || '').toLowerCase().includes('concrete') ||
      (ms.material || '').toLowerCase().includes('stone') ||
      (ms.material || '').toLowerCase().includes('asphalt');
    const targetBatch = isConcrete ? concretePierBatch : woodPierBatch;

    if (ms.isPolygon && ms.points.length >= 3) {
      const outer = ensureCCW(ms.points);
      let refWaterY = getWaterSurfaceY(outer[0].x, outer[0].z);
      let maxTerrainY = -Infinity;
      for (const p of outer) {
        const th = heightfield.getHeight(p.x, p.z);
        if (th > maxTerrainY) maxTerrainY = th;
      }
      const deckTop = Math.max(refWaterY + 1.15, Math.min(maxTerrainY + 0.35, refWaterY + 2.4));
      const deckBot = refWaterY - 3.6;
      appendExtrudedPolygonDeck(targetBatch, outer, deckBot, deckTop);

      // Mooring bollards along perimeter edges
      for (let i = 0; i < outer.length; i++) {
        const a = outer[i];
        const b = outer[(i + 1) % outer.length];
        const len = Math.hypot(b.x - a.x, b.z - a.z);
        const steps = Math.floor(len / 11);
        for (let s = 1; s <= steps; s++) {
          const t = s / (steps + 1);
          const bx = a.x + (b.x - a.x) * t;
          const bz = a.z + (b.z - a.z) * t;
          if (Math.abs(bx) > halfBound || Math.abs(bz) > halfBound) continue;
          mooringBollards.push({ x: bx, y: deckTop, z: bz, yaw: Math.atan2(b.x - a.x, b.z - a.z) });
        }
      }
      detailCount++;
    } else {
      // Linear pier boardwalk with pilings, bollards, deck lights & moored boats
      const pts = resampleLine(ms.points, 4.5);
      const halfW = ms.width * 0.5;
      const deckThickness = 0.34;
      const deckClearance = 1.12;

      const deckTops: number[] = pts.map((p) => {
        const wy = getWaterSurfaceY(p.x, p.z);
        const th = heightfield.getHeight(p.x, p.z);
        return Math.max(wy + deckClearance, th + 0.25);
      });

      appendPierDeckRibbon(targetBatch, pts, halfW, deckTops, deckThickness);

      let distAcc = 0;
      let nextPiling = 0;
      let nextBollard = 3.5;
      let nextLamp = 6.0;
      let nextBoat = 7.0;

      for (let i = 0; i < pts.length; i++) {
        if (i > 0) {
          distAcc += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
        }
        const prev = pts[Math.max(0, i - 1)];
        const next = pts[Math.min(pts.length - 1, i + 1)];
        const dx = next.x - prev.x;
        const dz = next.z - prev.z;
        const len = Math.hypot(dx, dz) || 1;
        const ux = dx / len;
        const uz = dz / len;
        const nx = -uz;
        const nz = ux;
        const yaw = Math.atan2(ux, uz);
        const topY = deckTops[i];
        const wy = getWaterSurfaceY(pts[i].x, pts[i].z);

        // Twin cylindrical pilings into the seabed
        if (distAcc >= nextPiling || i === pts.length - 1) {
          nextPiling = distAcc + 4.4;
          const pilingH = Math.max(2.5, topY - (wy - 4.2));
          for (const side of [-1, 1]) {
            const px = pts[i].x + nx * (halfW - 0.24) * side;
            const pz = pts[i].z + nz * (halfW - 0.24) * side;
            if (Math.abs(px) <= halfBound && Math.abs(pz) <= halfBound) {
              pilings.push({ x: px, y: topY - deckThickness * 0.5, z: pz, h: pilingH });
            }
          }
        }

        // Cast-iron mooring bollards along alternating pier edges
        if (distAcc >= nextBollard) {
          nextBollard = distAcc + 8.5;
          const side = i % 2 === 0 ? 1 : -1;
          const bx = pts[i].x + nx * (halfW - 0.28) * side;
          const bz = pts[i].z + nz * (halfW - 0.28) * side;
          if (Math.abs(bx) <= halfBound && Math.abs(bz) <= halfBound) {
            mooringBollards.push({ x: bx, y: topY, z: bz, yaw });
          }
        }

        // Warm low pier-edge lamps
        if (distAcc >= nextLamp) {
          nextLamp = distAcc + 14.0;
          const lx = pts[i].x + nx * (halfW - 0.22);
          const lz = pts[i].z + nz * (halfW - 0.22);
          if (Math.abs(lx) <= halfBound && Math.abs(lz) <= halfBound) {
            pierLamps.push({ x: lx, y: topY, z: lz, yaw });
          }
        }

        // Moored boats alongside the pier over water
        if (distAcc >= nextBoat && rng() < 0.58) {
          nextBoat = distAcc + 11.5;
          const side = rng() < 0.5 ? 1 : -1;
          const boatX = pts[i].x + nx * (halfW + 3.8) * side;
          const boatZ = pts[i].z + nz * (halfW + 3.8) * side;
          const boatYaw = yaw + (rng() < 0.5 ? Math.PI * 0.5 : -Math.PI * 0.5) * side;
          tryAddBoat(boatX, boatZ, boatYaw, 0.72 + rng() * 0.52);
        }
      }
      detailCount++;
    }
  }

  // Emit merged pier & breakwater meshes
  const addBatch = (batch: MeshBatch, mat: THREE.Material, name: string) => {
    if (batch.idx.length === 0) return;
    const m = new THREE.Mesh(trackGeo(batchToGeo(batch)), mat);
    m.castShadow = true;
    m.receiveShadow = true;
    m.name = name;
    group.add(m);
  };
  addBatch(woodPierBatch, pierWoodMat, 'OsmWoodPiers');
  addBatch(concretePierBatch, pierConcreteMat, 'OsmConcretePiersAndDocks');
  addBatch(breakwaterBatch, breakwaterMat, 'OsmBreakwaters');

  // Instanced seabed pilings
  if (pilings.length > 0) {
    const pilingGeo = trackGeo(new THREE.CylinderGeometry(0.17, 0.21, 1.0, 10));
    pilingGeo.translate(0, -0.5, 0);
    const inst = new THREE.InstancedMesh(pilingGeo, pilingWoodMat, pilings.length);
    inst.castShadow = true;
    inst.receiveShadow = true;
    inst.name = 'OsmPierPilings';
    const dummy = new THREE.Object3D();
    for (let i = 0; i < pilings.length; i++) {
      dummy.position.set(pilings[i].x, pilings[i].y, pilings[i].z);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(1, pilings[i].h, 1);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
    }
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
  }

  // Instanced cast-iron mooring bollards
  if (mooringBollards.length > 0) {
    const baseG = trackGeo(new THREE.CylinderGeometry(0.22, 0.26, 0.08, 12));
    baseG.translate(0, 0.04, 0);
    const stemG = trackGeo(new THREE.CylinderGeometry(0.12, 0.14, 0.42, 12));
    stemG.translate(0, 0.28, 0);
    const capG = trackGeo(new THREE.CylinderGeometry(0.18, 0.15, 0.1, 12));
    capG.translate(0, 0.5, 0);
    addInstancedParts(group, 'OsmMooringBollards', mooringBollards, [
      { geo: baseG, mat: bollardIronMat },
      { geo: stemG, mat: bollardIronMat },
      { geo: capG, mat: bollardIronMat },
    ]);
  }

  // Instanced low pier deck bollards/lamps
  if (pierLamps.length > 0) {
    const postG = trackGeo(new THREE.CylinderGeometry(0.08, 0.09, 0.85, 10));
    postG.translate(0, 0.425, 0);
    const bulbG = trackGeo(new THREE.CylinderGeometry(0.085, 0.085, 0.18, 10));
    bulbG.translate(0, 0.94, 0);
    const hoodG = trackGeo(new THREE.CylinderGeometry(0.12, 0.1, 0.08, 10));
    hoodG.translate(0, 1.06, 0);
    addInstancedParts(group, 'OsmPierLamps', pierLamps, [
      { geo: postG, mat: darkMetalMat },
      { geo: bulbG, mat: pierLampGlowMat, castShadow: false },
      { geo: hoodG, mat: darkMetalMat },
    ]);
  }

  // Harbor breakwater navigation beacon towers
  for (const b of beacons) {
    const tower = new THREE.Mesh(
      trackGeo(new THREE.CylinderGeometry(0.45, 0.72, 4.0, 14)),
      b.isPort ? beaconTowerRedMat : beaconTowerGreenMat
    );
    tower.position.set(b.x, b.y + 2.0, b.z);
    tower.castShadow = true;
    group.add(tower);

    const gallery = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.68, 0.62, 0.2, 14)), darkMetalMat);
    gallery.position.set(b.x, b.y + 4.05, b.z);
    group.add(gallery);

    const lantern = new THREE.Mesh(
      trackGeo(new THREE.SphereGeometry(0.32, 12, 10)),
      b.isPort ? beaconRedMat : beaconGreenMat
    );
    lantern.position.set(b.x, b.y + 4.42, b.z);
    group.add(lantern);
  }

  // =========================================================================
  // 3. INSTANCED MOORED BOATS & SAILBOATS (WITH GENTLE WAVE BOBBING)
  // =========================================================================
  let boatHullInst: THREE.InstancedMesh | null = null;
  let boatStripeInst: THREE.InstancedMesh | null = null;
  let boatDeckInst: THREE.InstancedMesh | null = null;
  let boatCabinInst: THREE.InstancedMesh | null = null;
  let boatGlassInst: THREE.InstancedMesh | null = null;
  let boatMastInst: THREE.InstancedMesh | null = null;
  let boatAnchorLightInst: THREE.InstancedMesh | null = null;
  const mastBoatIndices: number[] = [];

  const boatAnchorLightMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#fffbeb',
      emissive: '#fde68a',
      emissiveIntensity: 0.2,
      roughness: 0.2,
    })
  );

  if (boats.length > 0) {
    detailCount += boats.length;

    // Tapered yacht hull profile in XZ extruded vertically
    const hullShape = new THREE.Shape();
    hullShape.moveTo(0, 3.6); // pointed bow (+Z)
    hullShape.quadraticCurveTo(1.18, 2.2, 1.28, 0.2);
    hullShape.lineTo(1.12, -3.2);
    hullShape.lineTo(-1.12, -3.2);
    hullShape.lineTo(-1.28, 0.2);
    hullShape.quadraticCurveTo(-1.18, 2.2, 0, 3.6);
    hullShape.closePath();

    const hullGeo = trackGeo(
      new THREE.ExtrudeGeometry(hullShape, { depth: 0.95, bevelEnabled: true, bevelSize: 0.08, bevelThickness: 0.08, bevelSegments: 2 })
    );
    hullGeo.rotateX(Math.PI * 0.5);
    hullGeo.translate(0, 0.62, 0);

    const stripeGeo = trackGeo(new THREE.ExtrudeGeometry(hullShape, { depth: 0.2, bevelEnabled: false }));
    stripeGeo.scale(1.02, 1.02, 1.0);
    stripeGeo.rotateX(Math.PI * 0.5);
    stripeGeo.translate(0, 0.42, 0);

    const deckGeo = trackGeo(new THREE.ExtrudeGeometry(hullShape, { depth: 0.08, bevelEnabled: false }));
    deckGeo.scale(0.86, 0.9, 1.0);
    deckGeo.rotateX(Math.PI * 0.5);
    deckGeo.translate(0, 0.72, 0);

    const cabinGeo = trackGeo(new THREE.BoxGeometry(1.52, 0.68, 2.35));
    cabinGeo.translate(0, 1.02, -0.2);

    const cabinGlassGeo = trackGeo(new THREE.BoxGeometry(1.58, 0.34, 1.95));
    cabinGlassGeo.translate(0, 1.08, -0.05);

    const mastGeo = trackGeo(new THREE.CylinderGeometry(0.04, 0.07, 7.2, 8));
    mastGeo.translate(0, 4.3, 0.25);

    const anchorLightGeo = trackGeo(new THREE.SphereGeometry(0.11, 8, 8));
    anchorLightGeo.translate(0, 1.48, -0.3);

    const boatWhiteMat = trackMat(new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.28, metalness: 0.12 }));
    const boatStripeMat = trackMat(new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.35, metalness: 0.15 }));
    const boatTeakMat = trackMat(new THREE.MeshStandardMaterial({ color: '#a1744d', roughness: 0.82 }));
    const boatWinMat = trackMat(new THREE.MeshStandardMaterial({ color: '#1e293b', roughness: 0.15, metalness: 0.7 }));

    boatHullInst = new THREE.InstancedMesh(hullGeo, boatWhiteMat, boats.length);
    boatStripeInst = new THREE.InstancedMesh(stripeGeo, boatStripeMat, boats.length);
    boatDeckInst = new THREE.InstancedMesh(deckGeo, boatTeakMat, boats.length);
    boatCabinInst = new THREE.InstancedMesh(cabinGeo, boatWhiteMat, boats.length);
    boatGlassInst = new THREE.InstancedMesh(cabinGlassGeo, boatWinMat, boats.length);
    boatAnchorLightInst = new THREE.InstancedMesh(anchorLightGeo, boatAnchorLightMat, boats.length);

    boatHullInst.castShadow = true;
    boatHullInst.receiveShadow = true;
    boatCabinInst.castShadow = true;
    boatHullInst.name = 'MarinaBoats_Hull';
    boatStripeInst.name = 'MarinaBoats_Stripe';
    boatDeckInst.name = 'MarinaBoats_Deck';
    boatCabinInst.name = 'MarinaBoats_Cabin';
    boatGlassInst.name = 'MarinaBoats_Glass';
    boatAnchorLightInst.name = 'MarinaBoats_Lights';

    for (let i = 0; i < boats.length; i++) {
      boatHullInst.setColorAt(i, boats[i].hullColor);
      boatStripeInst.setColorAt(i, boats[i].stripeColor);
      if (boats[i].hasMast) mastBoatIndices.push(i);
    }
    if (boatHullInst.instanceColor) boatHullInst.instanceColor.needsUpdate = true;
    if (boatStripeInst.instanceColor) boatStripeInst.instanceColor.needsUpdate = true;

    group.add(boatHullInst, boatStripeInst, boatDeckInst, boatCabinInst, boatGlassInst, boatAnchorLightInst);

    if (mastBoatIndices.length > 0) {
      boatMastInst = new THREE.InstancedMesh(mastGeo, steelMat, mastBoatIndices.length);
      boatMastInst.castShadow = true;
      boatMastInst.name = 'MarinaBoats_Masts';
      group.add(boatMastInst);
    }
  }

  const bobDummy = new THREE.Object3D();
  const updateBoats = (elapsed: number) => {
    if (!boatHullInst || !boatStripeInst || !boatDeckInst || !boatCabinInst || !boatGlassInst || !boatAnchorLightInst) {
      return;
    }
    let mastCursor = 0;
    for (let i = 0; i < boats.length; i++) {
      const b = boats[i];
      const bobY = Math.sin(elapsed * 1.35 + b.phase) * 0.08;
      const roll = Math.sin(elapsed * 1.1 + b.phase * 1.3) * 0.045;
      const pitch = Math.cos(elapsed * 0.95 + b.phase) * 0.025;

      bobDummy.position.set(b.x, b.baseY + bobY, b.z);
      bobDummy.rotation.set(pitch, b.yaw, roll);
      bobDummy.scale.setScalar(b.scale);
      bobDummy.updateMatrix();

      boatHullInst.setMatrixAt(i, bobDummy.matrix);
      boatStripeInst.setMatrixAt(i, bobDummy.matrix);
      boatDeckInst.setMatrixAt(i, bobDummy.matrix);
      boatCabinInst.setMatrixAt(i, bobDummy.matrix);
      boatGlassInst.setMatrixAt(i, bobDummy.matrix);
      boatAnchorLightInst.setMatrixAt(i, bobDummy.matrix);
      if (b.hasMast && boatMastInst) {
        boatMastInst.setMatrixAt(mastCursor++, bobDummy.matrix);
      }
    }
    boatHullInst.instanceMatrix.needsUpdate = true;
    boatStripeInst.instanceMatrix.needsUpdate = true;
    boatDeckInst.instanceMatrix.needsUpdate = true;
    boatCabinInst.instanceMatrix.needsUpdate = true;
    boatGlassInst.instanceMatrix.needsUpdate = true;
    boatAnchorLightInst.instanceMatrix.needsUpdate = true;
    if (boatMastInst) boatMastInst.instanceMatrix.needsUpdate = true;
  };

  // Initialize boat transforms immediately
  updateBoats(0);

  return {
    group,
    detailCount,
    update(elapsed: number, nightFactor: number) {
      busAdBacklightMat.emissiveIntensity = 0.22 + nightFactor * 1.5;
      pierLampGlowMat.emissiveIntensity = 0.15 + nightFactor * 2.2;
      boatAnchorLightMat.emissiveIntensity = 0.15 + nightFactor * 2.4;

      // Harbor navigation beacons pulse cleanly
      const pulse = 0.45 + 0.55 * Math.max(0, Math.sin(elapsed * 2.4));
      beaconRedMat.emissiveIntensity = (0.7 + nightFactor * 1.9) * pulse;
      beaconGreenMat.emissiveIntensity = (0.7 + nightFactor * 1.9) * (1.2 - pulse * 0.7);

      if (boats.length > 0) {
        updateBoats(elapsed);
      }
    },
    dispose() {
      disposableGeos.forEach((g) => g.dispose());
      disposableMats.forEach((m) => m.dispose());
      disposableTex.forEach((t) => t.dispose());
    },
  };
}

function resampleLine(pts: Vec2[], maxStep: number): Vec2[] {
  if (pts.length < 2) return pts;
  const out: Vec2[] = [pts[0]];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const d = Math.hypot(b.x - a.x, b.z - a.z);
    const steps = Math.max(1, Math.ceil(d / maxStep));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      out.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
    }
  }
  return out;
}

/** Builds a solid 3D linear pier deck (top surface + left/right fascia beams) with verified outward normals. */
function appendPierDeckRibbon(
  buf: MeshBatch,
  pts: Vec2[],
  halfW: number,
  topYs: number[],
  thickness: number
): void {
  const n = pts.length;
  if (n < 2) return;

  const normals: Vec2[] = new Array(n);
  const dists: number[] = new Array(n);
  let distAcc = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0) distAcc += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    dists[i] = distAcc;
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(n - 1, i + 1)];
    const dx = next.x - prev.x;
    const dz = next.z - prev.z;
    const len = Math.hypot(dx, dz) || 1;
    normals[i] = { x: -dz / len, z: dx / len };
  }

  // 1. Top deck (+Y normal: (a, b, c, b, d, c) where a is -halfW, b is +halfW)
  const topBase = buf.pos.length / 3;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const nm = normals[i];
    const y = topYs[i];
    buf.pos.push(
      p.x - nm.x * halfW, y, p.z - nm.z * halfW,
      p.x + nm.x * halfW, y, p.z + nm.z * halfW
    );
    buf.norm.push(0, 1, 0, 0, 1, 0);
    buf.uv.push(0, dists[i] * 0.45, halfW * 0.9, dists[i] * 0.45);
    if (i < n - 1) {
      const a = topBase + i * 2;
      buf.idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }

  // 2. Left fascia (+N outward)
  const leftBase = buf.pos.length / 3;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const nm = normals[i];
    const yTop = topYs[i];
    const yBot = yTop - thickness;
    const lx = p.x + nm.x * halfW;
    const lz = p.z + nm.z * halfW;
    buf.pos.push(lx, yBot, lz, lx, yTop, lz);
    buf.norm.push(nm.x, 0, nm.z, nm.x, 0, nm.z);
    buf.uv.push(dists[i] * 0.45, 0, dists[i] * 0.45, 0.35);
    if (i < n - 1) {
      const a = leftBase + i * 2;
      buf.idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }
  }

  // 3. Right fascia (-N outward)
  const rightBase = buf.pos.length / 3;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const nm = normals[i];
    const yTop = topYs[i];
    const yBot = yTop - thickness;
    const rx = p.x - nm.x * halfW;
    const rz = p.z - nm.z * halfW;
    buf.pos.push(rx, yBot, rz, rx, yTop, rz);
    buf.norm.push(-nm.x, 0, -nm.z, -nm.x, 0, -nm.z);
    buf.uv.push(dists[i] * 0.45, 0, dists[i] * 0.45, 0.35);
    if (i < n - 1) {
      const a = rightBase + i * 2;
      buf.idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
}

/** Builds a trapezoidal armored stone breakwater/groyne embankment along a polyline. */
function appendTrapezoidEmbankment(
  buf: MeshBatch,
  pts: Vec2[],
  baseWidth: number,
  topAboveWater: number,
  depthBelowWater: number,
  getWaterY: (x: number, z: number) => number
): void {
  const n = pts.length;
  if (n < 2) return;
  const halfBot = baseWidth * 0.5;
  const halfTop = baseWidth * 0.32;

  const normals: Vec2[] = new Array(n);
  const dists: number[] = new Array(n);
  let distAcc = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0) distAcc += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    dists[i] = distAcc;
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(n - 1, i + 1)];
    const dx = next.x - prev.x;
    const dz = next.z - prev.z;
    const len = Math.hypot(dx, dz) || 1;
    normals[i] = { x: -dz / len, z: dx / len };
  }

  // Flat top crest (+Y)
  const topBase = buf.pos.length / 3;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const nm = normals[i];
    const yTop = getWaterY(p.x, p.z) + topAboveWater;
    buf.pos.push(
      p.x - nm.x * halfTop, yTop, p.z - nm.z * halfTop,
      p.x + nm.x * halfTop, yTop, p.z + nm.z * halfTop
    );
    buf.norm.push(0, 1, 0, 0, 1, 0);
    buf.uv.push(0, dists[i] * 0.25, 1, dists[i] * 0.25);
    if (i < n - 1) {
      const a = topBase + i * 2;
      buf.idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }

  // Left sloped armor face (+N, +Y)
  const leftBase = buf.pos.length / 3;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const nm = normals[i];
    const wy = getWaterY(p.x, p.z);
    const yTop = wy + topAboveWater;
    const yBot = wy - depthBelowWater;
    buf.pos.push(
      p.x + nm.x * halfBot, yBot, p.z + nm.z * halfBot,
      p.x + nm.x * halfTop, yTop, p.z + nm.z * halfTop
    );
    const nLen = Math.hypot(nm.x, 0.55, nm.z) || 1;
    buf.norm.push(nm.x / nLen, 0.55 / nLen, nm.z / nLen, nm.x / nLen, 0.55 / nLen, nm.z / nLen);
    buf.uv.push(dists[i] * 0.25, 0, dists[i] * 0.25, 1);
    if (i < n - 1) {
      const a = leftBase + i * 2;
      buf.idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }
  }

  // Right sloped armor face (-N, +Y)
  const rightBase = buf.pos.length / 3;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const nm = normals[i];
    const wy = getWaterY(p.x, p.z);
    const yTop = wy + topAboveWater;
    const yBot = wy - depthBelowWater;
    buf.pos.push(
      p.x - nm.x * halfBot, yBot, p.z - nm.z * halfBot,
      p.x - nm.x * halfTop, yTop, p.z - nm.z * halfTop
    );
    const nLen = Math.hypot(nm.x, 0.55, nm.z) || 1;
    buf.norm.push(-nm.x / nLen, 0.55 / nLen, -nm.z / nLen, -nm.x / nLen, 0.55 / nLen, -nm.z / nLen);
    buf.uv.push(dists[i] * 0.25, 0, dists[i] * 0.25, 1);
    if (i < n - 1) {
      const a = rightBase + i * 2;
      buf.idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
}

/** Builds a solid extruded polygon deck/quay with flat +Y top cap and outward perimeter quay walls. */
function appendExtrudedPolygonDeck(
  buf: MeshBatch,
  outer: Vec2[],
  yBot: number,
  yTop: number
): void {
  const flat: number[] = [];
  for (const p of outer) flat.push(p.x, p.z);
  const tris = earcut(flat, [], 2);
  if (tris.length > 0) {
    const base = buf.pos.length / 3;
    for (const p of outer) {
      buf.pos.push(p.x, yTop, p.z);
      buf.norm.push(0, 1, 0);
      buf.uv.push(p.x * 0.22, p.z * 0.22);
    }
    for (let t = 0; t < tris.length; t += 3) {
      buf.idx.push(base + tris[t], base + tris[t + 2], base + tris[t + 1]);
    }
  }

  for (let i = 0; i < outer.length; i++) {
    const a = outer[i];
    const c = outer[(i + 1) % outer.length];
    const dx = c.x - a.x;
    const dz = c.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.2) continue;
    const nx = -dz / len;
    const nz = dx / len;
    const vb = buf.pos.length / 3;
    buf.pos.push(a.x, yBot, a.z, c.x, yBot, c.z, c.x, yTop, c.z, a.x, yTop, a.z);
    for (let k = 0; k < 4; k++) buf.norm.push(nx, 0, nz);
    buf.uv.push(0, 0, len * 0.22, 0, len * 0.22, 1, 0, 1);
    buf.idx.push(vb, vb + 1, vb + 2, vb, vb + 2, vb + 3);
  }
}

function appendFlatLineQuad(
  buf: MeshBatch,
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

function batchToGeo(batch: MeshBatch): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(batch.pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(batch.norm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(batch.uv, 2));
  g.setIndex(batch.idx);
  return g;
}

function createBusSignTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 320;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#1d4ed8';
  ctx.fillRect(0, 0, 256, 320);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 14;
  ctx.strokeRect(12, 12, 232, 296);

  // Simple stylized bus icon
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(62, 54, 132, 118);
  ctx.fillStyle = '#1d4ed8';
  ctx.fillRect(76, 70, 104, 54);
  ctx.fillStyle = '#fde047';
  ctx.fillRect(76, 140, 22, 14);
  ctx.fillRect(158, 140, 22, 14);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(74, 172, 20, 16);
  ctx.fillRect(162, 172, 20, 16);

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 64px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('BUS', 128, 252);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createBusTimetableTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 384;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, 256, 384);
  ctx.fillStyle = '#1d4ed8';
  ctx.fillRect(0, 0, 256, 56);
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 26px sans-serif';
  ctx.fillText('TRANSIT MAP', 28, 38);

  // Stylized route diagram & schedule lines
  ctx.strokeStyle = '#ef4444';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(28, 110);
  ctx.lineTo(130, 110);
  ctx.lineTo(222, 165);
  ctx.stroke();

  ctx.strokeStyle = '#10b981';
  ctx.beginPath();
  ctx.moveTo(32, 180);
  ctx.lineTo(140, 140);
  ctx.lineTo(220, 105);
  ctx.stroke();

  ctx.fillStyle = '#334155';
  for (let y = 225; y < 360; y += 22) {
    ctx.fillRect(24, y, 52, 10);
    ctx.fillRect(92, y, 136, 10);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createPierPlankTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#8b6a4b';
  ctx.fillRect(0, 0, 256, 256);

  for (let y = 0; y < 256; y += 32) {
    const shade = 128 + ((y * 37) % 28);
    ctx.fillStyle = `rgb(${shade}, ${Math.round(shade * 0.78)}, ${Math.round(shade * 0.56)})`;
    ctx.fillRect(0, y + 2, 256, 29);
    ctx.fillStyle = '#4a3624';
    ctx.fillRect(0, y, 256, 2);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createBreakwaterStoneTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#737980';
  ctx.fillRect(0, 0, 256, 256);
  const rng = createRng(99123);
  for (let i = 0; i < 140; i++) {
    const x = rng() * 256;
    const y = rng() * 256;
    const r = 10 + rng() * 22;
    const v = 95 + Math.floor(rng() * 55);
    ctx.fillStyle = `rgb(${v}, ${v + 2}, ${v + 4})`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(30,36,42,0.45)';
    ctx.lineWidth = 2;
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createBeaconTowerTexture(stripeHex: string): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  for (let i = 0; i < 4; i++) {
    ctx.fillStyle = i % 2 === 0 ? stripeHex : '#f8fafc';
    ctx.fillRect(0, i * 64, 128, 64);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
