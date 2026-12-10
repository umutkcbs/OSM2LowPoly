import { Vec2 } from '../core/types';

const EARTH_RADIUS = 6378137;

export class GeoProjection {
  readonly centerLat: number;
  readonly centerLon: number;
  private readonly cosLat: number;
  private readonly metersPerDegLat: number;
  private readonly metersPerDegLon: number;

  constructor(centerLat: number, centerLon: number) {
    this.centerLat = centerLat;
    this.centerLon = centerLon;
    const rad = (centerLat * Math.PI) / 180;
    this.cosLat = Math.cos(rad);
    this.metersPerDegLat = (Math.PI / 180) * EARTH_RADIUS;
    this.metersPerDegLon = (Math.PI / 180) * EARTH_RADIUS * this.cosLat;
  }

  /** Converts (lat, lon) to local meters: +X East, +Z South. */
  project(lat: number, lon: number): Vec2 {
    return {
      x: (lon - this.centerLon) * this.metersPerDegLon,
      z: -(lat - this.centerLat) * this.metersPerDegLat,
    };
  }

  /** Converts local meters (x, z) back to (lat, lon). */
  unproject(x: number, z: number): { lat: number; lon: number } {
    return {
      lat: this.centerLat - z / this.metersPerDegLat,
      lon: this.centerLon + x / this.metersPerDegLon,
    };
  }

  /** Returns [south, west, north, east] bounding box for a square of side sizeMeters. */
  getBounds(sizeMeters: number): { south: number; west: number; north: number; east: number } {
    const half = sizeMeters * 0.5;
    const dLat = half / this.metersPerDegLat;
    const dLon = half / this.metersPerDegLon;
    return {
      south: this.centerLat - dLat,
      west: this.centerLon - dLon,
      north: this.centerLat + dLat,
      east: this.centerLon + dLon,
    };
  }
}

/** Slippy tile fractional coordinates for Web Mercator. */
export function latLonToTileFloat(lat: number, lon: number, zoom: number): { tx: number; ty: number } {
  const n = Math.pow(2, zoom);
  const tx = ((lon + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const ty = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return { tx, ty };
}
