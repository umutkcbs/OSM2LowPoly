import { WORLD_CONFIG } from '../config/worldConfig';
import {
  BarrierData,
  BarrierKind,
  BuildingData,
  BuildingStyle,
  BusStopData,
  CrossingData,
  FuelStationData,
  LandmarkKind,
  LandmarkStructureData,
  MapWorldData,
  MarineStructureData,
  NaturalFeatureData,
  OsmPoi,
  ParkingAreaData,
  PlaygroundData,
  PolygonFeature,
  PowerLineData,
  RoadControlData,
  RoadSegmentData,
  ShopCategory,
  ShopData,
  SportKind,
  SportsPitchData,
  SwimmingPoolData,
  TrafficCalmingData,
  TrafficSignData,
  TreePoint,
  TreeRowData,
  TurningCircleData,
  UrbanMicroPropData,
  UrbanMicroPropKind,
  Vec2,
} from '../core/types';
import { GeoProjection } from './GeoProjection';
import { createDemoFallbackWorld } from './FallbackWorld';
import { createRng, hashString, pointInPolygon, polygonAreaSigned, polygonCentroid } from '../utils/math';

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

interface OverpassElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  nodes?: number[];
  geometry?: Array<{ lat: number; lon: number }>;
  members?: Array<{
    type: string;
    ref: number;
    role: string;
    geometry?: Array<{ lat: number; lon: number }>;
  }>;
  tags?: Record<string, string>;
}

export async function loadOsmWorld(
  placeName: string,
  lat: number,
  lon: number,
  projection: GeoProjection,
  sizeMeters = WORLD_CONFIG.worldSizeMeters
): Promise<MapWorldData> {
  const b = projection.getBounds(sizeMeters * 1.06);
  const bbox = `${b.south.toFixed(6)},${b.west.toFixed(6)},${b.north.toFixed(6)},${b.east.toFixed(6)}`;

  const query = `
[out:json][timeout:24];
(
  way["highway"](${bbox});
  way["building"](${bbox});
  relation["building"](${bbox});
  way["building:part"](${bbox});
  relation["building:part"](${bbox});
  node["man_made"~"tower|lighthouse|water_tower|chimney|crane|mast|silo|storage_tank|communications_tower"](${bbox});
  way["man_made"~"tower|lighthouse|water_tower|chimney|crane|mast|silo|storage_tank|communications_tower"](${bbox});
  node["historic"~"monument|memorial"](${bbox});
  way["historic"~"monument|memorial"](${bbox});
  node["power"~"tower|pole|generator"](${bbox});
  way["power"~"line|minor_line|generator"](${bbox});
  way["barrier"~"fence|wall|retaining_wall|city_wall|guard_rail|jersey_barrier|cable_barrier|hedge|handrail"](${bbox});
  way["natural"="coastline"](${bbox});
  way["natural"~"water|bay|strait|wood|scrub|grassland|sand|beach"](${bbox});
  relation["natural"~"water|bay|strait|wood|beach|sand"](${bbox});
  relation["leisure"="beach_resort"](${bbox});
  way["waterway"~"river|canal|riverbank"](${bbox});
  way["place"="sea"](${bbox});
  way["landuse"~"forest|grass|meadow|park|recreation_ground|village_green"](${bbox});
  way["leisure"~"park|garden|pitch|playground|swimming_pool|beach_resort"](${bbox});
  node["leisure"~"playground|swimming_pool"](${bbox});
  node["natural"~"tree|rock|peak"](${bbox});
  way["natural"~"tree_row|cliff"](${bbox});
  way["man_made"="embankment"](${bbox});
  node["highway"~"street_lamp|traffic_signals|crossing|stop|give_way|turning_circle|mini_roundabout|bus_stop"](${bbox});
  node["public_transport"="platform"](${bbox});
  way["public_transport"="platform"](${bbox});
  way["man_made"~"pier|breakwater|groyne"](${bbox});
  way["leisure"="marina"](${bbox});
  relation["leisure"="marina"](${bbox});
  way["waterway"="dock"](${bbox});
  node["traffic_calming"~"bump|hump|table|island|cushion|rumble_strip"](${bbox});
  way["traffic_calming"~"bump|hump|table|island"](${bbox});
  way["amenity"~"parking|parking_space|fuel|charging_station|fountain|shelter|bicycle_parking"](${bbox});
  relation["amenity"="parking"](${bbox});
  node["amenity"~"bench|waste_basket|fuel|charging_station|fountain|post_box|telephone|bicycle_parking|shelter|clock|cafe|restaurant|pharmacy|bakery|fast_food|bank|bar|ice_cream|clinic"](${bbox});
  node["tourism"~"artwork|information"](${bbox});
  way["tourism"="artwork"](${bbox});
  node["advertising"="billboard"](${bbox});
  way["advertising"="billboard"](${bbox});
  node["shop"](${bbox});
  way["shop"](${bbox});
  node["emergency"="fire_hydrant"](${bbox});
  node["barrier"~"bollard|toll_booth|lift_gate|swing_gate"](${bbox});
  node["railway"="level_crossing"](${bbox});
);
out geom qt;
`;

  let elements: OverpassElement[] | null = null;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 25000); // busy mirrors often need 15-20 s for dense coastal towns
      const res = await fetch(endpoint, {
        method: 'POST',
        body: `data=${encodeURIComponent(query)}`,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      const json = (await res.json()) as { elements?: OverpassElement[] };
      if (json.elements && json.elements.length > 0) {
        elements = json.elements;
        break;
      }
    } catch {
      // Try next mirror
    }
  }

  if (!elements) {
    return createDemoFallbackWorld(placeName, lat, lon);
  }

  return parseOverpassElements(placeName, lat, lon, projection, elements, sizeMeters);
}

