import * as THREE from 'three';
import earcut from 'earcut';
import { BuildingData, RoadSegmentData, ShopData, Vec2 } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { ProceduralTextures } from './ProceduralTextures';
import { WorldSurfaceMap } from './RoadMask';
import { patchMaterialWithWorldSatellite, SatelliteProjectionUniforms } from './SatelliteProjection';
import { buildSmallBuildingDetails, createDarkShopInteriorTextures, SmallBuildingDetailSpec } from './SmallBuildingDetails';
import { createRng, distToSegmentSq, ensureCCW, hashString, pointInPolygon, polygonAreaSigned, polygonCentroid } from '../utils/math';

/** Inset each building wall inward by 1.0 m so footprints are 2.0 m narrower horizontally,
 *  preserving side gaps, gardens, and clean alignment under top-down satellite roof projection. */
const BUILDING_SIDE_INSET_METERS = 1.0;

function segmentsIntersect2D(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const cross = (p: Vec2, q: Vec2, r: Vec2) => (q.x - p.x) * (r.z - p.z) - (q.z - p.z) * (r.x - p.x);
  const d1 = cross(a, b, c);
  const d2 = cross(a, b, d);
  const d3 = cross(c, d, a);
  const d4 = cross(c, d, b);

  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return true;
  }
  const onSeg = (p: Vec2, q: Vec2, r: Vec2) =>
    Math.min(p.x, q.x) - 1e-6 <= r.x &&
    r.x <= Math.max(p.x, q.x) + 1e-6 &&
    Math.min(p.z, q.z) - 1e-6 <= r.z &&
    r.z <= Math.max(p.z, q.z) + 1e-6;
  if (Math.abs(d1) < 1e-6 && onSeg(a, b, c)) return true;
  if (Math.abs(d2) < 1e-6 && onSeg(a, b, d)) return true;
  if (Math.abs(d3) < 1e-6 && onSeg(c, d, a)) return true;
  if (Math.abs(d4) < 1e-6 && onSeg(c, d, b)) return true;
  return false;
}

function polygonHasSelfIntersection(pts: Vec2[]): boolean {
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsIntersect2D(a, b, pts[j], pts[(j + 1) % n])) return true;
    }
  }
  return false;
}

/** Shrinks a CCW (positive polygonAreaSigned) building footprint inward by `insetMeters` per edge.
 *  Automatically steps down the inset on very narrow buildings/wings so edges never invert or cross. */
function insetBuildingPolygon(outer: Vec2[], holes: Vec2[][], insetMeters: number): Vec2[] {
  if (insetMeters <= 0 || outer.length < 3) return outer;

  // Remove consecutive duplicate / micro-vertices (< 8 cm) so edge normals are stable
  const clean: Vec2[] = [];
  for (let i = 0; i < outer.length; i++) {
    const p = outer[i];
    const prev = clean[clean.length - 1];
    if (!prev || Math.hypot(p.x - prev.x, p.z - prev.z) >= 0.08) {
      clean.push(p);
    }
  }
  while (
    clean.length > 3 &&
    Math.hypot(clean[0].x - clean[clean.length - 1].x, clean[0].z - clean[clean.length - 1].z) < 0.08
  ) {
    clean.pop();
  }
  if (clean.length < 3) return outer;

  const origArea = polygonAreaSigned(clean);
  if (origArea < 6.0) return outer; // Keep tiny kiosks/sheds intact

  const n = clean.length;
  const edgeDir: Vec2[] = new Array(n);
  const edgeLen: number[] = new Array(n);
  const inwardNorm: Vec2[] = new Array(n);

  for (let i = 0; i < n; i++) {
    const a = clean[i];
    const b = clean[(i + 1) % n];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz) || 1;
    const tx = dx / len;
    const tz = dz / len;
    edgeDir[i] = { x: tx, z: tz };
    edgeLen[i] = len;
    // For ensureCCW (polygonAreaSigned > 0), inward normal is (+tz, -tx)
    inwardNorm[i] = { x: tz, z: -tx };
  }

  const attempts = [1.0, 0.75, 0.5, 0.3, 0.15];
  for (const frac of attempts) {
    const d = insetMeters * frac;
    const cand: Vec2[] = new Array(n);

    for (let i = 0; i < n; i++) {
      const nPrev = inwardNorm[(i - 1 + n) % n];
      const nCurr = inwardNorm[i];
      const dot = nPrev.x * nCurr.x + nPrev.z * nCurr.z;
      const bx = nPrev.x + nCurr.x;
      const bz = nPrev.z + nCurr.z;
      const bLen = Math.hypot(bx, bz);

      let ox: number;
      let oz: number;
      if (bLen < 1e-4) {
        ox = nCurr.x * d;
        oz = nCurr.z * d;
      } else {
        const denom = Math.max(0.22, 1 + dot);
        const miterScale = Math.min(d / denom, (d * 2.2) / bLen);
        ox = bx * miterScale;
        oz = bz * miterScale;
      }
      cand[i] = { x: clean[i].x + ox, z: clean[i].z + oz };
    }

    // 1. Must preserve positive area and not collapse tiny buildings
    const candArea = polygonAreaSigned(cand);
    if (candArea < Math.max(3.5, origArea * 0.22)) continue;

    // 2. Every edge must retain its original direction (catches collapsed narrow wings)
    let valid = true;
    for (let i = 0; i < n; i++) {
      const a = cand[i];
      const b = cand[(i + 1) % n];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const proj = dx * edgeDir[i].x + dz * edgeDir[i].z;
      if (proj < Math.min(0.2, edgeLen[i] * 0.25)) {
        valid = false;
        break;
      }
    }
    if (!valid) continue;

    // 3. Every inset vertex must remain strictly inside the original footprint
    for (let i = 0; i < n; i++) {
      if (!pointInPolygon(cand[i].x, cand[i].z, clean)) {
        valid = false;
        break;
      }
    }
    if (!valid) continue;

    // 4. Reject any self-intersecting edges
    for (let i = 0; i < n && valid; i++) {
      const a1 = cand[i];
      const a2 = cand[(i + 1) % n];
      for (let j = i + 2; j < n; j++) {
        if (i === 0 && j === n - 1) continue;
        if (segmentsIntersect2D(a1, a2, cand[j], cand[(j + 1) % n])) {
          valid = false;
          break;
        }
      }
    }
    if (!valid) continue;

    // 5. Ensure any inner courtyard holes still stay inside the inset outer ring
    for (const hole of holes) {
      for (const hp of hole) {
        if (!pointInPolygon(hp.x, hp.z, cand)) {
          valid = false;
          break;
        }
      }
      if (!valid) break;
    }
    if (!valid) continue;

    return cand;
  }

  return outer;
}

interface GeoBatch {
  pos: number[];
  norm: number[];
  uv: number[];
  col: number[];
  idx: number[];
}

function newBatch(): GeoBatch {
  return { pos: [], norm: [], uv: [], col: [], idx: [] };
}

export interface BuildingBuildResult {
  group: THREE.Group;
  roofDetails: THREE.Group;
  setNightEmissive: (nightFactor: number) => void;
  dispose: () => void;
}

type CanonicalStyle =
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
  | 'brutalist_concrete';

