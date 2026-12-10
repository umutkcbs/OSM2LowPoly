import { MapWorldData, PolygonFeature, SurfaceType, Vec2 } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { ImageryAnalysis } from '../map/ImageryLoader';
import { clamp, distToSegmentSq, pointInPolygon, polygonAreaSigned, polygonCentroid } from '../utils/math';

/**
 * High-speed spatial grid mask over the world (2m resolution)
 * storing surface flags: road, sidewalk, water, sea, park, forest, sand, urban plaza.
 */
export class WorldSurfaceMap {
  readonly sizeMeters: number;
  readonly cellSize = 2.0;
  readonly gridDim: number;
  readonly flags: Uint8Array;
  readonly hasSea: boolean;
  readonly seaLevel: number;
  private imagery: ImageryAnalysis | null;

  static readonly FLAG_ROAD = 1 << 0;
  static readonly FLAG_SIDEWALK = 1 << 1;
  static readonly FLAG_WATER = 1 << 2;
  static readonly FLAG_PARK = 1 << 3;
  static readonly FLAG_FOREST = 1 << 4;
  static readonly FLAG_SAND = 1 << 5;
  static readonly FLAG_SEA = 1 << 6;
  static readonly FLAG_PLAZA = 1 << 7;

  constructor(
    worldData: MapWorldData,
    heightfield: Heightfield,
    sizeMeters: number,
    imagery: ImageryAnalysis | null = null
  ) {
    this.sizeMeters = sizeMeters;
    this.gridDim = Math.ceil(sizeMeters / this.cellSize);
    this.flags = new Uint8Array(this.gridDim * this.gridDim);
    this.imagery = imagery;

    // 1. Rasterize water & sea polygons.
    // OSM bay/strait/sea areas are loose label shapes that routinely overlap the shore (whole
    // promenades and roads end up "in the sea"). When real natural=coastline lines exist, they
    // alone decide sea vs land (step 3), so those area polygons are skipped.
    const coastlinesPresent = worldData.coastlines.length > 0;
    for (const w of worldData.waters) {
      if (w.kind === 'sea' && coastlinesPresent) continue;
      const flag = w.kind === 'sea' ? WorldSurfaceMap.FLAG_SEA : WorldSurfaceMap.FLAG_WATER;
      this.rasterizePolygon(w.outer, flag);
    }

    for (const area of worldData.landAreas) {
      if (area.kind === 'forest') this.rasterizePolygon(area.outer, WorldSurfaceMap.FLAG_FOREST);
      else if (area.kind === 'park' || area.kind === 'grass' || area.kind === 'pitch') {
        this.rasterizePolygon(area.outer, WorldSurfaceMap.FLAG_PARK);
      } else if (area.kind === 'sand') {
        this.rasterizePolygon(area.outer, WorldSurfaceMap.FLAG_SAND);
      }
    }

    // 2. Smooth & carve entire road network into heightfield (erasing DEM bumps & intersection steps)
    heightfield.smoothAndCarveRoadNetwork(worldData.roads);

    // Rasterize road + asymmetric sidewalk surface flags
    for (const road of worldData.roads) {
      const halfW = road.width * 0.5;
      const leftExt = road.sidewalkLeft ? halfW + road.sidewalkWidth : halfW;
      const rightExt = road.sidewalkRight ? halfW + road.sidewalkWidth : halfW;
      const maxExt = Math.max(leftExt, rightExt);

      for (let i = 0; i < road.points.length - 1; i++) {
        const a = road.points[i];
        const b = road.points[i + 1];
        this.rasterizeSegment(a, b, halfW, WorldSurfaceMap.FLAG_ROAD);
        if (road.hasSidewalk) {
          this.rasterizeSegment(a, b, maxExt, WorldSurfaceMap.FLAG_SIDEWALK);
        }
      }
    }

    // 2b. Urban concrete plazas & road-connection aprons around big / office / commercial buildings
    //     (keeps small detached country houses on natural green grass!)
    const drivableRoads = worldData.roads.filter(
      (r) => r.type !== 'footway' && r.type !== 'track' && r.points.length >= 2
    );
    for (const b of worldData.buildings) {
      if (b.outer.length < 3 || b.isPart) continue;
      const area = Math.abs(polygonAreaSigned(b.outer));
      const isBigUrban =
        b.height >= 10.5 ||
        area >= 190 ||
        b.style === 'skyscraper_glass' ||
        b.style === 'skyscraper_brutalist' ||
        b.style === 'commercial_retail' ||
        b.style === 'industrial_metal' ||
        b.style === 'civic_classical';
      if (!isBigUrban) continue;

      // Expand paved concrete space around the building footprint
      const pad = b.height >= 20 ? 9.5 : 6.0;
      this.rasterizeExpandedPolygon(b.outer, pad, WorldSurfaceMap.FLAG_PLAZA);

      // Bridge concrete apron cleanly to the nearest road connection within 26m
      const c = polygonCentroid(b.outer);
      let bestDistSq = 26 * 26;
      let bestPt: Vec2 | null = null;
      for (const r of drivableRoads) {
        for (let i = 0; i < r.points.length - 1; i++) {
          const hit = distToSegmentSq(c.x, c.z, r.points[i].x, r.points[i].z, r.points[i + 1].x, r.points[i + 1].z);
          if (hit.distSq < bestDistSq) {
            bestDistSq = hit.distSq;
            bestPt = { x: hit.cx, z: hit.cz };
          }
        }
      }
      if (bestPt) {
        const apronHalfW = Math.min(11, Math.max(4.5, Math.sqrt(area) * 0.34));
        this.rasterizeSegment(c, bestPt, apronHalfW, WorldSurfaceMap.FLAG_PLAZA);
      }
    }

    // 3. Detect Sea from OSM natural=coastline (right side = sea) + DEM sea-level basin
    const hasCoastlines = worldData.coastlines.length > 0;
    const hasExplicitSea = worldData.waters.some((w) => w.kind === 'sea');

    // Prefer the DEM's real 0 m. Elevation pixels along the shoreline are ~30 m averages of land
    // and water, so their median sits metres above the sea (Marmaris: +4 m, flooding the seafront);
    // it is only used when the DEM has no sea-level reference at all.
    let computedSeaLevel = heightfield.hasSeaLevelData ? heightfield.seaLevelLocal : 0.25;
    if (hasCoastlines && !heightfield.hasSeaLevelData) {
      // Sample median terrain height right along coastline vertices so sea level hugs the real shoreline
      const heights: number[] = [];
      for (const line of worldData.coastlines) {
        for (const p of line) {
          if (Math.abs(p.x) <= sizeMeters * 0.5 && Math.abs(p.z) <= sizeMeters * 0.5) {
            heights.push(heightfield.getHeight(p.x, p.z));
          }
        }
      }
      if (heights.length > 0) {
        heights.sort((a, b) => a - b);
        const medianCoastH = heights[Math.floor(heights.length * 0.5)];
        computedSeaLevel = Math.max(computedSeaLevel, medianCoastH + 0.15);
      }
    }

    let seaCellCount = 0;
    if (hasCoastlines || heightfield.hasSeaLevelData || hasExplicitSea) {
      const half = sizeMeters * 0.5;
      for (let gz = 0; gz < this.gridDim; gz++) {
        const wz = (gz + 0.5) * this.cellSize - half;
        for (let gx = 0; gx < this.gridDim; gx++) {
          const idx = gz * this.gridDim + gx;
          if (this.flags[idx] & (WorldSurfaceMap.FLAG_ROAD | WorldSurfaceMap.FLAG_SIDEWALK)) continue;
          const wx = (gx + 0.5) * this.cellSize - half;

          if (this.flags[idx] & WorldSurfaceMap.FLAG_SEA) {
            seaCellCount++;
            continue;
          }

          let isSea = false;
          if (hasCoastlines) {
            // Find nearest coastline segment: in OSM, right side of coastline is Sea!
            // In (+X East, +Z South): cross = (wx - ax) * dz - (wz - az) * dx < 0 => Sea
            let bestDistSq = Infinity;
            let bestCross = 0;
            for (const line of worldData.coastlines) {
              for (let i = 0; i < line.length - 1; i++) {
                const a = line[i];
                const b = line[i + 1];
                const res = distToSegmentSq(wx, wz, a.x, a.z, b.x, b.z);
                if (res.distSq < bestDistSq) {
                  bestDistSq = res.distSq;
                  const dx = b.x - a.x;
                  const dz = b.z - a.z;
                  bestCross = (wx - a.x) * dz - (wz - a.z) * dx;
                }
              }
            }
            if (bestCross < -0.5) {
              isSea = true;
            }
          } else if (heightfield.hasSeaLevelData) {
            const rawElev = heightfield.getRawElevation(wx, wz);
            const slope = heightfield.getSlope(wx, wz);
            if (rawElev <= 0.35 && slope < 0.04) {
              isSea = true;
            }
          }

          if (isSea) {
            this.flags[idx] |= WorldSurfaceMap.FLAG_SEA;
            seaCellCount++;
          }
        }
      }
    }

    this.hasSea = seaCellCount > 15 || hasCoastlines || hasExplicitSea;
    this.seaLevel = computedSeaLevel;

    // 4. Nothing on land may sit under the sea surface: lift low shore land (blurred DEM pixels,
    //    reclaimed promenades, parks) to a quay height just above the water.
    if (this.hasSea) this.liftLandAboveSea(heightfield, computedSeaLevel + 0.45);
  }