function parseOverpassElements(
  placeName: string,
  lat: number,
  lon: number,
  projection: GeoProjection,
  elements: OverpassElement[],
  sizeMeters: number
): MapWorldData {
  const roads: RoadSegmentData[] = [];
  const buildings: BuildingData[] = [];
  const waters: PolygonFeature[] = [];
  const coastlines: Vec2[][] = [];
  const barriers: BarrierData[] = [];
  const crossings: CrossingData[] = [];
  const trafficCalming: TrafficCalmingData[] = [];
  const trafficSigns: TrafficSignData[] = [];
  const turningCircles: TurningCircleData[] = [];
  const parkingAreas: ParkingAreaData[] = [];
  const fuelStations: FuelStationData[] = [];
  const roadControls: RoadControlData[] = [];
  const busStops: BusStopData[] = [];
  const marineStructures: MarineStructureData[] = [];
  const landmarks: LandmarkStructureData[] = [];
  const powerLines: PowerLineData[] = [];
  const buildingParts: BuildingData[] = [];
  const sportsPitches: SportsPitchData[] = [];
  const swimmingPools: SwimmingPoolData[] = [];
  const playgrounds: PlaygroundData[] = [];
  const urbanMicroProps: UrbanMicroPropData[] = [];
  const shops: ShopData[] = [];
  const treeRows: TreeRowData[] = [];
  const naturalFeatures: NaturalFeatureData[] = [];
  const landAreas: PolygonFeature[] = [];
  const explicitTrees: TreePoint[] = [];
  const pois: OsmPoi[] = [];
  const halfBound = sizeMeters * 0.58;

  const projectGeom = (geom?: Array<{ lat: number; lon: number }>): Vec2[] => {
    if (!geom || geom.length < 2) return [];
    const pts: Vec2[] = [];
    for (const g of geom) {
      const p = projection.project(g.lat, g.lon);
      if (pts.length === 0 || Math.hypot(p.x - pts[pts.length - 1].x, p.z - pts[pts.length - 1].z) > 0.35) {
        pts.push(p);
      }
    }
    return pts;
  };

  const inBounds = (pts: Vec2[]) =>
    pts.some((p) => Math.abs(p.x) <= halfBound && Math.abs(p.z) <= halfBound);

  for (const el of elements) {
    const tags = el.tags || {};

    if (el.type === 'node' && el.lat !== undefined && el.lon !== undefined) {
      const p = projection.project(el.lat, el.lon);
      if (Math.abs(p.x) > halfBound || Math.abs(p.z) > halfBound) continue;

      if (tags.natural === 'tree') {
        explicitTrees.push({ x: p.x, z: p.z });
      } else if (tags.natural === 'rock' || tags.natural === 'peak') {
        naturalFeatures.push({
          id: `nnat_${el.id}`,
          kind: tags.natural === 'peak' ? 'peak' : 'rock',
          points: [{ x: p.x, z: p.z }],
        });
      }
      if (tags.leisure === 'playground') {
        playgrounds.push({ id: `npg_${el.id}`, x: p.x, z: p.z });
      } else if (tags.leisure === 'swimming_pool') {
        swimmingPools.push({ id: `npool_${el.id}`, x: p.x, z: p.z });
      }
      if (tags.highway === 'street_lamp') {
        pois.push({ x: p.x, z: p.z, kind: 'street_lamp' });
      } else if (tags.highway === 'traffic_signals') {
        pois.push({ x: p.x, z: p.z, kind: 'traffic_signals' });
      } else if (tags.highway === 'crossing') {
        const cTag = (tags.crossing || '').toLowerCase();
        const kind: CrossingData['kind'] =
          cTag === 'traffic_signals'
            ? 'traffic_signals'
            : cTag === 'zebra'
              ? 'zebra'
              : cTag === 'unmarked' || cTag === 'uncontrolled'
                ? 'uncontrolled'
                : 'marked';
        crossings.push({ x: p.x, z: p.z, kind });
      } else if (tags.highway === 'stop') {
        trafficSigns.push({ x: p.x, z: p.z, kind: 'stop' });
      } else if (tags.highway === 'give_way') {
        trafficSigns.push({ x: p.x, z: p.z, kind: 'give_way' });
      } else if (tags.highway === 'turning_circle' || tags.highway === 'mini_roundabout') {
        turningCircles.push({ x: p.x, z: p.z, isMiniRoundabout: tags.highway === 'mini_roundabout' });
      } else if (tags.highway === 'bus_stop' || tags.public_transport === 'platform') {
        if (tags.railway !== 'station' && tags.subway !== 'yes') {
          const sh = (tags.shelter || '').toLowerCase();
          const hasShelter =
            sh === 'yes' ? true : sh === 'no' ? false : tags.public_transport === 'platform' || (hashString(`bs_${el.id}`) % 100) < 65;
          busStops.push({
            id: `nbs_${el.id}`,
            x: p.x,
            z: p.z,
            hasShelter,
            hasBench: tags.bench === 'yes' || hasShelter,
            name: tags.name,
            isPlatform: tags.public_transport === 'platform',
          });
        }
      }

      if (tags.traffic_calming) {
        const tc = tags.traffic_calming.toLowerCase();
        const kind: TrafficCalmingData['kind'] =
          tc === 'table' ? 'table' : tc === 'island' ? 'island' : tc === 'hump' || tc === 'cushion' ? 'hump' : 'bump';
        trafficCalming.push({ x: p.x, z: p.z, kind });
      }

      if (tags.amenity === 'bench') {
        pois.push({ x: p.x, z: p.z, kind: 'bench' });
      } else if (tags.amenity === 'waste_basket') {
        pois.push({ x: p.x, z: p.z, kind: 'waste_basket' });
      } else if (tags.amenity === 'fuel' || tags.amenity === 'charging_station') {
        fuelStations.push({
          id: `nfuel_${el.id}`,
          x: p.x,
          z: p.z,
          brand: tags.brand || tags.name,
          kind: tags.amenity === 'charging_station' ? 'charging_station' : 'fuel',
        });
      }

      if (tags.emergency === 'fire_hydrant') {
        pois.push({ x: p.x, z: p.z, kind: 'hydrant' });
      }

      if (tags.barrier === 'bollard') {
        pois.push({ x: p.x, z: p.z, kind: 'bollard' });
      } else if (tags.barrier === 'toll_booth') {
        roadControls.push({ x: p.x, z: p.z, kind: 'toll_booth' });
      } else if (tags.barrier === 'lift_gate' || tags.barrier === 'swing_gate') {
        roadControls.push({ x: p.x, z: p.z, kind: 'lift_gate' });
      }

      if (tags.railway === 'level_crossing') {
        roadControls.push({ x: p.x, z: p.z, kind: 'level_crossing' });
      }

      const lmKind = classifyLandmarkKind(tags);
      if (lmKind) {
        landmarks.push({
          id: `nlm_${el.id}`,
          kind: lmKind,
          x: p.x,
          z: p.z,
          height: parseOptionalMeters(tags.height),
          radius: parseOptionalMeters(tags.diameter) ? parseOptionalMeters(tags.diameter)! * 0.5 : undefined,
          name: tags.name,
        });
      }

      const microKind = classifyMicroPropKind(tags);
      if (microKind) {
        urbanMicroProps.push({
          id: `nmp_${el.id}`,
          kind: microKind,
          x: p.x,
          z: p.z,
          name: tags.name,
        });
      }

      const shopCat = classifyShopCategory(tags);
      if (shopCat) {
        shops.push({
          id: `nshop_${el.id}`,
          x: p.x,
          z: p.z,
          category: shopCat,
          name: tags.name || tags.brand,
          brand: tags.brand,
          rawTag: tags.shop || tags.amenity,
        });
      }
      continue;
    }

    if (el.type === 'way') {
      const pts = projectGeom(el.geometry);
      if (pts.length < 2) continue;

      if (tags.natural === 'coastline') {
        coastlines.push(pts);
        continue;
      }

      if (!inBounds(pts)) continue;

      if (tags.natural === 'tree_row') {
        treeRows.push({ id: `trow_${el.id}`, points: pts });
        continue;
      } else if (tags.natural === 'cliff' || tags.man_made === 'embankment') {
        naturalFeatures.push({
          id: `wnat_${el.id}`,
          kind: tags.natural === 'cliff' ? 'cliff' : 'embankment',
          points: pts,
        });
        continue;
      } else if (tags.leisure === 'swimming_pool' && pts.length >= 4) {
        const ring = stripClosingPoint(pts);
        if (ring.length >= 3) {
          const c = polygonCentroid(ring);
          swimmingPools.push({ id: `wpool_${el.id}`, x: c.x, z: c.z, outer: ring });
        }
        continue;
      } else if (tags.leisure === 'pitch' && pts.length >= 4) {
        const ring = stripClosingPoint(pts);
        if (ring.length >= 3) {
          sportsPitches.push({
            id: `pitch_${el.id}`,
            outer: ring,
            sport: classifySportKind(tags.sport, `pitch_${el.id}`),
          });
        }
      } else if (tags.leisure === 'playground' && pts.length >= 4) {
        const ring = stripClosingPoint(pts);
        if (ring.length >= 3) {
          const c = polygonCentroid(ring);
          playgrounds.push({ id: `wpg_${el.id}`, x: c.x, z: c.z, outer: ring });
        }
      } else if (
        (tags.amenity === 'fountain' ||
          tags.amenity === 'shelter' ||
          tags.amenity === 'bicycle_parking' ||
          tags.tourism === 'artwork' ||
          tags.advertising === 'billboard') &&
        !tags.building
      ) {
        const mk = classifyMicroPropKind(tags);
        if (mk) {
          const ring = stripClosingPoint(pts);
          const c = polygonCentroid(ring);
          urbanMicroProps.push({
            id: `wmp_${el.id}`,
            kind: mk,
            x: c.x,
            z: c.z,
            outer: ring.length >= 3 ? ring : undefined,
            name: tags.name,
          });
          continue;
        }
      }

      if (tags.man_made === 'pier' || tags.man_made === 'breakwater' || tags.man_made === 'groyne') {
        const kind = tags.man_made as 'pier' | 'breakwater' | 'groyne';
        const closed = (tags.area === 'yes' || isClosedRing(pts)) && pts.length >= 4;
        const cleanPts = closed ? stripClosingPoint(pts) : pts;
        const parsedW = parseFloat((tags.width || '').replace(/[^\d.]/g, ''));
        const defaultW = kind === 'breakwater' ? 5.2 : kind === 'groyne' ? 2.8 : 3.6;
        const width = Number.isFinite(parsedW) && parsedW >= 1.2 && parsedW <= 30 ? parsedW : defaultW;
        marineStructures.push({
          id: `mar_${el.id}`,
          kind,
          points: cleanPts,
          isPolygon: closed && cleanPts.length >= 3,
          width,
          material: tags.material || tags.surface,
          name: tags.name,
        });
      } else if (tags.leisure === 'marina' && pts.length >= 4) {
        const ring = stripClosingPoint(pts);
        if (ring.length >= 3) {
          marineStructures.push({
            id: `marina_${el.id}`,
            kind: 'marina',
            points: ring,
            isPolygon: true,
            width: 0,
            name: tags.name,
          });
        }
      } else if (tags.waterway === 'dock' && pts.length >= 4) {
        const ring = stripClosingPoint(pts);
        if (ring.length >= 3) {
          marineStructures.push({
            id: `dock_${el.id}`,
            kind: 'dock',
            points: ring,
            isPolygon: true,
            width: 3.5,
            name: tags.name,
          });
        }
      } else if (
        (tags.public_transport === 'platform' || tags.highway === 'platform') &&
        tags.railway !== 'platform' &&
        tags.subway !== 'yes'
      ) {
        const c = polygonCentroid(pts);
        const sh = (tags.shelter || '').toLowerCase();
        const hasShelter = sh === 'no' ? false : true;
        busStops.push({
          id: `wbs_${el.id}`,
          x: c.x,
          z: c.z,
          hasShelter,
          hasBench: tags.bench !== 'no',
          name: tags.name,
          isPlatform: true,
        });
      } else if (tags.highway) {
        const road = parseRoadWay(el.id, pts, tags);
        if (road) roads.push(road);
      } else if (tags.traffic_calming) {
        const c = polygonCentroid(pts);
        const tc = tags.traffic_calming.toLowerCase();
        const kind: TrafficCalmingData['kind'] =
          tc === 'table' ? 'table' : tc === 'island' ? 'island' : tc === 'hump' ? 'hump' : 'bump';
        trafficCalming.push({ x: c.x, z: c.z, kind });
      } else if (tags.barrier) {
        const bar = parseBarrierWay(el.id, pts, tags);
        if (bar) barriers.push(bar);
      } else if ((tags.amenity === 'fuel' || tags.amenity === 'charging_station') && (!tags.building || tags.building === 'roof')) {
        const ring = stripClosingPoint(pts);
        const c = polygonCentroid(ring);
        fuelStations.push({
          id: `wfuel_${el.id}`,
          x: c.x,
          z: c.z,
          outer: ring.length >= 3 ? ring : undefined,
          brand: tags.brand || tags.name,
          kind: tags.amenity === 'charging_station' ? 'charging_station' : 'fuel',
        });
      } else if ((tags.amenity === 'parking' || tags.amenity === 'parking_space') && !tags.building && pts.length >= 4) {
        const ring = stripClosingPoint(pts);
        if (ring.length >= 3) {
          const pType = (tags.parking || '').toLowerCase();
          const isGarage = pType === 'underground' || pType === 'multi-storey' || pType === 'rooftop';
          const cap = parseInt(tags.capacity || '', 10);
          parkingAreas.push({
            id: `park_${el.id}`,
            outer: ring,
            isGarage,
            capacity: Number.isFinite(cap) && cap > 0 ? cap : undefined,
          });
        }
      } else if (tags.power === 'line' || tags.power === 'minor_line') {
        powerLines.push({
          id: `pline_${el.id}`,
          points: pts,
          isMajor: tags.power === 'line',
        });
      } else if (tags['building:part'] && tags['building:part'] !== 'no' && pts.length >= 4) {
        const ring = stripClosingPoint(pts);
        if (ring.length >= 3) {
          buildingParts.push(classifyBuilding(`wp_${el.id}`, ring, [], tags, true));
        }
      } else if (classifyLandmarkKind(tags) && !tags.building) {
        const lmKind = classifyLandmarkKind(tags)!;
        const ring = stripClosingPoint(pts);
        const c = polygonCentroid(ring);
        let maxR = 0;
        for (const pt of ring) {
          const d = Math.hypot(pt.x - c.x, pt.z - c.z);
          if (d > maxR) maxR = d;
        }
        landmarks.push({
          id: `wlm_${el.id}`,
          kind: lmKind,
          x: c.x,
          z: c.z,
          height: parseOptionalMeters(tags.height),
          radius: maxR > 0.8 ? maxR : undefined,
          outer: ring.length >= 3 ? ring : undefined,
          name: tags.name,
        });
      } else if (tags.building && pts.length >= 4) {
        const ring = stripClosingPoint(pts);
        if (ring.length >= 3) {
          buildings.push(classifyBuilding(`w_${el.id}`, ring, [], tags));
          const bShopCat = classifyShopCategory(tags);
          if (bShopCat) {
            const c = polygonCentroid(ring);
            shops.push({
              id: `bshop_${el.id}`,
              x: c.x,
              z: c.z,
              category: bShopCat,
              name: tags.name || tags.brand,
              brand: tags.brand,
              rawTag: tags.shop || tags.amenity,
            });
          }
        }
      } else if (tags.shop && !tags.building && pts.length >= 3) {
        const ring = stripClosingPoint(pts);
        const c = polygonCentroid(ring.length >= 3 ? ring : pts);
        const wShopCat = classifyShopCategory(tags) ?? 'general';
        shops.push({
          id: `wshop_${el.id}`,
          x: c.x,
          z: c.z,
          category: wShopCat,
          name: tags.name || tags.brand,
          brand: tags.brand,
          rawTag: tags.shop || tags.amenity,
        });
      } else if (
        tags.natural === 'water' ||
        tags.natural === 'bay' ||
        tags.natural === 'strait' ||
        tags.place === 'sea' ||
        tags.waterway === 'riverbank' ||
        (tags.waterway && pts.length >= 4 && isClosedRing(pts))
      ) {
        const ring = stripClosingPoint(pts);
        if (ring.length >= 3) {
          const kind =
            tags.natural === 'bay' || tags.natural === 'strait' || tags.place === 'sea'
              ? 'sea'
              : 'water';
          waters.push({ id: `water_${el.id}`, outer: ring, holes: [], kind });
        }
      } else if (tags.waterway === 'river' || tags.waterway === 'canal') {
        const riverPoly = ribbonToPolygon(pts, tags.waterway === 'river' ? 14 : 8);
        if (riverPoly.length >= 3) {
          waters.push({ id: `riv_${el.id}`, outer: riverPoly, holes: [], kind: 'water' });
        }
      } else if (pts.length >= 4) {
        const kind = classifyLandKind(tags);
        if (kind) {
          const ring = stripClosingPoint(pts);
          if (ring.length >= 3) {
            landAreas.push({ id: `land_${el.id}`, outer: ring, holes: [], kind });
          }
        }
      }
    } else if (el.type === 'relation' && el.members) {
      const outerRings: Vec2[][] = [];
      const outerParts: Vec2[][] = []; // raw member ways, for ring assembly
      const innerRings: Vec2[][] = [];
      for (const m of el.members) {
        if (!m.geometry || m.geometry.length < 3) continue;
        const pts = stripClosingPoint(projectGeom(m.geometry));
        if (pts.length < 3) continue;
        if (m.role === 'inner') innerRings.push(pts);
        else {
          outerRings.push(pts);
          outerParts.push(projectGeom(m.geometry));
        }
      }
      if (outerRings.length === 0) continue;

      if (tags['building:part'] && tags['building:part'] !== 'no') {
        for (let i = 0; i < outerRings.length; i++) {
          if (inBounds(outerRings[i])) {
            buildingParts.push(
              classifyBuilding(`rp_${el.id}_${i}`, outerRings[i], i === 0 ? innerRings : [], tags, true)
            );
          }
        }
      } else if (tags.building) {
        for (let i = 0; i < outerRings.length; i++) {
          if (inBounds(outerRings[i])) {
            buildings.push(
              classifyBuilding(`r_${el.id}_${i}`, outerRings[i], i === 0 ? innerRings : [], tags)
            );
          }
        }
      } else if (
        tags.natural === 'water' ||
        tags.natural === 'bay' ||
        tags.natural === 'strait'
      ) {
        const kind = tags.natural === 'bay' || tags.natural === 'strait' ? 'sea' : 'water';
        for (let i = 0; i < outerRings.length; i++) {
          if (inBounds(outerRings[i])) {
            waters.push({
              id: `rw_${el.id}_${i}`,
              outer: outerRings[i],
              holes: i === 0 ? innerRings : [],
              kind,
            });
          }
        }
      } else if (classifyLandKind(tags) === 'sand') {
        // Beaches are usually long multipolygons whose outer ring is split over several ways
        for (const [i, ring] of assembleRings(outerParts).entries()) {
          if (ring.length >= 3 && inBounds(ring)) {
            landAreas.push({ id: `rland_${el.id}_${i}`, outer: ring, holes: [], kind: 'sand' });
          }
        }
      } else if (tags.leisure === 'marina') {
        for (let i = 0; i < outerRings.length; i++) {
          if (inBounds(outerRings[i])) {
            marineStructures.push({
              id: `rmarina_${el.id}_${i}`,
              kind: 'marina',
              points: outerRings[i],
              isPolygon: true,
              width: 0,
              name: tags.name,
            });
          }
        }
      } else if (tags.amenity === 'parking' && !tags.building) {
        const pType = (tags.parking || '').toLowerCase();
        const isGarage = pType === 'underground' || pType === 'multi-storey' || pType === 'rooftop';
        for (let i = 0; i < outerRings.length; i++) {
          if (inBounds(outerRings[i])) {
            parkingAreas.push({
              id: `rpark_${el.id}_${i}`,
              outer: outerRings[i],
              isGarage,
            });
          }
        }
      } else if (tags.natural === 'wood' || tags.landuse === 'forest') {
        for (let i = 0; i < outerRings.length; i++) {
          if (inBounds(outerRings[i])) {
            landAreas.push({
              id: `rl_${el.id}_${i}`,
              outer: outerRings[i],
              holes: i === 0 ? innerRings : [],
              kind: 'forest',
            });
          }
        }
      }
    }
  }

  // OSM Simple 3D Buildings (S3DB): when a parent building has 2+ building:part sub-volumes
  // covering at least 45% of its footprint, replace the redundant parent box with the detailed parts.
  const finalBuildings: BuildingData[] = [];
  if (buildingParts.length > 0) {
    const partMeta = buildingParts.map((bp) => ({
      c: polygonCentroid(bp.outer),
      area: Math.abs(polygonAreaSigned(bp.outer)),
    }));
    for (const b of buildings) {
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const p of b.outer) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }
      let partCount = 0;
      let coveredArea = 0;
      for (const pm of partMeta) {
        if (pm.c.x < minX || pm.c.x > maxX || pm.c.z < minZ || pm.c.z > maxZ) continue;
        if (pointInPolygon(pm.c.x, pm.c.z, b.outer)) {
          partCount++;
          coveredArea += pm.area;
        }
      }
      const bArea = Math.abs(polygonAreaSigned(b.outer)) || 1;
      if (partCount >= 2 && coveredArea >= bArea * 0.45) {
        continue; // Covered by detailed 3D building:part volumes!
      }
      finalBuildings.push(b);
    }
    finalBuildings.push(...buildingParts);
  } else {
    finalBuildings.push(...buildings);
  }

  return {
    placeName,
    centerLat: lat,
    centerLon: lon,
    isDemoFallback: false,
    roads,
    buildings: finalBuildings,
    waters,
    coastlines,
    barriers,
    crossings,
    trafficCalming,
    trafficSigns,
    turningCircles,
    parkingAreas,
    fuelStations,
    roadControls,
    busStops,
    marineStructures,
    landmarks,
    powerLines,
    sportsPitches,
    swimmingPools,
    playgrounds,
    urbanMicroProps,
    shops,
    treeRows,
    naturalFeatures,
    landAreas,
    explicitTrees,
    pois,
  };
}

