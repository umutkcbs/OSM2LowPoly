import * as THREE from 'three';
import { BuildingData, RoadSegmentData, ShopCategory, ShopData, Vec2 } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { WorldSurfaceMap } from './RoadMask';
import { distToSegmentSq, pointInPolygon, polygonCentroid } from '../utils/math';

export interface SmallBuildingDetailSpec {
  building: BuildingData;
  outer: Vec2[];
  baseGround: number;
  topY: number;
  wallColor: THREE.Color;
  roofColor: THREE.Color;
  isFlatRoof: boolean;
  isPitchedRoof: boolean;
  rng: () => number;
}

export interface SmallBuildingDetailsHandle {
  group: THREE.Group;
  setNightEmissive: (nightFactor: number) => void;
  dispose: () => void;
}

interface WallPlacement {
  x: number;
  y: number;
  z: number;
  yaw: number;
  sx: number;
  sy: number;
  sz: number;
  color: THREE.Color;
}

interface SignPlacement {
  x: number;
  y: number;
  z: number;
  yaw: number;
  width: number;
  label: string;
  category: ShopCategory;
}

interface ShopStyleInfo {
  bg: string;
  fg: string;
  awningA: string;
  awningB: string;
  defaultLabel: string;
  hasProduceStand: boolean;
}

const SHOP_STYLES: Record<ShopCategory, ShopStyleInfo> = {
  supermarket: {
    bg: '#0ea5e9',
    fg: '#ffffff',
    awningA: '#0284c7',
    awningB: '#f8fafc',
    defaultLabel: 'MARKET',
    hasProduceStand: true,
  },
  greengrocer: {
    bg: '#15803d',
    fg: '#fef9c3',
    awningA: '#16a34a',
    awningB: '#f8fafc',
    defaultLabel: 'MANAV',
    hasProduceStand: true,
  },
  bakery: {
    bg: '#92400e',
    fg: '#fef3c7',
    awningA: '#b45309',
    awningB: '#fffbeb',
    defaultLabel: 'BAKERY',
    hasProduceStand: false,
  },
  cafe: {
    bg: '#3f2e21',
    fg: '#fde68a',
    awningA: '#7c2d12',
    awningB: '#fef3c7',
    defaultLabel: 'CAFE',
    hasProduceStand: false,
  },
  pharmacy: {
    bg: '#dc2626',
    fg: '#ffffff',
    awningA: '#dc2626',
    awningB: '#ffffff',
    defaultLabel: 'ECZANE',
    hasProduceStand: false,
  },
  clothing: {
    bg: '#1e293b',
    fg: '#f8fafc',
    awningA: '#334155',
    awningB: '#f1f5f9',
    defaultLabel: 'BOUTIQUE',
    hasProduceStand: false,
  },
  hardware: {
    bg: '#c2410c',
    fg: '#ffffff',
    awningA: '#ea580c',
    awningB: '#f8fafc',
    defaultLabel: 'HARDWARE',
    hasProduceStand: false,
  },
  electronics: {
    bg: '#1d4ed8',
    fg: '#ffffff',
    awningA: '#1e40af',
    awningB: '#e2e8f0',
    defaultLabel: 'TECH SHOP',
    hasProduceStand: false,
  },
  barber: {
    bg: '#0f766e',
    fg: '#ffffff',
    awningA: '#0d9488',
    awningB: '#f8fafc',
    defaultLabel: 'SALON',
    hasProduceStand: false,
  },
  general: {
    bg: '#b91c1c',
    fg: '#ffffff',
    awningA: '#be123c',
    awningB: '#fff1f2',
    defaultLabel: 'SHOP',
    hasProduceStand: true,
  },
};

const FALLBACK_TOWN_SHOP_CATS: ShopCategory[] = [
  'supermarket',
  'greengrocer',
  'cafe',
  'bakery',
  'pharmacy',
  'clothing',
  'general',
  'barber',
];

/**
 * Builds 13 distinct, richly-detailed 3D architectural depth & street-level retail models
 * specifically calibrated for small/medium town buildings (1–4 floors):
 * 1. CantileveredStuccoBalcony (deep slab + solid stucco half-wall + top metal rail)
 * 2. RailingsApartmentBalcony (cantilevered terrace slab + open steel balustrade bars & posts)
 * 3. PitchedRoofDormer (projecting 3D attic gable dormer with mini-roof & window)
 * 4. RooftopTimberPergola (open-slat wooden rooftop terrace shade pergola)
 * 5. OsmGroundFloorShopfront (ground-floor illuminated retail display bay, framed entry & fascia)
 * 6. ShopBrandSignboard (3D fascia & perpendicular blade sign displaying real OSM shop name/brand)
 * 7. StripedShopAwning (angled striped fabric shop awning with valance & side arms)
 * 8. ShopDisplayStand (tiered wooden sidewalk market produce & goods display crates)
 * 9. WallAcUnit (exterior split-AC condenser unit with fan grille & wall bracket)
 * 10. RooftopSolarHeater (angled solar collector panel + horizontal pressurized hot-water tank)
 * 11. WindowFlowerBox (projecting windowsill planter with foliage & colorful blooms)
 * 12. FloorCorniceLedge (extruded horizontal floor stringcourse molding bands)
 * 13. StoneCourtyardWall (rustic fieldstone masonry lot wall with ivy hedge top)
 */
