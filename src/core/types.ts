export interface Vec2 {
  x: number;
  z: number;
}

export interface ChunkBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface RoadSegmentData {
  id: string;
  points: Vec2[];
  type:
    | 'motorway'
    | 'trunk'
    | 'primary'
    | 'secondary'
    | 'tertiary'
    | 'residential'
    | 'service'
    | 'footway'
    | 'track';
  width: number;
  hasExplicitWidth: boolean;
  lanes: number;
  oneway: boolean;
  isBridge: boolean;
  hasSidewalk: boolean;
  sidewalkLeft: boolean;
  sidewalkRight: boolean;
  sidewalkWidth: number;
  maxSpeed?: number;
  isRoundabout?: boolean;
  name?: string;
}

export type BuildingStyle =
  | 'skyscraper_glass'
  | 'skyscraper_brutalist'
  | 'contemporary_balcony'
  | 'modern_timber'
  | 'brick_loft'
  | 'historic_haussmann'
  | 'mediterranean_stucco'
  | 'art_deco'
  | 'commercial_retail'
  | 'suburban_villa'
  | 'wood_chalet'
  | 'industrial_metal'
  | 'civic_classical'
  | 'brutalist_concrete'
  // Legacy names kept for backward compatibility with IndexedDB cached locations
  | 'skyscraper'
  | 'contemporary'
  | 'historic'
  | 'commercial'
  | 'residential_house'
  | 'industrial'
  | 'civic';

export interface BuildingData {
  id: string;
  outer: Vec2[];
  holes: Vec2[][];
  height: number;
  minHeight: number;
  levels: number;
  style: BuildingStyle;
  roofShape:
    | 'flat'
    | 'gabled'
    | 'hipped'
    | 'mansard'
    | 'shed'
    | 'dome'
    | 'onion'
    | 'pyramidal'
    | 'conical'
    | 'skillion'
    | 'round';
  roofHeight: number;
  colorHint?: string;
  roofColorHint?: string;
  materialHint?: string;
  isPart?: boolean;
  amenity?: string;
  shop?: string;
}

export interface PolygonFeature {
  id: string;
  outer: Vec2[];
  holes: Vec2[][];
  kind: 'water' | 'sea' | 'park' | 'forest' | 'grass' | 'sand' | 'pitch' | 'plaza';
}

export interface TreePoint {
  x: number;
  z: number;
  species?: 'oak' | 'pine' | 'cypress' | 'palm' | 'birch';
  scale?: number;
}

export interface OsmPoi {
  x: number;
  z: number;
  kind: 'street_lamp' | 'traffic_signals' | 'bench' | 'bollard' | 'hydrant' | 'waste_basket';
}

export type BarrierKind =
  | 'guard_rail'
  | 'jersey_barrier'
  | 'fence'
  | 'wall'
  | 'retaining_wall'
  | 'hedge'
  | 'handrail';

export interface BarrierData {
  id: string;
  points: Vec2[];
  kind: BarrierKind;
  height: number;
  material?: string;
}

export interface CrossingData {
  x: number;
  z: number;
  kind: 'zebra' | 'traffic_signals' | 'marked' | 'uncontrolled';
}

export interface TrafficCalmingData {
  x: number;
  z: number;
  kind: 'bump' | 'hump' | 'table' | 'island';
}

export interface TrafficSignData {
  x: number;
  z: number;
  kind: 'stop' | 'give_way' | 'speed_limit';
  value?: number;
}

export interface TurningCircleData {
  x: number;
  z: number;
  isMiniRoundabout?: boolean;
}

export interface ParkingAreaData {
  id: string;
  outer: Vec2[];
  isGarage: boolean;
  capacity?: number;
}

export interface FuelStationData {
  id: string;
  x: number;
  z: number;
  outer?: Vec2[];
  brand?: string;
  kind: 'fuel' | 'charging_station';
}

export interface RoadControlData {
  x: number;
  z: number;
  kind: 'toll_booth' | 'lift_gate' | 'level_crossing';
}

export interface BusStopData {
  id: string;
  x: number;
  z: number;
  hasShelter: boolean;
  hasBench: boolean;
  name?: string;
  isPlatform?: boolean;
}

export interface MarineStructureData {
  id: string;
  kind: 'pier' | 'breakwater' | 'groyne' | 'dock' | 'marina';
  points: Vec2[];
  isPolygon: boolean;
  width: number;
  material?: string;
  name?: string;
}