const CANONICAL_STYLES: CanonicalStyle[] = [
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

const STYLE_PALETTES: Record<CanonicalStyle, string[]> = {
  skyscraper_glass: ['#9dc0db', '#7ea8cc', '#bfd4e3', '#8cb3c9'],
  skyscraper_brutalist: ['#cfd6de', '#b8c0c8', '#d9d4cb', '#aeb7c2'],
  contemporary_balcony: ['#f4efe6', '#e4ddd2', '#d7e0e6', '#eddac5'],
  modern_timber: ['#f2e4d5', '#e8d4be', '#dfccb6', '#f0dfd0'],
  brick_loft: ['#e8d4cc', '#dfc6bc', '#d4beb6', '#ecdcd4'],
  historic_haussmann: ['#f2eadc', '#e6d8c3', '#dcccb4', '#f0e4d2'],
  mediterranean_stucco: ['#f5d8b8', '#f0c4a0', '#e8d9b5', '#e8c4be', '#d6e3d8'],
  art_deco: ['#ede0c8', '#e2d0b4', '#d9c8ae', '#f2e8d4'],
  commercial_retail: ['#e6dbd0', '#d8dfe6', '#ebdac8', '#dcd4c8'],
  suburban_villa: ['#f7f2e8', '#eedec8', '#dfe8de', '#f0dad0', '#e5e8f0'],
  wood_chalet: ['#eedbc8', '#e5cfb8', '#f0e2d0', '#dec7ae'],
  industrial_metal: ['#cfd5dc', '#bfc7d0', '#d6cec4', '#b8c0c8'],
  civic_classical: ['#f2ebe0', '#e8dfd0', '#dfd6c5', '#f5f0e6'],
  brutalist_concrete: ['#dfe3e8', '#cfd4da', '#d9d6cf', '#c4cacf'],
};

const ROOF_COLORS: Record<CanonicalStyle, string[]> = {
  skyscraper_glass: ['#2b3545', '#344154'],
  skyscraper_brutalist: ['#3a4350', '#48505c'],
  contemporary_balcony: ['#4d5968', '#5c5c64', '#69727c'],
  modern_timber: ['#3b444e', '#4f555c'],
  brick_loft: ['#4d4542', '#5b433b', '#3f464f'],
  historic_haussmann: ['#5a6470', '#8c4936', '#4c5966', '#4e7568'],
  mediterranean_stucco: ['#b0543a', '#9c4832', '#c46a45', '#8f4733'],
  art_deco: ['#525a64', '#635c50'],
  commercial_retail: ['#4b5563', '#64748b'],
  suburban_villa: ['#a44c34', '#85402e', '#465466', '#6b473b'],
  wood_chalet: ['#6e4434', '#4d3e37', '#564d47'],
  industrial_metal: ['#64748b', '#57534e', '#6d7782'],
  civic_classical: ['#4d7a6b', '#5c6670', '#69645b'],
  brutalist_concrete: ['#5b636b', '#666b70'],
};

/** Maps any cached legacy BuildingStyle or new style onto one of our 14 rich architectural styles. */
function resolveCanonicalStyle(b: BuildingData, rng: () => number): CanonicalStyle {
  if ((CANONICAL_STYLES as string[]).includes(b.style)) {
    return b.style as CanonicalStyle;
  }
  const r = rng();
  switch (b.style) {
    case 'skyscraper':
      return r < 0.65 ? 'skyscraper_glass' : 'skyscraper_brutalist';
    case 'contemporary':
      if (r < 0.28) return 'contemporary_balcony';
      if (r < 0.5) return 'modern_timber';
      if (r < 0.72) return 'brutalist_concrete';
      return 'art_deco';
    case 'historic':
      if (r < 0.36) return 'historic_haussmann';
      if (r < 0.68) return 'mediterranean_stucco';
      return 'brick_loft';
    case 'commercial':
      return r < 0.62 ? 'commercial_retail' : r < 0.84 ? 'art_deco' : 'brick_loft';
    case 'residential_house':
      if (r < 0.42) return 'suburban_villa';
      if (r < 0.74) return 'mediterranean_stucco';
      return 'wood_chalet';
    case 'industrial':
      return r < 0.65 ? 'industrial_metal' : 'brick_loft';
    case 'civic':
      return 'civic_classical';
    default:
      return CANONICAL_STYLES[Math.floor(r * CANONICAL_STYLES.length)];
  }
}

export function buildBuildings(
  buildings: BuildingData[],
  heightfield: Heightfield,
  collisionWorld: CollisionWorld,
  textures: ProceduralTextures,
  satUniforms?: SatelliteProjectionUniforms,
  roads: RoadSegmentData[] = [],
  surfaceMap?: WorldSurfaceMap,
  shops: ShopData[] = []
): BuildingBuildResult {
  const group = new THREE.Group();
  group.name = 'Buildings';

  const wallBatches = new Map<CanonicalStyle, GeoBatch>();
  const roofBatch = newBatch();
  const trimBatch = newBatch();
  const plazaBatch = newBatch();
  const storefrontGlassBatch = newBatch();
  const storefrontSignBatch = newBatch();
  const planterWallBatch = newBatch();
  const planterHedgeBatch = newBatch();
  const smallBuildingSpecs: SmallBuildingDetailSpec[] = [];

  for (const s of CANONICAL_STYLES) wallBatches.set(s, newBatch());

  const drivableRoads = roads.filter(
    (r) => r.type !== 'footway' && r.type !== 'track' && r.points.length >= 2
  );
  const drivableRoadBoxes = drivableRoads.map((r) => {
    const pad = r.width * 0.5 + Math.max(r.sidewalkLeft ? r.sidewalkWidth : 0, r.sidewalkRight ? r.sidewalkWidth : 0) + 2.5;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of r.points) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }
    return { minX: minX - pad, maxX: maxX + pad, minZ: minZ - pad, maxZ: maxZ + pad };
  });
  const upscaleSignColors = ['#1e3a5f', '#272c35', '#14532d', '#7f1d1d', '#4a3728', '#0f4c5c', '#5b4636'];

  const hvacMatrices: THREE.Matrix4[] = [];
  const antennaMatrices: THREE.Matrix4[] = [];
  const awningMatrices: THREE.Matrix4[] = [];
  const awningColors: THREE.Color[] = [];
  const tmpMat = new THREE.Matrix4();
  const tmpQuat = new THREE.Quaternion();
  const tmpScale = new THREE.Vector3();
  const tmpPos = new THREE.Vector3();

  for (const b of buildings) {
    if (b.outer.length < 3) continue;
    // Use full 1.0m side inset on standalone buildings (2m narrower); gentler 0.35m on building:part sub-volumes
    // so multi-tier landmarks, domes, and podiums remain seamlessly joined.
    const insetAmt = b.isPart ? 0.35 : BUILDING_SIDE_INSET_METERS;
    const rawOuter = insetBuildingPolygon(ensureCCW(b.outer), b.holes, insetAmt);
    // Push back standalone buildings that overflow onto drivable roads or sidewalks!
    const cleared =
      !b.isPart && b.minHeight <= 0.5 && drivableRoads.length > 0
        ? pushBuildingBackFromRoads(rawOuter, b.holes, drivableRoads, drivableRoadBoxes)
        : { outer: rawOuter, holes: b.holes };
    const outer = cleared.outer;
    const buildingHoles = cleared.holes;
    if (b.minHeight < 3.0) {
      collisionWorld.addBuildingPolygon(b.id, outer);
    }

    const rng = createRng(hashString(b.id));
    const style = resolveCanonicalStyle(b, rng);
    const palette = STYLE_PALETTES[style];
    const tintHex = b.colorHint && /^#[0-9a-f]{6}$/i.test(b.colorHint)
      ? b.colorHint
      : palette[Math.floor(rng() * palette.length)];
    const wallColor = new THREE.Color(tintHex);

    const roofHex =
      b.roofColorHint && /^#[0-9a-f]{6}$/i.test(b.roofColorHint)
        ? b.roofColorHint
        : ROOF_COLORS[style][Math.floor(rng() * ROOF_COLORS[style].length)];
    const roofColor = new THREE.Color(roofHex);

    // Sample vertices, edge midpoints & centroid so ground floor ALWAYS sits cleanly above the highest terrain point!
    const footprintCentroid = polygonCentroid(outer);
    let minGround = heightfield.getHeight(footprintCentroid.x, footprintCentroid.z);
    let maxGround = minGround;
    for (let i = 0; i < outer.length; i++) {
      const p = outer[i];
      const next = outer[(i + 1) % outer.length];
      const hV = heightfield.getHeight(p.x, p.z);
      const hM = heightfield.getHeight((p.x + next.x) * 0.5, (p.z + next.z) * 0.5);
      if (hV < minGround) minGround = hV;
      if (hV > maxGround) maxGround = hV;
      if (hM < minGround) minGround = hM;
      if (hM > maxGround) maxGround = hM;
    }
    const isElevatedPart = b.minHeight > 0.5;
    // Above-ground floor-0 level: ground-floor windows & doors start cleanly above terrain (+0.14m plinth)
    const floorZeroY = isElevatedPart ? maxGround + b.minHeight : maxGround + 0.14;
    // Deep foundation skirt extending below lowest terrain corner so sloped buildings never float
    const foundationBotY = isElevatedPart ? floorZeroY : minGround - 2.2;
    const baseEmbed = foundationBotY;
    const topY = floorZeroY + b.height;
    if (topY <= floorZeroY + 0.3) continue;

    const origArea = Math.abs(polygonAreaSigned(outer));
    const isBigUrban =
      !isElevatedPart &&
      !b.isPart &&
      (b.height >= 10.5 ||
        origArea >= 190 ||
        style === 'skyscraper_glass' ||
        style === 'skyscraper_brutalist' ||
        style === 'commercial_retail' ||
        style === 'civic_classical');
    // ~55% ground-floor retail storefronts & glass lobbies, ~45% landscaped stone-walled front hedge gardens
    const hasGroundShops = isBigUrban && rng() < 0.55;
    const hasFrontGarden = isBigUrban && !hasGroundShops;
    const shopSignCol = new THREE.Color(upscaleSignColors[Math.floor(rng() * upscaleSignColors.length)]);

    // Collect small/medium town buildings (1–4 floors) for rich 3D depth: balconies, extracted roofs, OSM shops & micro-details
    const isSmallTownBuilding = !isBigUrban && !isElevatedPart && !b.isPart && b.height >= 3.2 && b.height <= 14.5;
    if (isSmallTownBuilding) {
      const isFlat = b.roofShape === 'flat' || b.roofHeight <= 0.3;
      const isDome = b.roofShape === 'dome' || b.roofShape === 'onion' || b.roofShape === 'round';
      smallBuildingSpecs.push({
        building: b,
        outer,
        baseGround: floorZeroY,
        topY,
        wallColor: wallColor.clone(),
        roofColor: roofColor.clone(),
        isFlatRoof: isFlat,
        isPitchedRoof: !isFlat && !isDome,
        rng: createRng(hashString(b.id) + 31337),
      });
    }

    // Build concrete forecourt plaza & driveway connector slab around big urban buildings
    if (isBigUrban) {
      const bCentroid = polygonCentroid(outer);
      let nearestRoadPt: Vec2 | null = null;
      let nearestRoadDistSq = 24 * 24;
      for (const r of drivableRoads) {
        for (let ri = 0; ri < r.points.length - 1; ri++) {
          const hit = distToSegmentSq(
            bCentroid.x,
            bCentroid.z,
            r.points[ri].x,
            r.points[ri].z,
            r.points[ri + 1].x,
            r.points[ri + 1].z
          );
          if (hit.distSq < nearestRoadDistSq) {
            nearestRoadDistSq = hit.distSq;
            nearestRoadPt = { x: hit.cx, z: hit.cz };
          }
        }
      }

      // Expanded concrete plinth border (+3.4m around base, avoiding road asphalt)
      const plazaPad = b.height >= 20 ? 4.4 : 3.2;
      appendBuildingPlazaDeck(plazaBatch, outer, plazaPad, heightfield, surfaceMap);

      // Paved concrete driveway / walkway apron connecting the building forecourt to the nearest road!
      if (nearestRoadPt) {
        appendPlazaRoadConnector(
          plazaBatch,
          bCentroid,
          nearestRoadPt,
          Math.min(10.0, Math.max(4.5, Math.sqrt(origArea) * 0.32)),
          heightfield,
          surfaceMap
        );
      }
    }

    const batch = wallBatches.get(style)!;
    const floorsPerTile = 4;
    const floorH = style === 'industrial_metal' ? 4.8 : 3.4;
    const wallH = topY - floorZeroY;
    const vRepeat = wallH / (floorH * floorsPerTile);
    const plinthR = wallColor.r * 0.42 + 0.34;
    const plinthG = wallColor.g * 0.42 + 0.35;
    const plinthB = wallColor.b * 0.42 + 0.36;

    // 1. Extrude perimeter walls cleanly from floorZeroY -> topY (v=0 starts above ground!) + solid stone/concrete foundation plinth below
    for (let i = 0; i < outer.length; i++) {
      const a = outer[i];
      const c = outer[(i + 1) % outer.length];
      const dx = c.x - a.x;
      const dz = c.z - a.z;
      const edgeLen = Math.hypot(dx, dz);
      if (edgeLen < 0.25) continue;

      const nx = -dz / edgeLen;
      const nz = dx / edgeLen;
      const uRepeat = Math.max(0.5, Math.round(edgeLen / 14 * 2) / 2);

      const vBase = batch.pos.length / 3;
      batch.pos.push(
        a.x, floorZeroY, a.z,
        c.x, floorZeroY, c.z,
        c.x, topY, c.z,
        a.x, topY, a.z
      );
      for (let k = 0; k < 4; k++) {
        batch.norm.push(nx, 0, nz);
        batch.col.push(wallColor.r, wallColor.g, wallColor.b);
      }
      batch.uv.push(0, 0, uRepeat, 0, uRepeat, vRepeat, 0, vRepeat);
      batch.idx.push(vBase, vBase + 1, vBase + 2, vBase, vBase + 2, vBase + 3);

      // Solid architectural concrete/stone foundation plinth below floorZeroY (grounds sloped buildings without burying windows!)
      if (!isElevatedPart) {
        const pf = 0.04;
        const vp = trimBatch.pos.length / 3;
        trimBatch.pos.push(
          a.x + nx * pf, foundationBotY, a.z + nz * pf,
          c.x + nx * pf, foundationBotY, c.z + nz * pf,
          c.x + nx * pf, floorZeroY + 0.02, c.z + nz * pf,
          a.x + nx * pf, floorZeroY + 0.02, a.z + nz * pf
        );
        for (let k = 0; k < 4; k++) {
          trimBatch.norm.push(nx, 0, nz);
          trimBatch.col.push(plinthR, plinthG, plinthB);
        }
        trimBatch.uv.push(0, 0, edgeLen * 0.25, 0, edgeLen * 0.25, 1, 0, 1);
        trimBatch.idx.push(vp, vp + 1, vp + 2, vp, vp + 2, vp + 3);
      }

      // Ground-floor urban retail storefronts OR corporate stone-walled front hedge gardens
      const edgeMidX = (a.x + c.x) * 0.5;
      const edgeMidZ = (a.z + c.z) * 0.5;
      const groundAtEdge = Math.max(floorZeroY, heightfield.getHeight(edgeMidX, edgeMidZ));

      if (hasGroundShops && edgeLen >= 5.5 && b.height >= 6.0) {
        // Illuminated recessed glass storefront display band (y = 0.2..3.3m) + upscale shop fascia sign (3.3..3.95m)
        const trimInset = 0.45;
        const t0 = trimInset / edgeLen;
        const t1 = 1 - t0;
        if (t1 > t0) {
          const sx0 = a.x + dx * t0 + nx * 0.08;
          const sz0 = a.z + dz * t0 + nz * 0.08;
          const sx1 = a.x + dx * t1 + nx * 0.08;
          const sz1 = a.z + dz * t1 + nz * 0.08;
          const gy0 = groundAtEdge + 0.25;
          const gy1 = groundAtEdge + 3.25;
          const sy1 = groundAtEdge + 3.92;
          const segL = Math.hypot(sx1 - sx0, sz1 - sz0);

          const vg = storefrontGlassBatch.pos.length / 3;
          storefrontGlassBatch.pos.push(
            sx0, gy0, sz0,
            sx1, gy0, sz1,
            sx1, gy1, sz1,
            sx0, gy1, sz0
          );
          for (let k = 0; k < 4; k++) {
            storefrontGlassBatch.norm.push(nx, 0, nz);
            storefrontGlassBatch.col.push(0.86, 0.92, 0.98);
          }
          storefrontGlassBatch.uv.push(0, 0, segL * 0.35, 0, segL * 0.35, 1, 0, 1);
          storefrontGlassBatch.idx.push(vg, vg + 1, vg + 2, vg, vg + 2, vg + 3);

          // Colored commercial fascia signage band right above storefront glass
          const vs = storefrontSignBatch.pos.length / 3;
          storefrontSignBatch.pos.push(
            sx0 + nx * 0.05, gy1, sz0 + nz * 0.05,
            sx1 + nx * 0.05, gy1, sz1 + nz * 0.05,
            sx1 + nx * 0.05, sy1, sz1 + nz * 0.05,
            sx0 + nx * 0.05, sy1, sz0 + nz * 0.05
          );
          for (let k = 0; k < 4; k++) {
            storefrontSignBatch.norm.push(nx, 0, nz);
            storefrontSignBatch.col.push(shopSignCol.r, shopSignCol.g, shopSignCol.b);
          }
          storefrontSignBatch.uv.push(0, 0, 1, 0, 1, 1, 0, 1);
          storefrontSignBatch.idx.push(vs, vs + 1, vs + 2, vs, vs + 2, vs + 3);

          // Protruding architectural glass/steel entrance canopy over storefront
          if (i % 2 === 0 && rng() < 0.72) {
            const mx = edgeMidX + nx * 0.85;
            const mz = edgeMidZ + nz * 0.85;
            tmpQuat.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(dx, dz) + Math.PI * 0.5);
            tmpPos.set(mx, groundAtEdge + 3.45, mz);
            tmpScale.set(Math.min(edgeLen * 0.72, 10), 0.22, 1.55);
            tmpMat.compose(tmpPos, tmpQuat, tmpScale);
            awningMatrices.push(tmpMat.clone());
            awningColors.push(shopSignCol.clone());
          }
        }
      } else if (hasFrontGarden && edgeLen >= 6.5) {
        // Corporate stone planter wall + lush trimmed hedge bush along front garden edge (just like Begonya Sk.!)
        const wallOff = 2.0;
        const px = edgeMidX + nx * wallOff;
        const pz = edgeMidZ + nz * wallOff;
        const onRoad = surfaceMap ? (surfaceMap.getFlagsAt(px, pz) & WorldSurfaceMap.FLAG_ROAD) !== 0 : false;
        if (!onRoad) {
          const trimInset = Math.min(1.4, edgeLen * 0.14);
          const t0 = trimInset / edgeLen;
          const t1 = 1 - t0;
          const wx0 = a.x + dx * t0 + nx * wallOff;
          const wz0 = a.z + dz * t0 + nz * wallOff;
          const wx1 = a.x + dx * t1 + nx * wallOff;
          const wz1 = a.z + dz * t1 + nz * wallOff;
          const wy = heightfield.getHeight(px, pz);
          // Stone retaining planter wall (0.95m tall) + dense dark green hedge on top (+0.85m)
          appendBoxSegment(planterWallBatch, wx0, wz0, wx1, wz1, wy - 0.15, wy + 0.95, 0.58, 0.76, 0.78, 0.8);
          appendBoxSegment(planterHedgeBatch, wx0, wz0, wx1, wz1, wy + 0.88, wy + 1.72, 0.72, 0.22, 0.44, 0.2);
        }
      } else if (
        !isElevatedPart &&
        (style === 'commercial_retail' || style === 'mediterranean_stucco') &&
        edgeLen > 5.5 &&
        i % 2 === 0 &&
        rng() < 0.68
      ) {
        const mx = edgeMidX + nx * 0.75;
        const mz = edgeMidZ + nz * 0.75;
        const my = heightfield.getHeight(mx, mz) + 3.1;
        tmpQuat.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(dx, dz) + Math.PI * 0.5);
        tmpPos.set(mx, my, mz);
        tmpScale.set(Math.min(edgeLen * 0.65, 8), 0.35, 1.4);
        tmpMat.compose(tmpPos, tmpQuat, tmpScale);
        awningMatrices.push(tmpMat.clone());
        awningColors.push(new THREE.Color().setHSL(rng(), 0.62, 0.42));
      }
    }

    // 2. Triangulate footprint for roof / cornice
    const flat: number[] = [];
    const holeIdx: number[] = [];
    const allVerts: Vec2[] = [...outer];
    for (const p of outer) flat.push(p.x, p.z);
    for (const hole of buildingHoles) {
      if (hole.length < 3) continue;
      holeIdx.push(flat.length / 2);
      for (const p of hole) {
        flat.push(p.x, p.z);
        allVerts.push(p);
      }
    }

    const tris = earcut(flat, holeIdx, 2);
    if (tris.length > 0) {
      const centroid = polygonCentroid(outer);

      // Solid underside soffit for elevated building:part tiers / skybridges
      if (isElevatedPart) {
        const sBase = trimBatch.pos.length / 3;
        for (const p of allVerts) {
          trimBatch.pos.push(p.x, baseEmbed, p.z);
          trimBatch.norm.push(0, -1, 0);
          trimBatch.uv.push(p.x * 0.1, p.z * 0.1);
          trimBatch.col.push(wallColor.r * 0.72, wallColor.g * 0.72, wallColor.b * 0.72);
        }
        // Standard earcut winding faces -Y (downward)
        for (let t = 0; t < tris.length; t += 3) {
          trimBatch.idx.push(sBase + tris[t], sBase + tris[t + 1], sBase + tris[t + 2]);
        }
      }

      if (b.roofShape === 'flat' || b.roofHeight <= 0.3) {
        // Flat roof cap + parapet trim
        const rBase = roofBatch.pos.length / 3;
        for (const p of allVerts) {
          roofBatch.pos.push(p.x, topY, p.z);
          roofBatch.norm.push(0, 1, 0);
          roofBatch.uv.push(p.x * 0.1, p.z * 0.1);
          roofBatch.col.push(roofColor.r, roofColor.g, roofColor.b);
        }
        // Reverse winding from earcut XZ to face +Y
        for (let t = 0; t < tris.length; t += 3) {
          roofBatch.idx.push(rBase + tris[t], rBase + tris[t + 2], rBase + tris[t + 1]);
        }

        // Parapet rim
        for (let i = 0; i < outer.length; i++) {
          const a = outer[i];
          const c = outer[(i + 1) % outer.length];
          const dx = c.x - a.x;
          const dz = c.z - a.z;
          const len = Math.hypot(dx, dz) || 1;
          const nx = -dz / len;
          const nz = dx / len;
          const vb = trimBatch.pos.length / 3;
          const rimH = style === 'skyscraper_glass' || style === 'skyscraper_brutalist' ? 1.1 : 0.55;
          trimBatch.pos.push(a.x, topY, a.z, c.x, topY, c.z, c.x, topY + rimH, c.z, a.x, topY + rimH, a.z);
          for (let k = 0; k < 4; k++) {
            trimBatch.norm.push(nx, 0, nz);
            trimBatch.col.push(wallColor.r * 0.85, wallColor.g * 0.85, wallColor.b * 0.85);
          }
          trimBatch.uv.push(0, 0, 1, 0, 1, 1, 0, 1);
          trimBatch.idx.push(vb, vb + 1, vb + 2, vb, vb + 2, vb + 3);
        }

        // Rooftop HVAC & antennas on flat roofs
        if (b.height > 10 && rng() < 0.75) {
          tmpPos.set(centroid.x + (rng() - 0.5) * 2.5, topY + 0.65, centroid.z + (rng() - 0.5) * 2.5);
          tmpQuat.setFromAxisAngle(new THREE.Vector3(0, 1, 0), rng() * Math.PI);
          tmpScale.set(1.6 + rng() * 1.8, 1.1 + rng() * 0.9, 1.4 + rng() * 1.4);
          tmpMat.compose(tmpPos, tmpQuat, tmpScale);
          hvacMatrices.push(tmpMat.clone());
        }
        if ((style === 'skyscraper_glass' || style === 'skyscraper_brutalist') && rng() < 0.65) {
          tmpPos.set(centroid.x, topY + 3.5, centroid.z);
          tmpQuat.identity();
          tmpScale.set(1, 1, 1);
          tmpMat.compose(tmpPos, tmpQuat, tmpScale);
          antennaMatrices.push(tmpMat.clone());
        }
      } else if (b.roofShape === 'dome' || b.roofShape === 'onion' || b.roofShape === 'round') {
        // Multi-ring smooth dome / onion dome fitted cleanly to the polygon footprint
        const rings = 5;
        const isOnion = b.roofShape === 'onion';
        const ringRadii: number[] = [];
        const ringYs: number[] = [];
        for (let r = 0; r <= rings; r++) {
          const t = r / rings; // 0 = base, 1 = apex
          const theta = t * Math.PI * 0.5;
          let radScale = Math.cos(theta);
          if (isOnion && t > 0.1 && t < 0.72) {
            radScale = Math.min(1.14, radScale + Math.sin(t * Math.PI) * 0.22);
          }
          ringRadii.push(radScale);
          ringYs.push(topY + Math.sin(theta) * b.roofHeight);
        }

        for (let r = 0; r < rings; r++) {
          const s0 = ringRadii[r];
          const s1 = ringRadii[r + 1];
          const y0 = ringYs[r];
          const y1 = ringYs[r + 1];
          const shade = 0.88 + (r / rings) * 0.14;

          for (let i = 0; i < outer.length; i++) {
            const pA = outer[i];
            const pC = outer[(i + 1) % outer.length];
            const ax0 = centroid.x + (pA.x - centroid.x) * s0;
            const az0 = centroid.z + (pA.z - centroid.z) * s0;
            const cx0 = centroid.x + (pC.x - centroid.x) * s0;
            const cz0 = centroid.z + (pC.z - centroid.z) * s0;
            const ax1 = centroid.x + (pA.x - centroid.x) * s1;
            const az1 = centroid.z + (pA.z - centroid.z) * s1;
            const cx1 = centroid.x + (pC.x - centroid.x) * s1;
            const cz1 = centroid.z + (pC.z - centroid.z) * s1;

            const dx = cx0 - ax0;
            const dz = cz0 - az0;
            const edgeL = Math.hypot(dx, dz) || 1;
            const outNx = -dz / edgeL;
            const outNz = dx / edgeL;
            const upBias = 0.25 + (r / rings) * 1.4;
            const nLen = Math.hypot(outNx, upBias, outNz) || 1;

            const vb = roofBatch.pos.length / 3;
            roofBatch.pos.push(
              ax0, y0, az0,
              cx0, y0, cz0,
              cx1, y1, cz1,
              ax1, y1, az1
            );
            for (let k = 0; k < 4; k++) {
              roofBatch.norm.push(outNx / nLen, upBias / nLen, outNz / nLen);
              roofBatch.col.push(
                Math.min(1, roofColor.r * shade),
                Math.min(1, roofColor.g * shade),
                Math.min(1, roofColor.b * shade)
              );
            }
            roofBatch.uv.push(0, r / rings, 1, r / rings, 1, (r + 1) / rings, 0, (r + 1) / rings);
            roofBatch.idx.push(vb, vb + 1, vb + 2, vb, vb + 2, vb + 3);
          }
        }
      } else {
        // Pitched / hipped / mansard / pyramidal / conical roof
        // For small/medium town buildings, build ExtractedOverhangRoof (projecting 0.76m eaves + fascia + underside soffit!)
        const useOverhang = isSmallTownBuilding && b.roofShape !== 'mansard' && b.roofShape !== 'conical';
        const eaveOuter = useOverhang ? expandPolygonOutward(outer, 0.76) : outer;
        const eaveY = useOverhang ? topY - 0.14 : topY;
        const apexY = topY + b.roofHeight;
        const insetRatio =
          b.roofShape === 'mansard'
            ? 0.58
            : b.roofShape === 'pyramidal' || b.roofShape === 'conical'
              ? 0.0
              : 0.12;
        const apexVerts = outer.map((p) => ({
          x: centroid.x + (p.x - centroid.x) * insetRatio,
          z: centroid.z + (p.z - centroid.z) * insetRatio,
        }));

        for (let i = 0; i < eaveOuter.length; i++) {
          const a = eaveOuter[i];
          const c = eaveOuter[(i + 1) % eaveOuter.length];
          const aTop = apexVerts[i];
          const cTop = apexVerts[(i + 1) % apexVerts.length];

          const ux = c.x - a.x;
          const uz = c.z - a.z;
          const vx = aTop.x - a.x;
          const vy = apexY - eaveY;
          const vz = aTop.z - a.z;
          // Cross product for roof slope normal
          let nx = -(uz * vy - 0 * vz);
          let ny = -(0 * vx - ux * vz);
          let nz = -(ux * vy - 0 * vx);
          const nLen = Math.hypot(nx, ny, nz) || 1;
          nx /= nLen;
          ny = Math.abs(ny / nLen);
          nz /= nLen;

          const vb = roofBatch.pos.length / 3;
          roofBatch.pos.push(
            a.x, eaveY, a.z,
            c.x, eaveY, c.z,
            cTop.x, apexY, cTop.z,
            aTop.x, apexY, aTop.z
          );
          for (let k = 0; k < 4; k++) {
            roofBatch.norm.push(nx, ny, nz);
            roofBatch.col.push(roofColor.r, roofColor.g, roofColor.b);
          }
          roofBatch.uv.push(0, 0, 1, 0, 1, 1, 0, 1);
          roofBatch.idx.push(vb, vb + 1, vb + 2, vb, vb + 2, vb + 3);

          // ExtractedOverhangRoof: solid fascia rim & underside soffit ceiling so eaves have crisp 3D depth!
          if (useOverhang) {
            const wA = outer[i];
            const wC = outer[(i + 1) % outer.length];
            const eLen = Math.hypot(ux, uz) || 1;
            const fnx = -uz / eLen;
            const fnz = ux / eLen;
            const sofY = eaveY - 0.16;

            // Vertical eave fascia board
            const vf = trimBatch.pos.length / 3;
            trimBatch.pos.push(a.x, sofY, a.z, c.x, sofY, c.z, c.x, eaveY + 0.03, c.z, a.x, eaveY + 0.03, a.z);
            for (let k = 0; k < 4; k++) {
              trimBatch.norm.push(fnx, 0, fnz);
              trimBatch.col.push(wallColor.r * 0.9, wallColor.g * 0.88, wallColor.b * 0.85);
            }
            trimBatch.uv.push(0, 0, 1, 0, 1, 1, 0, 1);
            trimBatch.idx.push(vf, vf + 1, vf + 2, vf, vf + 2, vf + 3);

            // Horizontal underside soffit ceiling (-Y normal)
            const vs = trimBatch.pos.length / 3;
            trimBatch.pos.push(wA.x, sofY, wA.z, wC.x, sofY, wC.z, c.x, sofY, c.z, a.x, sofY, a.z);
            for (let k = 0; k < 4; k++) {
              trimBatch.norm.push(0, -1, 0);
              trimBatch.col.push(wallColor.r * 0.72, wallColor.g * 0.7, wallColor.b * 0.68);
            }
            trimBatch.uv.push(0, 0, 1, 0, 1, 1, 0, 1);
            trimBatch.idx.push(vs, vs + 2, vs + 1, vs, vs + 3, vs + 2);
          }
        }

        // Cap the top of mansard/hipped apex
        const capFlat: number[] = [];
        for (const p of apexVerts) capFlat.push(p.x, p.z);
        const capTris = earcut(capFlat, [], 2);
        const cBase = roofBatch.pos.length / 3;
        for (const p of apexVerts) {
          roofBatch.pos.push(p.x, apexY, p.z);
          roofBatch.norm.push(0, 1, 0);
          roofBatch.uv.push(p.x * 0.1, p.z * 0.1);
          roofBatch.col.push(roofColor.r * 0.85, roofColor.g * 0.85, roofColor.b * 0.85);
        }
        for (let t = 0; t < capTris.length; t += 3) {
          roofBatch.idx.push(cBase + capTris[t], cBase + capTris[t + 2], cBase + capTris[t + 1]);
        }
      }
    }
  }

  const facadeMaterials: THREE.MeshStandardMaterial[] = [];

  for (const [style, batch] of wallBatches.entries()) {
    if (batch.idx.length === 0) continue;
    const texSet = textures.getFacadeSet(style);
      const mat = new THREE.MeshStandardMaterial({
      map: texSet.map,
      emissiveMap: texSet.emissiveMap,
      emissive: new THREE.Color('#ffcf86'),
      emissiveIntensity: 0.0,
      roughnessMap: texSet.roughnessMap,
      bumpMap: texSet.bumpMap,
      bumpScale: style === 'skyscraper_glass' ? 0.06 : 0.16,
      roughness: style === 'skyscraper_glass' ? 0.28 : 0.84,
      metalness: style === 'skyscraper_glass' ? 0.45 : style === 'industrial_metal' ? 0.3 : 0.05,
      vertexColors: true,
    });
    if (satUniforms) {
      patchMaterialWithWorldSatellite(mat, satUniforms, 0.82);
    }
    facadeMaterials.push(mat);

    const mesh = batchToMesh(batch, mat, `Buildings_${style}`);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  const roofMat = new THREE.MeshStandardMaterial({
    map: textures.roofTileMap,
    bumpMap: textures.roofTileBump,
    bumpScale: 0.14,
    vertexColors: true,
    roughness: 0.84,
    metalness: 0.05,
  });
  if (roofBatch.idx.length > 0) {
    const roofMesh = batchToMesh(roofBatch, roofMat, 'BuildingRoofs');
    roofMesh.castShadow = true;
    roofMesh.receiveShadow = true;
    group.add(roofMesh);
  }

  const trimMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.85,
  });
  if (satUniforms) {
    patchMaterialWithWorldSatellite(roofMat, satUniforms, 0.98);
    patchMaterialWithWorldSatellite(trimMat, satUniforms, 0.9);
  }
  if (trimBatch.idx.length > 0) {
    const trimMesh = batchToMesh(trimBatch, trimMat, 'BuildingTrims');
    trimMesh.castShadow = true;
    trimMesh.receiveShadow = true;
    group.add(trimMesh);
  }

  // Urban concrete forecourt plazas & driveway connectors around big buildings
  const plazaMat = new THREE.MeshStandardMaterial({
    map: textures.sidewalkMap,
    bumpMap: textures.sidewalkBump,
    bumpScale: 0.05,
    color: '#aeb6bf',
    vertexColors: true,
    roughness: 0.92,
    metalness: 0.0,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  if (satUniforms) {
    patchMaterialWithWorldSatellite(plazaMat, satUniforms, 0.88);
  }
  if (plazaBatch.idx.length > 0) {
    const plazaMesh = batchToMesh(plazaBatch, plazaMat, 'BuildingPlazas');
    plazaMesh.receiveShadow = true;
    group.add(plazaMesh);
  }

  // Ground-floor dark-tinted retail display windows with interior shelves, stocked products & selective lighting
  const urbanShopTex = createDarkShopInteriorTextures();
  const storefrontGlassMat = new THREE.MeshStandardMaterial({
    map: urbanShopTex.map,
    emissiveMap: urbanShopTex.emissiveMap,
    emissive: new THREE.Color('#ffd394'),
    emissiveIntensity: 0.24,
    roughness: 0.12,
    metalness: 0.68,
    vertexColors: true,
  });
  if (storefrontGlassBatch.idx.length > 0) {
    const sgMesh = batchToMesh(storefrontGlassBatch, storefrontGlassMat, 'GroundFloorShopWindows');
    sgMesh.receiveShadow = true;
    group.add(sgMesh);
  }

  const storefrontSignMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.48,
    metalness: 0.18,
  });
  if (storefrontSignBatch.idx.length > 0) {
    const ssMesh = batchToMesh(storefrontSignBatch, storefrontSignMat, 'GroundFloorShopSigns');
    ssMesh.castShadow = true;
    group.add(ssMesh);
  }

  // Corporate front garden stone planter walls & lush trimmed boxwood hedges
  const planterWallMat = new THREE.MeshStandardMaterial({
    map: textures.sidewalkMap,
    bumpMap: textures.sidewalkBump,
    bumpScale: 0.08,
    vertexColors: true,
    roughness: 0.92,
  });
  if (planterWallBatch.idx.length > 0) {
    const pwMesh = batchToMesh(planterWallBatch, planterWallMat, 'FrontGardenWalls');
    pwMesh.castShadow = true;
    pwMesh.receiveShadow = true;
    group.add(pwMesh);
  }

  const planterHedgeMat = new THREE.MeshStandardMaterial({
    map: textures.foliageMap,
    bumpMap: textures.foliageBump,
    bumpScale: 0.22,
    vertexColors: true,
    roughness: 0.88,
  });
  if (planterHedgeBatch.idx.length > 0) {
    const phMesh = batchToMesh(planterHedgeBatch, planterHedgeMat, 'FrontGardenHedges');
    phMesh.castShadow = true;
    phMesh.receiveShadow = true;
    group.add(phMesh);
  }

  // Instanced rooftop & facade details
  const roofDetails = new THREE.Group();
  roofDetails.name = 'BuildingDetails';

  const hvacMat = new THREE.MeshStandardMaterial({ color: '#94a3b8', roughness: 0.6, metalness: 0.4 });
  const hvacGeo = new THREE.BoxGeometry(1, 1, 1);
  if (hvacMatrices.length > 0) {
    const inst = new THREE.InstancedMesh(hvacGeo, hvacMat, hvacMatrices.length);
    hvacMatrices.forEach((m, i) => inst.setMatrixAt(i, m));
    inst.castShadow = true;
    roofDetails.add(inst);
  }

  const antMat = new THREE.MeshStandardMaterial({
    color: '#cbd5e1',
    emissive: '#ef4444',
    emissiveIntensity: 0.8,
    metalness: 0.7,
    roughness: 0.3,
  });
  const antGeo = new THREE.CylinderGeometry(0.06, 0.14, 7, 6);
  if (antennaMatrices.length > 0) {
    const inst = new THREE.InstancedMesh(antGeo, antMat, antennaMatrices.length);
    antennaMatrices.forEach((m, i) => inst.setMatrixAt(i, m));
    roofDetails.add(inst);
  }

  const awnMat = new THREE.MeshStandardMaterial({ roughness: 0.75 });
  const awnGeo = new THREE.BoxGeometry(1, 1, 1);
  if (awningMatrices.length > 0) {
    const inst = new THREE.InstancedMesh(awnGeo, awnMat, awningMatrices.length);
    awningMatrices.forEach((m, i) => {
      inst.setMatrixAt(i, m);
      inst.setColorAt(i, awningColors[i]);
    });
    inst.castShadow = true;
    roofDetails.add(inst);
  }

  group.add(roofDetails);

  // Small-building architectural depth models (balconies, dormers, pergolas, OSM shops & signs, awnings, AC units, solar heaters, flower boxes, stone walls)
  const smallDetails = buildSmallBuildingDetails(smallBuildingSpecs, shops, roads, heightfield, surfaceMap);
  group.add(smallDetails.group);

  return {
    group,
    roofDetails,
    setNightEmissive(nightFactor: number) {
      const intensity = THREE.MathUtils.smoothstep(nightFactor, 0.2, 0.85) * 1.45;
      for (const m of facadeMaterials) {
        m.emissiveIntensity = intensity;
      }
      storefrontGlassMat.emissiveIntensity = 0.24 + nightFactor * 0.95;
      antMat.emissiveIntensity = 0.25 + nightFactor * 1.6;
      smallDetails.setNightEmissive(nightFactor);
    },
    dispose() {
      smallDetails.dispose();
      group.traverse((obj) => {
        if (obj instanceof THREE.Mesh || obj instanceof THREE.InstancedMesh) {
          obj.geometry.dispose();
        }
      });
      facadeMaterials.forEach((m) => m.dispose());
      roofMat.dispose();
      trimMat.dispose();
      plazaMat.dispose();
      urbanShopTex.map.dispose();
      urbanShopTex.emissiveMap.dispose();
      storefrontGlassMat.dispose();
      storefrontSignMat.dispose();
      planterWallMat.dispose();
      planterHedgeMat.dispose();
      hvacMat.dispose();
      antMat.dispose();
      awnMat.dispose();
    },
  };
}