  private liftLandAboveSea(heightfield: Heightfield, minLandY: number): void {
    const n = heightfield.gridSize;
    const half = heightfield.sizeMeters * 0.5;
    const step = heightfield.sizeMeters / (n - 1);
    const data = heightfield.data;
    let lifted = 0;
    for (let gz = 0; gz < n; gz++) {
      const z = gz * step - half;
      for (let gx = 0; gx < n; gx++) {
        const i = gz * n + gx;
        if (data[i] >= minLandY) continue;
        const f = this.getFlagsAt(gx * step - half, z);
        if (f & (WorldSurfaceMap.FLAG_SEA | WorldSurfaceMap.FLAG_WATER)) continue;
        data[i] = minLandY;
        lifted++;
      }
    }
    this.liftedLandSamples = lifted;
  }

  /** How many heightfield samples were raised above the sea (diagnostics). */
  liftedLandSamples = 0;

  private worldToGrid(v: number): number {
    return Math.floor((v + this.sizeMeters * 0.5) / this.cellSize);
  }

  private rasterizeSegment(a: Vec2, b: Vec2, radius: number, flag: number): void {
    const minX = clamp(this.worldToGrid(Math.min(a.x, b.x) - radius), 0, this.gridDim - 1);
    const maxX = clamp(this.worldToGrid(Math.max(a.x, b.x) + radius), 0, this.gridDim - 1);
    const minZ = clamp(this.worldToGrid(Math.min(a.z, b.z) - radius), 0, this.gridDim - 1);
    const maxZ = clamp(this.worldToGrid(Math.max(a.z, b.z) + radius), 0, this.gridDim - 1);

    const rSq = radius * radius;
    const half = this.sizeMeters * 0.5;

    for (let gz = minZ; gz <= maxZ; gz++) {
      const wz = (gz + 0.5) * this.cellSize - half;
      for (let gx = minX; gx <= maxX; gx++) {
        const wx = (gx + 0.5) * this.cellSize - half;
        if (distToSegmentSq(wx, wz, a.x, a.z, b.x, b.z).distSq <= rSq) {
          this.flags[gz * this.gridDim + gx] |= flag;
        }
      }
    }
  }