function classifyShopCategory(tags: Record<string, string>): ShopCategory | null {
  const s = (tags.shop || '').toLowerCase();
  const a = (tags.amenity || '').toLowerCase();
  if (s === 'supermarket' || s === 'convenience' || s === 'department_store' || s === 'mini_market') {
    return 'supermarket';
  }
  if (s === 'bakery' || s === 'pastry' || s === 'confectionery' || a === 'bakery') {
    return 'bakery';
  }
  if (s === 'greengrocer' || s === 'farm' || s === 'butcher' || s === 'seafood' || s === 'deli') {
    return 'greengrocer';
  }
  if (s === 'clothes' || s === 'shoes' || s === 'fashion' || s === 'boutique' || s === 'jewelry' || s === 'bag') {
    return 'clothing';
  }
  if (s === 'hardware' || s === 'doityourself' || s === 'paint' || s === 'furniture' || s === 'houseware') {
    return 'hardware';
  }
  if (s === 'electronics' || s === 'mobile_phone' || s === 'computer' || s === 'appliance') {
    return 'electronics';
  }
  if (s === 'hairdresser' || s === 'beauty' || s === 'barber' || s === 'optician') {
    return 'barber';
  }
  if (a === 'pharmacy' || a === 'clinic' || s === 'chemist') {
    return 'pharmacy';
  }
  if (a === 'cafe' || a === 'restaurant' || a === 'fast_food' || a === 'bar' || a === 'ice_cream') {
    return 'cafe';
  }
  if (s && s !== 'no' && s !== 'vacant') {
    return 'general';
  }
  return null;
}