/**
 * Detects if a building footprint overflows onto any nearby drivable road or sidewalk and
 * smoothly pushes the whole building back away from the street (plus trims any remaining
 * encroaching corner on tight double-street lots) so buildings never block sidewalks or roads.
 */
function pushBuildingBackFromRoads(
  outer: Vec2[],
  holes: Vec2[][],
  drivableRoads: RoadSegmentData[],
  roadBoxes: Array<{ minX: number; maxX: number; minZ: number; maxZ: number }>
): { outer: Vec2[]; holes: Vec2[][] } {
  const curOuter: Vec2[] = outer.map((p) => ({ x: p.x, z: p.z }));
  const curHoles: Vec2[][] = holes.map((h) => h.map((p) => ({ x: p.x, z: p.z })));
  let totalShiftX = 0;
  let totalShiftZ = 0;
  const maxTotalShift = 6.5;

  const evalRoadPenetration = (
    px: number,
    pz: number,
    cx: number,
    cz: number,
    r: RoadSegmentData
  ): { pen: number; outX: number; outZ: number } => {
    let bestPen = 0;
    let bestOutX = 0;
    let bestOutZ = 0;
    const halfW = r.width * 0.5;
    const maxSw = Math.max(r.sidewalkLeft ? r.sidewalkWidth : 0, r.sidewalkRight ? r.sidewalkWidth : 0);
    const maxCheckSq = (halfW + maxSw + 1.2) ** 2;

    for (let i = 0; i < r.points.length - 1; i++) {
      const a = r.points[i];
      const b = r.points[i + 1];
      const hit = distToSegmentSq(px, pz, a.x, a.z, b.x, b.z);
      if (hit.distSq > maxCheckSq) continue;

      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const len = Math.hypot(dx, dz);
      if (len < 0.1) continue;
      // Left normal of segment a->b
      const nx = -dz / len;
      const nz = dx / len;

      // Push direction points to the side of the road where the building's centroid sits
      const cSideDot = (cx - hit.cx) * nx + (cz - hit.cz) * nz;
      const side = cSideDot >= 0 ? 1 : -1;
      const outX = nx * side;
      const outZ = nz * side;
      const sideSw = side > 0 ? (r.sidewalkLeft ? r.sidewalkWidth : 0) : r.sidewalkRight ? r.sidewalkWidth : 0;
      const reqClear = halfW + sideSw + 0.45;

      // Signed distance from road centerline along the building's side normal
      const signedDist = (px - hit.cx) * outX + (pz - hit.cz) * outZ;
      const pen = reqClear - signedDist;
      if (pen > bestPen && pen < 11.0) {
        bestPen = pen;
        bestOutX = outX;
        bestOutZ = outZ;
      }
    }
    return { pen: bestPen, outX: bestOutX, outZ: bestOutZ };
  };

  // Phase 1: Up to 3 rigid-body push-back iterations (preserves exact building shape!)
  for (let iter = 0; iter < 3; iter++) {
    let bMinX = Infinity, bMaxX = -Infinity, bMinZ = Infinity, bMaxZ = -Infinity;
    for (const p of curOuter) {
      if (p.x < bMinX) bMinX = p.x;
      if (p.x > bMaxX) bMaxX = p.x;
      if (p.z < bMinZ) bMinZ = p.z;
      if (p.z > bMaxZ) bMaxZ = p.z;
    }
    const centroid = polygonCentroid(curOuter);

    let pushX = 0;
    let pushZ = 0;

    for (let ri = 0; ri < drivableRoads.length; ri++) {
      const box = roadBoxes[ri];
      if (bMaxX < box.minX || bMinX > box.maxX || bMaxZ < box.minZ || bMinZ > box.maxZ) continue;
      const r = drivableRoads[ri];

      let roadMaxPen = 0;
      let roadOutX = 0;
      let roadOutZ = 0;

      // Check every vertex and edge midpoint of the building footprint against this road
      const n = curOuter.length;
      for (let vi = 0; vi < n; vi++) {
        const p0 = curOuter[vi];
        const p1 = curOuter[(vi + 1) % n];

        const hV = evalRoadPenetration(p0.x, p0.z, centroid.x, centroid.z, r);
        if (hV.pen > roadMaxPen) {
          roadMaxPen = hV.pen;
          roadOutX = hV.outX;
          roadOutZ = hV.outZ;
        }
        const hM = evalRoadPenetration((p0.x + p1.x) * 0.5, (p0.z + p1.z) * 0.5, centroid.x, centroid.z, r);
        if (hM.pen > roadMaxPen) {
          roadMaxPen = hM.pen;
          roadOutX = hM.outX;
          roadOutZ = hM.outZ;
        }
      }

      if (roadMaxPen > 0.05) {
        pushX += roadOutX * roadMaxPen;
        pushZ += roadOutZ * roadMaxPen;
      }
    }

    const stepLen = Math.hypot(pushX, pushZ);
    if (stepLen < 0.04) break;

    const maxStep = Math.min(4.5, maxTotalShift - Math.hypot(totalShiftX, totalShiftZ));
    if (maxStep <= 0.04) break;
    const scale = stepLen > maxStep ? maxStep / stepLen : 1.0;
    const sx = pushX * scale;
    const sz = pushZ * scale;

    totalShiftX += sx;
    totalShiftZ += sz;
    for (const p of curOuter) {
      p.x += sx;
      p.z += sz;
    }
    for (const h of curHoles) {
      for (const p of h) {
        p.x += sx;
        p.z += sz;
      }
    }
  }

  // Phase 2: Safety corner trim for narrow buildings sandwiched between two opposing streets
  if (curHoles.length === 0) {
    let bMinX = Infinity, bMaxX = -Infinity, bMinZ = Infinity, bMaxZ = -Infinity;
    for (const p of curOuter) {
      if (p.x < bMinX) bMinX = p.x;
      if (p.x > bMaxX) bMaxX = p.x;
      if (p.z < bMinZ) bMinZ = p.z;
      if (p.z > bMaxZ) bMaxZ = p.z;
    }
    const centroid = polygonCentroid(curOuter);

    for (let vi = 0; vi < curOuter.length; vi++) {
      const v = curOuter[vi];
      let worstPen = 0;
      let worstOutX = 0;
      let worstOutZ = 0;

      for (let ri = 0; ri < drivableRoads.length; ri++) {
        const box = roadBoxes[ri];
        if (bMaxX < box.minX || bMinX > box.maxX || bMaxZ < box.minZ || bMinZ > box.maxZ) continue;
        const h = evalRoadPenetration(v.x, v.z, centroid.x, centroid.z, drivableRoads[ri]);
        if (h.pen > worstPen) {
          worstPen = h.pen;
          worstOutX = h.outX;
          worstOutZ = h.outZ;
        }
      }

      if (worstPen > 0.12) {
        const toCx = centroid.x - v.x;
        const toCz = centroid.z - v.z;
        const toCLen = Math.hypot(toCx, toCz);
        if (toCLen > 1.2) {
          const oldX = v.x;
          const oldZ = v.z;
          const pull = Math.min(worstPen, toCLen * 0.45);
          // Blend push normal with inward pull toward centroid so the vertex backs off cleanly
          const dirX = worstOutX * 0.65 + (toCx / toCLen) * 0.35;
          const dirZ = worstOutZ * 0.65 + (toCz / toCLen) * 0.35;
          const dLen = Math.hypot(dirX, dirZ) || 1;
          v.x += (dirX / dLen) * pull;
          v.z += (dirZ / dLen) * pull;
          if (polygonHasSelfIntersection(curOuter) || Math.abs(polygonAreaSigned(curOuter)) < 6) {
            v.x = oldX;
            v.z = oldZ;
          }
        }
      }
    }
  }

  return { outer: curOuter, holes: curHoles };
}