export function buildSmallBuildingDetails(
  specs: SmallBuildingDetailSpec[],
  shops: ShopData[],
  roads: RoadSegmentData[],
  heightfield: Heightfield,
  surfaceMap?: WorldSurfaceMap
): SmallBuildingDetailsHandle {
  const group = new THREE.Group();
  group.name = 'SmallBuildingDetails';

  const disposableGeos: THREE.BufferGeometry[] = [];
  const disposableMats: THREE.Material[] = [];
  const disposableTex: THREE.Texture[] = [];
  const trackGeo = <T extends THREE.BufferGeometry>(g: T): T => {
    disposableGeos.push(g);
    return g;
  };
  const trackMat = <T extends THREE.Material>(m: T): T => {
    disposableMats.push(m);
    return m;
  };

  if (specs.length === 0) {
    return { group, setNightEmissive: () => {}, dispose: () => {} };
  }

  const drivableRoads = roads.filter(
    (r) => r.type !== 'footway' && r.type !== 'track' && r.points.length >= 2
  );

  // Placement buckets for instanced 3D models
  const stuccoBalconies: WallPlacement[] = [];
  const railingBalconies: WallPlacement[] = [];
  const roofDormers: WallPlacement[] = [];
  const roofPergolas: WallPlacement[] = [];
  const shopfronts: WallPlacement[] = [];
  const shopSignboards: SignPlacement[] = [];
  const stripedAwnings: WallPlacement[] = [];
  const displayStands: WallPlacement[] = [];
  const acUnits: WallPlacement[] = [];
  const solarHeaters: WallPlacement[] = [];
  const flowerBoxes: WallPlacement[] = [];
  const corniceLedges: WallPlacement[] = [];
  const stoneWalls: WallPlacement[] = [];

  const isOnRoad = (x: number, z: number): boolean =>
    surfaceMap ? (surfaceMap.getFlagsAt(x, z) & WorldSurfaceMap.FLAG_ROAD) !== 0 : false;
  const isOnRoadOrSidewalk = (x: number, z: number): boolean =>
    surfaceMap
      ? (surfaceMap.getFlagsAt(x, z) & (WorldSurfaceMap.FLAG_ROAD | WorldSurfaceMap.FLAG_SIDEWALK)) !== 0
      : false;

  // Match each real OSM shop node to its nearest small building (within 15m or inside footprint)
  const buildingShops = new Map<string, ShopData[]>();
  const specMeta = specs.map((s) => ({
    spec: s,
    centroid: polygonCentroid(s.outer),
  }));

  for (const shop of shops) {
    let bestSpec: SmallBuildingDetailSpec | null = null;
    let bestDistSq = 15 * 15;
    for (const sm of specMeta) {
      if (pointInPolygon(shop.x, shop.z, sm.spec.outer)) {
        bestSpec = sm.spec;
        bestDistSq = 0;
        break;
      }
      const dSq = (sm.centroid.x - shop.x) ** 2 + (sm.centroid.z - shop.z) ** 2;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestSpec = sm.spec;
      }
    }
    if (bestSpec) {
      let arr = buildingShops.get(bestSpec.building.id);
      if (!arr) {
        arr = [];
        buildingShops.set(bestSpec.building.id, arr);
      }
      arr.push(shop);
    }
  }

  const balconyWarmTints = [
    new THREE.Color('#e8c78a'),
    new THREE.Color('#f0ece1'),
    new THREE.Color('#dfd6c5'),
    new THREE.Color('#e4c09b'),
    new THREE.Color('#d9dfe6'),
  ];

  for (const { spec, centroid } of specMeta) {
    const { building: b, outer, topY, wallColor, roofColor, isFlatRoof, isPitchedRoof, rng } = spec;
    const matchedShops = buildingShops.get(b.id) ?? [];

    // Measure proximity to nearest drivable road to identify street-facing facades
    let nearestRoad: RoadSegmentData | null = null;
    let nearestRoadPt: Vec2 | null = null;
    let nearestRoadDistSq = 28 * 28;
    for (const r of drivableRoads) {
      for (let i = 0; i < r.points.length - 1; i++) {
        const h = distToSegmentSq(centroid.x, centroid.z, r.points[i].x, r.points[i].z, r.points[i + 1].x, r.points[i + 1].z);
        if (h.distSq < nearestRoadDistSq) {
          nearestRoadDistSq = h.distSq;
          nearestRoad = r;
          nearestRoadPt = { x: h.cx, z: h.cz };
        }
      }
    }

    const isNearMainStreet =
      nearestRoad !== null &&
      nearestRoadDistSq < 22 * 22 &&
      (nearestRoad.type === 'primary' ||
        nearestRoad.type === 'secondary' ||
        nearestRoad.type === 'tertiary' ||
        nearestRoad.width >= 6.8);

    // Choose building architectural flavor
    const useSolidStuccoBalcony = rng() < 0.56;
    const balconyTint = wallColor.clone().lerp(balconyWarmTints[Math.floor(rng() * balconyWarmTints.length)], 0.55);
    const hasStreetShops = matchedShops.length > 0 || (isNearMainStreet && b.height >= 5.2 && rng() < 0.58);
    const hasStoneGardenWall = !hasStreetShops && nearestRoad !== null && nearestRoadDistSq < 24 * 24 && rng() < 0.62;
    const fallbackCategory = FALLBACK_TOWN_SHOP_CATS[Math.floor(rng() * FALLBACK_TOWN_SHOP_CATS.length)];

    // Determine usable upper floors (floor height ~3.2m)
    const floorH = 3.2;
    const numFloors = Math.max(1, Math.round(b.height / floorH));
    let shopCursor = 0;

    for (let i = 0; i < outer.length; i++) {
      const a = outer[i];
      const c = outer[(i + 1) % outer.length];
      const dx = c.x - a.x;
      const dz = c.z - a.z;
      const edgeLen = Math.hypot(dx, dz);
      if (edgeLen < 3.4) continue;

      const nx = -dz / edgeLen;
      const nz = dx / edgeLen;
      const yaw = Math.atan2(nx, nz);
      const midX = (a.x + c.x) * 0.5;
      const midZ = (a.z + c.z) * 0.5;
      // Align all wall-mounted floors/balconies/shops cleanly with the building's above-ground floorZeroY!
      const groundY = spec.baseGround;

      // Check if this facade faces the nearest street
      let facesRoad = false;
      if (nearestRoadPt) {
        const toRx = nearestRoadPt.x - midX;
        const toRz = nearestRoadPt.z - midZ;
        const toRLen = Math.hypot(toRx, toRz) || 1;
        facesRoad = (toRx / toRLen) * nx + (toRz / toRLen) * nz > 0.35;
      }

      // Skip protruding elements if they would poke directly into road asphalt
      const probeX = midX + nx * 1.45;
      const probeZ = midZ + nz * 1.45;
      const clearOfRoad = !isOnRoad(probeX, probeZ);

      // --- Model 12: FloorCorniceLedge (horizontal floor molding ledges on multi-story facades) ---
      if (numFloors >= 2 && edgeLen >= 4.2) {
        for (let fl = 1; fl < numFloors; fl++) {
          const fy = groundY + fl * floorH;
          if (fy > topY - 0.8) break;
          corniceLedges.push({
            x: midX,
            y: fy,
            z: midZ,
            yaw,
            sx: edgeLen + 0.16,
            sy: 0.22,
            sz: 0.26,
            color: balconyTint,
          });
        }
      }

      // --- Models 5, 6, 7, 8: Ground-floor OSM Shops, Brand Signboards, Striped Awnings & Display Stands ---
      if (hasStreetShops && facesRoad && edgeLen >= 4.8 && b.height >= 4.5) {
        const shopCount = Math.min(2, Math.max(1, Math.floor(edgeLen / 7.5)));
        const baySpan = (edgeLen - 0.9) / shopCount;

        for (let sb = 0; sb < shopCount; sb++) {
          const frac = (sb + 0.5) / shopCount;
          const bx = a.x + dx * (0.06 + frac * 0.88);
          const bz = a.z + dz * (0.06 + frac * 0.88);
          const by = groundY;
          const bayW = Math.min(6.4, Math.max(3.6, baySpan * 0.86));

          const realShop = matchedShops.length > 0 ? matchedShops[shopCursor % matchedShops.length] : null;
          shopCursor++;
          const cat: ShopCategory = realShop ? realShop.category : fallbackCategory;
          const styleInfo = SHOP_STYLES[cat];
          const label = (realShop?.brand || realShop?.name || styleInfo.defaultLabel).trim().slice(0, 18);

          // Model 5: OsmGroundFloorShopfront
          shopfronts.push({
            x: bx,
            y: by,
            z: bz,
            yaw,
            sx: bayW,
            sy: 3.15,
            sz: 1,
            color: new THREE.Color(styleInfo.bg),
          });

          // Model 6: ShopBrandSignboard (with real OSM shop name/brand canvas texture!)
          if (shopSignboards.length < 75) {
            shopSignboards.push({
              x: bx,
              y: by + 3.22,
              z: bz,
              yaw,
              width: Math.min(bayW * 0.88, 4.8),
              label,
              category: cat,
            });
          }

          // Model 7: StripedShopAwning projecting over sidewalk
          if (clearOfRoad && !isOnRoad(bx + nx * 1.9, bz + nz * 1.9)) {
            stripedAwnings.push({
              x: bx,
              y: by + 2.86,
              z: bz,
              yaw,
              sx: bayW * 0.92,
              sy: 1,
              sz: 1.55,
              color: new THREE.Color(styleInfo.awningA),
            });

            // Model 8: ShopDisplayStand (tiered produce/market display stand outside markets & greengrocers)
            if (styleInfo.hasProduceStand && !isOnRoadOrSidewalk(bx + nx * 1.15, bz + nz * 1.15) && rng() < 0.72) {
              const offsetAlong = (sb % 2 === 0 ? 1 : -1) * Math.min(1.4, bayW * 0.28);
              const sx = bx + (dx / edgeLen) * offsetAlong + nx * 0.72;
              const sz = bz + (dz / edgeLen) * offsetAlong + nz * 0.72;
              if (!isOnRoadOrSidewalk(sx, sz)) {
                displayStands.push({
                  x: sx,
                  y: heightfield.getHeight(sx, sz),
                  z: sz,
                  yaw,
                  sx: 1.55,
                  sy: 1,
                  sz: 1,
                  color: new THREE.Color('#b45309'),
                });
              }
            }
          }
        }
      } else if (hasStoneGardenWall && facesRoad && edgeLen >= 5.0) {
        // --- Model 13: StoneCourtyardWall (rustic fieldstone residential lot wall with ivy hedge) ---
        const wallOff = 1.65;
        const wx = midX + nx * wallOff;
        const wz = midZ + nz * wallOff;
        if (
          !isOnRoadOrSidewalk(wx, wz) &&
          !isOnRoadOrSidewalk(wx + nx * 0.45, wz + nz * 0.45) &&
          !isOnRoadOrSidewalk(a.x + nx * wallOff, a.z + nz * wallOff) &&
          !isOnRoadOrSidewalk(c.x + nx * wallOff, c.z + nz * wallOff)
        ) {
          stoneWalls.push({
            x: wx,
            y: heightfield.getHeight(wx, wz),
            z: wz,
            yaw,
            sx: Math.max(3.6, edgeLen - 1.2),
            sy: 1.0,
            sz: 1,
            color: new THREE.Color('#9c9488'),
          });
        }
      }

      // --- Models 1 & 2: CantileveredStuccoBalcony & RailingsApartmentBalcony on upper floors ---
      if (numFloors >= 2 && clearOfRoad && (facesRoad || rng() < 0.58)) {
        const balcCols = Math.min(3, Math.max(1, Math.floor(edgeLen / 5.2)));
        const balcW = Math.min(4.6, Math.max(2.4, (edgeLen / balcCols) * 0.68));

        for (let fl = 1; fl < numFloors; fl++) {
          const fy = groundY + fl * floorH;
          if (fy > topY - 1.7) break;

          for (let col = 0; col < balcCols; col++) {
            const frac = (col + 0.5) / balcCols;
            const bx = a.x + dx * (0.08 + frac * 0.84);
            const bz = a.z + dz * (0.08 + frac * 0.84);
            if (isOnRoad(bx + nx * 1.4, bz + nz * 1.4)) continue;

            const placement: WallPlacement = {
              x: bx,
              y: fy,
              z: bz,
              yaw,
              sx: balcW,
              sy: 1,
              sz: 1.15,
              color: balconyTint,
            };
            if (useSolidStuccoBalcony) stuccoBalconies.push(placement);
            else railingBalconies.push(placement);

            // Model 9: WallAcUnit mounted right beside some balconies!
            if (col === 0 && rng() < 0.52) {
              const acOff = balcW * 0.5 + 0.42;
              if (edgeLen > balcW + 1.2) {
                acUnits.push({
                  x: bx + (dx / edgeLen) * acOff,
                  y: fy + 1.95,
                  z: bz + (dz / edgeLen) * acOff,
                  yaw,
                  sx: 1,
                  sy: 1,
                  sz: 1,
                  color: new THREE.Color('#e2e8f0'),
                });
              }
            }
          }
        }
      } else if (edgeLen >= 4.2 && clearOfRoad && rng() < 0.65) {
        // --- Model 11: WindowFlowerBox under windows on 1-story houses or side facades without balconies ---
        const boxCount = Math.min(3, Math.max(1, Math.floor(edgeLen / 3.8)));
        const boxY = groundY + (hasStreetShops && facesRoad ? 4.2 : 1.55);
        if (boxY < topY - 0.9) {
          for (let k = 0; k < boxCount; k++) {
            const frac = (k + 0.5) / boxCount;
            flowerBoxes.push({
              x: a.x + dx * frac,
              y: boxY,
              z: a.z + dz * frac,
              yaw,
              sx: 1.25,
              sy: 1,
              sz: 1,
              color: new THREE.Color(k % 2 === 0 ? '#e11d48' : '#f97316'),
            });
          }
        }
      }

      // --- Model 3: PitchedRoofDormer extracted out of pitched roofs on front/longest facades ---
      if (isPitchedRoof && facesRoad && edgeLen >= 6.8 && b.roofHeight >= 1.6 && rng() < 0.52) {
        roofDormers.push({
          x: midX - nx * 0.55,
          y: topY + 0.15,
          z: midZ - nz * 0.55,
          yaw,
          sx: Math.min(2.6, edgeLen * 0.28),
          sy: Math.min(1.65, b.roofHeight * 0.72),
          sz: 1.35,
          color: roofColor,
        });
      }
    }

    // --- Model 4: RooftopTimberPergola on flat/terrace roofs of small buildings ---
    if (isFlatRoof && b.height >= 4.5 && rng() < 0.45) {
      const a = outer[0];
      const c = outer[1];
      const yaw = Math.atan2(-(c.z - a.z), c.x - a.x);
      roofPergolas.push({
        x: centroid.x,
        y: topY,
        z: centroid.z,
        yaw,
        sx: 3.4 + rng() * 1.4,
        sy: 2.35,
        sz: 2.8 + rng() * 1.0,
        color: new THREE.Color('#7c4a26'),
      });
    }

    // --- Model 10: RooftopSolarHeater (signature Mediterranean small-town rooftop detail!) ---
    if (b.height >= 4.0 && rng() < 0.62) {
      const roofBaseY = isFlatRoof ? topY : topY + b.roofHeight * 0.42;
      const offX = (rng() - 0.5) * 1.6;
      const offZ = (rng() - 0.5) * 1.6;
      solarHeaters.push({
        x: centroid.x + offX,
        y: roofBaseY,
        z: centroid.z + offZ,
        yaw: (rng() - 0.5) * 0.5, // generally south-facing
        sx: 1,
        sy: 1,
        sz: 1,
        color: new THREE.Color('#f1f5f9'),
      });
    }
  }

  // =========================================================================
  // SHARED MATERIALS
  // =========================================================================
  const stuccoMat = trackMat(new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.86, metalness: 0.03 }));
  const darkSteelMat = trackMat(new THREE.MeshStandardMaterial({ color: '#242c37', roughness: 0.42, metalness: 0.72 }));
  const lightMetalMat = trackMat(new THREE.MeshStandardMaterial({ color: '#dce3ec', roughness: 0.46, metalness: 0.45 }));
  const timberMat = trackMat(new THREE.MeshStandardMaterial({ color: '#784826', roughness: 0.84, metalness: 0.04 }));
  const terracottaMat = trackMat(new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.84, metalness: 0.04 }));
  const solarGlassMat = trackMat(new THREE.MeshStandardMaterial({ color: '#172554', roughness: 0.16, metalness: 0.72 }));
  const foliageMat = trackMat(new THREE.MeshStandardMaterial({ color: '#2d6a2e', roughness: 0.9 }));
  const stoneWallMat = trackMat(new THREE.MeshStandardMaterial({ color: '#9c9385', roughness: 0.94, metalness: 0.02 }));
  const flowerMat = trackMat(new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.75 }));

  // Realistic dark-tinted reflective shop glass with dark interior shelves, stocked products & subtle warm lighting
  const shopTexSet = createDarkShopInteriorTextures();
  disposableTex.push(shopTexSet.map, shopTexSet.emissiveMap);
  const shopGlassMat = trackMat(
    new THREE.MeshStandardMaterial({
      map: shopTexSet.map,
      emissiveMap: shopTexSet.emissiveMap,
      emissive: new THREE.Color('#ffd394'),
      emissiveIntensity: 0.25,
      roughness: 0.12,
      metalness: 0.68,
    })
  );
  const dormerGlassMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#15202e',
      emissive: new THREE.Color('#c89c5e'),
      emissiveIntensity: 0.06,
      roughness: 0.14,
      metalness: 0.72,
    })
  );
  const shopFasciaMat = trackMat(new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.48, metalness: 0.15 }));
  const stripedAwningTex = createStripedAwningTexture();
  disposableTex.push(stripedAwningTex);
  const stripedAwningMat = trackMat(
    new THREE.MeshStandardMaterial({
      map: stripedAwningTex,
      color: '#ffffff',
      roughness: 0.82,
      metalness: 0.02,
      side: THREE.DoubleSide,
    })
  );

  // Helper to emit multi-part instanced models cleanly
  const dummy = new THREE.Object3D();
  const emitInstancedModel = (
    name: string,
    items: WallPlacement[],
    parts: Array<{ geo: THREE.BufferGeometry; mat: THREE.Material; tinted?: boolean; castShadow?: boolean }>
  ) => {
    if (items.length === 0) return;
    const count = items.length;
    for (let pi = 0; pi < parts.length; pi++) {
      const p = parts[pi];
      const inst = new THREE.InstancedMesh(p.geo, p.mat, count);
      for (let i = 0; i < count; i++) {
        const it = items[i];
        dummy.position.set(it.x, it.y, it.z);
        dummy.rotation.set(0, it.yaw, 0);
        dummy.scale.set(it.sx, it.sy, it.sz);
        dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
        if (p.tinted) inst.setColorAt(i, it.color);
      }
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      inst.castShadow = p.castShadow !== false;
      inst.receiveShadow = true;
      inst.name = `${name}_p${pi}`;
      group.add(inst);
    }
  };

  // --- 1. CantileveredStuccoBalcony ---
  if (stuccoBalconies.length > 0) {
    const slab = trackGeo(new THREE.BoxGeometry(1, 0.22, 1));
    slab.translate(0, -0.05, 0.5);
    const frontWall = trackGeo(new THREE.BoxGeometry(1, 0.92, 0.14));
    frontWall.translate(0, 0.5, 0.93);
    const leftWall = trackGeo(new THREE.BoxGeometry(0.14, 0.92, 0.92));
    leftWall.translate(-0.43, 0.5, 0.46);
    const rightWall = trackGeo(new THREE.BoxGeometry(0.14, 0.92, 0.92));
    rightWall.translate(0.43, 0.5, 0.46);
    const topRail = trackGeo(new THREE.BoxGeometry(1.02, 0.06, 0.08));
    topRail.translate(0, 1.04, 0.94);

    emitInstancedModel('CantileveredStuccoBalcony', stuccoBalconies, [
      { geo: slab, mat: stuccoMat, tinted: true },
      { geo: frontWall, mat: stuccoMat, tinted: true },
      { geo: leftWall, mat: stuccoMat, tinted: true },
      { geo: rightWall, mat: stuccoMat, tinted: true },
      { geo: topRail, mat: darkSteelMat },
    ]);
  }

  // --- 2. RailingsApartmentBalcony ---
  if (railingBalconies.length > 0) {
    const deck = trackGeo(new THREE.BoxGeometry(1, 0.2, 1));
    deck.translate(0, -0.04, 0.5);
    const railTop = trackGeo(new THREE.BoxGeometry(1, 0.055, 0.06));
    railTop.translate(0, 1.0, 0.96);
    const railMid = trackGeo(new THREE.BoxGeometry(1, 0.04, 0.045));
    railMid.translate(0, 0.65, 0.96);
    const railLow = trackGeo(new THREE.BoxGeometry(1, 0.04, 0.045));
    railLow.translate(0, 0.32, 0.96);
    const sideRailL = trackGeo(new THREE.BoxGeometry(0.055, 0.055, 0.96));
    sideRailL.translate(-0.48, 1.0, 0.48);
    const sideRailR = trackGeo(new THREE.BoxGeometry(0.055, 0.055, 0.96));
    sideRailR.translate(0.48, 1.0, 0.48);
    const postL = trackGeo(new THREE.BoxGeometry(0.06, 1.02, 0.06));
    postL.translate(-0.48, 0.5, 0.96);
    const postC = trackGeo(new THREE.BoxGeometry(0.05, 1.02, 0.05));
    postC.translate(0, 0.5, 0.96);
    const postR = trackGeo(new THREE.BoxGeometry(0.06, 1.02, 0.06));
    postR.translate(0.48, 0.5, 0.96);

    emitInstancedModel('RailingsApartmentBalcony', railingBalconies, [
      { geo: deck, mat: stuccoMat, tinted: true },
      { geo: railTop, mat: darkSteelMat },
      { geo: railMid, mat: darkSteelMat },
      { geo: railLow, mat: darkSteelMat },
      { geo: sideRailL, mat: darkSteelMat },
      { geo: sideRailR, mat: darkSteelMat },
      { geo: postL, mat: darkSteelMat },
      { geo: postC, mat: darkSteelMat },
      { geo: postR, mat: darkSteelMat },
    ]);
  }

  // --- 3. PitchedRoofDormer ---
  if (roofDormers.length > 0) {
    const body = trackGeo(new THREE.BoxGeometry(1, 0.72, 1));
    body.translate(0, 0.36, 0.5);
    const win = trackGeo(new THREE.BoxGeometry(0.62, 0.48, 0.08));
    win.translate(0, 0.4, 1.0);
    // Triangular prism gable rooflet
    const gableShape = new THREE.Shape();
    gableShape.moveTo(-0.62, 0);
    gableShape.lineTo(0.62, 0);
    gableShape.lineTo(0, 0.42);
    gableShape.closePath();
    const gableRoof = trackGeo(new THREE.ExtrudeGeometry(gableShape, { depth: 1.18, bevelEnabled: false }));
    gableRoof.translate(0, 0.68, -0.04);

    emitInstancedModel('PitchedRoofDormer', roofDormers, [
      { geo: body, mat: stuccoMat },
      { geo: win, mat: dormerGlassMat, castShadow: false },
      { geo: gableRoof, mat: terracottaMat, tinted: true },
    ]);
  }

  // --- 4. RooftopTimberPergola ---
  if (roofPergolas.length > 0) {
    const postFL = trackGeo(new THREE.BoxGeometry(0.06, 1, 0.06));
    postFL.translate(-0.46, 0.5, 0.46);
    const postFR = trackGeo(new THREE.BoxGeometry(0.06, 1, 0.06));
    postFR.translate(0.46, 0.5, 0.46);
    const postBL = trackGeo(new THREE.BoxGeometry(0.06, 1, 0.06));
    postBL.translate(-0.46, 0.5, -0.46);
    const postBR = trackGeo(new THREE.BoxGeometry(0.06, 1, 0.06));
    postBR.translate(0.46, 0.5, -0.46);
    const beamF = trackGeo(new THREE.BoxGeometry(1.06, 0.08, 0.08));
    beamF.translate(0, 1.0, 0.46);
    const beamB = trackGeo(new THREE.BoxGeometry(1.06, 0.08, 0.08));
    beamB.translate(0, 1.0, -0.46);
    const slats: THREE.BufferGeometry[] = [];
    for (let s = 0; s < 5; s++) {
      const slat = trackGeo(new THREE.BoxGeometry(0.07, 0.05, 1.08));
      slat.translate(-0.4 + s * 0.2, 1.06, 0);
      slats.push(slat);
    }

    emitInstancedModel('RooftopTimberPergola', roofPergolas, [
      { geo: postFL, mat: timberMat },
      { geo: postFR, mat: timberMat },
      { geo: postBL, mat: timberMat },
      { geo: postBR, mat: timberMat },
      { geo: beamF, mat: timberMat },
      { geo: beamB, mat: timberMat },
      ...slats.map((geo) => ({ geo, mat: timberMat })),
    ]);
  }

  // --- 5. OsmGroundFloorShopfront ---
  if (shopfronts.length > 0) {
    const frameBack = trackGeo(new THREE.BoxGeometry(1, 1, 0.16));
    frameBack.translate(0, 0.5, 0.08);
    // Main smoked-glass retail display window with dark interior shelves & products
    const glassPane = trackGeo(new THREE.BoxGeometry(0.92, 0.74, 0.06));
    glassPane.translate(0, 0.49, 0.14);
    // Bottom kick-plate plinth + vertical aluminum mullions for crisp 3D depth
    const kickPlinth = trackGeo(new THREE.BoxGeometry(0.98, 0.13, 0.19));
    kickPlinth.translate(0, 0.065, 0.095);
    const mullionL = trackGeo(new THREE.BoxGeometry(0.035, 0.78, 0.09));
    mullionL.translate(-0.18, 0.49, 0.15);
    const mullionR = trackGeo(new THREE.BoxGeometry(0.035, 0.78, 0.09));
    mullionR.translate(0.14, 0.49, 0.15);
    // Framed dark-glass shop entrance door on right bay + metallic pull handle
    const doorOuterFrame = trackGeo(new THREE.BoxGeometry(0.26, 0.76, 0.1));
    doorOuterFrame.translate(0.31, 0.41, 0.15);
    const doorGlass = trackGeo(new THREE.BoxGeometry(0.2, 0.64, 0.07));
    doorGlass.translate(0.31, 0.43, 0.175);
    const doorHandle = trackGeo(new THREE.BoxGeometry(0.022, 0.18, 0.05));
    doorHandle.translate(0.235, 0.4, 0.215);
    const fascia = trackGeo(new THREE.BoxGeometry(1.02, 0.18, 0.22));
    fascia.translate(0, 0.94, 0.12);

    emitInstancedModel('OsmGroundFloorShopfront', shopfronts, [
      { geo: frameBack, mat: darkSteelMat },
      { geo: glassPane, mat: shopGlassMat, castShadow: false },
      { geo: kickPlinth, mat: darkSteelMat },
      { geo: mullionL, mat: darkSteelMat },
      { geo: mullionR, mat: darkSteelMat },
      { geo: doorOuterFrame, mat: darkSteelMat },
      { geo: doorGlass, mat: shopGlassMat, castShadow: false },
      { geo: doorHandle, mat: lightMetalMat, castShadow: false },
      { geo: fascia, mat: shopFasciaMat, tinted: true },
    ]);
  }

  // --- 6. ShopBrandSignboard (real OSM shop name/brand textures + blade signs!) ---
  if (shopSignboards.length > 0) {
    const signTexCache = new Map<string, THREE.MeshStandardMaterial>();
    const signBoxGeo = trackGeo(new THREE.BoxGeometry(1, 0.64, 0.18));
    const signFaceGeo = trackGeo(new THREE.PlaneGeometry(0.96, 0.58));
    const bladeGeo = trackGeo(new THREE.BoxGeometry(0.07, 0.52, 0.72));

    for (const sb of shopSignboards) {
      const cacheKey = `${sb.category}:${sb.label}`;
      let faceMat = signTexCache.get(cacheKey);
      if (!faceMat) {
        const styleInfo = SHOP_STYLES[sb.category];
        const tex = createShopSignTexture(sb.label, styleInfo.bg, styleInfo.fg);
        disposableTex.push(tex);
        faceMat = trackMat(
          new THREE.MeshStandardMaterial({
            map: tex,
            emissiveMap: tex,
            emissive: new THREE.Color('#ffffff'),
            emissiveIntensity: 0.18,
            roughness: 0.36,
          })
        );
        signTexCache.set(cacheKey, faceMat);
      }

      const holder = new THREE.Group();
      holder.name = 'ShopBrandSignboard';
      holder.position.set(sb.x, sb.y, sb.z);
      holder.rotation.y = sb.yaw;

      const box = new THREE.Mesh(signBoxGeo, darkSteelMat);
      box.scale.set(sb.width, 1, 1);
      box.position.set(0, 0, 0.16);
      box.castShadow = true;
      holder.add(box);

      const face = new THREE.Mesh(signFaceGeo, faceMat);
      face.scale.set(sb.width, 1, 1);
      face.position.set(0, 0, 0.258);
      holder.add(face);

      // Projecting perpendicular blade sign on left corner of signboard (like A-101 sign in Beldibi Cd.!)
      const blade = new THREE.Mesh(bladeGeo, faceMat);
      blade.position.set(-sb.width * 0.48, -0.05, 0.48);
      blade.castShadow = true;
      holder.add(blade);

      group.add(holder);
    }
  }

  // --- 7. StripedShopAwning ---
  if (stripedAwnings.length > 0) {
    const slopeCanopy = trackGeo(new THREE.BoxGeometry(1, 0.06, 1));
    slopeCanopy.rotateX(0.32);
    slopeCanopy.translate(0, -0.14, 0.5);
    const valance = trackGeo(new THREE.BoxGeometry(1, 0.22, 0.05));
    valance.translate(0, -0.36, 0.96);
    const armL = trackGeo(new THREE.BoxGeometry(0.05, 0.05, 0.95));
    armL.rotateX(0.32);
    armL.translate(-0.45, -0.2, 0.46);
    const armR = trackGeo(new THREE.BoxGeometry(0.05, 0.05, 0.95));
    armR.rotateX(0.32);
    armR.translate(0.45, -0.2, 0.46);

    emitInstancedModel('StripedShopAwning', stripedAwnings, [
      { geo: slopeCanopy, mat: stripedAwningMat, tinted: true },
      { geo: valance, mat: stripedAwningMat, tinted: true },
      { geo: armL, mat: darkSteelMat },
      { geo: armR, mat: darkSteelMat },
    ]);
  }

  // --- 8. ShopDisplayStand ---
  if (displayStands.length > 0) {
    const rackBase = trackGeo(new THREE.BoxGeometry(1, 0.72, 0.65));
    rackBase.translate(0, 0.36, 0);
    const crateA = trackGeo(new THREE.BoxGeometry(0.3, 0.22, 0.46));
    crateA.rotateX(0.28);
    crateA.translate(-0.32, 0.82, 0.02);
    const crateB = trackGeo(new THREE.BoxGeometry(0.3, 0.22, 0.46));
    crateB.rotateX(0.28);
    crateB.translate(0, 0.82, 0.02);
    const crateC = trackGeo(new THREE.BoxGeometry(0.3, 0.22, 0.46));
    crateC.rotateX(0.28);
    crateC.translate(0.32, 0.82, 0.02);

    const produceOrangeMat = trackMat(new THREE.MeshStandardMaterial({ color: '#ea580c', roughness: 0.78 }));
    const produceRedMat = trackMat(new THREE.MeshStandardMaterial({ color: '#dc2626', roughness: 0.78 }));
    const produceGreenMat = trackMat(new THREE.MeshStandardMaterial({ color: '#16a34a', roughness: 0.78 }));

    emitInstancedModel('ShopDisplayStand', displayStands, [
      { geo: rackBase, mat: timberMat },
      { geo: crateA, mat: produceOrangeMat },
      { geo: crateB, mat: produceGreenMat },
      { geo: crateC, mat: produceRedMat },
    ]);
  }

  // --- 9. WallAcUnit ---
  if (acUnits.length > 0) {
    const acBox = trackGeo(new THREE.BoxGeometry(0.78, 0.54, 0.3));
    acBox.translate(0, 0, 0.18);
    const acFan = trackGeo(new THREE.CylinderGeometry(0.18, 0.18, 0.05, 12));
    acFan.rotateX(Math.PI * 0.5);
    acFan.translate(-0.12, 0, 0.32);
    const bracketL = trackGeo(new THREE.BoxGeometry(0.05, 0.36, 0.32));
    bracketL.translate(-0.28, -0.22, 0.16);
    const bracketR = trackGeo(new THREE.BoxGeometry(0.05, 0.36, 0.32));
    bracketR.translate(0.28, -0.22, 0.16);

    emitInstancedModel('WallAcUnit', acUnits, [
      { geo: acBox, mat: lightMetalMat },
      { geo: acFan, mat: darkSteelMat, castShadow: false },
      { geo: bracketL, mat: darkSteelMat },
      { geo: bracketR, mat: darkSteelMat },
    ]);
  }

  // --- 10. RooftopSolarHeater ---
  if (solarHeaters.length > 0) {
    const panelFrame = trackGeo(new THREE.BoxGeometry(1.7, 0.08, 1.35));
    panelFrame.rotateX(0.48);
    panelFrame.translate(0, 0.68, 0.25);
    const panelGlass = trackGeo(new THREE.BoxGeometry(1.56, 0.09, 1.22));
    panelGlass.rotateX(0.48);
    panelGlass.translate(0, 0.7, 0.25);
    const hotTank = trackGeo(new THREE.CylinderGeometry(0.24, 0.24, 1.55, 12));
    hotTank.rotateZ(Math.PI * 0.5);
    hotTank.translate(0, 1.32, -0.35);
    const standLegL = trackGeo(new THREE.BoxGeometry(0.06, 1.15, 0.06));
    standLegL.translate(-0.62, 0.58, -0.35);
    const standLegR = trackGeo(new THREE.BoxGeometry(0.06, 1.15, 0.06));
    standLegR.translate(0.62, 0.58, -0.35);

    emitInstancedModel('RooftopSolarHeater', solarHeaters, [
      { geo: panelFrame, mat: darkSteelMat },
      { geo: panelGlass, mat: solarGlassMat },
      { geo: hotTank, mat: lightMetalMat },
      { geo: standLegL, mat: darkSteelMat },
      { geo: standLegR, mat: darkSteelMat },
    ]);
  }

  // --- 11. WindowFlowerBox ---
  if (flowerBoxes.length > 0) {
    const trough = trackGeo(new THREE.BoxGeometry(1, 0.22, 0.28));
    trough.translate(0, 0, 0.16);
    const leafPad = trackGeo(new THREE.BoxGeometry(0.92, 0.14, 0.24));
    leafPad.translate(0, 0.16, 0.17);
    const blooms = trackGeo(new THREE.BoxGeometry(0.84, 0.1, 0.2));
    blooms.translate(0, 0.24, 0.18);

    emitInstancedModel('WindowFlowerBox', flowerBoxes, [
      { geo: trough, mat: stuccoMat },
      { geo: leafPad, mat: foliageMat },
      { geo: blooms, mat: flowerMat, tinted: true, castShadow: false },
    ]);
  }

  // --- 12. FloorCorniceLedge ---
  if (corniceLedges.length > 0) {
    const ledge = trackGeo(new THREE.BoxGeometry(1, 1, 1));
    ledge.translate(0, 0, 0.45);
    emitInstancedModel('FloorCorniceLedge', corniceLedges, [
      { geo: ledge, mat: stuccoMat, tinted: true, castShadow: false },
    ]);
  }

  // --- 13. StoneCourtyardWall ---
  if (stoneWalls.length > 0) {
    const stoneBase = trackGeo(new THREE.BoxGeometry(1, 1.05, 0.48));
    stoneBase.translate(0, 0.42, 0);
    const capSlab = trackGeo(new THREE.BoxGeometry(1.02, 0.1, 0.56));
    capSlab.translate(0, 0.98, 0);
    const ivyHedge = trackGeo(new THREE.BoxGeometry(0.96, 0.65, 0.58));
    ivyHedge.translate(0, 1.32, 0);

    emitInstancedModel('StoneCourtyardWall', stoneWalls, [
      { geo: stoneBase, mat: stoneWallMat },
      { geo: capSlab, mat: stuccoMat },
      { geo: ivyHedge, mat: foliageMat },
    ]);
  }

  return {
    group,
    setNightEmissive(nightFactor: number) {
      shopGlassMat.emissiveIntensity = 0.24 + nightFactor * 0.95;
      dormerGlassMat.emissiveIntensity = 0.04 + nightFactor * 0.42;
    },
    dispose() {
      disposableGeos.forEach((g) => g.dispose());
      disposableMats.forEach((m) => m.dispose());
      disposableTex.forEach((t) => t.dispose());
    },
  };
}