function parseBarrierWay(
  id: number,
  pts: Vec2[],
  tags: Record<string, string>
): BarrierData | null {
  const b = (tags.barrier || '').toLowerCase();
  let kind: BarrierKind | null = null;
  let defaultH = 1.4;

  switch (b) {
    case 'guard_rail':
    case 'cable_barrier':
      kind = 'guard_rail';
      defaultH = 0.78;
      break;
    case 'jersey_barrier':
      kind = 'jersey_barrier';
      defaultH = 0.92;
      break;
    case 'fence':
      kind = 'fence';
      defaultH = 1.5;
      break;
    case 'wall':
    case 'city_wall':
      kind = 'wall';
      defaultH = b === 'city_wall' ? 3.2 : 1.75;
      break;
    case 'retaining_wall':
      kind = 'retaining_wall';
      defaultH = 2.1;
      break;
    case 'hedge':
      kind = 'hedge';
      defaultH = 1.25;
      break;
    case 'handrail':
      kind = 'handrail';
      defaultH = 1.0;
      break;
    default:
      return null;
  }

  const parsedH = parseFloat((tags.height || '').replace(/[^\d.]/g, ''));
  const height = Number.isFinite(parsedH) && parsedH >= 0.4 && parsedH <= 6 ? parsedH : defaultH;

  return {
    id: `bar_${id}`,
    points: pts,
    kind,
    height,
    material: tags.material || tags.fence_type,
  };
}