/** Expands a CCW building polygon outward along mitered vertex normals for overhanging extracted roof eaves. */
function expandPolygonOutward(outer: Vec2[], offset: number): Vec2[] {
  const n = outer.length;
  if (n < 3) return outer;
  const out: Vec2[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const prev = outer[(i - 1 + n) % n];
    const curr = outer[i];
    const next = outer[(i + 1) % n];

    const d1x = curr.x - prev.x;
    const d1z = curr.z - prev.z;
    const l1 = Math.hypot(d1x, d1z) || 1;
    const n1x = -d1z / l1;
    const n1z = d1x / l1;

    const d2x = next.x - curr.x;
    const d2z = next.z - curr.z;
    const l2 = Math.hypot(d2x, d2z) || 1;
    const n2x = -d2z / l2;
    const n2z = d2x / l2;

    const bx = n1x + n2x;
    const bz = n1z + n2z;
    const bl = Math.hypot(bx, bz);
    if (bl < 0.05) {
      out[i] = { x: curr.x + n2x * offset, z: curr.z + n2z * offset };
    } else {
      const ux = bx / bl;
      const uz = bz / bl;
      const cosHalf = Math.max(0.55, ux * n2x + uz * n2z);
      const miter = Math.min(1.42, 1 / cosHalf);
      out[i] = { x: curr.x + ux * offset * miter, z: curr.z + uz * offset * miter };
    }
  }
  return out;
}

