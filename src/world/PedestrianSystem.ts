import * as THREE from 'three';
import { MapWorldData, RoadSegmentData, Vec2 } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { WorldSurfaceMap } from './RoadMask';
import { clamp, createRng, distToSegmentSq, hashString, lerp, polygonCentroid } from '../utils/math';

export interface PedestrianSystemHandle {
  group: THREE.Group;
  count: number;
  update: (
    dt: number,
    focusPos: THREE.Vector3,
    carPos: THREE.Vector3,
    carVel: THREE.Vector3,
    carSpeedKmh: number
  ) => void;
  /** Positions of pedestrians currently walking across a crosswalk (live traffic yields to them). */
  getCrossingPedestrians: () => ReadonlyArray<{ x: number; z: number }>;
  /** Pedestrians within r metres of (x, z) (for crowd ambience). */
  countNear: (x: number, z: number, r: number) => number;
  /** Lets curb-waiting pedestrians ask whether NPC traffic is about to pass the crosswalk. */
  setVehicleProbe: (probe: ((x: number, z: number) => boolean) | null) => void;
  dispose: () => void;
}

interface SidewalkPath {
  roadId: string;
  side: number; // +1 left, -1 right, 0 footway center
  pts: Vec2[];
  cumDist: Float64Array;
  totalLen: number;
  isFootway: boolean;
  urbanDensity: number; // 0 (rural) .. 1 (busy downtown)
}

interface CrosswalkLink {
  roadId: string;
  cx: number;
  cz: number;
  nx: number;
  nz: number;
  startLeft: Vec2;
  startRight: Vec2;
  leftPathIdx: number;
  leftDist: number;
  rightPathIdx: number;
  rightDist: number;
}

interface PedestrianAgent {
  state: 'sidewalk' | 'wait_curb' | 'crossing';
  pathIdx: number;
  dist: number;
  dir: 1 | -1;
  latJitter: number; // subtle lane offset on sidewalk so walkers pass cleanly
  speed: number;
  phase: number;
  heightScale: number;
  widthScale: number;

  // Crosswalk transition state
  crossIdx: number;
  crossT: number; // 0..1 across zebra stripes
  crossFromLeft: boolean;
  waitTimer: number;
  crossCooldown: number;

  // Live world transform
  x: number;
  y: number;
  z: number;
  yaw: number;
}

const SKIN_TONES = ['#f2cbb0', '#e3b393', '#c8926d', '#9e6b4c', '#f5d7c1', '#b47d58'];
const HAIR_TONES = ['#1b1613', '#2e221b', '#4d3524', '#7a5838', '#b89b6d', '#8e9299'];
const TOP_COLORS = [
  '#1e3a5f', // navy jacket
  '#374151', // charcoal coat
  '#991b1b', // burgundy
  '#d6cfc2', // beige trench
  '#1f4d3a', // forest green
  '#2563eb', // cobalt sweater
  '#e2e8f0', // off-white shirt
  '#7c2d12', // rust/terracotta
  '#334155', // slate
  '#a16207', // ochre/mustard
  '#0f766e', // teal
  '#18181b', // black jacket
  '#be185d', // berry
  '#4f46e5', // indigo
];
const PANTS_COLORS = ['#1e2430', '#272c35', '#1d3557', '#3f3a34', '#4b5563', '#2c3e50'];

/**
 * Builds an animated, GPU-instanced pedestrian crowd system:
 * - Density adapts automatically to real OSM urban activity (buildings, shops, bus stops, crossings):
 *   crowded downtown & retail boulevards get lively crowds; rural countryside roads get very few walkers.
 * - Pedestrians walk smoothly along raised sidewalks & footways and naturally cross streets at real
 *   OSM pedestrian crosswalks, pausing at the curb when the player's vehicle approaches fast.
 */
