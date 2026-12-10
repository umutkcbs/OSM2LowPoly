export interface WorldConfig {
  /** Playable world width/depth in meters (easily scalable from 1000m to 2500m+ later). */
  worldSizeMeters: number;
  /** Terrain mesh grid divisions per axis (higher = finer height detail). */
  terrainSegments: number;
  /** Heightfield sample grid resolution per axis. */
  heightGridSize: number;
  /** Terrarium DEM tile zoom level (14 ~ 9.5m/px, 15 ~ 4.7m/px at equator). */
  demZoom: number;
  /** Vertical exaggeration factor (1.0 = true real-world scale, >1 emphasizes relief). */
  heightExaggeration: number;
  /** Default starting location when app loads. */
  defaultPlace: {
    name: string;
    lat: number;
    lon: number;
  };
}

export const WORLD_CONFIG: WorldConfig = {
  worldSizeMeters: 1000,
  terrainSegments: 440,
  heightGridSize: 512,
  demZoom: 15,
  heightExaggeration: 1.0,
  defaultPlace: {
    name: 'Galata Tower, Istanbul',
    lat: 41.0256,
    lon: 28.9741,
  },
};

export type QualityLevel = 'high' | 'medium';

export interface QualityPreset {
  grassInstances: number;
  maxTrees: number;
  propDensity: number;
  shadowMapSize: number;
  bloomEnabled: boolean;
  pixelRatioMax: number;
}

export const QUALITY_PRESETS: Record<QualityLevel, QualityPreset> = {
  high: {
    grassInstances: 75000,
    maxTrees: 3800,
    propDensity: 1.0,
    shadowMapSize: 2048,
    bloomEnabled: true,
    pixelRatioMax: 2.0,
  },
  medium: {
    grassInstances: 32000,
    maxTrees: 1900,
    propDensity: 0.6,
    shadowMapSize: 1024,
    bloomEnabled: false,
    pixelRatioMax: 1.5,
  },
};
