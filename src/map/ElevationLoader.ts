import { WORLD_CONFIG } from '../config/worldConfig';
import { RoadSegmentData } from '../core/types';
import { GeoProjection, latLonToTileFloat } from './GeoProjection';
import { clamp, fbm2D, smoothstep } from '../utils/math';

export class Heightfield {
  readonly sizeMeters: number;
  readonly gridSize: number;
  readonly data: Float32Array;
  readonly rawBaseline: number;
  readonly seaLevelLocal: number;
  readonly hasSeaLevelData: boolean;
  readonly minElevation: number;
  readonly maxElevation: number;
  readonly baseElevation: number;
  readonly source: 'terrarium' | 'procedural';
  readonly roadFlattenMask: Float32Array;

  constructor(
    sizeMeters: number,
    gridSize: number,
    data: Float32Array,
    minElevation: number,
    maxElevation: number,
    baseElevation: number,
    source: 'terrarium' | 'procedural',
    hasSeaLevelData = false
  ) {
    this.sizeMeters = sizeMeters;
    this.gridSize = gridSize;
    this.data = data;
    this.minElevation = minElevation;
    this.maxElevation = maxElevation;
    this.baseElevation = baseElevation;
    this.rawBaseline = baseElevation;
    this.hasSeaLevelData = hasSeaLevelData;
    this.seaLevelLocal = hasSeaLevelData ? Math.max(0.15, -baseElevation) : -999;
    this.source = source;
    this.roadFlattenMask = new Float32Array(gridSize * gridSize);
  }

  clone(): Heightfield {
    return new Heightfield(
      this.sizeMeters,
      this.gridSize,
      new Float32Array(this.data),
      this.minElevation,
      this.maxElevation,
      this.baseElevation,
      this.source,
      this.hasSeaLevelData
    );
  }

  /** Returns terrain elevation (meters) at world (x, z) using smooth bicubic Catmull-Rom interpolation. */
  getHeight(x: number, z: number): number {
    const half = this.sizeMeters * 0.5;
    const u = clamp((x + half) / this.sizeMeters, 0, 1) * (this.gridSize - 1);
    const v = clamp((z + half) / this.sizeMeters, 0, 1) * (this.gridSize - 1);

    const ix = Math.floor(u);
    const iz = Math.floor(v);
    const fx = u - ix;
    const fz = v - iz;

    const sample = (gx: number, gz: number) => {
      const cx = clamp(gx, 0, this.gridSize - 1);
      const cz = clamp(gz, 0, this.gridSize - 1);
      return this.data[cz * this.gridSize + cx];
    };

    const row = (gz: number) =>
      catmullRom(sample(ix - 1, gz), sample(ix, gz), sample(ix + 1, gz), sample(ix + 2, gz), fx);

    return catmullRom(row(iz - 1), row(iz), row(iz + 1), row(iz + 2), fz);
  }

  /** Returns true meters above real-world sea level (0m = ocean). */
  getRawElevation(x: number, z: number): number {
    return this.getHeight(x, z) + this.baseElevation;
  }

  /** Computes terrain unit normal at world (x, z). */
  getNormal(x: number, z: number): { nx: number; ny: number; nz: number } {
    const eps = 1.2;
    const hL = this.getHeight(x - eps, z);
    const hR = this.getHeight(x + eps, z);
    const hD = this.getHeight(x, z - eps);
    const hU = this.getHeight(x, z + eps);

    const dx = hL - hR;
    const dy = 2 * eps;
    const dz = hD - hU;
    const len = Math.hypot(dx, dy, dz) || 1;
    return { nx: dx / len, ny: dy / len, nz: dz / len };
  }

  /** Returns slope steepness (0 = flat, 1 = vertical cliff). */
  getSlope(x: number, z: number): number {
    const n = this.getNormal(x, z);
    return 1 - n.ny;
  }