export function buildPedestrianSystem(
  worldData: MapWorldData,
  heightfield: Heightfield,
  surfaceMap: WorldSurfaceMap,
  sizeMeters: number,
  maxPedestrians = 200
): PedestrianSystemHandle {
  const group = new THREE.Group();
  group.name = 'PedestrianCrowd';

  const rng = createRng(hashString(worldData.placeName) + 91823);
  const halfBound = sizeMeters * 0.5 - 12;

  // 1. Precompute urban activity points (buildings, shops, bus stops, crossings) for spatial density scoring
  const buildingPoints = worldData.buildings.map((b) => {
    const c = polygonCentroid(b.outer);
    return { x: c.x, z: c.z, weight: b.height >= 12 ? 1.8 : 1.0 };
  });
  const shopPoints = (worldData.shops ?? []).map((s) => ({ x: s.x, z: s.z }));
  const busPoints = (worldData.busStops ?? []).map((b) => ({ x: b.x, z: b.z }));
  const crossingPoints = worldData.crossings ?? [];

  const computeUrbanDensity = (x: number, z: number, road: RoadSegmentData): number => {
    let score = 0;

    // Count buildings within 60m
    const bRadSq = 60 * 60;
    for (let i = 0; i < buildingPoints.length; i++) {
      const dx = buildingPoints[i].x - x;
      const dz = buildingPoints[i].z - z;
      if (dx * dx + dz * dz <= bRadSq) {
        score += buildingPoints[i].weight * 0.11;
      }
    }

    // Shops & cafes strongly attract foot traffic!
    const sRadSq = 55 * 55;
    for (let i = 0; i < shopPoints.length; i++) {
      const dx = shopPoints[i].x - x;
      const dz = shopPoints[i].z - z;
      if (dx * dx + dz * dz <= sRadSq) {
        score += 0.34;
      }
    }

    // Bus stops & crosswalks attract waiting/walking commuters
    for (let i = 0; i < busPoints.length; i++) {
      const dx = busPoints[i].x - x;
      const dz = busPoints[i].z - z;
      if (dx * dx + dz * dz <= 45 * 45) score += 0.28;
    }
    for (let i = 0; i < crossingPoints.length; i++) {
      const dx = crossingPoints[i].x - x;
      const dz = crossingPoints[i].z - z;
      if (dx * dx + dz * dz <= 38 * 38) score += 0.18;
    }

    // Road class modifier
    if (road.type === 'footway') score *= 1.35;
    else if (road.type === 'secondary' || road.type === 'tertiary' || road.type === 'primary') score *= 1.15;
    else if (road.type === 'service' || road.type === 'track') score *= 0.45;

    return clamp(score, 0, 1.8);
  };

  // 2. Build sidewalk & footway walking paths
  const paths: SidewalkPath[] = [];
  const drivableRoads = worldData.roads.filter(
    (r) => r.type !== 'footway' && r.type !== 'track' && r.points.length >= 2
  );

  // Asphalt of every drivable road, for cutting sidewalk paths at junctions (geometric, so a
  // sidewalk next to its own road is never mistaken for being on the road)
  const asphaltCell = 12;
  const asphaltGrid = new Map<number, Array<{ road: RoadSegmentData; a: Vec2; b: Vec2; r2: number }>>();
  const aKey = (cx: number, cz: number) => (cx + 2000) * 5000 + (cz + 2000);
  for (const r of drivableRoads) {
    const hw = r.width * 0.5 + 0.2;
    for (let i = 0; i < r.points.length - 1; i++) {
      const a = r.points[i];
      const b = r.points[i + 1];
      for (let cz = Math.floor((Math.min(a.z, b.z) - hw) / asphaltCell); cz <= Math.floor((Math.max(a.z, b.z) + hw) / asphaltCell); cz++) {
        for (let cx = Math.floor((Math.min(a.x, b.x) - hw) / asphaltCell); cx <= Math.floor((Math.max(a.x, b.x) + hw) / asphaltCell); cx++) {
          const k = aKey(cx, cz);
          let l = asphaltGrid.get(k);
          if (!l) {
            l = [];
            asphaltGrid.set(k, l);
          }
          l.push({ road: r, a, b, r2: hw * hw });
        }
      }
    }
  }
  const onOtherAsphalt = (x: number, z: number, self: RoadSegmentData): boolean => {
    const l = asphaltGrid.get(aKey(Math.floor(x / asphaltCell), Math.floor(z / asphaltCell)));
    if (!l) return false;
    for (const s of l) {
      if (s.road === self) continue;
      if (distToSegmentSq(x, z, s.a.x, s.a.z, s.b.x, s.b.z).distSq < s.r2) return true;
    }
    return false;
  };

  const buildOffsetPath = (road: RoadSegmentData, latOffset: number, side: number, isFootway: boolean) => {
    // Walk the offset line in <=1.5 m steps. Sidewalk paths are cut wherever they would cross
    // another road's asphalt (junctions), so people turn at corners and cross only at crosswalks.
    // Footways are kept whole: OSM footway=crossing ways ARE the crosswalks.
    const pts = road.points;
    let run: Vec2[] = [];
    const flush = () => {
      if (run.length >= 2) pushPath(road, run, side, isFootway);
      run = [];
    };
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const l = Math.hypot(dx, dz);
      if (l < 1e-3) continue;
      const nx = -dz / l;
      const nz = dx / l;
      const steps = Math.max(1, Math.ceil(l / 1.5));
      for (let k = i === 0 ? 0 : 1; k <= steps; k++) {
        const t = k / steps;
        const wx = a.x + dx * t + nx * latOffset;
        const wz = a.z + dz * t + nz * latOffset;
        let ok = Math.abs(wx) <= halfBound && Math.abs(wz) <= halfBound;
        if (ok) {
          const flags = surfaceMap.getFlagsAt(wx, wz);
          if (flags & (WorldSurfaceMap.FLAG_SEA | WorldSurfaceMap.FLAG_WATER)) ok = false;
          else if (!isFootway && onOtherAsphalt(wx, wz, road)) ok = false;
        }
        if (ok) run.push({ x: wx, z: wz });
        else flush();
      }
    }
    flush();
  };

  const pushPath = (road: RoadSegmentData, rawPts: Vec2[], side: number, isFootway: boolean) => {
    if (rawPts.length < 2) return;

    const cumDist = new Float64Array(rawPts.length);
    for (let i = 1; i < rawPts.length; i++) {
      cumDist[i] = cumDist[i - 1] + Math.hypot(rawPts[i].x - rawPts[i - 1].x, rawPts[i].z - rawPts[i - 1].z);
    }
    const totalLen = cumDist[rawPts.length - 1];
    if (totalLen < 8) return;

    // Sample urban density along 3 points of the path and average
    const p0 = rawPts[0];
    const pMid = rawPts[Math.floor(rawPts.length * 0.5)];
    const pEnd = rawPts[rawPts.length - 1];
    const dScore =
      (computeUrbanDensity(p0.x, p0.z, road) +
        computeUrbanDensity(pMid.x, pMid.z, road) +
        computeUrbanDensity(pEnd.x, pEnd.z, road)) /
      3;

    // Skip barren rural highways with zero buildings nearby
    if (dScore < 0.04) return;

    paths.push({
      roadId: road.id,
      side,
      pts: rawPts,
      cumDist,
      totalLen,
      isFootway,
      urbanDensity: dScore,
    });
  };

  for (const road of worldData.roads) {
    if (road.points.length < 2) continue;
    if (road.type === 'motorway' || road.type === 'trunk' || road.isBridge || road.isRoundabout) continue;

    if (road.type === 'footway') {
      buildOffsetPath(road, 0, 0, true);
    } else if (road.type !== 'track') {
      const halfW = road.width * 0.5;
      const swCenter = halfW + Math.max(0.75, road.sidewalkWidth * 0.5);
      if (road.sidewalkLeft) buildOffsetPath(road, swCenter, 1, false);
      if (road.sidewalkRight) buildOffsetPath(road, -swCenter, -1, false);
    }
  }

  if (paths.length === 0) {
    return { group, count: 0, update: () => {}, getCrossingPedestrians: () => [], countNear: () => 0, setVehicleProbe: () => {}, dispose: () => {} };
  }

  // 3. Build crosswalk links from real OSM `highway=crossing` nodes connecting left & right sidewalks!
  const crosswalks: CrosswalkLink[] = [];
  const pathCrossings = new Map<number, Array<{ crossIdx: number; distOnPath: number; isLeft: boolean }>>();

  const findPathByRoadAndSide = (roadId: string, side: number): number => {
    for (let i = 0; i < paths.length; i++) {
      if (paths[i].roadId === roadId && paths[i].side === side) return i;
    }
    return -1;
  };

  const projectOntoPath = (path: SidewalkPath, x: number, z: number): { dist: number; distSq: number } => {
    let bestDistSq = Infinity;
    let bestS = 0;
    for (let i = 0; i < path.pts.length - 1; i++) {
      const a = path.pts[i];
      const b = path.pts[i + 1];
      const hit = distToSegmentSq(x, z, a.x, a.z, b.x, b.z);
      if (hit.distSq < bestDistSq) {
        bestDistSq = hit.distSq;
        const segLen = path.cumDist[i + 1] - path.cumDist[i];
        bestS = path.cumDist[i] + hit.t * segLen;
      }
    }
    return { dist: bestS, distSq: bestDistSq };
  };

  for (const cr of crossingPoints) {
    if (Math.abs(cr.x) > halfBound || Math.abs(cr.z) > halfBound) continue;
    let bestRoad: RoadSegmentData | null = null;
    let bestDistSq = 12 * 12;
    let bestCx = cr.x;
    let bestCz = cr.z;
    let bestNx = 0;
    let bestNz = 1;

    for (const r of drivableRoads) {
      if (!r.sidewalkLeft || !r.sidewalkRight) continue;
      for (let i = 0; i < r.points.length - 1; i++) {
        const a = r.points[i];
        const b = r.points[i + 1];
        const hit = distToSegmentSq(cr.x, cr.z, a.x, a.z, b.x, b.z);
        if (hit.distSq < bestDistSq) {
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const len = Math.hypot(dx, dz);
          if (len < 0.5) continue;
          bestDistSq = hit.distSq;
          bestRoad = r;
          bestCx = hit.cx;
          bestCz = hit.cz;
          bestNx = -dz / len;
          bestNz = dx / len;
        }
      }
    }
    if (!bestRoad) continue;

    const leftIdx = findPathByRoadAndSide(bestRoad.id, 1);
    const rightIdx = findPathByRoadAndSide(bestRoad.id, -1);
    if (leftIdx < 0 || rightIdx < 0) continue;

    const swOff = bestRoad.width * 0.5 + Math.max(0.75, bestRoad.sidewalkWidth * 0.5);
    const startLeft = { x: bestCx + bestNx * swOff, z: bestCz + bestNz * swOff };
    const startRight = { x: bestCx - bestNx * swOff, z: bestCz - bestNz * swOff };

    const pL = projectOntoPath(paths[leftIdx], startLeft.x, startLeft.z);
    const pR = projectOntoPath(paths[rightIdx], startRight.x, startRight.z);
    if (pL.distSq > 9 * 9 || pR.distSq > 9 * 9) continue;

    const cIdx = crosswalks.length;
    crosswalks.push({
      roadId: bestRoad.id,
      cx: bestCx,
      cz: bestCz,
      nx: bestNx,
      nz: bestNz,
      startLeft,
      startRight,
      leftPathIdx: leftIdx,
      leftDist: pL.dist,
      rightPathIdx: rightIdx,
      rightDist: pR.dist,
    });

    const addMap = (pIdx: number, distOnPath: number, isLeft: boolean) => {
      let arr = pathCrossings.get(pIdx);
      if (!arr) {
        arr = [];
        pathCrossings.set(pIdx, arr);
      }
      arr.push({ crossIdx: cIdx, distOnPath, isLeft });
    };
    addMap(leftIdx, pL.dist, true);
    addMap(rightIdx, pR.dist, false);
  }

  // 4. Determine total crowd count organically from the area's overall urban density!
  // Busy downtown -> up to maxPedestrians; small town -> moderate; rural countryside -> sparse!
  let totalWeightedLen = 0;
  const pathWeights = new Float64Array(paths.length);
  for (let i = 0; i < paths.length; i++) {
    // Non-linear density weight so crowded shopping streets attract dramatically more people than quiet alleys
    const w = paths[i].totalLen * Math.pow(paths[i].urbanDensity, 1.45);
    pathWeights[i] = w;
    totalWeightedLen += w;
  }

  // ~1 pedestrian per 52 density-weighted meters of sidewalk, capped smoothly between 6 and maxPedestrians
  const targetCount =
    totalWeightedLen < 120
      ? Math.min(10, Math.floor(totalWeightedLen / 28))
      : clamp(Math.round(totalWeightedLen / 52), 8, maxPedestrians);

  if (targetCount <= 0) {
    return { group, count: 0, update: () => {}, getCrossingPedestrians: () => [], countNear: () => 0, setVehicleProbe: () => {}, dispose: () => {} };
  }

  // Helper to evaluate (x, z, yaw) at arc distance `s` on a SidewalkPath
  const samplePath = (
    path: SidewalkPath,
    s: number,
    dir: 1 | -1,
    latJitter: number
  ): { x: number; z: number; yaw: number } => {
    const clampedS = clamp(s, 0, path.totalLen);
    let idx = 0;
    // Binary search on cumDist
    let lo = 0;
    let hi = path.pts.length - 2;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (path.cumDist[mid + 1] < clampedS) lo = mid + 1;
      else hi = mid - 1;
    }
    idx = clamp(lo, 0, path.pts.length - 2);
    const segLen = Math.max(1e-5, path.cumDist[idx + 1] - path.cumDist[idx]);
    const t = clamp((clampedS - path.cumDist[idx]) / segLen, 0, 1);
    const a = path.pts[idx];
    const b = path.pts[idx + 1];
    const ux = (b.x - a.x) / segLen;
    const uz = (b.z - a.z) / segLen;
    const nx = -uz;
    const nz = ux;
    return {
      x: a.x + (b.x - a.x) * t + nx * latJitter,
      z: a.z + (b.z - a.z) * t + nz * latJitter,
      yaw: Math.atan2(ux * dir, uz * dir),
    };
  };

  const getGroundY = (x: number, z: number, onCrosswalk: boolean): number => {
    const base = heightfield.getHeight(x, z);
    if (onCrosswalk) return base + 0.16;
    const flags = surfaceMap.getFlagsAt(x, z);
    if (flags & WorldSurfaceMap.FLAG_SIDEWALK) return base + 0.46;
    if (flags & WorldSurfaceMap.FLAG_ROAD) return base + 0.16;
    return base + 0.14;
  };

  // Spawn pedestrians weighted by urban density
  const agents: PedestrianAgent[] = [];
  for (let i = 0; i < targetCount; i++) {
    let pick = rng() * totalWeightedLen;
    let chosenIdx = 0;
    for (let pi = 0; pi < paths.length; pi++) {
      pick -= pathWeights[pi];
      if (pick <= 0) {
        chosenIdx = pi;
        break;
      }
    }
    const p = paths[chosenIdx];
    const dist = rng() * p.totalLen;
    const dir: 1 | -1 = rng() < 0.5 ? 1 : -1;
    const latJitter = (rng() - 0.5) * 0.52;
    const pos = samplePath(p, dist, dir, latJitter);
    const y = getGroundY(pos.x, pos.z, false);

    agents.push({
      state: 'sidewalk',
      pathIdx: chosenIdx,
      dist,
      dir,
      latJitter,
      speed: 1.15 + rng() * 0.55,
      phase: rng() * Math.PI * 2,
      heightScale: 0.90 + rng() * 0.17,
      widthScale: 0.92 + rng() * 0.16,
      crossIdx: -1,
      crossT: 0,
      crossFromLeft: true,
      waitTimer: 0,
      crossCooldown: rng() * 6,
      x: pos.x,
      y,
      z: pos.z,
      yaw: pos.yaw,
    });
  }

  // 5. Build 7 GPU-instanced articulated limb meshes (fast, 7 draw calls total for up to 200 animated pedestrians!)
  const skinMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.72 });
  const hairMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.86 });
  const topMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.80 });
  const pantsMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.86 });

  const headGeo = new THREE.SphereGeometry(0.125, 10, 8);
  const hairGeo = new THREE.SphereGeometry(0.132, 10, 7, 0, Math.PI * 2, 0, Math.PI * 0.58);
  const torsoGeo = new THREE.BoxGeometry(0.38, 0.54, 0.21);
  // Arm geometry pivoted at shoulder (origin at top)
  const armGeo = new THREE.BoxGeometry(0.105, 0.48, 0.11);
  armGeo.translate(0, -0.24, 0);
  // Leg geometry pivoted at hip (origin at top)
  const legGeo = new THREE.BoxGeometry(0.14, 0.82, 0.16);
  legGeo.translate(0, -0.41, 0);

  const count = agents.length;
  const headInst = new THREE.InstancedMesh(headGeo, skinMat, count);
  const hairInst = new THREE.InstancedMesh(hairGeo, hairMat, count);
  const torsoInst = new THREE.InstancedMesh(torsoGeo, topMat, count);
  const leftArmInst = new THREE.InstancedMesh(armGeo, topMat, count);
  const rightArmInst = new THREE.InstancedMesh(armGeo, topMat, count);
  const leftLegInst = new THREE.InstancedMesh(legGeo, pantsMat, count);
  const rightLegInst = new THREE.InstancedMesh(legGeo, pantsMat, count);

  const allInst = [headInst, hairInst, torsoInst, leftArmInst, rightArmInst, leftLegInst, rightLegInst];
  const names = ['PedHeads', 'PedHair', 'PedTorsos', 'PedLeftArms', 'PedRightArms', 'PedLeftLegs', 'PedRightLegs'];
  allInst.forEach((inst, idx) => {
    inst.name = names[idx];
    inst.castShadow = idx === 2 || idx === 5 || idx === 6;
    inst.receiveShadow = true;
    inst.frustumCulled = false; // pedestrians move across the map!
    group.add(inst);
  });

  // Assign varied skin, hair, clothing & trousers per pedestrian
  const tmpColor = new THREE.Color();
  for (let i = 0; i < count; i++) {
    tmpColor.set(SKIN_TONES[Math.floor(rng() * SKIN_TONES.length)]);
    headInst.setColorAt(i, tmpColor);

    tmpColor.set(HAIR_TONES[Math.floor(rng() * HAIR_TONES.length)]);
    hairInst.setColorAt(i, tmpColor);

    tmpColor.set(TOP_COLORS[Math.floor(rng() * TOP_COLORS.length)]);
    torsoInst.setColorAt(i, tmpColor);
    leftArmInst.setColorAt(i, tmpColor);
    rightArmInst.setColorAt(i, tmpColor);

    tmpColor.set(PANTS_COLORS[Math.floor(rng() * PANTS_COLORS.length)]);
    leftLegInst.setColorAt(i, tmpColor);
    rightLegInst.setColorAt(i, tmpColor);
  }
  allInst.forEach((inst) => {
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
  });

  const dummy = new THREE.Object3D();
  const qYaw = new THREE.Quaternion();
  const qSwing = new THREE.Quaternion();
  const yAxis = new THREE.Vector3(0, 1, 0);
  const xAxis = new THREE.Vector3(1, 0, 0);

  const writeAgentMatrices = (i: number, a: PedestrianAgent, swingAngle: number, bob: number) => {
    const hs = a.heightScale;
    const ws = a.widthScale;
    const sinY = Math.sin(a.yaw);
    const cosY = Math.cos(a.yaw);
    // Local +X (character left) in world XZ is (cosY, -sinY)
    const lx = cosY;
    const lz = -sinY;
    const hipY = a.y + 0.82 * hs + bob;
    const shoulderY = a.y + 1.32 * hs + bob;
    const headY = a.y + 1.54 * hs + bob;

    qYaw.setFromAxisAngle(yAxis, a.yaw);

    // Torso
    dummy.position.set(a.x, a.y + 1.09 * hs + bob, a.z);
    dummy.quaternion.copy(qYaw);
    dummy.scale.set(ws, hs, ws);
    dummy.updateMatrix();
    torsoInst.setMatrixAt(i, dummy.matrix);

    // Head
    dummy.position.set(a.x, headY, a.z);
    dummy.scale.set(ws, hs, ws);
    dummy.updateMatrix();
    headInst.setMatrixAt(i, dummy.matrix);

    // Hair
    dummy.position.set(a.x, headY + 0.02 * hs, a.z);
    dummy.updateMatrix();
    hairInst.setMatrixAt(i, dummy.matrix);

    // Left Arm (swings opposite to left leg)
    const armOff = 0.245 * ws;
    qSwing.setFromAxisAngle(xAxis, -swingAngle * 0.82);
    dummy.position.set(a.x + lx * armOff, shoulderY, a.z + lz * armOff);
    dummy.quaternion.copy(qYaw).multiply(qSwing);
    dummy.scale.set(ws, hs, ws);
    dummy.updateMatrix();
    leftArmInst.setMatrixAt(i, dummy.matrix);

    // Right Arm
    qSwing.setFromAxisAngle(xAxis, swingAngle * 0.82);
    dummy.position.set(a.x - lx * armOff, shoulderY, a.z - lz * armOff);
    dummy.quaternion.copy(qYaw).multiply(qSwing);
    dummy.updateMatrix();
    rightArmInst.setMatrixAt(i, dummy.matrix);

    // Left Leg
    const legOff = 0.105 * ws;
    qSwing.setFromAxisAngle(xAxis, swingAngle);
    dummy.position.set(a.x + lx * legOff, hipY, a.z + lz * legOff);
    dummy.quaternion.copy(qYaw).multiply(qSwing);
    dummy.scale.set(ws, hs, ws);
    dummy.updateMatrix();
    leftLegInst.setMatrixAt(i, dummy.matrix);

    // Right Leg
    qSwing.setFromAxisAngle(xAxis, -swingAngle);
    dummy.position.set(a.x - lx * legOff, hipY, a.z - lz * legOff);
    dummy.quaternion.copy(qYaw).multiply(qSwing);
    dummy.updateMatrix();
    rightLegInst.setMatrixAt(i, dummy.matrix);
  };

  // Initial matrix population
  for (let i = 0; i < count; i++) {
    writeAgentMatrices(i, agents[i], 0, 0);
  }
  allInst.forEach((inst) => (inst.instanceMatrix.needsUpdate = true));

  let vehicleProbe: ((x: number, z: number) => boolean) | null = null;
  const crossingOut: Array<{ x: number; z: number }> = [];

  const update = (
    dt: number,
    focusPos: THREE.Vector3,
    carPos: THREE.Vector3,
    carVel: THREE.Vector3,
    carSpeedKmh: number
  ) => {
    const safeDt = Math.min(dt, 0.05);
    const activeDistSq = 210 * 210;
    let anyUpdated = false;

    for (let i = 0; i < count; i++) {
      const a = agents[i];

      // Distance-cull simulation for distant out-of-view pedestrians to keep CPU < 0.3ms/frame
      const fdx = a.x - focusPos.x;
      const fdz = a.z - focusPos.z;
      if (fdx * fdx + fdz * fdz > activeDistSq) continue;

      anyUpdated = true;
      if (a.crossCooldown > 0) a.crossCooldown = Math.max(0, a.crossCooldown - safeDt);

      let moving = true;

      if (a.state === 'sidewalk') {
        const path = paths[a.pathIdx];
        a.dist += a.dir * a.speed * safeDt;
        if (a.dist >= path.totalLen) {
          a.dist = path.totalLen;
          a.dir = -1;
        } else if (a.dist <= 0) {
          a.dist = 0;
          a.dir = 1;
        }

        // Check if walking past a real OSM crosswalk -> consider crossing to opposite sidewalk!
        if (a.crossCooldown <= 0) {
          const nearbyCrossings = pathCrossings.get(a.pathIdx);
          if (nearbyCrossings) {
            for (const nc of nearbyCrossings) {
              if (Math.abs(a.dist - nc.distOnPath) < 1.35) {
                a.crossCooldown = 14 + ((i * 7) % 10);
                // ~45% chance to use this crosswalk
                if (((i * 31 + Math.floor(a.phase * 10)) % 100) < 45) {
                  a.state = 'wait_curb';
                  a.crossIdx = nc.crossIdx;
                  a.crossFromLeft = nc.isLeft;
                  a.crossT = 0;
                  a.waitTimer = 0;
                  break;
                }
              }
            }
          }
        }

        const pt = samplePath(path, a.dist, a.dir, a.latJitter);
        a.x = pt.x;
        a.z = pt.z;
        a.yaw = pt.yaw;
        const targetY = getGroundY(a.x, a.z, false);
        a.y = lerp(a.y, targetY, clamp(safeDt * 12, 0, 1));
      } else if (a.state === 'wait_curb') {
        const cw = crosswalks[a.crossIdx];
        const fromPt = a.crossFromLeft ? cw.startLeft : cw.startRight;
        const toPt = a.crossFromLeft ? cw.startRight : cw.startLeft;
        a.x = lerp(a.x, fromPt.x, clamp(safeDt * 6, 0, 1));
        a.z = lerp(a.z, fromPt.z, clamp(safeDt * 6, 0, 1));
        a.yaw = Math.atan2(toPt.x - fromPt.x, toPt.z - fromPt.z);
        a.y = lerp(a.y, getGroundY(a.x, a.z, false), clamp(safeDt * 10, 0, 1));
        a.waitTimer += safeDt;

        // Check if player's car is approaching the crosswalk rapidly
        const carDist = Math.hypot(carPos.x - cw.cx, carPos.z - cw.cz);
        const approaching =
          carSpeedKmh > 12 &&
          carDist < 20 &&
          (cw.cx - carPos.x) * carVel.x + (cw.cz - carPos.z) * carVel.z > 0;

        // NPC traffic: never step out in front of a car that could not stop in time
        const trafficComing = vehicleProbe !== null && vehicleProbe(cw.cx, cw.cz);

        if (!trafficComing && (!approaching || a.waitTimer > 2.8)) {
          a.state = 'crossing';
          a.crossT = 0;
        } else {
          moving = false;
        }
      } else if (a.state === 'crossing') {
        const cw = crosswalks[a.crossIdx];
        const fromPt = a.crossFromLeft ? cw.startLeft : cw.startRight;
        const toPt = a.crossFromLeft ? cw.startRight : cw.startLeft;
        const crossLen = Math.max(2.0, Math.hypot(toPt.x - fromPt.x, toPt.z - fromPt.z));
        // Walk briskly across crosswalk
        a.crossT += ((a.speed * 1.15) / crossLen) * safeDt;
        if (a.crossT >= 1.0) {
          // Arrived safely on the opposite sidewalk!
          a.state = 'sidewalk';
          a.pathIdx = a.crossFromLeft ? cw.rightPathIdx : cw.leftPathIdx;
          a.dist = a.crossFromLeft ? cw.rightDist : cw.leftDist;
          a.crossCooldown = 16;
          a.x = toPt.x;
          a.z = toPt.z;
        } else {
          a.x = fromPt.x + (toPt.x - fromPt.x) * a.crossT;
          a.z = fromPt.z + (toPt.z - fromPt.z) * a.crossT;
          a.yaw = Math.atan2(toPt.x - fromPt.x, toPt.z - fromPt.z);
          const onAsphalt = a.crossT > 0.14 && a.crossT < 0.86;
          a.y = lerp(a.y, getGroundY(a.x, a.z, onAsphalt), clamp(safeDt * 14, 0, 1));
        }
      }

      // Gentle car avoidance sidestep if the player's car comes very close
      const cdx = a.x - carPos.x;
      const cdz = a.z - carPos.z;
      const cDist = Math.hypot(cdx, cdz);
      if (cDist < 3.0 && cDist > 0.05) {
        const push = (3.0 - cDist) * 0.45;
        a.x += (cdx / cDist) * push;
        a.z += (cdz / cDist) * push;
      }

      let swing = 0;
      let bob = 0;
      if (moving) {
        a.phase += safeDt * (5.8 + a.speed * 1.4);
        swing = Math.sin(a.phase) * 0.48;
        bob = Math.abs(Math.sin(a.phase)) * 0.038;
      }
      writeAgentMatrices(i, a, swing, bob);
    }

    if (anyUpdated) {
      allInst.forEach((inst) => (inst.instanceMatrix.needsUpdate = true));
    }
  };

  return {
    group,
    count,
    update,
    countNear(x: number, z: number, r: number) {
      let n = 0;
      const r2 = r * r;
      for (let i = 0; i < count; i++) {
        const dx = agents[i].x - x;
        const dz = agents[i].z - z;
        if (dx * dx + dz * dz < r2) n++;
      }
      return n;
    },
    getCrossingPedestrians() {
      crossingOut.length = 0;
      for (let i = 0; i < count; i++) {
        const a = agents[i];
        if (a.state === 'crossing') crossingOut.push({ x: a.x, z: a.z });
      }
      return crossingOut;
    },
    setVehicleProbe(probe) {
      vehicleProbe = probe;
    },
    dispose() {
      headGeo.dispose();
      hairGeo.dispose();
      torsoGeo.dispose();
      armGeo.dispose();
      legGeo.dispose();
      skinMat.dispose();
      hairMat.dispose();
      topMat.dispose();
      pantsMat.dispose();
    },
  };
}
