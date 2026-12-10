import { BarrierData, BuildingData, MapWorldData, RoadSegmentData, Vec2 } from '../core/types';
import { BuildingIndex } from './BuildingIndex';
import { distToSegmentSq, hashString, pointInPolygon, polygonAreaSigned } from '../utils/math';

/**
 * Calibrates OSM data that has no width tags against the buildings around it:
 *
 * 1. Street fitting: untagged residential / service streets default to 6.4 m + 2 x 1.9 m sidewalks,
 *    which is far too wide for old neighbourhood lanes. Along each street we measure the
 *    building-to-building corridor and shrink the carriageway (min 5.2 m two-way so traffic can
 *    pass, 3.2 m one-way) and drop sidewalks that don't fit.
 * 2. Garden walls: small houses get a yard grown out from the house until it meets the street,
 *    a neighbour or another yard, bounded by a low wall with a gate gap on the street side.
 *
 * Runs on a copy every time a location is built (cached map data stays untouched).
 */

const FIT_TYPES = new Set<RoadSegmentData['type']>(['residential', 'service']);
const NON_HOUSE_STYLES = new Set<string>([
  'skyscraper_glass',
  'skyscraper_brutalist',
  'commercial_retail',
  'industrial_metal',
  'civic_classical',
  'brutalist_concrete',
  'skyscraper',
  'commercial',
  'industrial',
  'civic',
]);

class EdgeGrid<T> {
  private cells = new Map<number, T[]>();
  constructor(private readonly cell: number) {}
  private key(cx: number, cz: number) {
    return (cx + 2000) * 5000 + (cz + 2000);
  }
  addBox(minX: number, minZ: number, maxX: number, maxZ: number, item: T): void {
    for (let cz = Math.floor(minZ / this.cell); cz <= Math.floor(maxZ / this.cell); cz++) {
      for (let cx = Math.floor(minX / this.cell); cx <= Math.floor(maxX / this.cell); cx++) {
        const k = this.key(cx, cz);
        let l = this.cells.get(k);
        if (!l) {
          l = [];
          this.cells.set(k, l);
        }
        l.push(item);
      }
    }
  }
  query(x: number, z: number, r: number, out: Set<T>): Set<T> {
    out.clear();
    for (let cz = Math.floor((z - r) / this.cell); cz <= Math.floor((z + r) / this.cell); cz++) {
      for (let cx = Math.floor((x - r) / this.cell); cx <= Math.floor((x + r) / this.cell); cx++) {
        const l = this.cells.get(this.key(cx, cz));
        if (l) for (const it of l) out.add(it);
      }
    }
    return out;
  }
}

interface BEdge {
  ax: number;
  az: number;
  bx: number;
  bz: number;
}

/** Distance along a ray to the first building wall it hits (Infinity if none within maxT). */
function rayToBuildings(grid: EdgeGrid<BEdge>, px: number, pz: number, dx: number, dz: number, maxT: number, tmp: Set<BEdge>): number {
  let best = Infinity;
  const seen = new Set<BEdge>();
  for (let s = 0; s <= maxT; s += 4) {
    grid.query(px + dx * s, pz + dz * s, 4.5, tmp);
    for (const e of tmp) {
      if (seen.has(e)) continue;
      seen.add(e);
      const ex = e.bx - e.ax;
      const ez = e.bz - e.az;
      const den = dx * ez - dz * ex;
      if (Math.abs(den) < 1e-9) continue;
      const qx = e.ax - px;
      const qz = e.az - pz;
      const t = (qx * ez - qz * ex) / den;
      const u = (qx * dz - qz * dx) / den;
      if (t > 0.05 && t < best && u >= 0 && u <= 1) best = t;
    }
    if (best < s) break;
  }
  return best <= maxT ? best : Infinity;
}

