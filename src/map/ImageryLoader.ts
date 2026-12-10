import * as THREE from 'three';
import { WORLD_CONFIG } from '../config/worldConfig';
import { RoadSegmentData } from '../core/types';
import { runCannyEdgeDetection } from './CannyEdge';
import { GeoProjection, latLonToTileFloat } from './GeoProjection';
import { clamp } from '../utils/math';

export type SatelliteQuality = '1k' | '2k' | '4k';

const QUALITY_SPECS: Record<SatelliteQuality, { zoom: number; texSize: number }> = {
  '1k': { zoom: 17, texSize: 1024 },
  '2k': { zoom: 18, texSize: 2048 },
  '4k': { zoom: 19, texSize: 4096 },
};

export interface ImageryAnalysis {
  sizeMeters: number;
  resolution: number;
  textureResolution: number;
  zoomUsed: number;
  satelliteTexture: THREE.CanvasTexture;
  cannyTexture: THREE.CanvasTexture;
  edges: Uint8Array;
  /** Excess Green vegetation index [0..1] per pixel from RGB aerial imagery. */
  greenness: Float32Array;
  isLiveImagery: boolean;
  sampleGreenness: (x: number, z: number) => number;
  sampleEdge: (x: number, z: number) => number;
  refineRoadsWithCanny: (roads: RoadSegmentData[]) => void;
  dispose: () => void;
}