  /**
   * Smooths every road's longitudinal elevation profile (removing short-wavelength DEM/DSM bumps),
   * averages overlapping road heights cleanly across intersections, and applies masked 2D Laplacian
   * smoothing over road corridors so roads and sidewalks drive smoothly over real-world hills.
   */
  smoothAndCarveRoadNetwork(roads: RoadSegmentData[]): void {
    const n = this.gridSize * this.gridSize;
    const heightSum = new Float32Array(n);
    const weightSum = new Float32Array(n);
    const maxMask = new Float32Array(n);

    const half = this.sizeMeters * 0.5;
    const cellSize = this.sizeMeters / (this.gridSize - 1);

    // 1. Sample, longitudinally smooth, and accumulate every non-bridge road
    for (const road of roads) {
      if (road.isBridge || road.points.length < 2) continue;

      // Resample road at ~3m intervals for uniform longitudinal filtering
      const dense: Array<{ x: number; z: number }> = [road.points[0]];
      for (let i = 0; i < road.points.length - 1; i++) {
        const a = road.points[i];
        const b = road.points[i + 1];
        const dist = Math.hypot(b.x - a.x, b.z - a.z);
        const steps = Math.max(1, Math.ceil(dist / 3.0));
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          dense.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
        }
      }

      // Sample raw DEM height along centerline
      const h = new Float32Array(dense.length);
      for (let i = 0; i < dense.length; i++) {
        h[i] = this.getHeight(dense[i].x, dense[i].z);
      }

      // 18 passes of 1D longitudinal Gaussian filter -> removes 2m..25m DEM/DSM bumps while keeping macro hill grade
      const hTmp = new Float32Array(dense.length);
      for (let pass = 0; pass < 18; pass++) {
        hTmp[0] = h[0] * 0.75 + h[Math.min(1, dense.length - 1)] * 0.25;
        hTmp[dense.length - 1] =
          h[dense.length - 1] * 0.75 + h[Math.max(0, dense.length - 2)] * 0.25;
        for (let i = 1; i < dense.length - 1; i++) {
          hTmp[i] = h[i - 1] * 0.25 + h[i] * 0.5 + h[i + 1] * 0.25;
        }
        h.set(hTmp);
      }

      const halfW = road.width * 0.5;
      const maxSw = Math.max(
        road.sidewalkLeft ? road.sidewalkWidth : 0,
        road.sidewalkRight ? road.sidewalkWidth : 0
      );
      const flatHalfW = halfW + maxSw + 1.4;
      const influenceRadius = flatHalfW + 8.0;

      for (let i = 0; i < dense.length - 1; i++) {
        const ax = dense[i].x;
        const az = dense[i].z;
        const bx = dense[i + 1].x;
        const bz = dense[i + 1].z;
        const segDx = bx - ax;
        const segDz = bz - az;
        const segLenSq = segDx * segDx + segDz * segDz;
        if (segLenSq < 1e-4) continue;

        const minX = Math.min(ax, bx) - influenceRadius;
        const maxX = Math.max(ax, bx) + influenceRadius;
        const minZ = Math.min(az, bz) - influenceRadius;
        const maxZ = Math.max(az, bz) + influenceRadius;

        const gx0 = clamp(Math.floor((minX + half) / cellSize), 0, this.gridSize - 1);
        const gx1 = clamp(Math.ceil((maxX + half) / cellSize), 0, this.gridSize - 1);
        const gz0 = clamp(Math.floor((minZ + half) / cellSize), 0, this.gridSize - 1);
        const gz1 = clamp(Math.ceil((maxZ + half) / cellSize), 0, this.gridSize - 1);

        const hA = h[i];
        const hB = h[i + 1];

        for (let gz = gz0; gz <= gz1; gz++) {
          const wz = gz * cellSize - half;
          for (let gx = gx0; gx <= gx1; gx++) {
            const wx = gx * cellSize - half;
            const t = clamp(((wx - ax) * segDx + (wz - az) * segDz) / segLenSq, 0, 1);
            const cx = ax + segDx * t;
            const cz = az + segDz * t;
            const dist = Math.hypot(wx - cx, wz - cz);

            if (dist <= influenceRadius) {
              const targetH = hA + (hB - hA) * t;
              const weight = 1 - smoothstep(flatHalfW * 0.9, influenceRadius, dist);
              const idx = gz * this.gridSize + gx;
              const wContrib = weight * weight + 1e-4;
              heightSum[idx] += targetH * wContrib;
              weightSum[idx] += wContrib;
              if (weight > maxMask[idx]) maxMask[idx] = weight;
            }
          }
        }
      }
    }

    // 2. Write intersection-averaged road heights into terrain heightfield
    for (let i = 0; i < n; i++) {
      if (weightSum[i] > 0) {
        const roadH = heightSum[i] / weightSum[i];
        const blend = maxMask[i];
        this.data[i] = this.data[i] * (1 - blend) + roadH * blend;
        this.roadFlattenMask[i] = blend;
      }
    }