/** Diagnostics: building-to-building corridor samples along one road. */
export function measureCorridor(data: MapWorldData, road: RoadSegmentData): { samples: number; corridors: number[]; one: number } {
  const bGrid = new EdgeGrid<BEdge>(8);
  for (const b of data.buildings) {
    if (b.isPart || b.outer.length < 3) continue;
    for (let i = 0; i < b.outer.length; i++) {
      const a = b.outer[i];
      const c = b.outer[(i + 1) % b.outer.length];
      bGrid.addBox(Math.min(a.x, c.x), Math.min(a.z, c.z), Math.max(a.x, c.x), Math.max(a.z, c.z), { ax: a.x, az: a.z, bx: c.x, bz: c.z });
    }
  }
  const tmp = new Set<BEdge>();
  const corridors: number[] = [];
  let samples = 0;
  let one = 0;
  for (let i = 0; i < road.points.length - 1; i++) {
    const a = road.points[i];
    const b = road.points[i + 1];
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    if (len < 1) continue;
    const ux = (b.x - a.x) / len;
    const uz = (b.z - a.z) / len;
    for (let t = 6; t < len - 6; t += 4) {
      samples++;
      const px = a.x + ux * t;
      const pz = a.z + uz * t;
      const dl = rayToBuildings(bGrid, px, pz, -uz, ux, 16, tmp);
      const dr = rayToBuildings(bGrid, px, pz, uz, -ux, 16, tmp);
      if (dl < 16 && dr < 16) corridors.push(+(dl + dr).toFixed(1));
      else if (dl < 16 || dr < 16) one++;
    }
  }
  return { samples, corridors, one };
}

/** Diagnostics from the last fitStreetsAndYards run. */
export const lastFitStats = { medianSidewalksRemoved: 0, medianRoads: [] as string[] };