/**
 * Generates a dark smoked-glass storefront texture set (color + selective emissive map)
 * depicting recessed dark retail shelves, stocked dark products/bottles/boxes, hanging pendant lights,
 * aluminum window mullions, and subtle glossy glass reflections so shopfronts never look plain white.
 */
export function createDarkShopInteriorTextures(): {
  map: THREE.CanvasTexture;
  emissiveMap: THREE.CanvasTexture;
} {
  const w = 512;
  const h = 256;

  const colC = document.createElement('canvas');
  colC.width = w;
  colC.height = h;
  const ctx = colC.getContext('2d')!;

  const emC = document.createElement('canvas');
  emC.width = w;
  emC.height = h;
  const eCtx = emC.getContext('2d')!;

  // 1. Deep smoked-glass dark interior backdrop gradient
  const bgGrad = ctx.createLinearGradient(0, 0, 0, h);
  bgGrad.addColorStop(0, '#090e15');
  bgGrad.addColorStop(0.28, '#16202c');
  bgGrad.addColorStop(0.75, '#101822');
  bgGrad.addColorStop(1, '#080c12');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, w, h);

  // Dark emissive base (nearly black so smoked glass & products stay rich dark silhouettes!)
  eCtx.fillStyle = '#040302';
  eCtx.fillRect(0, 0, w, h);

  // 2. Soft moody warm ceiling spotlight cones in 3 interior shop bays
  const bayCenters = [86, 256, 426];
  for (const bx of bayCenters) {
    const cone = ctx.createRadialGradient(bx, 58, 6, bx, 128, 115);
    cone.addColorStop(0, 'rgba(218, 174, 108, 0.24)');
    cone.addColorStop(0.55, 'rgba(130, 100, 62, 0.08)');
    cone.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = cone;
    ctx.fillRect(bx - 120, 30, 240, 210);

    const eCone = eCtx.createRadialGradient(bx, 58, 4, bx, 120, 105);
    eCone.addColorStop(0, 'rgba(185, 138, 74, 0.45)');
    eCone.addColorStop(0.5, 'rgba(90, 64, 34, 0.16)');
    eCone.addColorStop(1, 'rgba(0, 0, 0, 0)');
    eCtx.fillStyle = eCone;
    eCtx.fillRect(bx - 110, 30, 220, 200);
  }

  // 3. Dark interior retail shelving racks + stocked dark merchandise silhouettes (boxes, bottles, displays)
  const productPalette = [
    '#1b2635',
    '#2b1f1b',
    '#192a24',
    '#2a2219',
    '#1f2336',
    '#301d23',
    '#212821',
    '#242c36',
  ];
  const shelfYs = [96, 134, 172, 208];
  let seed = 1337;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  for (let bay = 0; bay < 3; bay++) {
    const x0 = 14 + bay * 170;
    const x1 = x0 + 144;

    // Vertical dark steel shelving uprights
    ctx.fillStyle = '#070b10';
    ctx.fillRect(x0, 70, 5, 152);
    ctx.fillRect(x1 - 5, 70, 5, 152);
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(x0, 70, 5, 152);
    eCtx.fillRect(x1 - 5, 70, 5, 152);

    // Shelf planks + dark stocked products on each tier
    for (const sy of shelfYs) {
      // Subtle warm under-shelf LED strip on emissive map
      eCtx.fillStyle = 'rgba(135, 98, 52, 0.28)';
      eCtx.fillRect(x0 + 6, sy + 4, x1 - x0 - 12, 3);

      // Stocked dark-toned product items sitting on shelf
      let px = x0 + 8;
      while (px < x1 - 14) {
        const pw = 8 + Math.floor(rand() * 16);
        const ph = 12 + Math.floor(rand() * 20);
        if (rand() > 0.14) {
          ctx.fillStyle = productPalette[Math.floor(rand() * productPalette.length)];
          ctx.fillRect(px, sy - ph, pw, ph);
          // Subtle top highlight edge on merchandise
          ctx.fillStyle = 'rgba(210, 224, 240, 0.08)';
          ctx.fillRect(px, sy - ph, pw, 2);
          // Occlude emissive behind solid dark product silhouettes
          eCtx.fillStyle = '#030202';
          eCtx.fillRect(px, sy - ph, pw, ph);
        }
        px += pw + 2 + Math.floor(rand() * 4);
      }

      // Solid dark shelf plank
      ctx.fillStyle = '#0a0f16';
      ctx.fillRect(x0, sy, x1 - x0, 5);
      eCtx.fillStyle = '#000000';
      eCtx.fillRect(x0, sy, x1 - x0, 5);
    }

    // Hanging ceiling pendant lamp + glowing bulb
    const lx = (x0 + x1) * 0.5;
    ctx.fillStyle = '#090d13';
    ctx.fillRect(lx - 1, 0, 2, 42);
    ctx.beginPath();
    ctx.moveTo(lx - 14, 52);
    ctx.lineTo(lx + 14, 52);
    ctx.lineTo(lx + 7, 40);
    ctx.lineTo(lx - 7, 40);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = '#f3d296';
    ctx.fillRect(lx - 6, 51, 12, 4);
    eCtx.fillStyle = '#ffd996';
    eCtx.fillRect(lx - 8, 50, 16, 6);
  }

  // Lower dark shop counter / base wall behind glass
  ctx.fillStyle = '#090d14';
  ctx.fillRect(0, 214, w, h - 214);
  eCtx.fillStyle = '#000000';
  eCtx.fillRect(0, 214, w, h - 214);

  // 4. Glossy smoked-glass diagonal specular reflection streaks
  ctx.save();
  ctx.fillStyle = 'rgba(175, 208, 240, 0.11)';
  for (const rx of [40, 200, 360]) {
    ctx.beginPath();
    ctx.moveTo(rx, 0);
    ctx.lineTo(rx + 42, 0);
    ctx.lineTo(rx - 48, h);
    ctx.lineTo(rx - 90, h);
    ctx.closePath();
    ctx.fill();
  }
  ctx.fillStyle = 'rgba(205, 228, 250, 0.06)';
  for (const rx of [105, 275, 445]) {
    ctx.beginPath();
    ctx.moveTo(rx, 0);
    ctx.lineTo(rx + 18, 0);
    ctx.lineTo(rx - 68, h);
    ctx.lineTo(rx - 86, h);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  // 5. Crisp dark aluminum window mullions & top transom bar
  ctx.fillStyle = '#0d131b';
  eCtx.fillStyle = '#000000';
  const drawFrameRect = (x: number, y: number, rw: number, rh: number) => {
    ctx.fillRect(x, y, rw, rh);
    eCtx.fillRect(x, y, rw, rh);
  };
  drawFrameRect(0, 0, w, 8);
  drawFrameRect(0, 56, w, 6);
  drawFrameRect(0, h - 8, w, 8);
  drawFrameRect(0, 0, 8, h);
  drawFrameRect(168, 0, 6, h);
  drawFrameRect(338, 0, 6, h);
  drawFrameRect(w - 8, 0, 8, h);

  const map = new THREE.CanvasTexture(colC);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.ClampToEdgeWrapping;
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const emissiveMap = new THREE.CanvasTexture(emC);
  emissiveMap.wrapS = THREE.RepeatWrapping;
  emissiveMap.wrapT = THREE.ClampToEdgeWrapping;
  emissiveMap.colorSpace = THREE.SRGBColorSpace;

  return { map, emissiveMap };
}

function createStripedAwningTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 256, 128);
  ctx.fillStyle = '#d4d4d8';
  for (let x = 0; x < 256; x += 32) {
    ctx.fillStyle = (x / 32) % 2 === 0 ? '#ffffff' : '#94a3b8';
    ctx.fillRect(x, 0, 32, 128);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 1);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createShopSignTexture(label: string, bg: string, fg: string): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 128;
  const ctx = c.getContext('2d')!;

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 512, 128);

  // Clean architectural border
  ctx.strokeStyle = fg;
  ctx.lineWidth = 6;
  ctx.strokeRect(10, 10, 492, 108);

  // Crisp bold commercial lettering
  ctx.fillStyle = fg;
  const fontSize = label.length > 13 ? 42 : label.length > 9 ? 50 : 58;
  ctx.font = `bold ${fontSize}px "Segoe UI", system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label.toUpperCase(), 256, 66, 464);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