function parseRoadWay(
  id: number,
  pts: Vec2[],
  tags: Record<string, string>
): RoadSegmentData | null {
  const hw = tags.highway;
  if (hw === 'steps' || hw === 'proposed' || hw === 'construction') return null;

  let type: RoadSegmentData['type'] = 'residential';
  let defaultWidth = 6.8;
  let defaultLanes = 2;
  let defaultSidewalk = true;

  switch (hw) {
    case 'motorway':
    case 'motorway_link':
      type = 'motorway';
      defaultWidth = 13.0;
      defaultLanes = 3;
      defaultSidewalk = false;
      break;
    case 'trunk':
    case 'trunk_link':
      type = 'trunk';
      defaultWidth = 11.2;
      defaultLanes = 2;
      defaultSidewalk = false;
      break;
    case 'primary':
    case 'primary_link':
      type = 'primary';
      defaultWidth = 10.2;
      defaultLanes = 2;
      break;
    case 'secondary':
    case 'secondary_link':
      type = 'secondary';
      defaultWidth = 8.8;
      defaultLanes = 2;
      break;
    case 'tertiary':
    case 'tertiary_link':
      type = 'tertiary';
      defaultWidth = 7.6;
      defaultLanes = 2;
      break;
    case 'residential':
    case 'living_street':
    case 'unclassified':
      type = 'residential';
      defaultWidth = 6.4;
      defaultLanes = 2;
      break;
    case 'service':
      type = 'service';
      defaultWidth = 4.4;
      defaultLanes = 1;
      defaultSidewalk = false;
      break;
    case 'pedestrian':
    case 'footway':
    case 'path':
    case 'cycleway':
      type = 'footway';
      defaultWidth = tags.footway === 'sidewalk' ? 2.2 : 3.0;
      defaultLanes = 1;
      defaultSidewalk = false;
      break;
    case 'track':
      type = 'track';
      defaultWidth = 3.6;
      defaultLanes = 1;
      defaultSidewalk = false;
      break;
    default:
      type = 'residential';
  }

  const parsedLanes = parseInt(tags.lanes || '', 10);
  const lanes =
    Number.isFinite(parsedLanes) && parsedLanes > 0
      ? Math.min(parsedLanes, 6)
      : tags.oneway === 'yes' && defaultLanes > 1
        ? 1
        : defaultLanes;

  const rawWidth = parseFloat((tags['width:carriageway'] || tags.width || '').replace(/[^\d.]/g, ''));
  const hasExplicitWidth = Number.isFinite(rawWidth) && rawWidth >= 2 && rawWidth <= 32;
  const width = hasExplicitWidth
    ? rawWidth
    : Math.max(defaultWidth, lanes * 3.35 + (tags.cycleway ? 1.5 : 0));

  // Parse explicit OSM sidewalk tags
  const swTag = (tags.sidewalk || '').toLowerCase();
  let sidewalkLeft = defaultSidewalk;
  let sidewalkRight = defaultSidewalk;

  if (swTag === 'no' || swTag === 'none' || swTag === 'separate') {
    sidewalkLeft = false;
    sidewalkRight = false;
  } else if (swTag === 'both' || swTag === 'yes') {
    sidewalkLeft = true;
    sidewalkRight = true;
  } else if (swTag === 'left') {
    sidewalkLeft = true;
    sidewalkRight = false;
  } else if (swTag === 'right') {
    sidewalkLeft = false;
    sidewalkRight = true;
  }

  if (tags['sidewalk:left'] === 'yes') sidewalkLeft = true;
  if (tags['sidewalk:left'] === 'no') sidewalkLeft = false;
  if (tags['sidewalk:right'] === 'yes') sidewalkRight = true;
  if (tags['sidewalk:right'] === 'no') sidewalkRight = false;

  const swWidthRaw = parseFloat((tags['sidewalk:width'] || '').replace(/[^\d.]/g, ''));
  const sidewalkWidth =
    Number.isFinite(swWidthRaw) && swWidthRaw >= 0.8 && swWidthRaw <= 5
      ? swWidthRaw
      : type === 'primary' || type === 'secondary'
        ? 2.4
        : 1.9;

  const maxSpeed = parseMaxSpeedKmh(tags.maxspeed);
  const isRoundabout = tags.junction === 'roundabout' || tags.junction === 'circular';

  return {
    id: `road_${id}`,
    points: pts,
    type,
    width,
    hasExplicitWidth,
    lanes,
    oneway: tags.oneway === 'yes' || isRoundabout,
    isBridge: tags.bridge === 'yes',
    hasSidewalk: sidewalkLeft || sidewalkRight,
    sidewalkLeft,
    sidewalkRight,
    sidewalkWidth,
    maxSpeed,
    isRoundabout,
    name: tags.name,
  };
}