/** Appends a flat concrete forecourt deck expanding around a big urban building footprint. */
function appendBuildingPlazaDeck(
  buf: GeoBatch,
  outer: Vec2[],
  padMeters: number,
  heightfield: Heightfield,
  surfaceMap?: WorldSurfaceMap
): void {
  const n = outer.length;
  if (n < 3) return;
  const centroid = polygonCentroid(outer);

  // Expand each vertex outward from centroid (safely clamped so it never climbs onto road asphalt)
  const expanded: Vec2[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const p = outer[i];
    const dx = p.x - centroid.x;
    const dz = p.z - centroid.z;
    const dist = Math.hypot(dx, dz) || 1;
    let chosenPad = padMeters;
    if (surfaceMap) {
      for (const frac of [1.0, 0.65, 0.35, 0.0]) {
        const tx = p.x + (dx / dist) * padMeters * frac;
        const tz = p.z + (dz / dist) * padMeters * frac;
        if (!(surfaceMap.getFlagsAt(tx, tz) & WorldSurfaceMap.FLAG_ROAD)) {
          chosenPad = padMeters * frac;
          break;
        }
      }
    }
    expanded[i] = { x: p.x + (dx / dist) * chosenPad, z: p.z + (dz / dist) * chosenPad };
  }

  const flat: number[] = [];
  for (const p of expanded) flat.push(p.x, p.z);
  const tris = earcut(flat, [], 2);
  if (tris.length === 0) return;

  const base = buf.pos.length / 3;
  for (const p of expanded) {
    const y = heightfield.getHeight(p.x, p.z) + 0.13;
    buf.pos.push(p.x, y, p.z);
    buf.norm.push(0, 1, 0);
    buf.uv.push(p.x * 0.25, p.z * 0.25);
    buf.col.push(0.95, 0.96, 0.98);
  }
  for (let t = 0; t < tris.length; t += 3) {
    buf.idx.push(base + tris[t], base + tris[t + 2], base + tris[t + 1]);
  }
}

