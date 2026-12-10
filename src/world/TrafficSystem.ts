import * as THREE from 'three';
import { MapWorldData, RoadSegmentData, Vec2 } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { CircleCollider, CollisionWorld } from '../physics/CollisionWorld';
import { clamp, createRng, hashString, polygonCentroid } from '../utils/math';
import { isLeftHandTraffic } from './DrivingSide';
import {
  buildArchetypeBundle,
  createVehicleMaterials,
  CURB_PARKING_BAND,
  curbParkingSides,
  ParkedVehicleKind,
  pickParkedVehicleTypeAndColor,
  roadAllowsCurbParking,
  TRAFFIC_MIN_LANE_WIDTH,
} from './ParkedVehicleFleet';

/**
 * NPC traffic.
 *
 * - The OSM road network is turned into a lane graph: every drivable way is split at shared nodes,
 *   each piece gets one lane polyline per lane and direction (right- or left-hand traffic by country),
 *   and junctions get short curved connector lanes between incoming and outgoing lanes.
 * - Cars pick a random route through the graph and drive at the posted limit (OSM maxspeed, or a
 *   default by road class and urban/rural surroundings), slowing only for curves and what is ahead.
 * - No crashes: car-following uses the Intelligent Driver Model plus a hard "never advance past the
 *   gap" clamp; junction connectors are exclusive reservations (crossing or merging connectors can't
 *   be held at the same time, priority by road size, then arrival); a path-sampled safety check
 *   stops cars for the player, crossing pedestrians and any other car that ends up in their way.
 */

export type TrafficDensity = 'off' | 'light' | 'normal' | 'heavy';

export interface TrafficObstacle {
  x: number;
  z: number;
  vx: number;
  vz: number;
  radius: number;
}

export interface TrafficUpdateInput {
  dt: number;
  focus: THREE.Vector3;
  obstacles: TrafficObstacle[];
  pedestrians: ReadonlyArray<{ x: number; z: number }>;
  nightFactor: number;
}

export interface TrafficSystemHandle {
  group: THREE.Group;
  /** Number of cars currently driving. */
  readonly activeCount: number;
  /** Total length of drivable lanes in km (0 means no usable road network). */
  readonly laneKm: number;
  setDensity: (d: TrafficDensity) => number;
  update: (input: TrafficUpdateInput) => void;
  /** True when a car is close enough to a crosswalk that a pedestrian should not step out. */
  probeCrosswalk: (x: number, z: number) => boolean;
  /** Flat [x0, z0, x1, z1, ...] positions of driving cars (for the minimap). */
  getCarPositions: () => Float32Array;
  /** Nearest driving cars to (x, z) within maxDist, closest first (for engine sounds). */
  getNearestCars: (x: number, z: number, max: number, maxDist: number) => Array<{ x: number; z: number; speed: number; accel: number }>;
  /** Diagnostics: overlapping car pairs (oriented boxes), stuck cars, speed vs limit. */
  debugStats: () => Record<string, number>;
  debugOverlaps: () => string[];
  debugStuck: () => string[];
  debugTrace: (id: number, other: number) => string[];
  dispose: () => void;
}

// ---------------------------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------------------------
const ROAD_Y = 0.16;
const STEP = 2.5; // lane polyline spacing (m)
const A_LAT = 2.6; // comfortable lateral acceleration for curve speed (m/s^2)
const B_COMF = 2.0; // comfortable braking used for the speed profile (m/s^2)
const IDM_B = 2.4;
const IDM_T = 1.15; // time headway (s)
const IDM_S0 = 2.2; // standstill gap (m)
const MAX_DECEL = 9.0;
const GRID = 16;

const DENSITY_SPACING: Record<Exclude<TrafficDensity, 'off'>, number> = {
  light: 150,
  normal: 75,
  heavy: 42,
};

const RANK: Record<RoadSegmentData['type'], number> = {
  motorway: 7,
  trunk: 6,
  primary: 5,
  secondary: 4,
  tertiary: 3,
  residential: 2,
  service: 1,
  footway: 0,
  track: 0,
};

const ROUTE_WEIGHT: Record<RoadSegmentData['type'], number> = {
  motorway: 3.0,
  trunk: 2.6,
  primary: 2.2,
  secondary: 1.8,
  tertiary: 1.4,
  residential: 1.0,
  service: 0.06,
  footway: 0,
  track: 0,
};

/** Default limit (km/h) when OSM has no maxspeed: [urban, rural]. */
const DEFAULT_LIMIT: Record<RoadSegmentData['type'], [number, number]> = {
  motorway: [100, 120],
  trunk: [70, 100],
  primary: [50, 90],
  secondary: [50, 80],
  tertiary: [50, 70],
  residential: [30, 50],
  service: [20, 20],
  footway: [10, 10],
  track: [10, 10],
};

const TRAFFIC_KINDS: ParkedVehicleKind[] = [
  'ModernSedan',
  'CompactSUV',
  'CityHatchback',
  'EstateWagon',
  'SportsCoupe',
  'PickupTruck',
  'CityTaxi',
  'DeliveryVan',
  'BoxCargoTruck',
];

// ---------------------------------------------------------------------------------------------
// Graph types
// ---------------------------------------------------------------------------------------------
interface GNode {
  id: number;
  x: number;
  z: number;
  degree: number;
  maxHalfW: number;
  isPortal: boolean;
  edgeEnds: Array<{ edge: REdge; atStart: boolean }>;
  requests: Map<Car, { conn: Lane; t: number; ready: boolean }>;
}

interface REdge {
  id: number;
  road: RoadSegmentData;
  pts: Vec2[];
  len: number;
  a: GNode;
  b: GNode;
  oneway: boolean;
  limit: number; // m/s
  rank: number;
  fwd: Lane[];
  bwd: Lane[];
}

interface Lane {
  id: number;
  xs: Float32Array;
  zs: Float32Array;
  cum: Float32Array;
  vmax: Float32Array;
  len: number;
  limit: number;
  rank: number;
  prio: number;
  isConn: boolean;
  startNode: GNode;
  endNode: GNode;
  edge: REdge | null;
  dir: 0 | 1;
  laneIdx: number;
  siblings: Lane[] | null;
  out: Lane[];
  from: Lane | null;
  to: Lane | null;
  conflicts: Lane[];
  conflictSet: Set<Lane>;
  holders: Set<Car>;
  cars: Car[];
  routeWeight: number;
  /** Extra stop-line setback so a waiting car's nose stays out of crossing junction paths. */
  stopBack: number;
  zones: Zone[];
}

/** Stretch of a lane that physically overlaps an unrelated lane (crossing without a shared node). */
interface Zone {
  id: number;
  lane: Lane;
  s0: number;
  s1: number;
  prio: number;
  conflicts: Zone[];
  holders: Set<Car>;
  requests: Map<Car, { t: number; seen: number; ready: boolean }>;
}

interface Grant {
  conn: Lane;
  entered: boolean;
  left: number;
}

interface Car {
  id: number;
  kind: ParkedVehicleKind;
  slot: number;
  color: THREE.Color;
  len: number;
  halfW: number;
  accel: number;
  vCap: number;
  active: boolean;
  placed: boolean;
  lane: Lane | null;
  s: number;
  v: number;
  route: Lane[];
  grants: Grant[];
  reqConn: Lane | null;
  zoneGrants: Array<{ zone: Zone; left: number }>;
  zoneReqs: Set<Zone>;
  lc: { from: Lane; ratio: number; t: number; dur: number; sideSign: number } | null;
  lcCooldown: number;
  stuck: number;
  blockedBy: Car | null;
  passThrough: Car | null;
  passTimer: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  braking: boolean;
  respawnTimer: number;
  lastAcc: number;
  reason: string;
}

// ---------------------------------------------------------------------------------------------
// Polyline helpers
// ---------------------------------------------------------------------------------------------
function polyLen(p: Vec2[]): number {
  let l = 0;
  for (let i = 1; i < p.length; i++) l += Math.hypot(p[i].x - p[i - 1].x, p[i].z - p[i - 1].z);
  return l;
}

function resample(p: Vec2[], step: number): Vec2[] {
  if (p.length < 2) return p.slice();
  const total = polyLen(p);
  const n = Math.max(1, Math.round(total / step));
  const ds = total / n;
  const out: Vec2[] = [{ x: p[0].x, z: p[0].z }];
  let seg = 0;
  let segStart = 0;
  let segLen = Math.hypot(p[1].x - p[0].x, p[1].z - p[0].z);
  for (let k = 1; k < n; k++) {
    const target = k * ds;
    while (segStart + segLen < target && seg < p.length - 2) {
      segStart += segLen;
      seg++;
      segLen = Math.hypot(p[seg + 1].x - p[seg].x, p[seg + 1].z - p[seg].z);
    }
    const t = segLen > 1e-6 ? clamp((target - segStart) / segLen, 0, 1) : 0;
    out.push({ x: p[seg].x + (p[seg + 1].x - p[seg].x) * t, z: p[seg].z + (p[seg + 1].z - p[seg].z) * t });
  }
  const last = p[p.length - 1];
  out.push({ x: last.x, z: last.z });
  return out;
}

/** Rounds polyline corners with short quadratic arcs so cars steer instead of snapping at OSM nodes. */
function smoothCorners(p: Vec2[], maxCut: number): Vec2[] {
  if (p.length < 3) return p.slice();
  const out: Vec2[] = [p[0]];
  for (let i = 1; i < p.length - 1; i++) {
    const a = p[i - 1];
    const b = p[i];
    const c = p[i + 1];
    const l1 = Math.hypot(b.x - a.x, b.z - a.z);
    const l2 = Math.hypot(c.x - b.x, c.z - b.z);
    if (l1 < 1e-4 || l2 < 1e-4) continue;
    const d1x = (b.x - a.x) / l1;
    const d1z = (b.z - a.z) / l1;
    const d2x = (c.x - b.x) / l2;
    const d2z = (c.z - b.z) / l2;
    const cos = d1x * d2x + d1z * d2z;
    if (cos > 0.9995) {
      out.push(b);
      continue;
    }
    const cut = Math.min(maxCut, l1 * 0.45, l2 * 0.45);
    const p0x = b.x - d1x * cut;
    const p0z = b.z - d1z * cut;
    const p2x = b.x + d2x * cut;
    const p2z = b.z + d2z * cut;
    const segs = clamp(Math.ceil(Math.acos(clamp(cos, -1, 1)) / 0.18), 2, 10);
    for (let k = 0; k <= segs; k++) {
      const t = k / segs;
      const u = 1 - t;
      out.push({
        x: u * u * p0x + 2 * u * t * b.x + t * t * p2x,
        z: u * u * p0z + 2 * u * t * b.z + t * t * p2z,
      });
    }
  }
  out.push(p[p.length - 1]);
  return out;
}