function parseMaxSpeedKmh(raw?: string): number | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (s.includes('urban') || s === 'city') return 50;
  if (s.includes('rural')) return 80;
  if (s.includes('motorway')) return 120;
  const m = s.match(/(\d+(?:\.\d+)?)/);
  if (!m) return undefined;
  let val = parseFloat(m[1]);
  if (!Number.isFinite(val) || val < 5 || val > 200) return undefined;
  if (s.includes('mph')) val = Math.round((val * 1.60934) / 5) * 5;
  else val = Math.round(val / 5) * 5;
  return Math.max(10, Math.min(130, val));
}

function classifyBuilding(
  id: string,
  outer: Vec2[],
  holes: Vec2[][],
  tags: Record<string, string>,
  isPart = false
): BuildingData {
  const rng = createRng(hashString(id));
  const area = Math.abs(polygonAreaSigned(outer));
  const bTag = (tags.building || tags['building:part'] || 'yes').toLowerCase();
  const matTag = (tags['building:material'] || tags.material || '').toLowerCase();

  let levels = parseFloat(tags['building:levels'] || '');
  let height = parseFloat((tags.height || '').replace(/[^\d.]/g, ''));

  const minLevel = parseFloat(tags['building:min_level'] || '');
  let minHeight = parseFloat((tags.min_height || '').replace(/[^\d.]/g, ''));
  if (!Number.isFinite(minHeight) || minHeight < 0) {
    minHeight = Number.isFinite(minLevel) && minLevel > 0 ? minLevel * 3.4 : 0;
  }

  if (!Number.isFinite(levels) || levels <= 0) {
    if (Number.isFinite(height) && height > 2) {
      levels = Math.max(1, Math.round(height / 3.3));
    } else if (bTag === 'house' || bTag === 'detached' || bTag === 'bungalow' || bTag === 'villa') {
      levels = 1 + Math.floor(rng() * 2);
    } else if (bTag === 'apartments' || bTag === 'residential') {
      levels = area > 450 ? 4 + Math.floor(rng() * 5) : 2 + Math.floor(rng() * 3);
    } else if (bTag === 'commercial' || bTag === 'retail' || tags.shop) {
      levels = 2 + Math.floor(rng() * 4);
    } else if (bTag === 'office' || bTag === 'hotel') {
      levels = 5 + Math.floor(rng() * 9);
    } else if (bTag === 'industrial' || bTag === 'warehouse') {
      levels = 1 + Math.floor(rng() * 2);
    } else if (area < 160) {
      levels = 1 + Math.floor(rng() * 2);
    } else if (area > 900) {
      levels = 4 + Math.floor(rng() * 7);
    } else {
      levels = 2 + Math.floor(rng() * 4);
    }
  }

  if (!Number.isFinite(height) || height <= 2) {
    height = levels * (bTag === 'industrial' || bTag === 'warehouse' ? 4.8 : 3.4) + rng() * 0.8;
  }
  height = Math.min(Math.max(height, minHeight + 2.4, 3.6), 220);

  let style: BuildingStyle = 'contemporary_balcony';
  const rStyle = rng();
  if (matTag === 'glass' || matTag === 'mirror_glass') {
    style = 'skyscraper_glass';
  } else if (matTag === 'brick') {
    style = 'brick_loft';
  } else if (matTag === 'wood' || matTag === 'timber') {
    style = levels <= 2 ? 'wood_chalet' : 'modern_timber';
  } else if (matTag === 'metal' || matTag === 'steel' || matTag === 'aluminium') {
    style = height >= 26 ? 'skyscraper_brutalist' : 'industrial_metal';
  } else if (matTag === 'concrete') {
    style = height >= 32 ? 'skyscraper_brutalist' : 'brutalist_concrete';
  } else if (matTag === 'stone' || matTag === 'limestone' || matTag === 'sandstone' || matTag === 'marble') {
    style = bTag === 'mosque' || bTag === 'church' || bTag === 'cathedral' ? 'civic_classical' : 'historic_haussmann';
  } else if (matTag === 'plaster' || matTag === 'stucco') {
    style = 'mediterranean_stucco';
  } else if (height >= 34 || bTag === 'skyscraper' || (bTag === 'office' && levels >= 8)) {
    style = rStyle < 0.62 ? 'skyscraper_glass' : 'skyscraper_brutalist';
  } else if (bTag === 'industrial' || bTag === 'warehouse' || bTag === 'garage') {
    style = rStyle < 0.68 ? 'industrial_metal' : 'brick_loft';
  } else if (
    bTag === 'church' ||
    bTag === 'cathedral' ||
    bTag === 'mosque' ||
    bTag === 'civic' ||
    bTag === 'public' ||
    bTag === 'university' ||
    bTag === 'school' ||
    tags.amenity === 'townhall' ||
    tags.amenity === 'museum'
  ) {
    style = 'civic_classical';
  } else if (bTag === 'house' || bTag === 'detached' || bTag === 'villa' || (levels <= 2 && area < 210)) {
    if (rStyle < 0.4) style = 'suburban_villa';
    else if (rStyle < 0.72) style = 'mediterranean_stucco';
    else style = 'wood_chalet';
  } else if (
    tags.shop ||
    bTag === 'retail' ||
    bTag === 'commercial' ||
    tags.amenity === 'cafe' ||
    tags.amenity === 'restaurant'
  ) {
    style = rStyle < 0.58 ? 'commercial_retail' : rStyle < 0.82 ? 'art_deco' : 'brick_loft';
  } else if (tags['roof:shape'] === 'mansard') {
    style = 'historic_haussmann';
  } else {
    // Richly diversify generic OSM building=yes across 9 distinct urban architectural designs
    const urbanPool: BuildingStyle[] = [
      'contemporary_balcony',
      'modern_timber',
      'brick_loft',
      'historic_haussmann',
      'mediterranean_stucco',
      'art_deco',
      'commercial_retail',
      'brutalist_concrete',
      'suburban_villa',
    ];
    style = urbanPool[Math.floor(rStyle * urbanPool.length)];
  }

  let roofShape: BuildingData['roofShape'] = 'flat';
  const rawRoof = (tags['roof:shape'] || '').toLowerCase();
  if (
    rawRoof === 'gabled' ||
    rawRoof === 'hipped' ||
    rawRoof === 'mansard' ||
    rawRoof === 'shed' ||
    rawRoof === 'dome' ||
    rawRoof === 'onion' ||
    rawRoof === 'pyramidal' ||
    rawRoof === 'conical' ||
    rawRoof === 'skillion' ||
    rawRoof === 'round'
  ) {
    roofShape = rawRoof;
  } else if (rawRoof === 'half-hipped' || rawRoof === 'gambrel') {
    roofShape = 'hipped';
  } else if (rawRoof === 'flat') {
    roofShape = 'flat';
  } else if (bTag === 'mosque' && area > 90) {
    roofShape = 'dome';
  } else if (style === 'suburban_villa' || style === 'wood_chalet') {
    roofShape = rng() < 0.55 ? 'hipped' : 'gabled';
  } else if ((style === 'historic_haussmann' || style === 'mediterranean_stucco') && height < 28) {
    roofShape = rng() < 0.55 ? 'mansard' : 'hipped';
  } else if (style === 'industrial_metal') {
    roofShape = rng() < 0.5 ? 'gabled' : 'flat';
  }

  const parsedRoofH = parseFloat((tags['roof:height'] || '').replace(/[^\d.]/g, ''));
  const parsedRoofLevels = parseFloat(tags['roof:levels'] || '');
  let roofHeight = 0;
  if (roofShape !== 'flat') {
    if (Number.isFinite(parsedRoofH) && parsedRoofH > 0.3 && parsedRoofH <= 40) {
      roofHeight = parsedRoofH;
    } else if (Number.isFinite(parsedRoofLevels) && parsedRoofLevels > 0) {
      roofHeight = Math.min(18, parsedRoofLevels * 3.0);
    } else if (roofShape === 'dome' || roofShape === 'onion') {
      roofHeight = Math.min(14, Math.max(2.4, Math.sqrt(area) * 0.34));
    } else if (roofShape === 'pyramidal' || roofShape === 'conical') {
      roofHeight = Math.min(16, Math.max(2.6, Math.sqrt(area) * 0.42));
    } else {
      roofHeight = Math.min(4.2, Math.max(1.4, Math.sqrt(area) * 0.14));
    }
  }

  // If explicit height includes roof on dome/conical/pyramidal parts, split wall top + roof cleanly
  const wallTopHeight =
    roofHeight > 0 && height > minHeight + roofHeight + 2.2 && (roofShape === 'dome' || roofShape === 'conical' || roofShape === 'pyramidal' || roofShape === 'onion')
      ? height - roofHeight
      : height;

  return {
    id,
    outer,
    holes,
    height: wallTopHeight,
    minHeight,
    levels,
    style,
    roofShape,
    roofHeight,
    colorHint: parseOsmColor(tags['building:colour'] || tags.colour),
    roofColorHint: parseOsmColor(tags['roof:colour']),
    materialHint: matTag || undefined,
    isPart,
    amenity: tags.amenity,
    shop: tags.shop,
  };
}

