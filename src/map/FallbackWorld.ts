import { BuildingData, BuildingStyle, MapWorldData, PolygonFeature, RoadSegmentData, Vec2 } from '../core/types';
import { createRng } from '../utils/math';

/** Generates a rich coastal hillside city fallback when Overpass is unreachable or Demo World is selected. */
export function createDemoFallbackWorld(
  placeName: string,
  lat: number,
  lon: number
): MapWorldData {
  const rng = createRng(42026);
  const roads: RoadSegmentData[] = [];
  const buildings: BuildingData[] = [];
  const waters: PolygonFeature[] = [];
  const landAreas: PolygonFeature[] = [];

  roads.push({
    id: 'demo_main_ew',
    type: 'primary',
    width: 11,
    hasExplicitWidth: true,
    lanes: 2,
    oneway: false,
    isBridge: false,
    hasSidewalk: true,
    sidewalkLeft: true,
    sidewalkRight: true,
    sidewalkWidth: 2.3,
    points: makeCurve(-460, -40, 460, -20, 18, 22),
  });
  roads.push({
    id: 'demo_main_ns',
    type: 'primary',
    width: 10.5,
    hasExplicitWidth: true,
    lanes: 2,
    oneway: false,
    isBridge: false,
    hasSidewalk: true,
    sidewalkLeft: true,
    sidewalkRight: true,
    sidewalkWidth: 2.2,
    points: makeCurve(-30, -460, 20, 460, 18, -18),
  });
  roads.push({
    id: 'demo_hill_loop',
    type: 'secondary',
    width: 8.5,
    hasExplicitWidth: true,
    lanes: 2,
    oneway: false,
    isBridge: false,
    hasSidewalk: true,
    sidewalkLeft: true,
    sidewalkRight: true,
    sidewalkWidth: 2.0,
    points: makeCircleLoop(-140, -140, 190, 28),
  });
  roads.push({
    id: 'demo_east_ave',
    type: 'residential',
    width: 7.0,
    hasExplicitWidth: true,
    lanes: 2,
    oneway: false,
    isBridge: false,
    hasSidewalk: true,
    sidewalkLeft: true,
    sidewalkRight: true,
    sidewalkWidth: 1.8,
    points: makeCurve(140, -340, 175, 220, 12, 10),
  });
  roads.push({
    id: 'demo_north_st',
    type: 'residential',
    width: 7.0,
    hasExplicitWidth: true,
    lanes: 2,
    oneway: false,
    isBridge: false,
    hasSidewalk: true,
    sidewalkLeft: true,
    sidewalkRight: true,
    sidewalkWidth: 1.8,
    points: makeCurve(-340, -210, 320, -190, 12, -12),
  });

  // Sea bay in SE corner
  waters.push({
    id: 'demo_bay',
    kind: 'sea',
    holes: [],
    outer: makeCircleLoop(240, 240, 185, 24),
  });

  landAreas.push({
    id: 'demo_park',
    kind: 'park',
    holes: [],
    outer: [
      { x: -120, z: 30 },
      { x: -20, z: 30 },
      { x: -20, z: 160 },
      { x: -120, z: 160 },
    ],
  });
  landAreas.push({
    id: 'demo_forest',
    kind: 'forest',
    holes: [],
    outer: [
      { x: -450, z: -450 },
      { x: -230, z: -450 },
      { x: -230, z: -260 },
      { x: -450, z: -260 },
    ],
  });

  const styles: BuildingStyle[] = [
    'skyscraper_glass',
    'skyscraper_brutalist',
    'contemporary_balcony',
    'modern_timber',
    'brick_loft',
    'historic_haussmann',
    'mediterranean_stucco',
    'art_deco',
    'commercial_retail',
    'suburban_villa',
    'wood_chalet',
    'industrial_metal',
    'civic_classical',
    'brutalist_concrete',
  ];

  const blocks = [
    { cx: -130, cz: -105, w: 28, d: 22 },
    { cx: -85, cz: -105, w: 22, d: 26 },
    { cx: 55, cz: -115, w: 30, d: 24 },
    { cx: 105, cz: -110, w: 24, d: 30 },
    { cx: 55, cz: -65, w: 26, d: 22 },
    { cx: 100, cz: -65, w: 22, d: 24 },
    { cx: 60, cz: 45, w: 28, d: 26 },
    { cx: 110, cz: 50, w: 24, d: 22 },
    { cx: 65, cz: 105, w: 32, d: 24 },
    { cx: -185, cz: 45, w: 24, d: 22 },
    { cx: -185, cz: 95, w: 22, d: 20 },
    { cx: -245, cz: 55, w: 26, d: 24 },
    { cx: -85, cz: -275, w: 22, d: 18 },
    { cx: -35, cz: -275, w: 26, d: 20 },
    { cx: 65, cz: -275, w: 24, d: 22 },
    { cx: 230, cz: -120, w: 34, d: 28 },
    { cx: 235, cz: -65, w: 28, d: 26 },
    { cx: 240, cz: -270, w: 36, d: 28 },
  ];

  blocks.forEach((b, idx) => {
    const style = styles[idx % styles.length];
    const hw = b.w * 0.5;
    const hd = b.d * 0.5;
    const angle = (rng() - 0.5) * 0.16;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);

    const rawPts: Vec2[] =
      idx % 3 === 0
        ? [
            { x: -hw, z: -hd },
            { x: hw, z: -hd },
            { x: hw, z: 0 },
            { x: hw * 0.25, z: 0 },
            { x: hw * 0.25, z: hd },
            { x: -hw, z: hd },
          ]
        : [
            { x: -hw, z: -hd },
            { x: hw, z: -hd },
            { x: hw, z: hd },
            { x: -hw, z: hd },
          ];

    const outer = rawPts.map((p) => ({
      x: b.cx + p.x * cos - p.z * sin,
      z: b.cz + p.x * sin + p.z * cos,
    }));

    const isTower = style === 'skyscraper_glass' || style === 'skyscraper_brutalist';
    const isHouse = style === 'suburban_villa' || style === 'wood_chalet';
    const levels = isTower
      ? 10 + Math.floor(rng() * 8)
      : isHouse
        ? 2
        : 3 + Math.floor(rng() * 4);
    const height = levels * 3.5;

    buildings.push({
      id: `demo_b_${idx}`,
      outer,
      holes: [],
      height,
      minHeight: 0,
      levels,
      style,
      roofShape: isHouse
        ? 'hipped'
        : style === 'historic_haussmann' || style === 'mediterranean_stucco'
          ? 'mansard'
          : style === 'industrial_metal'
            ? 'gabled'
            : 'flat',
      roofHeight: isTower || style === 'contemporary_balcony' || style === 'brutalist_concrete' ? 0 : 2.6,
    });
  });

  return {
    placeName: `${placeName} (Demo City)`,
    centerLat: lat,
    centerLon: lon,
    isDemoFallback: true,
    roads,
    buildings,
    waters,
    coastlines: [],
    landAreas,
    explicitTrees: [],
    pois: [],
  };
}

function makeCurve(x0: number, z0: number, x1: number, z1: number, steps: number, bow: number): Vec2[] {
  const pts: Vec2[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = x0 + (x1 - x0) * t + Math.sin(t * Math.PI * 2) * bow;
    const z = z0 + (z1 - z0) * t + Math.cos(t * Math.PI) * bow * 0.4;
    pts.push({ x, z });
  }
  return pts;
}

function makeCircleLoop(cx: number, cz: number, r: number, steps: number): Vec2[] {
  const pts: Vec2[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    const wobble = 1 + 0.08 * Math.sin(a * 3);
    pts.push({ x: cx + Math.cos(a) * r * wobble, z: cz + Math.sin(a) * r * wobble });
  }
  return pts;
}