export type LandmarkKind =
  | 'tower'
  | 'communications_tower'
  | 'lighthouse'
  | 'water_tower'
  | 'chimney'
  | 'crane'
  | 'mast'
  | 'monument'
  | 'storage_tank'
  | 'silo'
  | 'power_tower'
  | 'power_pole'
  | 'wind_turbine'
  | 'solar_array';

export interface LandmarkStructureData {
  id: string;
  kind: LandmarkKind;
  x: number;
  z: number;
  height?: number;
  radius?: number;
  outer?: Vec2[];
  name?: string;
}

export interface PowerLineData {
  id: string;
  points: Vec2[];
  isMajor: boolean;
}

export type SportKind = 'soccer' | 'basketball' | 'tennis' | 'volleyball' | 'athletics';

export interface SportsPitchData {
  id: string;
  outer: Vec2[];
  sport: SportKind;
}

export interface SwimmingPoolData {
  id: string;
  x: number;
  z: number;
  outer?: Vec2[];
}

export interface PlaygroundData {
  id: string;
  x: number;
  z: number;
  outer?: Vec2[];
}

export type UrbanMicroPropKind =
  | 'fountain'
  | 'post_box'
  | 'telephone'
  | 'bicycle_parking'
  | 'shelter'
  | 'clock'
  | 'artwork'
  | 'information'
  | 'billboard'
  | 'shop_cafe';

export interface UrbanMicroPropData {
  id: string;
  kind: UrbanMicroPropKind;
  x: number;
  z: number;
  outer?: Vec2[];
  name?: string;
}

export interface TreeRowData {
  id: string;
  points: Vec2[];
}

export interface NaturalFeatureData {
  id: string;
  kind: 'rock' | 'cliff' | 'peak' | 'embankment';
  points: Vec2[];
}

export type ShopCategory =
  | 'supermarket'
  | 'bakery'
  | 'cafe'
  | 'pharmacy'
  | 'clothing'
  | 'greengrocer'
  | 'hardware'
  | 'electronics'
  | 'barber'
  | 'general';

export interface ShopData {
  id: string;
  x: number;
  z: number;
  category: ShopCategory;
  name?: string;
  brand?: string;
  rawTag?: string;
}

export interface MapWorldData {
  placeName: string;
  centerLat: number;
  centerLon: number;
  isDemoFallback: boolean;
  roads: RoadSegmentData[];
  buildings: BuildingData[];
  waters: PolygonFeature[];
  coastlines: Vec2[][];
  barriers?: BarrierData[];
  crossings?: CrossingData[];
  trafficCalming?: TrafficCalmingData[];
  trafficSigns?: TrafficSignData[];
  turningCircles?: TurningCircleData[];
  parkingAreas?: ParkingAreaData[];
  fuelStations?: FuelStationData[];
  roadControls?: RoadControlData[];
  busStops?: BusStopData[];
  marineStructures?: MarineStructureData[];
  landmarks?: LandmarkStructureData[];
  powerLines?: PowerLineData[];
  sportsPitches?: SportsPitchData[];
  swimmingPools?: SwimmingPoolData[];
  playgrounds?: PlaygroundData[];
  urbanMicroProps?: UrbanMicroPropData[];
  shops?: ShopData[];
  treeRows?: TreeRowData[];
  naturalFeatures?: NaturalFeatureData[];
  landAreas: PolygonFeature[];
  explicitTrees: TreePoint[];
  pois: OsmPoi[];
}

export interface WorldStats {
  buildings: number;
  roads: number;
  trees: number;
  props: number;
}

export type CameraMode = 'chase' | 'first_person' | 'far' | 'hood' | 'orbit' | 'city_builder';
export type TerrainLayerMode = 'hybrid' | 'satellite' | 'canny' | 'stylized';
export type SurfaceType = 'Asphalt' | 'Sidewalk' | 'Grass' | 'Sand' | 'Steep Slope' | 'Shallow Water' | 'Sea';

/** Clean serializable vehicle state ready for future multiplayer state replication. */
export interface VehicleSnapshot {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
  speedKmh: number;
  rpm: number;
  steerAngle: number;
  drifting: boolean;
  braking: boolean;
  surface: SurfaceType;
}
