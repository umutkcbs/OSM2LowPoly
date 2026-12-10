import { MapWorldData } from '../core/types';
import { Heightfield } from './ElevationLoader';
import { ImageryAnalysis, restoreImageryFromCache, SatelliteQuality } from './ImageryLoader';

const DB_NAME = 'world-drive-3d-cache';
const DB_VERSION = 1;
const LOCATION_SCHEMA_VERSION = 8; // v8 adds beach multipolygons; v7 added real OSM shop/retail names, brands & categories for ground-floor shops
const STORE_LOCATIONS = 'locations';
const STORE_IMAGERY = 'imagery';

export interface CachedLocationRecord {
  key: string;
  schemaVersion?: number;
  placeName: string;
  lat: number;
  lon: number;
  sizeMeters: number;
  savedAt: number;
  mapData: MapWorldData;
  heightfield: {
    sizeMeters: number;
    gridSize: number;
    data: Float32Array;
    minElevation: number;
    maxElevation: number;
    baseElevation: number;
    source: 'terrarium' | 'procedural';
    hasSeaLevelData: boolean;
  };
}

export interface CachedImageryRecord {
  key: string; // `${locKey}:${quality}`
  locKey: string;
  quality: SatelliteQuality;
  sizeMeters: number;
  resolution: number;
  textureResolution: number;
  zoomUsed: number;
  satBlob: Blob;
  cannyBlob: Blob;
  edges: Uint8Array;
  greenness: Float32Array;
  savedAt: number;
}

export function makeLocationKey(lat: number, lon: number, sizeMeters: number): string {
  return `${lat.toFixed(4)},${lon.toFixed(4)}:${sizeMeters}`;
}

export class LocationCache {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_LOCATIONS)) {
          db.createObjectStore(STORE_LOCATIONS, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_IMAGERY)) {
          db.createObjectStore(STORE_IMAGERY, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this.dbPromise;
  }

  async getLocation(
    lat: number,
    lon: number,
    sizeMeters: number
  ): Promise<{ mapData: MapWorldData; heightfield: Heightfield } | null> {
    try {
      const db = await this.openDb();
      const key = makeLocationKey(lat, lon, sizeMeters);
      const rec = await new Promise<CachedLocationRecord | undefined>((resolve, reject) => {
        const tx = db.transaction(STORE_LOCATIONS, 'readonly');
        const req = tx.objectStore(STORE_LOCATIONS).get(key);
        req.onsuccess = () => resolve(req.result as CachedLocationRecord | undefined);
        req.onerror = () => reject(req.error);
      });
      if (!rec || (rec.schemaVersion ?? 1) < LOCATION_SCHEMA_VERSION) return null;

      const hf = new Heightfield(
        rec.heightfield.sizeMeters,
        rec.heightfield.gridSize,
        new Float32Array(rec.heightfield.data),
        rec.heightfield.minElevation,
        rec.heightfield.maxElevation,
        rec.heightfield.baseElevation,
        rec.heightfield.source,
        rec.heightfield.hasSeaLevelData
      );
      return { mapData: rec.mapData, heightfield: hf };
    } catch {
      return null;
    }
  }

  async saveLocation(
    lat: number,
    lon: number,
    sizeMeters: number,
    mapData: MapWorldData,
    heightfield: Heightfield
  ): Promise<void> {
    if (mapData.isDemoFallback) return;
    try {
      const db = await this.openDb();
      const record: CachedLocationRecord = {
        key: makeLocationKey(lat, lon, sizeMeters),
        schemaVersion: LOCATION_SCHEMA_VERSION,
        placeName: mapData.placeName,
        lat,
        lon,
        sizeMeters,
        savedAt: Date.now(),
        mapData,
        heightfield: {
          sizeMeters: heightfield.sizeMeters,
          gridSize: heightfield.gridSize,
          data: new Float32Array(heightfield.data),
          minElevation: heightfield.minElevation,
          maxElevation: heightfield.maxElevation,
          baseElevation: heightfield.baseElevation,
          source: heightfield.source,
          hasSeaLevelData: heightfield.hasSeaLevelData,
        },
      };
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_LOCATIONS, 'readwrite');
        tx.objectStore(STORE_LOCATIONS).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // Ignore quota or private-mode IndexedDB errors gracefully
    }
  }

  async getImagery(
    lat: number,
    lon: number,
    sizeMeters: number,
    quality: SatelliteQuality,
    maxAnisotropy: number
  ): Promise<ImageryAnalysis | null> {
    try {
      const db = await this.openDb();
      const key = `${makeLocationKey(lat, lon, sizeMeters)}:${quality}`;
      const rec = await new Promise<CachedImageryRecord | undefined>((resolve, reject) => {
        const tx = db.transaction(STORE_IMAGERY, 'readonly');
        const req = tx.objectStore(STORE_IMAGERY).get(key);
        req.onsuccess = () => resolve(req.result as CachedImageryRecord | undefined);
        req.onerror = () => reject(req.error);
      });
      if (!rec) return null;

      return await restoreImageryFromCache(
        rec.satBlob,
        rec.cannyBlob,
        rec.edges,
        rec.greenness,
        rec.sizeMeters,
        rec.resolution,
        rec.textureResolution,
        rec.zoomUsed,
        maxAnisotropy
      );
    } catch {
      return null;
    }
  }

  async saveImagery(
    lat: number,
    lon: number,
    sizeMeters: number,
    quality: SatelliteQuality,
    imagery: ImageryAnalysis
  ): Promise<void> {
    try {
      const satCanvas = imagery.satelliteTexture.image as HTMLCanvasElement;
      const cannyCanvas = imagery.cannyTexture.image as HTMLCanvasElement;
      const [satBlob, cannyBlob] = await Promise.all([
        canvasToBlob(satCanvas, 'image/webp', 0.92),
        canvasToBlob(cannyCanvas, 'image/png', 1.0),
      ]);
      if (!satBlob || !cannyBlob) return;

      const db = await this.openDb();
      const locKey = makeLocationKey(lat, lon, sizeMeters);
      const record: CachedImageryRecord = {
        key: `${locKey}:${quality}`,
        locKey,
        quality,
        sizeMeters: imagery.sizeMeters,
        resolution: imagery.resolution,
        textureResolution: imagery.textureResolution,
        zoomUsed: imagery.zoomUsed,
        satBlob,
        cannyBlob,
        edges: new Uint8Array(imagery.edges),
        greenness: new Float32Array(imagery.greenness),
        savedAt: Date.now(),
      };

      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_IMAGERY, 'readwrite');
        tx.objectStore(STORE_IMAGERY).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // Ignore quota errors gracefully
    }
  }

  async countSavedLocations(): Promise<number> {
    try {
      const db = await this.openDb();
      return await new Promise<number>((resolve, reject) => {
        const tx = db.transaction(STORE_LOCATIONS, 'readonly');
        const req = tx.objectStore(STORE_LOCATIONS).count();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return 0;
    }
  }

  async clearAll(): Promise<void> {
    try {
      const db = await this.openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([STORE_LOCATIONS, STORE_IMAGERY], 'readwrite');
        tx.objectStore(STORE_LOCATIONS).clear();
        tx.objectStore(STORE_IMAGERY).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // Ignore
    }
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        // Fallback to PNG if WebP encoding isn't supported
        canvas.toBlob((pngBlob) => resolve(pngBlob), 'image/png');
      }
    }, type, quality);
  });
}