/** Offsets a polyline to the right of its direction (+r = right, -r = left). */
function offsetPolyline(p: Vec2[], r: number): Vec2[] {
  const out: Vec2[] = [];
  for (let i = 0; i < p.length; i++) {
    const a = p[Math.max(0, i - 1)];
    const b = p[Math.min(p.length - 1, i + 1)];
    let tx = b.x - a.x;
    let tz = b.z - a.z;
    const l = Math.hypot(tx, tz) || 1;
    tx /= l;
    tz /= l;
    // Right-hand normal in this world (+X east, +Z south): (-tz, tx)
    out.push({ x: p[i].x - tz * r, z: p[i].z + tx * r });
  }
  return out;
}

function trimPolyline(p: Vec2[], d0: number, d1: number): Vec2[] {
  const total = polyLen(p);
  if (total < 1e-3) return [p[0], p[p.length - 1]];
  if (d0 + d1 > total * 0.9) {
    const k = (total * 0.9) / (d0 + d1);
    d0 *= k;
    d1 *= k;
  }
  const end = total - d1;
  const out: Vec2[] = [];
  let acc = 0;
  for (let i = 0; i < p.length - 1; i++) {
    const a = p[i];
    const b = p[i + 1];
    const l = Math.hypot(b.x - a.x, b.z - a.z);
    const s0 = acc;
    const s1 = acc + l;
    if (s1 >= d0 && s0 <= end && l > 1e-6) {
      const ta = clamp((d0 - s0) / l, 0, 1);
      const tb = clamp((end - s0) / l, 0, 1);
      if (out.length === 0) out.push({ x: a.x + (b.x - a.x) * ta, z: a.z + (b.z - a.z) * ta });
      out.push({ x: a.x + (b.x - a.x) * tb, z: a.z + (b.z - a.z) * tb });
    }
    acc = s1;
  }
  if (out.length < 2) return [p[0], p[p.length - 1]];
  return out;
}

/** Splits a polyline into the pieces that lie inside the square |x|,|z| <= h. */
function clipPolyline(pts: Vec2[], h: number): Vec2[][] {
  const out: Vec2[][] = [];
  let cur: Vec2[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    let t0 = 0;
    let t1 = 1;
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const checks: Array<[number, number]> = [
      [-dx, a.x + h],
      [dx, h - a.x],
      [-dz, a.z + h],
      [dz, h - a.z],
    ];
    let reject = false;
    for (const [pp, q] of checks) {
      if (Math.abs(pp) < 1e-9) {
        if (q < 0) reject = true;
      } else {
        const r = q / pp;
        if (pp < 0) t0 = Math.max(t0, r);
        else t1 = Math.min(t1, r);
      }
    }
    if (reject || t0 > t1) {
      if (cur.length >= 2) out.push(cur);
      cur = [];
      continue;
    }
    const pa = t0 > 0 ? { x: a.x + dx * t0, z: a.z + dz * t0 } : a;
    const pb = t1 < 1 ? { x: a.x + dx * t1, z: a.z + dz * t1 } : b;
    if (cur.length === 0) cur.push(pa);
    else if (t0 > 0) {
      if (cur.length >= 2) out.push(cur);
      cur = [pa];
    }
    cur.push(pb);
    if (t1 < 1) {
      if (cur.length >= 2) out.push(cur);
      cur = [];
    }
  }
  if (cur.length >= 2) out.push(cur);
  return out;
}

/** Demo worlds draw crossing roads without shared nodes: insert a junction point where they cross. */
function nodeCrossingRoads(roads: Array<{ road: RoadSegmentData; pts: Vec2[] }>): void {
  const inserts = roads.map(() => [] as Array<{ seg: number; t: number; p: Vec2 }>);
  for (let i = 0; i < roads.length; i++) {
    for (let j = i + 1; j < roads.length; j++) {
      if (roads[i].road.isBridge || roads[j].road.isBridge) continue;
      const A = roads[i].pts;
      const B = roads[j].pts;
      for (let a = 0; a < A.length - 1; a++) {
        for (let b = 0; b < B.length - 1; b++) {
          const p = A[a];
          const r = { x: A[a + 1].x - p.x, z: A[a + 1].z - p.z };
          const q = B[b];
          const s = { x: B[b + 1].x - q.x, z: B[b + 1].z - q.z };
          const den = r.x * s.z - r.z * s.x;
          if (Math.abs(den) < 1e-9) continue;
          const t = ((q.x - p.x) * s.z - (q.z - p.z) * s.x) / den;
          const u = ((q.x - p.x) * r.z - (q.z - p.z) * r.x) / den;
          if (t <= 1e-4 || t >= 1 - 1e-4 || u <= 1e-4 || u >= 1 - 1e-4) continue;
          const pt = { x: p.x + r.x * t, z: p.z + r.z * t };
          inserts[i].push({ seg: a, t, p: pt });
          inserts[j].push({ seg: b, t: u, p: pt });
        }
      }
    }
  }
  for (let i = 0; i < roads.length; i++) {
    if (inserts[i].length === 0) continue;
    inserts[i].sort((m, n) => m.seg - n.seg || m.t - n.t);
    const src = roads[i].pts;
    const out: Vec2[] = [];
    let k = 0;
    for (let a = 0; a < src.length; a++) {
      out.push(src[a]);
      while (k < inserts[i].length && inserts[i][k].seg === a) out.push(inserts[i][k++].p);
    }
    roads[i].pts = out;
  }
}

function sampleLanePoint(lane: { xs: Float32Array; zs: Float32Array; cum: Float32Array }, s: number, out: Vec2): void {
  const cum = lane.cum;
  const n = cum.length;
  if (s <= 0 || n < 2) {
    out.x = lane.xs[0];
    out.z = lane.zs[0];
    return;
  }
  if (s >= cum[n - 1]) {
    out.x = lane.xs[n - 1];
    out.z = lane.zs[n - 1];
    return;
  }
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= s) lo = mid;
    else hi = mid;
  }
  const seg = cum[hi] - cum[lo];
  const t = seg > 1e-6 ? (s - cum[lo]) / seg : 0;
  out.x = lane.xs[lo] + (lane.xs[hi] - lane.xs[lo]) * t;
  out.z = lane.zs[lo] + (lane.zs[hi] - lane.zs[lo]) * t;
}

/** Oriented-box overlap (separating axis) for two cars given centre, yaw, half-length, half-width. */
function obbOverlap(
  ax: number, az: number, ayaw: number, ahl: number, ahw: number,
  bx: number, bz: number, byaw: number, bhl: number, bhw: number
): boolean {
  const asx = Math.sin(ayaw);
  const acz = Math.cos(ayaw);
  const bsx = Math.sin(byaw);
  const bcz = Math.cos(byaw);
  const dx = bx - ax;
  const dz = bz - az;
  // axes: a forward, a side, b forward, b side
  const axes = [asx, acz, acz, -asx, bsx, bcz, bcz, -bsx];
  for (let i = 0; i < 8; i += 2) {
    const ux = axes[i];
    const uz = axes[i + 1];
    const ra = Math.abs(asx * ux + acz * uz) * ahl + Math.abs(acz * ux - asx * uz) * ahw;
    const rb = Math.abs(bsx * ux + bcz * uz) * bhl + Math.abs(bcz * ux - bsx * uz) * bhw;
    if (Math.abs(dx * ux + dz * uz) > ra + rb) return false;
  }
  return true;
}