/** Appends a clean paved concrete walkway / driveway apron connecting a building plaza to the nearest street. */
function appendPlazaRoadConnector(
  buf: GeoBatch,
  from: Vec2,
  to: Vec2,
  width: number,
  heightfield: Heightfield,
  surfaceMap?: WorldSurfaceMap
): void {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const len = Math.hypot(dx, dz);
  if (len < 2.5) return;
  const ux = dx / len;
  const uz = dz / len;
  const nx = -uz;
  const nz = ux;
  const halfW = width * 0.5;
  const steps = Math.max(2, Math.ceil(len / 3.0));

  for (let s = 0; s < steps; s++) {
    const t0 = s / steps;
    const t1 = (s + 1) / steps;
    const mx = from.x + dx * ((t0 + t1) * 0.5);
    const mz = from.z + dz * ((t0 + t1) * 0.5);
    if (surfaceMap && (surfaceMap.getFlagsAt(mx, mz) & WorldSurfaceMap.FLAG_ROAD)) {
      continue;
    }
    const ax = from.x + dx * t0;
    const az = from.z + dz * t0;
    const bx = from.x + dx * t1;
    const bz = from.z + dz * t1;

    const p0x = ax - nx * halfW;
    const p0z = az - nz * halfW;
    const p1x = ax + nx * halfW;
    const p1z = az + nz * halfW;
    const p2x = bx - nx * halfW;
    const p2z = bz - nz * halfW;
    const p3x = bx + nx * halfW;
    const p3z = bz + nz * halfW;

    const y0 = heightfield.getHeight(p0x, p0z) + 0.125;
    const y1 = heightfield.getHeight(p1x, p1z) + 0.125;
    const y2 = heightfield.getHeight(p2x, p2z) + 0.125;
    const y3 = heightfield.getHeight(p3x, p3z) + 0.125;

    const v = buf.pos.length / 3;
    buf.pos.push(
      p0x, y0, p0z,
      p1x, y1, p1z,
      p2x, y2, p2z,
      p3x, y3, p3z
    );
    for (let k = 0; k < 4; k++) {
      buf.norm.push(0, 1, 0);
      buf.col.push(0.92, 0.94, 0.96);
    }
    buf.uv.push(0, t0 * len * 0.25, width * 0.25, t0 * len * 0.25, 0, t1 * len * 0.25, width * 0.25, t1 * len * 0.25);
    // Upward +Y winding: (b-a)=+N, (c-a)=+F => (+N)x(+F) = +Y
    buf.idx.push(v, v + 1, v + 2, v + 1, v + 3, v + 2);
  }
}