  private rasterizeExpandedPolygon(outer: Vec2[], margin: number, flag: number): void {
    if (outer.length < 3) return;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of outer) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }
    const gx0 = clamp(this.worldToGrid(minX - margin), 0, this.gridDim - 1);
    const gx1 = clamp(this.worldToGrid(maxX + margin), 0, this.gridDim - 1);
    const gz0 = clamp(this.worldToGrid(minZ - margin), 0, this.gridDim - 1);
    const gz1 = clamp(this.worldToGrid(maxZ + margin), 0, this.gridDim - 1);
    const half = this.sizeMeters * 0.5;
    const mSq = margin * margin;

    for (let gz = gz0; gz <= gz1; gz++) {
      const wz = (gz + 0.5) * this.cellSize - half;
      for (let gx = gx0; gx <= gx1; gx++) {
        const idx = gz * this.gridDim + gx;
        if (this.flags[idx] & (WorldSurfaceMap.FLAG_WATER | WorldSurfaceMap.FLAG_SEA | WorldSurfaceMap.FLAG_FOREST)) {
          continue;
        }
        const wx = (gx + 0.5) * this.cellSize - half;
        if (pointInPolygon(wx, wz, outer)) {
          this.flags[idx] |= flag;
          continue;
        }
        for (let i = 0; i < outer.length; i++) {
          const a = outer[i];
          const b = outer[(i + 1) % outer.length];
          if (distToSegmentSq(wx, wz, a.x, a.z, b.x, b.z).distSq <= mSq) {
            this.flags[idx] |= flag;
            break;
          }
        }
      }
    }
  }

  private rasterizePolygon(outer: Vec2[], flag: number): void {
    if (outer.length < 3) return;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const p of outer) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }

    const gx0 = clamp(this.worldToGrid(minX), 0, this.gridDim - 1);
    const gx1 = clamp(this.worldToGrid(maxX), 0, this.gridDim - 1);
    const gz0 = clamp(this.worldToGrid(minZ), 0, this.gridDim - 1);
    const gz1 = clamp(this.worldToGrid(maxZ), 0, this.gridDim - 1);
    const half = this.sizeMeters * 0.5;

    for (let gz = gz0; gz <= gz1; gz++) {
      const wz = (gz + 0.5) * this.cellSize - half;
      for (let gx = gx0; gx <= gx1; gx++) {
        const wx = (gx + 0.5) * this.cellSize - half;
        if (pointInPolygon(wx, wz, outer)) {
          this.flags[gz * this.gridDim + gx] |= flag;
        }
      }
    }
  }

  getFlagsAt(x: number, z: number): number {
    const gx = clamp(this.worldToGrid(x), 0, this.gridDim - 1);
    const gz = clamp(this.worldToGrid(z), 0, this.gridDim - 1);
    return this.flags[gz * this.gridDim + gx];
  }

  isRoadOrSidewalk(x: number, z: number): boolean {
    const f = this.getFlagsAt(x, z);
    return (f & (WorldSurfaceMap.FLAG_ROAD | WorldSurfaceMap.FLAG_SIDEWALK)) !== 0;
  }

  isWater(x: number, z: number): boolean {
    const f = this.getFlagsAt(x, z);
    return (f & (WorldSurfaceMap.FLAG_WATER | WorldSurfaceMap.FLAG_SEA)) !== 0;
  }

  /** Uses satellite Excess Green index when available to detect real greenery vs paved concrete yards. */
  getImageryGreenness(x: number, z: number): number {
    if (!this.imagery) return 0.5;
    return this.imagery.sampleGreenness(x, z);
  }

  getSurfaceType(x: number, z: number, slope: number): SurfaceType {
    const f = this.getFlagsAt(x, z);
    if (f & WorldSurfaceMap.FLAG_ROAD) return 'Asphalt';
    if (f & WorldSurfaceMap.FLAG_SEA) return 'Sea';
    if (f & WorldSurfaceMap.FLAG_WATER) return 'Shallow Water';
    if (f & (WorldSurfaceMap.FLAG_SIDEWALK | WorldSurfaceMap.FLAG_PLAZA)) return 'Sidewalk';
    if (f & WorldSurfaceMap.FLAG_SAND) return 'Sand';
    if (slope > 0.24) return 'Steep Slope';
    return 'Grass';
  }
}

export type { PolygonFeature };