async function fetchAerialTile(z: number, x: number, y: number): Promise<ImageBitmap> {
  const url = `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
  const res = await fetch(url, { mode: 'cors' });
  if (!res.ok) throw new Error(`Aerial tile ${res.status}`);
  const blob = await res.blob();
  // ArcGIS returns tiny ~2-3KB blank "Map data not available" tiles when zoom exceeds regional coverage
  if (blob.size < 3600) {
    throw new Error('Tile empty/unavailable at zoom');
  }
  return createImageBitmap(blob);
}

/** Runs async jobs with a concurrency limit so 100+ Z19 tiles stream smoothly without browser throttling. */
async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, idx: number) => Promise<R>,
  onProgress?: (done: number, total: number) => void
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  let completed = 0;

  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
      completed++;
      if (onProgress && (completed % 6 === 0 || completed === items.length)) {
        onProgress(completed, items.length);
      }
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

/**
 * Fetches high-resolution satellite/aerial imagery (up to Zoom 19 / 4096x4096, ~24cm/pixel),
 * projects it onto a world-aligned GPU texture with automatic zoom fallback, runs fast 1024x1024
 * Canny edge detection, and extracts road curb widths, sidewalks, and vegetation greenness.
 */
export async function loadSatelliteImageryAndCanny(
  projection: GeoProjection,
  sizeMeters = WORLD_CONFIG.worldSizeMeters,
  quality: SatelliteQuality = '2k',
  maxAnisotropy = 16,
  onProgress?: (done: number, total: number, zoom: number) => void
): Promise<ImageryAnalysis | null> {
  const requested = QUALITY_SPECS[quality];
  const candidateZooms =
    requested.zoom === 19 ? [19, 18, 17] : requested.zoom === 18 ? [18, 17] : [17];

  let chosenZoom = 17;
  let texSize = 1024;
  let minTx = 0;
  let maxTx = 0;
  let minTy = 0;
  let maxTy = 0;
  let bitmaps: ImageBitmap[] | null = null;
  let tileCoords: Array<{ tx: number; ty: number }> = [];

  for (const zoom of candidateZooms) {
    try {
      const bounds = projection.getBounds(sizeMeters * 1.04);
      const nw = latLonToTileFloat(bounds.north, bounds.west, zoom);
      const se = latLonToTileFloat(bounds.south, bounds.east, zoom);

      const tMinX = Math.floor(nw.tx);
      const tMaxX = Math.floor(se.tx);
      const tMinY = Math.floor(nw.ty);
      const tMaxY = Math.floor(se.ty);
      const count = (tMaxX - tMinX + 1) * (tMaxY - tMinY + 1);

      // Keep tile requests bounded (Z19 over 1km is typically ~12x12 to 18x18 = 144..324 tiles)
      if (count > 400) continue;

      // Probe center tile first to verify this zoom actually has real imagery coverage here
      const midTx = Math.floor((tMinX + tMaxX) * 0.5);
      const midTy = Math.floor((tMinY + tMaxY) * 0.5);
      const probe = await fetchAerialTile(zoom, midTx, midTy);
      probe.close();

      const coords: Array<{ tx: number; ty: number }> = [];
      for (let ty = tMinY; ty <= tMaxY; ty++) {
        for (let tx = tMinX; tx <= tMaxX; tx++) {
          coords.push({ tx, ty });
        }
      }

      const fetched = await mapWithConcurrency(
        coords,
        16,
        (c) => fetchAerialTile(zoom, c.tx, c.ty),
        (done, total) => onProgress?.(done, total, zoom)
      );

      chosenZoom = zoom;
      texSize = Math.min(requested.texSize, zoom === 19 ? 4096 : zoom === 18 ? 2048 : 1024);
      minTx = tMinX;
      maxTx = tMaxX;
      minTy = tMinY;
      maxTy = tMaxY;
      tileCoords = coords;
      bitmaps = fetched;
      break;
    } catch {
      // Fall back to next lower zoom level
    }
  }

  if (!bitmaps || bitmaps.length === 0) return null;

  try {
    const tileW = bitmaps[0]?.width || 256;
    const cols = maxTx - minTx + 1;
    const rows = maxTy - minTy + 1;

    // Stitch full-resolution tiles
    const stitchCanvas = document.createElement('canvas');
    stitchCanvas.width = cols * tileW;
    stitchCanvas.height = rows * tileW;
    const sCtx = stitchCanvas.getContext('2d')!;

    tileCoords.forEach((c, idx) => {
      const dx = (c.tx - minTx) * tileW;
      const dy = (c.ty - minTy) * tileW;
      sCtx.drawImage(bitmaps![idx], dx, dy);
      bitmaps![idx].close();
    });

    // Exact world [-size/2, +size/2] crop coordinates in stitchCanvas
    const exactNW = projection.unproject(-sizeMeters * 0.5, -sizeMeters * 0.5);
    const exactSE = projection.unproject(sizeMeters * 0.5, sizeMeters * 0.5);
    const pNW = latLonToTileFloat(exactNW.lat, exactNW.lon, chosenZoom);
    const pSE = latLonToTileFloat(exactSE.lat, exactSE.lon, chosenZoom);

    const sx = (pNW.tx - minTx) * tileW;
    const sy = (pNW.ty - minTy) * tileW;
    const sw = (pSE.tx - pNW.tx) * tileW;
    const sh = (pSE.ty - pNW.ty) * tileW;

    // 1. High-resolution visual Satellite Texture (up to 4096x4096)
    const satCanvas = document.createElement('canvas');
    satCanvas.width = texSize;
    satCanvas.height = texSize;
    const satCtx = satCanvas.getContext('2d')!;
    satCtx.imageSmoothingEnabled = true;
    satCtx.imageSmoothingQuality = 'high';
    satCtx.drawImage(stitchCanvas, sx, sy, sw, sh, 0, 0, texSize, texSize);

    // 2. Fast 1024x1024 analysis canvas for Canny edge & vegetation extraction
    const analysisRes = 1024;
    const analysisCanvas = document.createElement('canvas');
    analysisCanvas.width = analysisRes;
    analysisCanvas.height = analysisRes;
    const aCtx = analysisCanvas.getContext('2d')!;
    aCtx.drawImage(satCanvas, 0, 0, analysisRes, analysisRes);

    const imgData = aCtx.getImageData(0, 0, analysisRes, analysisRes);
    const edges = runCannyEdgeDetection(imgData.data, analysisRes, analysisRes, 22, 54);

    const greenness = new Float32Array(analysisRes * analysisRes);
    const d = imgData.data;
    for (let i = 0; i < greenness.length; i++) {
      const p = i * 4;
      const r = d[p];
      const g = d[p + 1];
      const b = d[p + 2];
      const exg = (2 * g - r - b) / 255;
      greenness[i] = clamp(exg * 2.2, 0, 1);
    }

    const cannyCanvas = document.createElement('canvas');
    cannyCanvas.width = analysisRes;
    cannyCanvas.height = analysisRes;
    const cCtx = cannyCanvas.getContext('2d')!;
    const cImg = cCtx.createImageData(analysisRes, analysisRes);
    for (let i = 0; i < edges.length; i++) {
      const p = i * 4;
      if (edges[i] > 0) {
        cImg.data[p] = 86;
        cImg.data[p + 1] = 225;
        cImg.data[p + 2] = 255;
        cImg.data[p + 3] = 255;
      } else {
        cImg.data[p] = d[p] * 0.22;
        cImg.data[p + 1] = d[p + 1] * 0.24;
        cImg.data[p + 2] = d[p + 2] * 0.28;
        cImg.data[p + 3] = 255;
      }
    }
    cCtx.putImageData(cImg, 0, 0);

    const satelliteTexture = new THREE.CanvasTexture(satCanvas);
    satelliteTexture.colorSpace = THREE.SRGBColorSpace;
    satelliteTexture.anisotropy = Math.min(16, maxAnisotropy);
    satelliteTexture.minFilter = THREE.LinearMipmapLinearFilter;
    satelliteTexture.magFilter = THREE.LinearFilter;
    satelliteTexture.generateMipmaps = true;

    const cannyTexture = new THREE.CanvasTexture(cannyCanvas);
    cannyTexture.colorSpace = THREE.SRGBColorSpace;
    cannyTexture.anisotropy = 4;

    return buildImageryAnalysis(
      satelliteTexture,
      cannyTexture,
      edges,
      greenness,
      sizeMeters,
      analysisRes,
      texSize,
      chosenZoom
    );
  } catch {
    return null;
  }
}

/** Rehydrates cached satellite + Canny textures from IndexedDB Blobs without network requests. */
export async function restoreImageryFromCache(
  satBlob: Blob,
  cannyBlob: Blob,
  edges: Uint8Array,
  greenness: Float32Array,
  sizeMeters: number,
  resolution: number,
  textureResolution: number,
  zoomUsed: number,
  maxAnisotropy = 16
): Promise<ImageryAnalysis> {
  const [satBmp, cannyBmp] = await Promise.all([
    createImageBitmap(satBlob),
    createImageBitmap(cannyBlob),
  ]);

  const satCanvas = document.createElement('canvas');
  satCanvas.width = satBmp.width;
  satCanvas.height = satBmp.height;
  satCanvas.getContext('2d')!.drawImage(satBmp, 0, 0);
  satBmp.close();

  const cannyCanvas = document.createElement('canvas');
  cannyCanvas.width = cannyBmp.width;
  cannyCanvas.height = cannyBmp.height;
  cannyCanvas.getContext('2d')!.drawImage(cannyBmp, 0, 0);
  cannyBmp.close();

  const satelliteTexture = new THREE.CanvasTexture(satCanvas);
  satelliteTexture.colorSpace = THREE.SRGBColorSpace;
  satelliteTexture.anisotropy = Math.min(16, maxAnisotropy);
  satelliteTexture.minFilter = THREE.LinearMipmapLinearFilter;
  satelliteTexture.magFilter = THREE.LinearFilter;
  satelliteTexture.generateMipmaps = true;

  const cannyTexture = new THREE.CanvasTexture(cannyCanvas);
  cannyTexture.colorSpace = THREE.SRGBColorSpace;
  cannyTexture.anisotropy = 4;

  return buildImageryAnalysis(
    satelliteTexture,
    cannyTexture,
    edges,
    greenness,
    sizeMeters,
    resolution,
    textureResolution,
    zoomUsed
  );
}

function buildImageryAnalysis(
  satelliteTexture: THREE.CanvasTexture,
  cannyTexture: THREE.CanvasTexture,
  edges: Uint8Array,
  greenness: Float32Array,
  sizeMeters: number,
  analysisRes: number,
  texSize: number,
  chosenZoom: number
): ImageryAnalysis {
  const worldToPx = (wx: number, wz: number) => {
    const px = clamp(Math.floor(((wx + sizeMeters * 0.5) / sizeMeters) * (analysisRes - 1)), 0, analysisRes - 1);
    const pz = clamp(Math.floor(((wz + sizeMeters * 0.5) / sizeMeters) * (analysisRes - 1)), 0, analysisRes - 1);
    return pz * analysisRes + px;
  };

  const sampleEdge = (wx: number, wz: number) => edges[worldToPx(wx, wz)] / 255;
  const sampleGreenness = (wx: number, wz: number) => greenness[worldToPx(wx, wz)];

  const refineRoadsWithCanny = (roads: RoadSegmentData[]) => {
    const meterPerPx = sizeMeters / analysisRes;
    const maxSearchMeters = 14;
    const bins = Math.ceil(maxSearchMeters / meterPerPx);

    for (const road of roads) {
      if (road.type === 'footway' || road.type === 'track' || road.points.length < 2) continue;

      const leftHist = new Float32Array(bins);
      const rightHist = new Float32Array(bins);
      let sampleCount = 0;

      for (let i = 0; i < road.points.length - 1; i++) {
        const a = road.points[i];
        const b = road.points[i + 1];
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const len = Math.hypot(dx, dz);
        if (len < 2) continue;
        const nx = -dz / len;
        const nz = dx / len;

        const steps = Math.max(1, Math.min(8, Math.floor(len / 4)));
        for (let s = 0; s < steps; s++) {
          const t = (s + 0.5) / steps;
          const cx = a.x + dx * t;
          const cz = a.z + dz * t;
          if (Math.abs(cx) > sizeMeters * 0.48 || Math.abs(cz) > sizeMeters * 0.48) continue;
          sampleCount++;

          for (let k = 2; k < bins; k++) {
            const dist = k * meterPerPx;
            leftHist[k] += sampleEdge(cx + nx * dist, cz + nz * dist);
            rightHist[k] += sampleEdge(cx - nx * dist, cz - nz * dist);
          }
        }
      }

      if (sampleCount < 3) continue;

      const minK = Math.max(2, Math.floor(2.2 / meterPerPx));
      const maxK = Math.min(bins - 3, Math.ceil(10.5 / meterPerPx));
      let bestLeft = -1;
      let bestLeftScore = 0;
      let bestRight = -1;
      let bestRightScore = 0;

      for (let k = minK; k <= maxK; k++) {
        const lScore = leftHist[k] + (leftHist[k - 1] + leftHist[k + 1]) * 0.5;
        const rScore = rightHist[k] + (rightHist[k - 1] + rightHist[k + 1]) * 0.5;
        if (lScore > bestLeftScore) {
          bestLeftScore = lScore;
          bestLeft = k * meterPerPx;
        }
        if (rScore > bestRightScore) {
          bestRightScore = rScore;
          bestRight = k * meterPerPx;
        }
      }

      const minConfidence = sampleCount * 0.28;
      if (
        !road.hasExplicitWidth &&
        bestLeft > 0 &&
        bestRight > 0 &&
        bestLeftScore > minConfidence &&
        bestRightScore > minConfidence
      ) {
        const measuredWidth = clamp(bestLeft + bestRight, 4.2, 22);
        road.width = road.width * 0.45 + measuredWidth * 0.55;
      }

      if (!road.sidewalkLeft && bestLeft > 0) {
        const sStart = Math.min(bins - 1, Math.floor((bestLeft + 1.3) / meterPerPx));
        const sEnd = Math.min(bins - 1, Math.ceil((bestLeft + 3.6) / meterPerPx));
        for (let k = sStart; k <= sEnd; k++) {
          if (leftHist[k] > sampleCount * 0.24) {
            road.sidewalkLeft = true;
            road.hasSidewalk = true;
            break;
          }
        }
      }
      if (!road.sidewalkRight && bestRight > 0) {
        const sStart = Math.min(bins - 1, Math.floor((bestRight + 1.3) / meterPerPx));
        const sEnd = Math.min(bins - 1, Math.ceil((bestRight + 3.6) / meterPerPx));
        for (let k = sStart; k <= sEnd; k++) {
          if (rightHist[k] > sampleCount * 0.24) {
            road.sidewalkRight = true;
            road.hasSidewalk = true;
            break;
          }
        }
      }
    }
  };

  return {
    sizeMeters,
    resolution: analysisRes,
    textureResolution: texSize,
    zoomUsed: chosenZoom,
    satelliteTexture,
    cannyTexture,
    edges,
    greenness,
    isLiveImagery: true,
    sampleGreenness,
    sampleEdge,
    refineRoadsWithCanny,
    dispose() {
      satelliteTexture.dispose();
      cannyTexture.dispose();
    },
  };
}