/** Appends a closed 3D rectangular prism segment (used for front garden stone planter walls & hedges). */
function appendBoxSegment(
  buf: GeoBatch,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  yBot: number,
  yTop: number,
  thickness: number,
  r: number,
  g: number,
  b: number
): void {
  const dx = bx - ax;
  const dz = bz - az;
  const len = Math.hypot(dx, dz);
  if (len < 0.4) return;
  const ux = dx / len;
  const uz = dz / len;
  const nx = -uz;
  const nz = ux;
  const ht = thickness * 0.5;

  const pushFace = (
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    p3: [number, number, number],
    n: [number, number, number],
    uScale: number
  ) => {
    const v = buf.pos.length / 3;
    buf.pos.push(...p0, ...p1, ...p2, ...p3);
    for (let k = 0; k < 4; k++) {
      buf.norm.push(...n);
      buf.col.push(r, g, b);
    }
    buf.uv.push(0, 0, uScale, 0, uScale, 1, 0, 1);
    buf.idx.push(v, v + 1, v + 2, v, v + 2, v + 3);
  };

  const aLB: [number, number, number] = [ax + nx * ht, yBot, az + nz * ht];
  const bLB: [number, number, number] = [bx + nx * ht, yBot, bz + nz * ht];
  const bLT: [number, number, number] = [bx + nx * ht, yTop, bz + nz * ht];
  const aLT: [number, number, number] = [ax + nx * ht, yTop, az + nz * ht];
  const aRB: [number, number, number] = [ax - nx * ht, yBot, az - nz * ht];
  const bRB: [number, number, number] = [bx - nx * ht, yBot, bz - nz * ht];
  const bRT: [number, number, number] = [bx - nx * ht, yTop, bz - nz * ht];
  const aRT: [number, number, number] = [ax - nx * ht, yTop, az - nz * ht];

  pushFace(aLB, bLB, bLT, aLT, [nx, 0, nz], len * 0.5);
  pushFace(aRB, aRT, bRT, bRB, [-nx, 0, -nz], len * 0.5);
  pushFace(aLT, bLT, bRT, aRT, [0, 1, 0], len * 0.5);
  pushFace(aRB, bRB, bLB, aLB, [0, -1, 0], len * 0.5);
  pushFace(aRB, aLB, aLT, aRT, [-ux, 0, -uz], 0.5);
  pushFace(bLB, bRB, bRT, bLT, [ux, 0, uz], 0.5);
}

function batchToMesh(batch: GeoBatch, mat: THREE.Material, name: string): THREE.Mesh {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(batch.pos, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(batch.norm, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(batch.uv, 2));
  geom.setAttribute('color', new THREE.Float32BufferAttribute(batch.col, 3));
  geom.setIndex(batch.idx);
  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = name;
  return mesh;
}