// ---------------------------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------------------------
export function buildTrafficSystem(
  worldData: MapWorldData,
  heightfield: Heightfield,
  collisionWorld: CollisionWorld,
  sizeMeters: number,
  maxCars: number,
  initialDensity: TrafficDensity,
  initialFocus: THREE.Vector3
): TrafficSystemHandle {
  const group = new THREE.Group();
  group.name = 'NpcTraffic';
  const rng = createRng(hashString(worldData.placeName) + 55117);
  const lht = isLeftHandTraffic(worldData.centerLat, worldData.centerLon);
  const keepSign = lht ? -1 : 1; // +1: keep right
  const H = sizeMeters * 0.5 - 15;
  const portalBand = H - 3;

  // ---- 1. Urban density grid from building centroids ----
  const bCell = 40;
  const bGrid = new Map<number, number>();
  const bKey = (cx: number, cz: number) => (cx + 1000) * 4000 + (cz + 1000);
  for (const b of worldData.buildings) {
    const c = polygonCentroid(b.outer);
    const k = bKey(Math.floor(c.x / bCell), Math.floor(c.z / bCell));
    bGrid.set(k, (bGrid.get(k) ?? 0) + 1);
  }
  const urbanScore = (x: number, z: number) => {
    const cx = Math.floor(x / bCell);
    const cz = Math.floor(z / bCell);
    let n = 0;
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) n += bGrid.get(bKey(cx + dx, cz + dz)) ?? 0;
    return n;
  };

  // ---- 2. Drivable polylines (clipped to the world) ----
  let raw = worldData.roads
    .filter((r) => r.type !== 'footway' && r.type !== 'track' && r.points.length >= 2)
    .map((road) => ({ road, pts: road.points }));
  if (worldData.isDemoFallback) nodeCrossingRoads(raw);
  const pieces: Array<{ road: RoadSegmentData; pts: Vec2[] }> = [];
  for (const r of raw) {
    for (const piece of clipPolyline(r.pts, H)) {
      if (polyLen(piece) > 1) pieces.push({ road: r.road, pts: piece });
    }
  }
  raw = [];

  // ---- 3. Junction nodes = points used by 2+ ways, plus way ends ----
  const keyOf = (p: Vec2) => `${Math.round(p.x * 20)},${Math.round(p.z * 20)}`;
  const usage = new Map<string, number>();
  for (const pc of pieces) {
    for (const p of pc.pts) {
      const k = keyOf(p);
      usage.set(k, (usage.get(k) ?? 0) + 1);
    }
  }
  const nodes = new Map<string, GNode>();
  let nodeId = 0;
  const getNode = (p: Vec2): GNode => {
    const k = keyOf(p);
    let n = nodes.get(k);
    if (!n) {
      n = {
        id: nodeId++,
        x: p.x,
        z: p.z,
        degree: 0,
        maxHalfW: 0,
        isPortal: false,
        edgeEnds: [],
        requests: new Map(),
      };
      nodes.set(k, n);
    }
    return n;
  };

  const edges: REdge[] = [];
  for (const pc of pieces) {
    const pts = pc.pts;
    let startIdx = 0;
    for (let i = 1; i < pts.length; i++) {
      const isNode = i === pts.length - 1 || (usage.get(keyOf(pts[i])) ?? 0) >= 2;
      if (!isNode) continue;
      const seg = pts.slice(startIdx, i + 1);
      startIdx = i;
      const len = polyLen(seg);
      if (len < 0.4) continue;
      const road = pc.road;
      const a = getNode(seg[0]);
      const b = getNode(seg[seg.length - 1]);
      const mid = seg[Math.floor(seg.length / 2)];
      const urban = urbanScore(mid.x, mid.z) >= 8;
      let limitKmh = road.maxSpeed ?? DEFAULT_LIMIT[road.type][urban ? 0 : 1];
      if (road.isRoundabout) limitKmh = Math.min(limitKmh, 40);
      const edge: REdge = {
        id: edges.length,
        road,
        pts: resample(smoothCorners(seg, 7), STEP),
        len,
        a,
        b,
        oneway: road.oneway || road.type === 'motorway',
        limit: limitKmh / 3.6,
        rank: RANK[road.type] + (road.isRoundabout ? 3 : 0),
        fwd: [],
        bwd: [],
      };
      edge.len = polyLen(edge.pts);
      edges.push(edge);
      for (const [n, atStart] of [
        [a, true],
        [b, false],
      ] as Array<[GNode, boolean]>) {
        n.degree++;
        n.maxHalfW = Math.max(n.maxHalfW, road.width * 0.5);
        n.edgeEnds.push({ edge, atStart });
      }
    }
  }
  for (const n of nodes.values()) {
    if (n.degree === 1 && (Math.abs(n.x) >= portalBand || Math.abs(n.z) >= portalBand)) n.isPortal = true;
  }

  // ---- 4. Lanes ----
  const lanes: Lane[] = [];
  const makeLane = (
    pts: Vec2[],
    opts: {
      limit: number;
      rank: number;
      prio: number;
      isConn: boolean;
      startNode: GNode;
      endNode: GNode;
      edge: REdge | null;
      dir: 0 | 1;
      laneIdx: number;
      routeWeight: number;
    }
  ): Lane => {
    const n = pts.length;
    const xs = new Float32Array(n);
    const zs = new Float32Array(n);
    const cum = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      xs[i] = pts[i].x;
      zs[i] = pts[i].z;
      if (i > 0) cum[i] = cum[i - 1] + Math.hypot(xs[i] - xs[i - 1], zs[i] - zs[i - 1]);
    }
    const vmax = new Float32Array(n);
    const w = n >= 5 ? 2 : 1;
    for (let i = 0; i < n; i++) {
      const ia = Math.max(0, i - w);
      const ic = Math.min(n - 1, i + w);
      let v = opts.limit;
      if (ia !== i && ic !== i) {
        const abx = xs[i] - xs[ia];
        const abz = zs[i] - zs[ia];
        const acx = xs[ic] - xs[ia];
        const acz = zs[ic] - zs[ia];
        const area2 = Math.abs(abx * acz - abz * acx);
        if (area2 > 1e-5) {
          const ab = Math.hypot(abx, abz);
          const bc = Math.hypot(xs[ic] - xs[i], zs[ic] - zs[i]);
          const ca = Math.hypot(acx, acz);
          const R = (ab * bc * ca) / (2 * area2);
          v = Math.min(v, Math.max(2.2, Math.sqrt(A_LAT * R)));
        }
      }
      vmax[i] = v;
    }
    const lane: Lane = {
      id: lanes.length,
      xs,
      zs,
      cum,
      vmax,
      len: Math.max(cum[n - 1], 0.05),
      limit: opts.limit,
      rank: opts.rank,
      prio: opts.prio,
      isConn: opts.isConn,
      startNode: opts.startNode,
      endNode: opts.endNode,
      edge: opts.edge,
      dir: opts.dir,
      laneIdx: opts.laneIdx,
      siblings: null,
      out: [],
      from: null,
      to: null,
      conflicts: [],
      conflictSet: new Set(),
      holders: new Set(),
      cars: [],
      routeWeight: opts.routeWeight,
      stopBack: 0,
      zones: [],
    };
    lanes.push(lane);
    return lane;
  };

  const trimAt = (node: GNode, edge: REdge): number => {
    if (node.degree <= 1) return 0;
    let t: number;
    if (node.degree >= 3) {
      t = clamp(node.maxHalfW + 1.5, 2.5, 14);
    } else {
      // Two ways meeting: trim a little for straight continuations, more for corners
      const dirs = node.edgeEnds.map((ee) => {
        const p = ee.edge.pts;
        const [p0, p1] = ee.atStart ? [p[0], p[Math.min(2, p.length - 1)]] : [p[p.length - 1], p[Math.max(0, p.length - 3)]];
        const l = Math.hypot(p1.x - p0.x, p1.z - p0.z) || 1;
        return { x: (p1.x - p0.x) / l, z: (p1.z - p0.z) / l };
      });
      const straight = dirs.length === 2 ? -(dirs[0].x * dirs[1].x + dirs[0].z * dirs[1].z) : 1;
      const turn = (1 - straight) * 0.5;
      t = 0.6 + (node.maxHalfW + 1.5) * clamp(turn * 2.2, 0, 1);
      // Fast roads: stretch the hand-over between way pieces so lane shifts stay gentle curves
      let vmaxHere = 0;
      for (const ee of node.edgeEnds) vmaxHere = Math.max(vmaxHere, ee.edge.limit);
      t = Math.max(t, Math.min(vmaxHere * 0.45, 12));
    }
    return Math.min(t, edge.len * 0.42);
  };

  let totalLaneLen = 0;
  for (const e of edges) {
    const road = e.road;
    // Lateral band in right-offset coordinates, shrunk where parked cars line the curb
    let lo = -road.width * 0.5;
    let hi = road.width * 0.5;
    if (roadAllowsCurbParking(road)) {
      const sides = curbParkingSides(road, createRng(hashString(road.id) + 4129));
      // curbParkingSides uses the road's original point order; edges keep it (split, never reversed)
      for (const sd of sides) {
        if (sd > 0) hi -= CURB_PARKING_BAND;
        else lo += CURB_PARKING_BAND;
      }
    }
    // Never squeeze lanes below the minimum width (only matters on roads narrower than their lane count)
    const minBand = Math.min(road.width, TRAFFIC_MIN_LANE_WIDTH * Math.max(1, road.lanes));
    if (hi - lo < minBand) {
      const c = clamp((hi + lo) * 0.5, -road.width * 0.5 + minBand * 0.5, road.width * 0.5 - minBand * 0.5);
      lo = c - minBand * 0.5;
      hi = c + minBand * 0.5;
    }
    // Convert to keep-side coordinates q (q = keepSign * r) so one formula covers RHT and LHT
    const qLo = keepSign > 0 ? lo : -hi;
    const qHi = keepSign > 0 ? hi : -lo;
    const totalLanes = Math.max(1, road.lanes);
    const routeWeight = ROUTE_WEIGHT[road.type];
    const d0 = trimAt(e.a, e);
    const d1 = trimAt(e.b, e);
    const prio = e.rank + 0.3 * totalLanes;

    const addDir = (dir: 0 | 1, k: number, qFrom: number, qTo: number) => {
      // qFrom..qTo is the band in THIS direction's own keep-side coordinates; lane 0 is curbside (qTo)
      const lw = (qTo - qFrom) / k;
      const basePts = dir === 0 ? e.pts : e.pts.slice().reverse();
      const out: Lane[] = [];
      for (let i = 0; i < k; i++) {
        const q = qTo - (i + 0.5) * lw;
        const off = offsetPolyline(basePts, keepSign * q);
        const trimmed = trimPolyline(off, dir === 0 ? d0 : d1, dir === 0 ? d1 : d0);
        const lane = makeLane(trimmed.length >= 2 ? trimmed : off, {
          limit: e.limit,
          rank: e.rank,
          prio,
          isConn: false,
          startNode: dir === 0 ? e.a : e.b,
          endNode: dir === 0 ? e.b : e.a,
          edge: e,
          dir,
          laneIdx: i,
          routeWeight,
        });
        totalLaneLen += lane.len;
        out.push(lane);
      }
      for (const l of out) l.siblings = out;
      return out;
    };

    if (e.oneway) {
      e.fwd = addDir(0, totalLanes, qLo, qHi);
    } else {
      const kf = Math.max(1, Math.round(totalLanes / 2));
      const kb = Math.max(1, totalLanes - kf);
      const mid = (qLo + qHi) * 0.5;
      e.fwd = addDir(0, kf, mid, qHi);
      // Reversed direction: its keep side is the forward direction's opposite side
      e.bwd = addDir(1, kb, -mid, -qLo);
    }
  }

  // ---- 5. Junction connectors ----
  const heading = (l: Lane, atEnd: boolean) => {
    const n = l.xs.length;
    const i0 = atEnd ? Math.max(0, n - 2) : 0;
    const i1 = atEnd ? n - 1 : Math.min(1, n - 1);
    const dx = l.xs[i1] - l.xs[i0];
    const dz = l.zs[i1] - l.zs[i0];
    const len = Math.hypot(dx, dz) || 1;
    return { x: dx / len, z: dz / len };
  };

  for (const node of nodes.values()) {
    const inGroups: Lane[][] = [];
    const outGroups: Lane[][] = [];
    for (const ee of node.edgeEnds) {
      const e = ee.edge;
      // Lanes ending here: fwd ends at b, bwd ends at a
      const ending = ee.atStart ? e.bwd : e.fwd;
      const starting = ee.atStart ? e.fwd : e.bwd;
      if (ending.length) inGroups.push(ending);
      if (starting.length) outGroups.push(starting);
    }
    if (node.isPortal) continue;
    const conns: Lane[] = [];
    for (const gi of inGroups) {
      for (const go of outGroups) {
        const sameEdge = gi[0].edge === go[0].edge;
        const uTurn = sameEdge && gi[0].dir !== go[0].dir;
        if (uTurn && node.degree > 1) continue;
        for (let i = 0; i < gi.length; i++) {
          const L = gi[i];
          const M = go[Math.min(i, go.length - 1)];
          const p0 = { x: L.xs[L.xs.length - 1], z: L.zs[L.zs.length - 1] };
          const p3 = { x: M.xs[0], z: M.zs[0] };
          const h0 = heading(L, true);
          const h3 = heading(M, false);
          const dist = Math.hypot(p3.x - p0.x, p3.z - p0.z);
          // Dead-end U-turns swing out past the road end so the turning car clears the queue behind it
          const hl = uTurn ? Math.max(8, dist * 1.5) : Math.max(dist * 0.42, 0.3);
          const c1 = { x: p0.x + h0.x * hl, z: p0.z + h0.z * hl };
          const c2 = { x: p3.x - h3.x * hl, z: p3.z - h3.z * hl };
          const segs = dist < 1.0 && !uTurn ? 2 : 12;
          const pts: Vec2[] = [];
          for (let k = 0; k <= segs; k++) {
            const t = k / segs;
            const u = 1 - t;
            pts.push({
              x: u * u * u * p0.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p3.x,
              z: u * u * u * p0.z + 3 * u * u * t * c1.z + 3 * u * t * t * c2.z + t * t * t * p3.z,
            });
          }
          const turnCos = h0.x * h3.x + h0.z * h3.z;
          const conn = makeLane(pts, {
            limit: Math.min(L.limit, M.limit),
            rank: L.rank,
            prio: L.prio,
            isConn: true,
            startNode: node,
            endNode: node,
            edge: null,
            dir: 0,
            laneIdx: 0,
            routeWeight: M.routeWeight * (0.55 + 0.45 * Math.max(0, turnCos)) * (uTurn ? 0.05 : 1),
          });
          conn.from = L;
          conn.to = M;
          conn.out = [M];
          L.out.push(conn);
          conns.push(conn);
        }
      }
    }
    // Conflicts: merging into the same lane, or paths whose car bodies would touch
    const dense = conns.map((c) => {
      const pts: Vec2[] = [];
      for (let k = 0; k < c.xs.length; k++) pts.push({ x: c.xs[k], z: c.zs[k] });
      return resample(pts, 0.75);
    });
    const CONFLICT_D = 2.7;
    for (let i = 0; i < conns.length; i++) {
      for (let j = i + 1; j < conns.length; j++) {
        const A = conns[i];
        const B = conns[j];
        let conflict = A.to === B.to;
        if (!conflict && A.from !== B.from) {
          const DA = dense[i];
          const DB = dense[j];
          outer: for (let a = 0; a < DA.length; a++) {
            for (let b = 0; b < DB.length; b++) {
              const dx = DA[a].x - DB[b].x;
              const dz = DA[a].z - DB[b].z;
              if (dx * dx + dz * dz < CONFLICT_D * CONFLICT_D) {
                conflict = true;
                break outer;
              }
            }
          }
        }
        if (conflict) {
          A.conflicts.push(B);
          B.conflicts.push(A);
          A.conflictSet.add(B);
          B.conflictSet.add(A);
        }
      }
    }
    // Stop-line setback for every lane entering this junction: a typical car waiting at the line
    // must not touch the swept box of any turning path that doesn't start from its own lane.
    const denseYaw = dense.map((pts) =>
      pts.map((_, k) => {
        const a = pts[Math.max(0, k - 1)];
        const b = pts[Math.min(pts.length - 1, k + 1)];
        return Math.atan2(b.x - a.x, b.z - a.z);
      })
    );
    const WHL = 2.5;
    const WHW = 1.0;
    for (const gi of inGroups) {
      for (const L of gi) {
        const p = { x: 0, z: 0 };
        const q = { x: 0, z: 0 };
        let back = 0;
        const maxBack = Math.max(0, L.len * 0.45);
        for (; back <= maxBack; back += 0.5) {
          const sc = L.len - back - 0.6 - WHL;
          sampleLanePoint(L, sc, p);
          sampleLanePoint(L, sc + 1, q);
          const yaw = Math.atan2(q.x - p.x, q.z - p.z);
          let clear = true;
          for (let ci = 0; ci < conns.length && clear; ci++) {
            if (conns[ci].from === L) continue;
            const D = dense[ci];
            for (let k = 0; k < D.length; k++) {
              if ((D[k].x - p.x) ** 2 + (D[k].z - p.z) ** 2 > 36) continue;
              if (obbOverlap(p.x, p.z, yaw, WHL, WHW, D[k].x, D[k].z, denseYaw[ci][k], WHL, WHW)) {
                clear = false;
                break;
              }
            }
          }
          if (clear) break;
        }
        L.stopBack = Math.min(back, maxBack);
      }
    }
  }

  // ---- 5b. Conflict zones: unrelated lanes whose cars would touch (dense junction clusters,
  // ways drawn across each other without a shared node). Cars reserve them like junctions.
  let zoneCount = 0;
  {
    const ZD = 2.5; // centre-line distance at which two cars' bodies touch
    const ZM = 4.0; // along-lane margin (half a car length + half a car width)
    const ZCELL = 3;
    const px: number[] = [];
    const pz: number[] = [];
    const py: number[] = [];
    const ps: number[] = [];
    const pl: Lane[] = [];
    const zgrid = new Map<number, number[]>();
    const zk = (x: number, z: number) => (Math.floor(x / ZCELL) + 1000) * 4000 + (Math.floor(z / ZCELL) + 1000);
    const tmp = { x: 0, z: 0 };
    for (const L of lanes) {
      const n = Math.max(1, Math.ceil(L.len));
      for (let k = 0; k <= n; k++) {
        const sv = (L.len * k) / n;
        sampleLanePoint(L, sv, tmp);
        const idx = px.length;
        px.push(tmp.x);
        pz.push(tmp.z);
        py.push(heightfield.getHeight(tmp.x, tmp.z));
        ps.push(sv);
        pl.push(L);
        const key = zk(tmp.x, tmp.z);
        let list = zgrid.get(key);
        if (!list) {
          list = [];
          zgrid.set(key, list);
        }
        list.push(idx);
      }
    }
    const excluded = (P: Lane, Q: Lane): boolean => {
      if (P.edge && Q.edge && P.edge === Q.edge) return true;
      if (P.isConn && Q.isConn && P.startNode === Q.startNode) return true;
      if (P.isConn && (Q.startNode === P.startNode || Q.endNode === P.startNode)) return true;
      if (Q.isConn && (P.startNode === Q.startNode || P.endNode === Q.startNode)) return true;
      if (P.out.some((c) => c.to === Q) || Q.out.some((c) => c.to === P)) return true;
      return false;
    };
    const pairs = new Map<number, { P: Lane; Q: Lane; pa: number; pb: number; qa: number; qb: number }>();
    const exclCache = new Map<number, boolean>();
    const nL = lanes.length;
    for (let i = 0; i < px.length; i++) {
      const P = pl[i];
      const cx = Math.floor(px[i] / ZCELL);
      const cz = Math.floor(pz[i] / ZCELL);
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          const list = zgrid.get((cx + dx + 1000) * 4000 + (cz + dz + 1000));
          if (!list) continue;
          for (const j of list) {
            const Q = pl[j];
            if (Q.id <= P.id) continue;
            const ddx = px[i] - px[j];
            const ddz = pz[i] - pz[j];
            if (ddx * ddx + ddz * ddz > ZD * ZD || Math.abs(py[i] - py[j]) > 3) continue;
            const key = P.id * nL + Q.id;
            let ex = exclCache.get(key);
            if (ex === undefined) {
              ex = excluded(P, Q);
              exclCache.set(key, ex);
            }
            if (ex) continue;
            const pr = pairs.get(key);
            if (!pr) pairs.set(key, { P, Q, pa: ps[i], pb: ps[i], qa: ps[j], qb: ps[j] });
            else {
              pr.pa = Math.min(pr.pa, ps[i]);
              pr.pb = Math.max(pr.pb, ps[i]);
              pr.qa = Math.min(pr.qa, ps[j]);
              pr.qb = Math.max(pr.qb, ps[j]);
            }
          }
        }
      }
    }
    const mkZone = (L: Lane, a: number, b: number): Zone => {
      const z: Zone = {
        id: zoneCount++,
        lane: L,
        s0: Math.max(0, a - ZM),
        s1: Math.min(L.len, b + ZM),
        prio: L.prio,
        conflicts: [],
        holders: new Set(),
        requests: new Map(),
      };
      L.zones.push(z);
      return z;
    };
    for (const pr of pairs.values()) {
      const zp = mkZone(pr.P, pr.pa, pr.pb);
      const zq = mkZone(pr.Q, pr.qa, pr.qb);
      zp.conflicts.push(zq);
      zq.conflicts.push(zp);
    }
    for (const L of lanes) L.zones.sort((a, b) => a.s0 - b.s0);
  }

  const edgeLanes = lanes.filter((l) => !l.isConn);
  const spawnLanes = edgeLanes.filter((l) => l.routeWeight >= 0.5 && l.len > 12);
  const spawnCum: number[] = [];
  let spawnTotal = 0;
  for (const l of spawnLanes) {
    spawnTotal += l.len * l.routeWeight;
    spawnCum.push(spawnTotal);
  }
  const portalEntries = edgeLanes.filter((l) => l.startNode.isPortal && l.routeWeight >= 0.5 && l.len > 10);
  const laneKm = totalLaneLen / 1000;

  // ---- 6. Vehicles ----
  const mats = createVehicleMaterials();
  // Lights are unlit + per-instance tint so brake lights and night headlights can change per car
  const headLightMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(2.4, 2.4, 2.4) });
  const tailLightMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(2.4, 2.4, 2.4) });

  const cars: Car[] = [];
  const kindSlots = new Map<ParkedVehicleKind, number>();
  const pickRng = createRng(hashString(worldData.placeName) + 991);
  for (let i = 0; i < maxCars; i++) {
    let picked = pickParkedVehicleTypeAndColor(pickRng, false);
    let guard = 0;
    while (!TRAFFIC_KINDS.includes(picked.kind) && guard++ < 10) picked = pickParkedVehicleTypeAndColor(pickRng, false);
    if (!TRAFFIC_KINDS.includes(picked.kind)) picked = { kind: 'ModernSedan', color: picked.color };
    const slot = kindSlots.get(picked.kind) ?? 0;
    kindSlots.set(picked.kind, slot + 1);
    const isTruck = picked.kind === 'BoxCargoTruck';
    const isVan = picked.kind === 'DeliveryVan' || picked.kind === 'PickupTruck';
    cars.push({
      id: i,
      kind: picked.kind,
      slot,
      color: picked.color,
      len: 4.4,
      halfW: 0.92,
      accel: isTruck ? 1.3 : isVan ? 2.0 : picked.kind === 'SportsCoupe' ? 3.4 : 2.7,
      vCap: isTruck ? 90 / 3.6 : 200 / 3.6,
      active: false,
      placed: false,
      lane: null,
      s: 0,
      v: 0,
      route: [],
      grants: [],
      reqConn: null,
      zoneGrants: [],
      zoneReqs: new Set(),
      lc: null,
      lcCooldown: 0,
      stuck: 0,
      blockedBy: null,
      passThrough: null,
      passTimer: 0,
      x: 0,
      y: -1000,
      z: 0,
      yaw: 0,
      braking: false,
      respawnTimer: 0,
      lastAcc: 0,
      reason: '',
    });
  }

  interface KindMeshes {
    layers: THREE.InstancedMesh[];
    head: THREE.InstancedMesh;
    tail: THREE.InstancedMesh;
  }
  const kindMeshes = new Map<ParkedVehicleKind, KindMeshes>();
  const disposables: Array<{ dispose: () => void }> = [headLightMat, tailLightMat, ...Object.values(mats)];
  const zeroMat = new THREE.Matrix4().makeScale(0, 0, 0);
  for (const [kind, count] of kindSlots.entries()) {
    const bundle = buildArchetypeBundle(kind);
    // Footprint from every part (the box truck's cargo box is a separate accent piece)
    const bb = new THREE.Box3();
    for (const g of [bundle.body, bundle.glass, bundle.trim, bundle.chrome, bundle.tires, bundle.accent]) {
      if (!g) continue;
      g.computeBoundingBox();
      bb.union(g.boundingBox!);
    }
    const len = bb.max.z - bb.min.z;
    const halfW = Math.max(Math.abs(bb.max.x), Math.abs(bb.min.x));
    for (const c of cars) {
      if (c.kind === kind) {
        c.len = len;
        c.halfW = halfW;
      }
    }
    const layerDefs: Array<[THREE.BufferGeometry, THREE.Material, boolean]> = [
      [bundle.body, mats.paintMat, true],
      [bundle.glass, mats.glassMat, false],
      [bundle.trim, mats.trimMat, false],
      [bundle.chrome, mats.chromeMat, false],
      [bundle.tires, mats.tireMat, false],
    ];
    if (bundle.accent) {
      layerDefs.push([bundle.accent, bundle.accentKind === 'taxi_beacon' ? mats.taxiBeaconMat : mats.cargoWhiteMat, false]);
    }
    const mk = (geo: THREE.BufferGeometry, mat: THREE.Material, name: string) => {
      disposables.push(geo);
      const m = new THREE.InstancedMesh(geo, mat, count);
      m.name = `Traffic_${kind}_${name}`;
      m.frustumCulled = false;
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      for (let i = 0; i < count; i++) m.setMatrixAt(i, zeroMat);
      group.add(m);
      return m;
    };
    const layers = layerDefs.map(([g, m, tinted], idx) => {
      const inst = mk(g, m, `L${idx}`);
      inst.castShadow = idx === 0 || idx === 4;
      inst.receiveShadow = true;
      if (tinted) {
        for (const c of cars) if (c.kind === kind) inst.setColorAt(c.slot, c.color);
        if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      }
      return inst;
    });
    const head = mk(bundle.headlights, headLightMat, 'Head');
    const tail = mk(bundle.taillights, tailLightMat, 'Tail');
    const white = new THREE.Color(0.3, 0.3, 0.32);
    for (let i = 0; i < count; i++) {
      head.setColorAt(i, white);
      tail.setColorAt(i, white);
    }
    kindMeshes.set(kind, { layers, head, tail });
  }

  // ---- 7. Simulation helpers ----
  let now = 0;
  let activeCount = 0;
  let grid = new Map<number, Car[]>();
  const gKey = (x: number, z: number) => (Math.floor(x / GRID) + 500) * 2000 + (Math.floor(z / GRID) + 500);

  const sOn = (car: Car, lane: Lane): number => {
    if (car.lane === lane) return car.s;
    if (car.lc && car.lc.from === lane) return car.s / car.lc.ratio;
    return -1e9;
  };

  const removeFrom = (arr: Car[], car: Car) => {
    const i = arr.indexOf(car);
    if (i >= 0) {
      arr[i] = arr[arr.length - 1];
      arr.pop();
    }
  };

  const clearRequest = (car: Car) => {
    if (car.reqConn) {
      car.reqConn.startNode.requests.delete(car);
      car.reqConn = null;
    }
  };

  const releaseAll = (car: Car) => {
    clearRequest(car);
    for (const g of car.grants) g.conn.holders.delete(car);
    car.grants.length = 0;
    for (const g of car.zoneGrants) g.zone.holders.delete(car);
    car.zoneGrants.length = 0;
    for (const z of car.zoneReqs) z.requests.delete(car);
    car.zoneReqs.clear();
  };

  const tryZone = (car: Car, z: Zone, dEnd: number): boolean => {
    let req = z.requests.get(car);
    if (!req) {
      req = { t: now, seen: now, ready: false };
      z.requests.set(car, req);
      car.zoneReqs.add(z);
    }
    req.seen = now;
    req.ready = false;
    for (const cz of z.conflicts) for (const h of cz.holders) if (h !== car) return false;
    req.ready = true;
    const myP = z.prio + (now - req.t) / 12 + (car.id % 997) * 1e-7;
    for (const cz of z.conflicts) {
      for (const [oc, r] of cz.requests) {
        if (oc === car || !r.ready || now - r.seen > 0.25) continue;
        if (cz.prio + (now - r.t) / 12 + (oc.id % 997) * 1e-7 > myP) return false;
      }
    }
    z.holders.add(car);
    z.requests.delete(car);
    car.zoneReqs.delete(z);
    car.zoneGrants.push({ zone: z, left: dEnd + car.len * 0.5 + 1.0 });
    return true;
  };

  const detach = (car: Car) => {
    releaseAll(car);
    if (car.lane) removeFrom(car.lane.cars, car);
    if (car.lc) removeFrom(car.lc.from.cars, car);
    car.lc = null;
    car.lane = null;
    car.route.length = 0;
    car.placed = false;
  };

  const roomAtStart = (lane: Lane): number => {
    let m = Infinity;
    for (const o of lane.cars) m = Math.min(m, sOn(o, lane) - o.len * 0.5);
    return m;
  };

  const prioOf = (car: Car, conn: Lane, t: number) => conn.prio + (now - t) / 12 + (car.id % 997) * 1e-7;

  const tryGrant = (car: Car, conn: Lane): boolean => {
    if (conn.holders.has(car)) return true;
    const node = conn.startNode;
    let req = node.requests.get(car);
    if (!req || req.conn !== conn) {
      if (car.reqConn && car.reqConn !== conn) clearRequest(car);
      req = { conn, t: now, ready: false };
      node.requests.set(car, req);
      car.reqConn = conn;
    }
    req.ready = false;
    for (const c of conn.conflicts) {
      for (const h of c.holders) if (h !== car) return false;
    }
    if (conn.conflicts.length > 0) {
      // Don't block the box: only enter when there is room on the far side
      const to = conn.to!;
      // Cars already committed to this connector will use up room on the far side first
      let needed = car.len + 3;
      for (const h of conn.holders) if (h !== car && h.lane !== to) needed += h.len + 2.5;
      if (to.len > needed && roomAtStart(to) < needed) return false;
      req.ready = true;
      // Yield to higher-priority conflicting requests that could actually go now
      const myP = prioOf(car, conn, req.t);
      for (const [oc, r] of node.requests) {
        if (oc === car || r.conn === conn || !r.ready || !conn.conflictSet.has(r.conn)) continue;
        if (prioOf(oc, r.conn, r.t) > myP) return false;
      }
    }
    conn.holders.add(car);
    node.requests.delete(car);
    car.reqConn = null;
    car.grants.push({ conn, entered: false, left: conn.len + car.len + 1.5 });
    return true;
  };

  const chooseNext = (lane: Lane): Lane | null => {
    if (lane.isConn) return lane.to;
    const opts = lane.out;
    if (opts.length === 0) return null;
    if (opts.length === 1) return opts[0];
    let total = 0;
    for (const o of opts) total += o.routeWeight + 0.001;
    let r = rng() * total;
    for (const o of opts) {
      r -= o.routeWeight + 0.001;
      if (r <= 0) return o;
    }
    return opts[opts.length - 1];
  };

  const ensureRoute = (car: Car) => {
    let acc = car.lane ? car.lane.len - car.s : 0;
    for (const l of car.route) acc += l.len;
    while (car.route.length < 8 && acc < 320) {
      const last = car.route.length ? car.route[car.route.length - 1] : car.lane!;
      const nxt = chooseNext(last);
      if (!nxt) break;
      car.route.push(nxt);
      acc += nxt.len;
    }
  };

  const sampleLane = (lane: Lane, s: number, out: { x: number; z: number }) => {
    const cum = lane.cum;
    const n = cum.length;
    if (s <= 0) {
      out.x = lane.xs[0];
      out.z = lane.zs[0];
      return;
    }
    if (s >= cum[n - 1]) {
      out.x = lane.xs[n - 1];
      out.z = lane.zs[n - 1];
      return;
    }
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= s) lo = mid;
      else hi = mid;
    }
    const seg = cum[hi] - cum[lo];
    const t = seg > 1e-6 ? (s - cum[lo]) / seg : 0;
    out.x = lane.xs[lo] + (lane.xs[hi] - lane.xs[lo]) * t;
    out.z = lane.zs[lo] + (lane.zs[hi] - lane.zs[lo]) * t;
  };

  const tmpA = { x: 0, z: 0 };
  const tmpB = { x: 0, z: 0 };
  const tmpC = { x: 0, z: 0 };

  const laneHeading = (lane: Lane, s: number) => {
    sampleLane(lane, s - 1.4, tmpA);
    sampleLane(lane, s + 1.4, tmpB);
    return Math.atan2(tmpB.x - tmpA.x, tmpB.z - tmpA.z);
  };

  const placeCar = (car: Car, lane: Lane, s: number, v: number) => {
    car.lane = lane;
    car.s = s;
    car.v = v;
    car.route.length = 0;
    car.stuck = 0;
    car.lcCooldown = 2 + rng() * 4;
    car.blockedBy = null;
    car.passThrough = null;
    lane.cars.push(car);
    sampleLane(lane, s, tmpC);
    car.x = tmpC.x;
    car.z = tmpC.z;
    car.yaw = laneHeading(lane, s);
    car.y = heightfield.getHeight(car.x, car.z) + ROAD_Y;
    car.placed = true;
    ensureRoute(car);
  };

  const isClearOnLane = (lane: Lane, s: number, ahead: number, behind: number) => {
    for (const o of lane.cars) {
      const so = sOn(o, lane);
      if (so > s - behind && so < s + ahead) return false;
    }
    return true;
  };

  const isClearSpatial = (x: number, z: number, r: number) => {
    for (const c of cars) {
      if (!c.placed) continue;
      const dx = c.x - x;
      const dz = c.z - z;
      if (dx * dx + dz * dz < r * r) return false;
    }
    return true;
  };

  const trySpawn = (car: Car, focus: THREE.Vector3, minFocusDist: number, preferPortal: boolean): boolean => {
    if (preferPortal && portalEntries.length) {
      for (let attempt = 0; attempt < 6; attempt++) {
        const lane = portalEntries[Math.floor(rng() * portalEntries.length)];
        const s = Math.min(3, lane.len * 0.3);
        sampleLane(lane, s, tmpC);
        if (Math.hypot(tmpC.x - focus.x, tmpC.z - focus.z) < 70) continue;
        if (roomAtStart(lane) < 22 || !isClearSpatial(tmpC.x, tmpC.z, 8)) continue;
        placeCar(car, lane, s, Math.min(lane.vmax[0], car.vCap) * 0.85);
        return true;
      }
    }
    if (spawnLanes.length === 0) return false;
    for (let attempt = 0; attempt < 24; attempt++) {
      const r = rng() * spawnTotal;
      let lo = 0;
      let hi = spawnCum.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (spawnCum[mid] < r) lo = mid + 1;
        else hi = mid;
      }
      const lane = spawnLanes[lo];
      const s = 4 + rng() * Math.max(0, lane.len - 8);
      sampleLane(lane, s, tmpC);
      if (Math.hypot(tmpC.x - focus.x, tmpC.z - focus.z) < minFocusDist) continue;
      if (!isClearOnLane(lane, s, 26, 18) || !isClearSpatial(tmpC.x, tmpC.z, 7)) continue;
      if (lane.zones.some((z) => s > z.s0 - 8 && s < z.s1 + 4)) continue;
      placeCar(car, lane, s, Math.min(lane.limit, car.vCap) * 0.6);
      return true;
    }
    return false;
  };

  const setDensity = (d: TrafficDensity): number => {
    let target = 0;
    if (d !== 'off' && spawnLanes.length > 0) {
      target = clamp(Math.round(totalLaneLen / DENSITY_SPACING[d]), 4, maxCars);
    }
    target = Math.min(target, maxCars);
    for (let i = 0; i < cars.length; i++) {
      const c = cars[i];
      const want = i < target;
      if (want && !c.active) {
        c.active = true;
        c.respawnTimer = 0;
        trySpawn(c, lastFocus, 30, false);
      } else if (!want && c.active) {
        c.active = false;
        detach(c);
        hideCar(c);
      }
    }
    activeCount = target;
    return target;
  };

  const hideCar = (car: Car) => {
    const km = kindMeshes.get(car.kind);
    if (!km) return;
    for (const l of km.layers) {
      l.setMatrixAt(car.slot, zeroMat);
      l.instanceMatrix.needsUpdate = true;
    }
    km.head.setMatrixAt(car.slot, zeroMat);
    km.tail.setMatrixAt(car.slot, zeroMat);
    km.head.instanceMatrix.needsUpdate = true;
    km.tail.instanceMatrix.needsUpdate = true;
  };

  const respawn = (car: Car, focus: THREE.Vector3, preferPortal: boolean) => {
    detach(car);
    if (!trySpawn(car, focus, 120, preferPortal)) {
      car.respawnTimer = 1.0;
      hideCar(car);
    }
  };

  // Per-frame scratch
  const samplesX = new Float32Array(64);
  const samplesZ = new Float32Array(64);
  const samplesD = new Float32Array(64);
  const samplesHX = new Float32Array(64);
  const samplesHZ = new Float32Array(64);
  const nearCars: Car[] = [];
  const dynColliders: CircleCollider[] = [];
  const colliderPool: CircleCollider[] = [];
  let lastFocus = initialFocus.clone();

  const idm = (car: Car, v: number, vDes: number, gap: number, vl: number) => {
    const free = 1 - Math.pow(v / Math.max(vDes, 0.1), 4);
    if (!Number.isFinite(gap)) return car.accel * free;
    const ss = IDM_S0 + Math.max(0, v * IDM_T + (v * (v - vl)) / (2 * Math.sqrt(car.accel * IDM_B)));
    const g = Math.max(gap, 0.05);
    return car.accel * (free - (ss / g) * (ss / g));
  };

  const considerLaneChange = (car: Car, leaderGap: number, leaderV: number, vDes: number) => {
    const lane = car.lane!;
    if (lane.isConn || !lane.siblings || lane.siblings.length < 2 || car.lc || car.lcCooldown > 0) return;
    const remaining = lane.len - car.s;
    if (remaining < car.v * 4 + 30 || car.s < 8) return;
    const v = car.v;
    const wantFaster = leaderGap < 70 && leaderV < Math.min(vDes, car.vCap) - 2.5;
    const candidates: Lane[] = [];
    const idx = lane.laneIdx;
    if (wantFaster) {
      if (idx + 1 < lane.siblings.length) candidates.push(lane.siblings[idx + 1]);
      if (idx > 0) candidates.push(lane.siblings[idx - 1]);
    } else if (idx > 0 && leaderGap > 90 && rng() < 0.02) {
      candidates.push(lane.siblings[idx - 1]); // keep to the curbside lane when it is free
    }
    for (const T of candidates) {
      const ratio = T.len / lane.len;
      const sT = car.s * ratio;
      let ok = true;
      let tgtAheadGap = Infinity;
      let tgtAheadV = 0;
      for (const o of T.cars) {
        if (o === car) continue;
        const so = sOn(o, T);
        const d = so - sT;
        const half = (car.len + o.len) * 0.5;
        if (d >= 0) {
          const gap = d - half;
          if (gap < Math.max(7, v * 0.9)) ok = false;
          if (gap < tgtAheadGap) {
            tgtAheadGap = gap;
            tgtAheadV = o.v;
          }
        } else {
          const gap = -d - half;
          if (gap < 5 + o.v * 1.0 + Math.max(0, o.v - v) * 2.5) ok = false;
        }
        if (!ok) break;
      }
      if (!ok) continue;
      if (wantFaster && tgtAheadGap < 120 && tgtAheadV <= leaderV + 1) continue;
      // Never change lanes inside or right before a conflict zone on either lane
      const span0 = sT - 8;
      const span1 = sT + v * 4 + 20;
      if (T.zones.some((z) => z.s1 > span0 && z.s0 < span1)) continue;
      if (lane.zones.some((z) => z.s1 > car.s - 8 && z.s0 < car.s + v * 4 + 20)) continue;
      // Body check at the target spot against every nearby car (crossing roads included)
      sampleLane(T, sT, tmpB);
      const tyaw = laneHeading(T, sT);
      let blocked = false;
      for (const o of cars) {
        if (o === car || !o.active || !o.placed) continue;
        if (Math.abs(o.x - tmpB.x) > 9 || Math.abs(o.z - tmpB.z) > 9) continue;
        if (obbOverlap(tmpB.x, tmpB.z, tyaw, car.len * 0.5 + 1.5, car.halfW + 0.3, o.x, o.z, o.yaw, o.len * 0.5, o.halfW)) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
      // Commit: car now lives on T, keeps a ghost on the old lane until it has crossed over
      clearRequest(car);
      for (let i = car.grants.length - 1; i >= 0; i--) {
        if (!car.grants[i].entered) {
          car.grants[i].conn.holders.delete(car);
          car.grants.splice(i, 1);
        }
      }
      sampleLane(lane, car.s, tmpA);
      sampleLane(T, sT, tmpB);
      const hdg = laneHeading(lane, car.s);
      const cross = Math.sin(hdg) * (tmpB.z - tmpA.z) - Math.cos(hdg) * (tmpB.x - tmpA.x);
      car.lc = { from: lane, ratio, t: 0, dur: clamp(2.4 + v * 0.03, 2.4, 3.6), sideSign: cross > 0 ? -1 : 1 };
      car.lane = T;
      car.s = sT;
      T.cars.push(car);
      car.route.length = 0;
      ensureRoute(car);
      car.lcCooldown = 6 + rng() * 6;
      return;
    }
  };

  const basisMat = new THREE.Matrix4();
  const upVec = new THREE.Vector3();
  const fwdVec = new THREE.Vector3();
  const rightVec = new THREE.Vector3();
  const tailOn = new THREE.Color();
  const headOn = new THREE.Color();
  const positions = new Float32Array(maxCars * 2);
  let positionsCount = 0;

  const writeCar = (car: Car, nightFactor: number) => {
    const km = kindMeshes.get(car.kind);
    if (!km) return;
    const n = heightfield.getNormal(car.x, car.z);
    upVec.set(n.nx, Math.max(0.75, n.ny), n.nz).normalize();
    fwdVec.set(Math.sin(car.yaw), 0, Math.cos(car.yaw));
    fwdVec.addScaledVector(upVec, -fwdVec.dot(upVec)).normalize();
    rightVec.crossVectors(upVec, fwdVec).normalize();
    basisMat.makeBasis(rightVec, upVec, fwdVec);
    basisMat.setPosition(car.x, car.y, car.z);
    for (const l of km.layers) l.setMatrixAt(car.slot, basisMat);
    km.head.setMatrixAt(car.slot, basisMat);
    km.tail.setMatrixAt(car.slot, basisMat);
    const night = clamp(nightFactor, 0, 1);
    if (car.braking) tailOn.setRGB(1.25, 0.04, 0.03);
    else tailOn.setRGB(0.18 + night * 0.32, 0.015, 0.012);
    headOn.setRGB(0.3 + night * 0.9, 0.3 + night * 0.86, 0.32 + night * 0.7);
    km.tail.setColorAt(car.slot, tailOn);
    km.head.setColorAt(car.slot, headOn);
  };

  // ---- 8. Per-car update ----
  const updateCar = (car: Car, dt: number, input: TrafficUpdateInput) => {
    const lane0 = car.lane!;
    if (car.lcCooldown > 0) car.lcCooldown -= dt;
    if (car.passTimer > 0) {
      car.passTimer -= dt;
      if (car.passTimer <= 0) car.passThrough = null;
    }
    if (car.lc) {
      car.lc.t += dt / car.lc.dur;
      if (car.lc.t >= 1) {
        removeFrom(car.lc.from.cars, car);
        car.lc = null;
      }
    }
    ensureRoute(car);

    const v = car.v;
    const lookDist = (v * v) / (2 * B_COMF) + 40;
    const obsDist = Math.min(lookDist, 70);
    const reqDist = Math.max((v * v) / (2 * 4.0) + 10, 22);
    let vDes = Math.min(car.vCap, lane0.limit);
    let minGap = Infinity;
    let acc = Infinity;

    let leaderGap = Infinity;
    let leaderV = 0;
    let leaderCar: Car | null = null;

    // Leader on the current lane
    for (const o of lane0.cars) {
      if (o === car) continue;
      const so = sOn(o, lane0);
      if (so < car.s || (so === car.s && o.id < car.id)) continue;
      const gap = so - car.s - (car.len + o.len) * 0.5;
      if (gap < leaderGap) {
        leaderGap = gap;
        leaderV = o.v;
        leaderCar = o;
      }
    }
    // While changing lanes, also respect cars ahead on the lane being left
    if (car.lc) {
      const sf = car.s / car.lc.ratio;
      for (const o of car.lc.from.cars) {
        if (o === car) continue;
        const so = sOn(o, car.lc.from);
        if (so < sf) continue;
        const gap = so - sf - (car.len + o.len) * 0.5;
        if (gap < leaderGap) {
          leaderGap = gap;
          leaderV = o.v;
          leaderCar = o;
        }
      }
    }

    // Walk lane + route: speed profile, stop lines, leaders further ahead, obstacle samples
    let nSamples = 0;
    let lastSampleD = -10;
    let base = -car.s;
    let stopGap = Infinity;
    let L: Lane = lane0;
    let ri = -1;
    let leaderFound = leaderCar !== null;
    for (;;) {
      const n = L.xs.length;
      for (let i = 0; i < n; i++) {
        const d = base + L.cum[i];
        if (d < 0) continue;
        if (d > lookDist) break;
        const vp = Math.min(L.vmax[i], car.vCap);
        const allowed = Math.sqrt(vp * vp + 2 * B_COMF * Math.max(0, d - 2));
        if (allowed < vDes) vDes = allowed;
        if (d <= obsDist && d - lastSampleD >= 2.0 && nSamples < 64) {
          samplesX[nSamples] = L.xs[i];
          samplesZ[nSamples] = L.zs[i];
          samplesD[nSamples] = d;
          const j = Math.min(n - 1, i + 1);
          const k = j === i ? Math.max(0, i - 1) : i;
          const hx = L.xs[j] - L.xs[k];
          const hz = L.zs[j] - L.zs[k];
          const hl = Math.hypot(hx, hz) || 1;
          samplesHX[nSamples] = hx / hl;
          samplesHZ[nSamples] = hz / hl;
          nSamples++;
          lastSampleD = d;
        }
      }
      // Conflict zones on this lane (in order): reserve before entering, queue rule as for junctions
      let zoneStop = false;
      for (const z of L.zones) {
        const d = base + z.s0;
        const dEnd = base + z.s1;
        if (dEnd < -car.len * 0.5 || z.holders.has(car)) continue;
        if (d > reqDist) {
          zoneStop = true;
          break;
        }
        let ok = true;
        if (leaderCar) {
          const leadDist = leaderGap + (car.len + leaderCar.len) * 0.5;
          ok = leadDist - leaderCar.len * 0.5 > dEnd + car.len * 0.5 + 1.5;
        }
        if (ok) ok = tryZone(car, z, dEnd);
        if (!ok) {
          stopGap = Math.min(stopGap, d - car.len * 0.5 - 0.6);
          zoneStop = true;
          break;
        }
      }
      if (zoneStop) break;
      const endD = base + L.len;
      ri++;
      if (endD > lookDist) break;
      const nextL = ri < car.route.length ? car.route[ri] : null;
      if (!nextL) {
        if (!L.endNode.isPortal || L.isConn) stopGap = Math.min(stopGap, endD - car.len * 0.5 - 0.5);
        break;
      }
      if (nextL.isConn && leaderFound) {
        // Only the first car before a junction may hold it; queued cars giving up early
        // reservations prevents "my leader waits for traffic that waits for my reservation" cycles.
        const gi = car.grants.findIndex((g) => g.conn === nextL && !g.entered);
        if (gi >= 0) {
          nextL.holders.delete(car);
          car.grants.splice(gi, 1);
        }
        if (car.reqConn === nextL) clearRequest(car);
        break;
      }
      if (nextL.isConn && !nextL.holders.has(car)) {
        // Beyond request range there is nothing to stop for yet; closer, ask for the junction
        if (endD > reqDist) break;
        if (!tryGrant(car, nextL)) {
          stopGap = Math.min(stopGap, endD - L.stopBack - car.len * 0.5 - 0.6);
          break;
        }
      }
      // Keep a reservation only while the far side has room; otherwise hand the junction back
      if (nextL.isConn && nextL.conflicts.length > 0) {
        const g = car.grants.find((gg) => gg.conn === nextL && !gg.entered);
        const to = nextL.to!;
        const stopAt = endD - L.stopBack - car.len * 0.5 - 0.6;
        const canStop = stopAt > (v * v) / (2 * 4.0) + 0.5;
        if (g && canStop && to.len > car.len + 3 && roomAtStart(to) < car.len * 0.5 + 1.0) {
          nextL.holders.delete(car);
          car.grants.splice(car.grants.indexOf(g), 1);
          stopGap = Math.min(stopGap, endD - L.stopBack - car.len * 0.5 - 0.6);
          break;
        }
      }
      base = endD;
      L = nextL;
      if (!leaderFound) {
        // Connectors leaving the same lane share their first metres: a car that just took a
        // different branch is still in front of us until it has pulled away.
        const shared = L.isConn && L.from ? L.from.out : null;
        const lists = shared ?? [L];
        for (const LL of lists) {
          for (const o of LL.cars) {
            if (o === car) continue;
            const so = sOn(o, LL);
            if (LL !== L && so > 14) continue;
            const gap = base + so - (car.len + o.len) * 0.5;
            if (gap < leaderGap) {
              leaderGap = gap;
              leaderV = LL === L ? o.v : 0;
              leaderCar = o;
            }
          }
        }
        if (leaderCar) leaderFound = true;
      }
    }

    let reason = 'free';
    const note = (a: number, r: string) => {
      if (a < acc) {
        acc = a;
        reason = r;
      }
    };
    if (leaderCar && Number.isFinite(leaderGap)) {
      note(idm(car, v, vDes, leaderGap, leaderV), 'leader');
      minGap = Math.min(minGap, leaderGap);
    }
    if (Number.isFinite(stopGap)) {
      note(idm(car, v, vDes, stopGap, 0), car.reqConn ? 'junction' : 'deadend');
      minGap = Math.min(minGap, stopGap);
    }

    // Obstacles off the lane graph: player, crossing pedestrians, other cars in our path
    let blocker: Car | null = null;
    if (nSamples > 0) {
      const reach = obsDist + 4;
      const testPoint = (ox: number, oz: number, radius: number): number => {
        for (let k = 0; k < nSamples; k++) {
          const dx = samplesX[k] - ox;
          const dz = samplesZ[k] - oz;
          if (dx * dx + dz * dz < radius * radius) return k;
        }
        return -1;
      };
      for (const ob of input.obstacles) {
        if (Math.abs(ob.x - car.x) > reach || Math.abs(ob.z - car.z) > reach) continue;
        const k = testPoint(ob.x, ob.z, ob.radius + car.halfW);
        if (k < 0) continue;
        const gap = samplesD[k] - car.len * 0.5 - ob.radius - 0.8;
        const vAlong = Math.max(0, ob.vx * samplesHX[k] + ob.vz * samplesHZ[k]);
        note(idm(car, v, vDes, gap, vAlong), 'player');
        minGap = Math.min(minGap, gap);
      }
      for (const p of input.pedestrians) {
        if (Math.abs(p.x - car.x) > reach || Math.abs(p.z - car.z) > reach) continue;
        const k = testPoint(p.x, p.z, car.halfW + 1.1);
        if (k < 0) continue;
        const gap = samplesD[k] - car.len * 0.5 - 1.8;
        note(idm(car, v, vDes, gap, 0), 'pedestrian');
        minGap = Math.min(minGap, gap);
      }
      // Other cars (spatial grid), skipping ones the lane logic already handles
      nearCars.length = 0;
      const r = Math.ceil(reach / GRID);
      const cx0 = Math.floor(car.x / GRID);
      const cz0 = Math.floor(car.z / GRID);
      for (let dz = -r; dz <= r; dz++) {
        for (let dx = -r; dx <= r; dx++) {
          const list = grid.get((cx0 + dx + 500) * 2000 + (cz0 + dz + 500));
          if (list) for (const o of list) nearCars.push(o);
        }
      }
      let bestGap = Infinity;
      let bestV = 0;
      const dbg = car.id === debugCarId ? debugLog : null;
      if (dbg) dbg.push(`t=${now.toFixed(2)} lane=${lane0.id} s=${car.s.toFixed(1)} nS=${nSamples} first=(${samplesD[0]?.toFixed(1)}) last=${samplesD[nSamples - 1]?.toFixed(1)} near=${nearCars.map((c) => c.id).join(',')}`);
      for (const o of nearCars) {
        if (dbg && o.id === debugOtherId) dbg.push(`  o#${o.id} dy=${(o.y - car.y).toFixed(2)} sameLane=${o.lane === lane0} sib=${!!(o.lane && lane0.siblings && o.lane.siblings === lane0.siblings)} pass=${o === car.passThrough} d=${Math.hypot(o.x - car.x, o.z - car.z).toFixed(2)}`);
        if (o === car || o === car.passThrough) continue;
        if (Math.abs(o.y - car.y) > 2.5) continue;
        if (o.lane === lane0 || (car.lc && o.lane === car.lc.from) || (o.lc && o.lc.from === lane0)) continue;
        // Same-direction neighbours on a multi-lane road are handled by the lane-change gap logic
        if (o.lane && lane0.siblings && o.lane.siblings === lane0.siblings) continue;
        const ofx = Math.sin(o.yaw);
        const ofz = Math.cos(o.yaw);
        // Would our car body, moved to a point ahead on our path, touch the other car's body?
        const reachSq = ((car.len + o.len) * 0.5 + 0.5) ** 2;
        let k = -1;
        for (let kk = 0; kk < nSamples; kk++) {
          const dx = samplesX[kk] - o.x;
          const dz = samplesZ[kk] - o.z;
          if (dx * dx + dz * dz > reachSq) continue;
          const syaw = Math.atan2(samplesHX[kk], samplesHZ[kk]);
          if (obbOverlap(samplesX[kk], samplesZ[kk], syaw, car.len * 0.5 + 0.3, car.halfW + 0.15, o.x, o.z, o.yaw, o.len * 0.5, o.halfW)) {
            k = kk;
            break;
          }
        }
        if (k < 0) continue;
        // samples are candidate positions of our centre: we may advance to just before sample k
        const gap = samplesD[k] - 1.0;
        if (gap < bestGap) {
          bestGap = gap;
          bestV = Math.max(0, o.v * (ofx * samplesHX[k] + ofz * samplesHZ[k]));
          blocker = o;
        }
      }
      if (blocker) {
        note(idm(car, v, vDes, bestGap, bestV), 'othercar');
        minGap = Math.min(minGap, bestGap);
      }
    }
    car.blockedBy = blocker;
    car.reason = reason;

    if (!Number.isFinite(acc)) acc = idm(car, v, vDes, Infinity, 0);
    acc = clamp(acc, -MAX_DECEL, car.accel);
    car.braking = acc < -0.9 || (v < 0.6 && minGap < 6);
    car.lastAcc = acc;

    let nv = Math.max(0, v + acc * dt);
    let ds = nv * dt;
    if (Number.isFinite(minGap)) {
      const allowed = Math.max(0, minGap - 0.15);
      if (ds > allowed) {
        ds = allowed;
        nv = Math.min(nv, allowed / Math.max(dt, 1e-3));
      }
    }
    car.v = nv;

    // Stuck handling
    if (nv < 0.25) car.stuck += dt;
    else car.stuck = 0;
    const fdx = car.x - input.focus.x;
    const fdz = car.z - input.focus.z;
    const focusDist = Math.hypot(fdx, fdz);
    // Two cars blocking each other's bodies: never drive through, lift one out when unseen
    const standoff = car.stuck > 7 && blocker !== null && blocker.v < 0.25 && blocker.stuck > 7;
    if ((standoff && focusDist > 30) || (car.stuck > 25 && focusDist > 35)) {
      respawn(car, input.focus, false);
      return;
    }

    for (let i = car.zoneGrants.length - 1; i >= 0; i--) {
      const g = car.zoneGrants[i];
      g.left -= ds;
      if (g.left <= 0) {
        g.zone.holders.delete(car);
        car.zoneGrants.splice(i, 1);
      }
    }

    // Grants advance once their connector has been entered
    for (let i = car.grants.length - 1; i >= 0; i--) {
      const g = car.grants[i];
      if (!g.entered) continue;
      g.left -= ds;
      if (g.left <= 0) {
        g.conn.holders.delete(car);
        car.grants.splice(i, 1);
      }
    }

    // Integrate along lanes
    car.s += ds;
    while (car.s > car.lane!.len) {
      const cur = car.lane!;
      const over = car.s - cur.len;
      const next = car.route.shift();
      if (!next) {
        if (cur.endNode.isPortal && !cur.isConn) {
          respawn(car, input.focus, true);
          return;
        }
        car.s = cur.len;
        car.v = 0;
        if (focusDist > 70) {
          respawn(car, input.focus, false);
          return;
        }
        break;
      }
      if (next.isConn && !next.holders.has(car) && !tryGrant(car, next)) {
        // Should not happen (stop line), but never enter an unreserved junction
        car.route.unshift(next);
        car.s = cur.len;
        car.v = 0;
        break;
      }
      removeFrom(cur.cars, car);
      if (car.lc) {
        removeFrom(car.lc.from.cars, car);
        car.lc = null;
      }
      next.cars.push(car);
      car.lane = next;
      car.s = over;
      for (const g of car.grants) if (g.conn === next) g.entered = true;
    }

    if (!car.lc && car.lane && !car.lane.isConn) considerLaneChange(car, leaderGap, leaderV, vDes);

    // Pose
    const lane = car.lane!;
    sampleLane(lane, car.s, tmpC);
    let px = tmpC.x;
    let pz = tmpC.z;
    let targetYaw = laneHeading(lane, car.s);
    if (car.lc) {
      sampleLane(car.lc.from, car.s / car.lc.ratio, tmpA);
      const t = car.lc.t;
      const u = t * t * (3 - 2 * t);
      px = tmpA.x + (px - tmpA.x) * u;
      pz = tmpA.z + (pz - tmpA.z) * u;
      targetYaw += car.lc.sideSign * Math.sin(Math.PI * t) * 0.09;
    }
    car.x = px;
    car.z = pz;
    car.y = heightfield.getHeight(px, pz) + ROAD_Y;
    car.yaw = targetYaw;
  };

  // ---- 9. Frame update ----
  const update = (input: TrafficUpdateInput) => {
    const dt = Math.min(input.dt, 0.05);
    if (dt <= 0) return;
    now += dt;
    lastFocus.copy(input.focus);

    // Rebuild spatial grid from last frame's positions
    grid = new Map();
    for (const c of cars) {
      if (!c.active || !c.placed) continue;
      const k = gKey(c.x, c.z);
      let list = grid.get(k);
      if (!list) {
        list = [];
        grid.set(k, list);
      }
      list.push(c);
    }

    for (const c of cars) {
      if (!c.active) continue;
      if (!c.placed) {
        c.respawnTimer -= dt;
        if (c.respawnTimer <= 0 && !trySpawn(c, input.focus, 120, rng() < 0.5)) c.respawnTimer = 1.0;
        continue;
      }
      updateCar(c, dt, input);
    }

    // Matrices, lights, colliders near the player, minimap positions
    dynColliders.length = 0;
    positionsCount = 0;
    let poolIdx = 0;
    for (const c of cars) {
      if (!c.active || !c.placed) continue;
      writeCar(c, input.nightFactor);
      positions[positionsCount * 2] = c.x;
      positions[positionsCount * 2 + 1] = c.z;
      positionsCount++;
      if (Math.abs(c.x - input.focus.x) < 60 && Math.abs(c.z - input.focus.z) < 60) {
        const fx = Math.sin(c.yaw);
        const fz = Math.cos(c.yaw);
        const off = Math.max(0, c.len * 0.5 - c.halfW);
        for (const sgn of [1, -1]) {
          let col = colliderPool[poolIdx];
          if (!col) {
            col = { kind: 'prop', x: 0, z: 0, radius: 1, label: 'traffic' };
            colliderPool[poolIdx] = col;
          }
          poolIdx++;
          col.x = c.x + fx * off * sgn;
          col.z = c.z + fz * off * sgn;
          col.radius = c.halfW + 0.05;
          dynColliders.push(col);
        }
      }
    }
    collisionWorld.setDynamicCircles(dynColliders);
    for (const km of kindMeshes.values()) {
      for (const l of km.layers) l.instanceMatrix.needsUpdate = true;
      km.head.instanceMatrix.needsUpdate = true;
      km.tail.instanceMatrix.needsUpdate = true;
      if (km.head.instanceColor) km.head.instanceColor.needsUpdate = true;
      if (km.tail.instanceColor) km.tail.instanceColor.needsUpdate = true;
    }
  };

  const probeCrosswalk = (x: number, z: number): boolean => {
    for (const c of cars) {
      if (!c.active || !c.placed) continue;
      const dx = x - c.x;
      const dz = z - c.z;
      const d = Math.hypot(dx, dz);
      if (d > 60) continue;
      if (d < 5) return true;
      const toward = dx * Math.sin(c.yaw) + dz * Math.cos(c.yaw);
      if (toward > 0 && d < Math.max(12, c.v * 2.6 + 8)) return true;
    }
    return false;
  };

  const boxesOverlap = (a: Car, b: Car, shrink = 0.1): boolean => {
    const axes = [a.yaw, a.yaw + Math.PI / 2, b.yaw, b.yaw + Math.PI / 2];
    const ext = (c: Car, ax: number, az: number) => {
      const fx = Math.sin(c.yaw);
      const fz = Math.cos(c.yaw);
      const hl = c.len * 0.5 - shrink;
      const hw = c.halfW - shrink;
      return Math.abs(fx * ax + fz * az) * hl + Math.abs(fz * ax - fx * az) * hw;
    };
    for (const ang of axes) {
      const ax = Math.sin(ang);
      const az = Math.cos(ang);
      const dist = Math.abs((b.x - a.x) * ax + (b.z - a.z) * az);
      if (dist > ext(a, ax, az) + ext(b, ax, az)) return false;
    }
    return true;
  };

  const debugOverlaps = (): string[] => {
    const live = cars.filter((c) => c.active && c.placed);
    const out: string[] = [];
    const desc = (c: Car) =>
      `#${c.id} ${c.kind} lane=${c.lane?.id}${c.lane?.isConn ? '(conn@n' + c.lane.startNode.id + ')' : '(edge' + c.lane?.edge?.id + ' d' + c.lane?.dir + ' i' + c.lane?.laneIdx + ')'} s=${c.s.toFixed(1)}/${c.lane?.len.toFixed(1)} v=${c.v.toFixed(1)} why=${c.reason} lc=${c.lc ? c.lc.from.id + '@' + c.lc.t.toFixed(2) : '-'}`;
    for (let i = 0; i < live.length; i++) {
      for (let j = i + 1; j < live.length; j++) {
        const a = live[i];
        const b = live[j];
        if (Math.abs(a.x - b.x) > 8 || Math.abs(a.z - b.z) > 8 || Math.abs(a.y - b.y) > 2.5) continue;
        if (boxesOverlap(a, b)) out.push(`${desc(a)}  <->  ${desc(b)}  dist=${Math.hypot(a.x - b.x, a.z - b.z).toFixed(2)}`);
      }
    }
    return out;
  };

  const debugStuck = (): string[] => {
    const out: string[] = [];
    for (const c of cars) {
      if (!c.active || !c.placed || c.stuck < 10 || c.reason !== 'junction' || !c.reqConn) continue;
      const conn = c.reqConn;
      const holders: string[] = [];
      for (const cf of conn.conflicts) for (const h of cf.holders) holders.push(`#${h.id}(why=${h.reason},stuck=${h.stuck.toFixed(0)},onConn=${h.lane === cf})`);
      const reqs: string[] = [];
      for (const [oc, r] of conn.startNode.requests) if (oc !== c && conn.conflictSet.has(r.conn)) reqs.push(`#${oc.id}(p=${prioOf(oc, r.conn, r.t).toFixed(2)})`);
      const to = conn.to!;
      out.push(`#${c.id} n${conn.startNode.id} deg${conn.startNode.degree} p=${prioOf(c, conn, conn.startNode.requests.get(c)?.t ?? now).toFixed(2)} holders=[${holders.join(' ')}] reqs=[${reqs.join(' ')}] room=${roomAtStart(to).toFixed(1)}`);
    }
    return out;
  };

  let debugCarId = -1;
  let debugOtherId = -1;
  const debugLog: string[] = [];

  const debugStats = () => {
    const live = cars.filter((c) => c.active && c.placed);
    let overlaps = 0;
    let crashes = 0;
    for (let i = 0; i < live.length; i++) {
      for (let j = i + 1; j < live.length; j++) {
        const a = live[i];
        const b = live[j];
        if (Math.abs(a.x - b.x) > 8 || Math.abs(a.z - b.z) > 8 || Math.abs(a.y - b.y) > 2.5) continue;
        if (boxesOverlap(a, b, 0.1)) overlaps++;
        if (boxesOverlap(a, b, 0.35)) crashes++;
      }
    }
    let moving = 0;
    let atLimit = 0;
    let stuck10 = 0;
    let sumKmh = 0;
    for (const c of live) {
      sumKmh += c.v * 3.6;
      if (c.stuck > 10) stuck10++;
      if (c.v > 1) moving++;
      if (c.lane && !c.lane.isConn && c.v >= 0.9 * Math.min(c.lane.limit, c.vCap)) atLimit++;
    }
    const reasons: Record<string, number> = {};
    for (const c of live) if (c.stuck > 10) reasons['stuck_' + c.reason] = (reasons['stuck_' + c.reason] ?? 0) + 1;
    const byType: Record<string, number[]> = {};
    for (const c of live) {
      if (!c.lane || c.lane.isConn || !c.lane.edge || c.v < 1) continue;
      const t = c.lane.edge.road.type + (c.lane.edge.road.type === 'motorway' && c.lane.edge.road.lanes >= 3 ? '_main' : '');
      if (t === 'motorway_main') reasons['mw_' + c.reason] = (reasons['mw_' + c.reason] ?? 0) + 1;
      (byType[t] ??= []).push(c.v * 3.6);
    }
    for (const [t, arr] of Object.entries(byType)) reasons['kmh_' + t] = Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);
    return {
      ...reasons,
      active: activeCount,
      placed: live.length,
      moving,
      atLimit,
      stuck10,
      overlaps,
      crashes,
      avgKmh: live.length ? Math.round(sumKmh / live.length) : 0,
      lanes: lanes.length,
      zones: zoneCount,
      laneKm: Math.round(laneKm * 10) / 10,
    };
  };

  setDensity(initialDensity);

  return {
    group,
    get activeCount() {
      return activeCount;
    },
    laneKm,
    setDensity,
    update,
    probeCrosswalk,
    getCarPositions: () => positions.subarray(0, positionsCount * 2),
    getNearestCars(x, z, max, maxDist) {
      const found: Array<{ x: number; z: number; speed: number; accel: number; d: number }> = [];
      for (const c of cars) {
        if (!c.active || !c.placed) continue;
        const d = Math.hypot(c.x - x, c.z - z);
        if (d <= maxDist) found.push({ x: c.x, z: c.z, speed: c.v, accel: c.lastAcc, d });
      }
      found.sort((a, b) => a.d - b.d);
      return found.slice(0, max);
    },
    debugStats,
    debugOverlaps,
    debugStuck,
    debugTrace: (id: number, other: number) => {
      debugCarId = id;
      debugOtherId = other;
      return debugLog;
    },
    dispose() {
      collisionWorld.setDynamicCircles([]);
      for (const d of disposables) d.dispose();
      for (const km of kindMeshes.values()) {
        for (const l of km.layers) l.dispose();
        km.head.dispose();
        km.tail.dispose();
      }
    },
  };
}