export function fitStreetsAndYards(data: MapWorldData): MapWorldData {
  const houses = data.buildings.filter((b) => !b.isPart && b.outer.length >= 3);

  // Building wall grid for corridor measurement
  const bGrid = new EdgeGrid<BEdge>(8);
  for (const b of houses) {
    for (let i = 0; i < b.outer.length; i++) {
      const a = b.outer[i];
      const c = b.outer[(i + 1) % b.outer.length];
      bGrid.addBox(Math.min(a.x, c.x), Math.min(a.z, c.z), Math.max(a.x, c.x), Math.max(a.z, c.z), {
        ax: a.x,
        az: a.z,
        bx: c.x,
        bz: c.z,
      });
    }
  }

  // ---- 1. Street fitting ----
  const tmpE = new Set<BEdge>();
  let medianSidewalksRemoved = 0;
  const medianRoads: string[] = [];
  const roads = data.roads.map((road) => {
    if (!FIT_TYPES.has(road.type) || road.hasExplicitWidth || road.isBridge || road.points.length < 2) return road;
    // The road is drawn centred on the OSM line, so at each sample it can only be as wide as
    // twice the distance to the *nearer* building (yards/walls often leave the far side open).
    const nearest: number[] = [];
    let samples = 0;
    for (let i = 0; i < road.points.length - 1; i++) {
      const a = road.points[i];
      const b = road.points[i + 1];
      const len = Math.hypot(b.x - a.x, b.z - a.z);
      if (len < 1) continue;
      const ux = (b.x - a.x) / len;
      const uz = (b.z - a.z) / len;
      // stay away from junction ends where side streets open the corridor
      for (let t = 6; t < len - 6; t += 4) {
        const px = a.x + ux * t;
        const pz = a.z + uz * t;
        samples++;
        const dl = rayToBuildings(bGrid, px, pz, -uz, ux, 16, tmpE);
        const dr = rayToBuildings(bGrid, px, pz, uz, -ux, 16, tmpE);
        const m = Math.min(dl, dr);
        if (m < 16) nearest.push(m);
      }
    }
    if (samples < 2 || nearest.length < Math.max(2, samples * 0.4)) return road; // open street
    nearest.sort((x, y) => x - y);
    const halfRoom = nearest[Math.floor(nearest.length * 0.3)] - 0.3; // keep 30 cm for a wall
    const available = 2 * halfRoom;
    const sw = road.sidewalkWidth;
    const total = road.width + (road.sidewalkLeft ? sw : 0) + (road.sidewalkRight ? sw : 0);
    if (available >= total + 1.0) return road;

    const minW = road.oneway ? 3.2 : 5.2;
    const width = Math.max(minW, Math.min(road.width, available * 0.85));
    const rem = available - width;
    const keepSidewalks = road.hasSidewalk && rem >= 2 * 1.3 + 0.4;
    return {
      ...road,
      width,
      lanes: road.oneway ? Math.max(1, Math.min(road.lanes, Math.floor(width / 3))) : 2,
      hasSidewalk: keepSidewalks,
      sidewalkLeft: keepSidewalks && road.sidewalkLeft,
      sidewalkRight: keepSidewalks && road.sidewalkRight,
      sidewalkWidth: keepSidewalks ? Math.min(sw, (rem - 0.4) / 2) : sw,
    };
  });

  // ---- 1b. Dual carriageways: no sidewalk on the median side ----
  const bIndex = new BuildingIndex(data.buildings);
  // Divided roads are two one-way ways; without sidewalk tags both get default sidewalks on both
  // sides, so the inner ones land on the median and pedestrians walk down the middle of the road.
  {
    const oneways = roads.filter(
      (r) => r.oneway && !r.isRoundabout && r.type !== 'footway' && r.type !== 'track' && r.points.length >= 2
    );
    const oGrid = new EdgeGrid<{ road: RoadSegmentData; a: Vec2; b: Vec2 }>(20);
    for (const r of oneways) {
      for (let i = 0; i < r.points.length - 1; i++) {
        const a = r.points[i];
        const b = r.points[i + 1];
        oGrid.addBox(Math.min(a.x, b.x), Math.min(a.z, b.z), Math.max(a.x, b.x), Math.max(a.z, b.z), { road: r, a, b });
      }
    }
    const tmpO = new Set<{ road: RoadSegmentData; a: Vec2; b: Vec2 }>();
    for (let ri = 0; ri < roads.length; ri++) {
      const r = roads[ri];
      if (!r.oneway || r.isRoundabout || !r.hasSidewalk || r.type === 'footway' || r.type === 'track') continue;
      const halfW = r.width * 0.5;
      // side +1 = the side sidewalkLeft is drawn on (+normal), -1 = sidewalkRight
      const votes = { 1: 0, [-1]: 0 } as Record<number, number>;
      let samples = 0;
      for (let i = 0; i < r.points.length - 1; i++) {
        const a = r.points[i];
        const b = r.points[i + 1];
        const len = Math.hypot(b.x - a.x, b.z - a.z);
        if (len < 1) continue;
        const ux = (b.x - a.x) / len;
        const uz = (b.z - a.z) / len;
        const nx = -uz;
        const nz = ux;
        for (let t = len * 0.5 % 6; t < len; t += 6) {
          const px = a.x + ux * t;
          const pz = a.z + uz * t;
          samples++;
          const found = { 1: false, [-1]: false } as Record<number, boolean>;
          for (const seg of oGrid.query(px, pz, 22, tmpO)) {
            if (seg.road === r) continue;
            const sl = Math.hypot(seg.b.x - seg.a.x, seg.b.z - seg.a.z) || 1;
            const dot = ((seg.b.x - seg.a.x) * ux + (seg.b.z - seg.a.z) * uz) / sl;
            if (dot > -0.75) continue; // must run the opposite way
            const hit = distToSegmentSq(px, pz, seg.a.x, seg.a.z, seg.b.x, seg.b.z);
            const reach = halfW + seg.road.width * 0.5 + 8;
            if (hit.distSq > reach * reach) continue;
            // A real median has nothing built on it; a block of buildings means two separate streets
            let blocked = false;
            for (const f of [0.3, 0.5, 0.7]) {
              if (bIndex.isInside(px + (hit.cx - px) * f, pz + (hit.cz - pz) * f, 0)) {
                blocked = true;
                break;
              }
            }
            if (blocked) continue;
            const side = (hit.cx - px) * nx + (hit.cz - pz) * nz > 0 ? 1 : -1;
            found[side] = true;
          }
          if (found[1]) votes[1]++;
          if (found[-1]) votes[-1]++;
        }
      }
      if (samples === 0) continue;
      const medianLeft = r.sidewalkLeft && votes[1] >= samples * 0.5;
      const medianRight = r.sidewalkRight && votes[-1] >= samples * 0.5;
      if (!medianLeft && !medianRight) continue;
      const sidewalkLeft = r.sidewalkLeft && !medianLeft;
      const sidewalkRight = r.sidewalkRight && !medianRight;
      roads[ri] = { ...r, sidewalkLeft, sidewalkRight, hasSidewalk: sidewalkLeft || sidewalkRight };
      medianSidewalksRemoved += (medianLeft ? 1 : 0) + (medianRight ? 1 : 0);
      medianRoads.push(`${r.name ?? r.id} (${r.type})`);
    }
  }

  // ---- 2. Yards & garden walls ----
  const rGrid = new EdgeGrid<{ a: Vec2; b: Vec2; reach: number }>(10);
  for (const r of roads) {
    if (r.points.length < 2) continue;
    const reach = r.width * 0.5 + (r.hasSidewalk ? r.sidewalkWidth : 0) + 0.35;
    for (let i = 0; i < r.points.length - 1; i++) {
      const a = r.points[i];
      const b = r.points[i + 1];
      rGrid.addBox(Math.min(a.x, b.x) - reach, Math.min(a.z, b.z) - reach, Math.max(a.x, b.x) + reach, Math.max(a.z, b.z) + reach, { a, b, reach });
    }
  }
  const polyGrid = new EdgeGrid<BuildingData>(12);
  for (const b of data.buildings) {
    if (b.outer.length < 3) continue;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const p of b.outer) {
      x0 = Math.min(x0, p.x);
      x1 = Math.max(x1, p.x);
      z0 = Math.min(z0, p.z);
      z1 = Math.max(z1, p.z);
    }
    polyGrid.addBox(x0, z0, x1, z1, b);
  }
  const yardGrid = new EdgeGrid<Vec2[]>(12);
  const tmpR = new Set<{ a: Vec2; b: Vec2; reach: number }>();
  const tmpB = new Set<BuildingData>();
  const tmpY = new Set<Vec2[]>();

  const onStreet = (x: number, z: number) => {
    for (const s of rGrid.query(x, z, 0.5, tmpR)) {
      if (distToSegmentSq(x, z, s.a.x, s.a.z, s.b.x, s.b.z).distSq < s.reach * s.reach) return true;
    }
    return false;
  };
  const inOtherBuilding = (x: number, z: number, self: BuildingData) => {
    for (const b of polyGrid.query(x, z, 0.5, tmpB)) if (b !== self && pointInPolygon(x, z, b.outer)) return true;
    return false;
  };
  const inYard = (x: number, z: number) => {
    for (const y of yardGrid.query(x, z, 0.5, tmpY)) if (pointInPolygon(x, z, y)) return true;
    return false;
  };

  const barriers: BarrierData[] = [...(data.barriers ?? [])];
  const STEP = 0.5;
  const MAX_EXT = 6;
  for (const b of houses) {
    if (b.height > 16 || b.shop || b.amenity || NON_HOUSE_STYLES.has(b.style)) continue;
    const area = Math.abs(polygonAreaSigned(b.outer));
    if (area < 30 || area > 500) continue;

    // Minimum-area oriented rectangle from the footprint's edge directions
    let best = { area: Infinity, ux: 1, uz: 0, u0: 0, u1: 0, v0: 0, v1: 0 };
    for (let i = 0; i < b.outer.length; i++) {
      const a = b.outer[i];
      const c = b.outer[(i + 1) % b.outer.length];
      const l = Math.hypot(c.x - a.x, c.z - a.z);
      if (l < 0.5) continue;
      const ux = (c.x - a.x) / l;
      const uz = (c.z - a.z) / l;
      let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
      for (const p of b.outer) {
        const u = p.x * ux + p.z * uz;
        const v = -p.x * uz + p.z * ux;
        u0 = Math.min(u0, u);
        u1 = Math.max(u1, u);
        v0 = Math.min(v0, v);
        v1 = Math.max(v1, v);
      }
      const ar = (u1 - u0) * (v1 - v0);
      if (ar < best.area) best = { area: ar, ux, uz, u0, u1, v0, v1 };
    }
    const { ux, uz } = best;
    const toWorld = (u: number, v: number): Vec2 => ({ x: u * ux - v * uz, z: u * uz + v * ux });
    // ext[0]=+u side, [1]=+v side, [2]=-u side, [3]=-v side
    const ext = [0, 0, 0, 0];
    const why: Array<'road' | 'building' | 'yard' | 'open'> = ['open', 'open', 'open', 'open'];
    for (let k = 0; k < 4; k++) {
      for (let e = STEP; e <= MAX_EXT + 1e-6; e += STEP) {
        let hit: 'road' | 'building' | 'yard' | null = null;
        for (let s = 0; s <= 6 && !hit; s++) {
          const f = s / 6;
          let u: number;
          let v: number;
          if (k === 0 || k === 2) {
            u = k === 0 ? best.u1 + e : best.u0 - e;
            v = best.v0 - ext[3] + (best.v1 + ext[1] - (best.v0 - ext[3])) * f;
          } else {
            v = k === 1 ? best.v1 + e : best.v0 - e;
            u = best.u0 - ext[2] + (best.u1 + ext[0] - (best.u0 - ext[2])) * f;
          }
          const p = toWorld(u, v);
          if (onStreet(p.x, p.z)) hit = 'road';
          else if (inOtherBuilding(p.x, p.z, b)) hit = 'building';
          else if (inYard(p.x, p.z)) hit = 'yard';
        }
        if (hit) {
          why[k] = hit;
          break;
        }
        ext[k] = e;
      }
    }
    // Only houses that actually front a street get a walled yard
    if (!why.includes('road')) continue;

    const U0 = best.u0 - ext[2];
    const U1 = best.u1 + ext[0];
    const V0 = best.v0 - ext[3];
    const V1 = best.v1 + ext[1];
    const corners = [toWorld(U1, V0), toWorld(U1, V1), toWorld(U0, V1), toWorld(U0, V0)];
    // side k runs between these corners
    const sideCorners: Array<[Vec2, Vec2]> = [
      [corners[0], corners[1]], // +u
      [corners[1], corners[2]], // +v
      [corners[2], corners[3]], // -u
      [corners[3], corners[0]], // -v
    ];
    const hb = hashString(b.id) >>> 0;
    const h = 1.15 + (hb % 60) / 100; // 1.15 .. 1.75 m
    const plaster = `plaster:${(hb >>> 7) % 4}`;
    const gateStyle = (hb >>> 11) % 5 < 2 ? `metal_gate:sheet:${(hb >>> 14) % 4}` : 'metal_gate:bars';
    for (let k = 0; k < 4; k++) {
      if (ext[k] < 0.6 || why[k] === 'yard') continue;
      const [p0, p1] = sideCorners[k];
      const len = Math.hypot(p1.x - p0.x, p1.z - p0.z);
      if (len < 0.8) continue;
      if (why[k] === 'road' && len > 3.2) {
        // Street side: leave a 1.2 m gate opening in the middle
        const g0 = (len - 1.2) / 2 / len;
        const g1 = (len + 1.2) / 2 / len;
        const lerpP = (t: number): Vec2 => ({ x: p0.x + (p1.x - p0.x) * t, z: p0.z + (p1.z - p0.z) * t });
        barriers.push({ id: `yard_${b.id}_${k}a`, points: [p0, lerpP(g0)], kind: 'wall', height: h, material: plaster });
        barriers.push({ id: `yard_${b.id}_${k}b`, points: [lerpP(g1), p1], kind: 'wall', height: h, material: plaster });
        // Metal gate in the opening, a little taller than the wall
        barriers.push({ id: `yard_${b.id}_${k}g`, points: [lerpP(g0), lerpP(g1)], kind: 'fence', height: h + 0.15, material: gateStyle });
      } else {
        barriers.push({ id: `yard_${b.id}_${k}`, points: [p0, p1], kind: 'wall', height: h, material: plaster });
      }
    }
    const yardPoly = corners;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const p of yardPoly) {
      x0 = Math.min(x0, p.x);
      x1 = Math.max(x1, p.x);
      z0 = Math.min(z0, p.z);
      z1 = Math.max(z1, p.z);
    }
    yardGrid.addBox(x0, z0, x1, z1, yardPoly);
  }

  lastFitStats.medianSidewalksRemoved = medianSidewalksRemoved;
  lastFitStats.medianRoads = medianRoads;
  return { ...data, roads, barriers };
}