function parseOptionalMeters(raw?: string): number | undefined {
  if (!raw) return undefined;
  const v = parseFloat(raw.replace(/[^\d.]/g, ''));
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

function classifyLandmarkKind(tags: Record<string, string>): LandmarkKind | null {
  const mm = (tags.man_made || '').toLowerCase();
  if (mm === 'lighthouse') return 'lighthouse';
  if (mm === 'water_tower') return 'water_tower';
  if (mm === 'chimney') return 'chimney';
  if (mm === 'crane') return 'crane';
  if (mm === 'mast') return 'mast';
  if (mm === 'communications_tower') return 'communications_tower';
  if (mm === 'tower') {
    const tt = (tags['tower:type'] || '').toLowerCase();
    return tt === 'communication' || tt === 'telecommunication' || tt === 'radio' ? 'communications_tower' : 'tower';
  }
  if (mm === 'storage_tank') return 'storage_tank';
  if (mm === 'silo') return 'silo';

  const hist = (tags.historic || '').toLowerCase();
  if (hist === 'monument' || hist === 'memorial') return 'monument';

  const pw = (tags.power || '').toLowerCase();
  if (pw === 'tower') return 'power_tower';
  if (pw === 'pole') return 'power_pole';
  if (pw === 'generator') {
    const src = (tags['generator:source'] || '').toLowerCase();
    if (src === 'wind') return 'wind_turbine';
    if (src === 'solar') return 'solar_array';
  }
  return null;
}

const NAMED_OSM_COLORS: Record<string, string> = {
  white: '#f4f5f7',
  ivory: '#f5f1e6',
  cream: '#efe6d5',
  beige: '#dfd3be',
  sand: '#d9c8aa',
  tan: '#cfb997',
  yellow: '#e7cf85',
  ochre: '#d4a359',
  orange: '#d9864c',
  terracotta: '#b85c42',
  red: '#b4483e',
  maroon: '#7c2d2d',
  brown: '#8a624a',
  grey: '#a3aab3',
  gray: '#a3aab3',
  lightgrey: '#cfd4da',
  lightgray: '#cfd4da',
  darkgrey: '#5e6670',
  darkgray: '#5e6670',
  silver: '#bfc7d1',
  black: '#2c333d',
  blue: '#5a82ad',
  lightblue: '#8fb4d6',
  darkblue: '#324c6b',
  green: '#5a8768',
  copper: '#4e8a74',
  pink: '#dfb6b4',
  salmon: '#dc9c88',
};

function parseOsmColor(raw?: string): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s;
  if (/^#[0-9a-f]{3}$/i.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  return NAMED_OSM_COLORS[s.replace(/[\s_-]/g, '')];
}

function classifySportKind(raw: string | undefined, seedId: string): SportKind {
  const s = (raw || '').toLowerCase();
  if (s.includes('soccer') || s.includes('football') || s.includes('futsal') || s.includes('rugby')) return 'soccer';
  if (s.includes('basket')) return 'basketball';
  if (s.includes('tennis') || s.includes('padel') || s.includes('badminton')) return 'tennis';
  if (s.includes('volley') || s.includes('handball')) return 'volleyball';
  if (s.includes('athlet') || s.includes('running') || s.includes('track')) return 'athletics';
  const pool: SportKind[] = ['soccer', 'basketball', 'tennis', 'volleyball', 'athletics'];
  return pool[hashString(seedId) % pool.length];
}

function classifyMicroPropKind(tags: Record<string, string>): UrbanMicroPropKind | null {
  const am = (tags.amenity || '').toLowerCase();
  if (am === 'fountain') return 'fountain';
  if (am === 'post_box') return 'post_box';
  if (am === 'telephone') return 'telephone';
  if (am === 'bicycle_parking') return 'bicycle_parking';
  if (am === 'shelter') return 'shelter';
  if (am === 'clock') return 'clock';
  if (am === 'cafe' || am === 'restaurant') return 'shop_cafe';

  const tr = (tags.tourism || '').toLowerCase();
  if (tr === 'artwork') return 'artwork';
  if (tr === 'information') return 'information';

  if ((tags.advertising || '').toLowerCase() === 'billboard') return 'billboard';
  if (tags.shop && tags.shop !== 'no') return 'shop_cafe';
  return null;
}

/** Joins open member ways of a multipolygon into closed rings (matching endpoints, either direction). */
function assembleRings(parts: Vec2[][]): Vec2[][] {
  const near = (a: Vec2, b: Vec2) => Math.hypot(a.x - b.x, a.z - b.z) < 1.0;
  const pool = parts.filter((p) => p.length >= 2).map((p) => p.slice());
  const rings: Vec2[][] = [];
  while (pool.length > 0) {
    let ring = pool.shift()!;
    let grew = true;
    while (!near(ring[0], ring[ring.length - 1]) && grew) {
      grew = false;
      const tail = ring[ring.length - 1];
      for (let i = 0; i < pool.length; i++) {
        const p = pool[i];
        if (near(p[0], tail)) ring = ring.concat(p.slice(1));
        else if (near(p[p.length - 1], tail)) ring = ring.concat(p.slice(0, -1).reverse());
        else continue;
        pool.splice(i, 1);
        grew = true;
        break;
      }
    }
    if (ring.length > 3 && near(ring[0], ring[ring.length - 1])) ring = ring.slice(0, -1);
    if (ring.length >= 3) rings.push(ring);
  }
  return rings;
}

function classifyLandKind(tags: Record<string, string>): PolygonFeature['kind'] | null {
  if (tags.natural === 'wood' || tags.landuse === 'forest') return 'forest';
  if (tags.leisure === 'park' || tags.leisure === 'garden' || tags.landuse === 'park') return 'park';
  if (tags.leisure === 'pitch' || tags.leisure === 'playground') return 'pitch';
  if (tags.natural === 'sand' || tags.natural === 'beach' || tags.leisure === 'beach_resort') return 'sand';
  if (
    tags.landuse === 'grass' ||
    tags.landuse === 'meadow' ||
    tags.landuse === 'recreation_ground' ||
    tags.landuse === 'village_green' ||
    tags.natural === 'grassland' ||
    tags.natural === 'scrub'
  ) {
    return 'grass';
  }
  return null;
}

function isClosedRing(pts: Vec2[]): boolean {
  const first = pts[0];
  const last = pts[pts.length - 1];
  return Math.hypot(first.x - last.x, first.z - last.z) < 1.5;
}

function stripClosingPoint(pts: Vec2[]): Vec2[] {
  if (pts.length > 3 && isClosedRing(pts)) {
    return pts.slice(0, -1);
  }
  return pts;
}

function ribbonToPolygon(pts: Vec2[], width: number): Vec2[] {
  const half = width * 0.5;
  const left: Vec2[] = [];
  const right: Vec2[] = [];
  for (let i = 0; i < pts.length; i++) {
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(pts.length - 1, i + 1)];
    const dx = next.x - prev.x;
    const dz = next.z - prev.z;
    const len = Math.hypot(dx, dz) || 1;
    const nx = -dz / len;
    const nz = dx / len;
    left.push({ x: pts[i].x + nx * half, z: pts[i].z + nz * half });
    right.push({ x: pts[i].x - nx * half, z: pts[i].z - nz * half });
  }
  return [...left, ...right.reverse()];
}