    // 3. Apply 5 passes of masked 2D Laplacian smoothing across road corridors & junctions
    const tmp = new Float32Array(this.data);
    for (let pass = 0; pass < 5; pass++) {
      for (let z = 1; z < this.gridSize - 1; z++) {
        for (let x = 1; x < this.gridSize - 1; x++) {
          const idx = z * this.gridSize + x;
          const m = maxMask[idx];
          if (m < 0.02) continue;
          const avg =
            (this.data[idx] * 4 +
              this.data[idx - 1] * 2 +
              this.data[idx + 1] * 2 +
              this.data[idx - this.gridSize] * 2 +
              this.data[idx + this.gridSize] * 2 +
              this.data[idx - this.gridSize - 1] +
              this.data[idx - this.gridSize + 1] +
              this.data[idx + this.gridSize - 1] +
              this.data[idx + this.gridSize + 1]) /
            16;
          tmp[idx] = this.data[idx] * (1 - m) + avg * m;
        }
      }
      this.data.set(tmp);
    }
  }
}

function catmullRom(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

async function fetchTerrariumTile(z: number, x: number, y: number): Promise<ImageData> {
  const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
  const response = await fetch(url, { mode: 'cors' });
  if (!response.ok) throw new Error(`DEM tile HTTP ${response.status}`);
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

export async function loadHeightfield(
  projection: GeoProjection,
  sizeMeters = WORLD_CONFIG.worldSizeMeters,
  gridSize = WORLD_CONFIG.heightGridSize
): Promise<Heightfield> {
  for (const zoom of [15, 14]) {
    try {
      const bounds = projection.getBounds(sizeMeters * 1.08);
      const nw = latLonToTileFloat(bounds.north, bounds.west, zoom);
      const se = latLonToTileFloat(bounds.south, bounds.east, zoom);

      const minTx = Math.floor(nw.tx);
      const maxTx = Math.floor(se.tx);
      const minTy = Math.floor(nw.ty);
      const maxTy = Math.floor(se.ty);

      const tileJobs: Array<{ tx: number; ty: number; promise: Promise<ImageData> }> = [];
      for (let ty = minTy; ty <= maxTy; ty++) {
        for (let tx = minTx; tx <= maxTx; tx++) {
          tileJobs.push({ tx, ty, promise: fetchTerrariumTile(zoom, tx, ty) });
        }
      }

      const results = await Promise.all(tileJobs.map((j) => j.promise));
      const tileSize = results[0]?.width || 256;
      const cols = maxTx - minTx + 1;
      const rows = maxTy - minTy + 1;
      const stitchW = cols * tileSize;
      const stitchH = rows * tileSize;

      // Stitch all Terrarium tiles into one seamless float elevation raster (zero tile-boundary seams!)
      const stitched = new Float32Array(stitchW * stitchH);
      tileJobs.forEach((j, idx) => {
        const img = results[idx];
        const ox = (j.tx - minTx) * tileSize;
        const oy = (j.ty - minTy) * tileSize;
        const d = img.data;
        for (let py = 0; py < tileSize; py++) {
          const dstRow = (oy + py) * stitchW + ox;
          const srcRow = py * tileSize;
          for (let px = 0; px < tileSize; px++) {
            const p = (srcRow + px) * 4;
            stitched[dstRow + px] = d[p] * 256 + d[p + 1] + d[p + 2] / 256 - 32768;
          }
        }
      });

      const sampleStitched = (px: number, py: number) => {
        const cx = clamp(px, 0, stitchW - 1);
        const cy = clamp(py, 0, stitchH - 1);
        return stitched[cy * stitchW + cx];
      };

      const raw = new Float32Array(gridSize * gridSize);
      const half = sizeMeters * 0.5;
      let minRaw = Infinity;
      let maxRaw = -Infinity;

      // Resample stitched DEM with seamless 4x4 Bicubic Catmull-Rom interpolation
      for (let gz = 0; gz < gridSize; gz++) {
        const wz = (gz / (gridSize - 1)) * sizeMeters - half;
        for (let gx = 0; gx < gridSize; gx++) {
          const wx = (gx / (gridSize - 1)) * sizeMeters - half;
          const { lat, lon } = projection.unproject(wx, wz);
          const { tx, ty } = latLonToTileFloat(lat, lon, zoom);

          const pxFloat = (tx - minTx) * tileSize - 0.5;
          const pyFloat = (ty - minTy) * tileSize - 0.5;
          const ix = Math.floor(pxFloat);
          const iy = Math.floor(pyFloat);
          const fx = pxFloat - ix;
          const fy = pyFloat - iy;

          const rowVal = (ry: number) =>
            catmullRom(
              sampleStitched(ix - 1, ry),
              sampleStitched(ix, ry),
              sampleStitched(ix + 1, ry),
              sampleStitched(ix + 2, ry),
              fx
            );

          const elev = catmullRom(rowVal(iy - 1), rowVal(iy), rowVal(iy + 1), rowVal(iy + 2), fy);
          const h = elev * WORLD_CONFIG.heightExaggeration;
          raw[gz * gridSize + gx] = h;
          if (h < minRaw) minRaw = h;
          if (h > maxRaw) maxRaw = h;
        }
      }

      const baseElevation = minRaw;
      for (let i = 0; i < raw.length; i++) {
        raw[i] -= baseElevation;
      }

      // Edge-preserving bilateral filter: removes SRTM stair-stepping while preserving sharp cliffs & ridges
      const smoothed = bilateralSmoothHeightGrid(raw, gridSize, 2, 2.4);
      const hasSeaLevelData = minRaw <= 1.2;

      return new Heightfield(
        sizeMeters,
        gridSize,
        smoothed,
        0,
        maxRaw - baseElevation,
        baseElevation,
        'terrarium',
        hasSeaLevelData
      );
    } catch {
      // Try next zoom level or procedural fallback
    }
  }

  return createProceduralHeightfield(sizeMeters, gridSize);
}

export function createProceduralHeightfield(
  sizeMeters = WORLD_CONFIG.worldSizeMeters,
  gridSize = WORLD_CONFIG.heightGridSize
): Heightfield {
  const data = new Float32Array(gridSize * gridSize);
  const half = sizeMeters * 0.5;
  let minH = Infinity;
  let maxH = -Infinity;

  for (let gz = 0; gz < gridSize; gz++) {
    const wz = (gz / (gridSize - 1)) * sizeMeters - half;
    for (let gx = 0; gx < gridSize; gx++) {
      const wx = (gx / (gridSize - 1)) * sizeMeters - half;
      const ridge = fbm2D(wx * 0.0028 + 3.1, wz * 0.0028 + 7.4, 4) * 44;
      const hill = Math.max(0, -(wx * 0.04 + wz * 0.05) * 0.45 + 12);
      const bayDip = smoothstep(40, 320, Math.hypot(wx - 210, wz - 210));
      const h = (ridge + hill) * bayDip - 2.6 * (1 - bayDip);
      if (h < minH) minH = h;
      if (h > maxH) maxH = h;
      data[gz * gridSize + gx] = h;
    }
  }

  for (let i = 0; i < data.length; i++) {
    data[i] -= minH;
  }

  return new Heightfield(sizeMeters, gridSize, data, 0, maxH - minH, minH, 'procedural', true);
}

/**
 * Edge-preserving bilateral filter on elevation grid:
 * Removes quantization stair-stepping on smooth slopes while keeping steep cliffs and ridges crisp.
 */
function bilateralSmoothHeightGrid(
  src: Float32Array,
  size: number,
  radius: number,
  sigmaRange: number
): Float32Array {
  const dst = new Float32Array(src.length);
  const invRange2 = 1 / (2 * sigmaRange * sigmaRange);
  const invSpace2 = 1 / (2 * radius * radius);

  for (let z = 0; z < size; z++) {
    for (let x = 0; x < size; x++) {
      const center = src[z * size + x];
      let sum = 0;
      let wSum = 0;
      for (let dz = -radius; dz <= radius; dz++) {
        const nz = clamp(z + dz, 0, size - 1);
        for (let dx = -radius; dx <= radius; dx++) {
          const nx = clamp(x + dx, 0, size - 1);
          const val = src[nz * size + nx];
          const diff = val - center;
          const w = Math.exp(-(dx * dx + dz * dz) * invSpace2 - diff * diff * invRange2);
          sum += val * w;
          wSum += w;
        }
      }
      dst[z * size + x] = sum / wSum;
    }
  }
  return dst;
}
