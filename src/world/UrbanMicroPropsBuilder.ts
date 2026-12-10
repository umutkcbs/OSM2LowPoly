import * as THREE from 'three';
import { ChunkBounds, MapWorldData, RoadSegmentData, UrbanMicroPropKind, Vec2 } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { WorldSurfaceMap } from './RoadMask';
import { distToSegmentSq, hashString, polygonCentroid } from '../utils/math';

export interface UrbanMicroPropsHandle {
  group: THREE.Group;
  propCount: number;
  update: (elapsed: number, nightFactor: number) => void;
  dispose: () => void;
}

interface MicroPartSpec {
  geo: THREE.BufferGeometry;
  mat: THREE.Material;
  castShadow?: boolean;
}

interface MicroArchetype {
  parts: MicroPartSpec[];
  colliderRadius: number;
}

interface PlacementItem {
  x: number;
  y: number;
  z: number;
  yaw: number;
  scale: number;
}

/**
 * Builds OSM Urban Street Micro-Objects, Shop/Cafe Streetery Furniture & Named 3D Street Signs.
 * Every single label has 5 distinct, realistically sized 3D models.
 */
export function buildUrbanMicroProps(
  worldData: MapWorldData,
  heightfield: Heightfield,
  surfaceMap: WorldSurfaceMap,
  collisionWorld: CollisionWorld,
  sizeMeters: number,
  bounds?: ChunkBounds
): UrbanMicroPropsHandle {
  const group = new THREE.Group();
  group.name = 'UrbanMicroProps';
  const inChunk = (x: number, z: number): boolean =>
    !bounds || (x >= bounds.minX && x < bounds.maxX && z >= bounds.minZ && z < bounds.maxZ);

  const halfBound = sizeMeters * 0.5 - 8;
  const drivableRoads = worldData.roads.filter(
    (r) => r.type !== 'footway' && r.type !== 'track' && r.points.length >= 2
  );

  const disposableGeos: THREE.BufferGeometry[] = [];
  const disposableMats: THREE.Material[] = [];
  const disposableTex: THREE.Texture[] = [];

  const gTrack = <T extends THREE.BufferGeometry>(g: T): T => {
    disposableGeos.push(g);
    return g;
  };
  const mTrack = <T extends THREE.Material>(m: T): T => {
    disposableMats.push(m);
    return m;
  };
  const tTrack = <T extends THREE.Texture>(t: T): T => {
    disposableTex.push(t);
    return t;
  };

  // Shared materials
  const mat = {
    marble: mTrack(new THREE.MeshStandardMaterial({ color: '#edeae2', roughness: 0.55 })),
    granite: mTrack(new THREE.MeshStandardMaterial({ color: '#475059', roughness: 0.72 })),
    stone: mTrack(new THREE.MeshStandardMaterial({ color: '#c8bfb0', roughness: 0.88 })),
    steel: mTrack(new THREE.MeshStandardMaterial({ color: '#aeb6c0', roughness: 0.34, metalness: 0.82 })),
    chrome: mTrack(new THREE.MeshStandardMaterial({ color: '#e2e8f0', roughness: 0.14, metalness: 0.94 })),
    darkIron: mTrack(new THREE.MeshStandardMaterial({ color: '#1f2630', roughness: 0.45, metalness: 0.75 })),
    bronze: mTrack(new THREE.MeshStandardMaterial({ color: '#7c5d3a', roughness: 0.42, metalness: 0.72 })),
    corten: mTrack(new THREE.MeshStandardMaterial({ color: '#9c4c2e', roughness: 0.8, metalness: 0.35 })),
    wood: mTrack(new THREE.MeshStandardMaterial({ color: '#8f5e3c', roughness: 0.84 })),
    terracotta: mTrack(new THREE.MeshStandardMaterial({ color: '#b5563b', roughness: 0.85 })),
    red: mTrack(new THREE.MeshStandardMaterial({ color: '#dc2626', roughness: 0.38 })),
    yellow: mTrack(new THREE.MeshStandardMaterial({ color: '#eab308', roughness: 0.4 })),
    blue: mTrack(new THREE.MeshStandardMaterial({ color: '#1d4ed8', roughness: 0.4 })),
    green: mTrack(new THREE.MeshStandardMaterial({ color: '#15803d', roughness: 0.48 })),
    teal: mTrack(new THREE.MeshStandardMaterial({ color: '#0d9488', roughness: 0.42 })),
    cream: mTrack(new THREE.MeshStandardMaterial({ color: '#f5f0e1', roughness: 0.72 })),
    white: mTrack(new THREE.MeshStandardMaterial({ color: '#f8fafc', roughness: 0.5 })),
    shrub: mTrack(new THREE.MeshStandardMaterial({ color: '#3b7334', roughness: 0.88 })),
    glass: mTrack(
      new THREE.MeshPhysicalMaterial({
        color: '#bae6fd',
        roughness: 0.1,
        metalness: 0.1,
        transparent: true,
        opacity: 0.42,
      })
    ),
    waterSpray: mTrack(
      new THREE.MeshStandardMaterial({
        color: '#7dd3fc',
        emissive: '#38bdf8',
        emissiveIntensity: 0.35,
        transparent: true,
        opacity: 0.76,
        roughness: 0.15,
      })
    ),
    clockFace: mTrack(
      new THREE.MeshStandardMaterial({
        map: tTrack(createClockDialTexture()),
        emissive: '#fef9c3',
        emissiveIntensity: 0.2,
        roughness: 0.25,
      })
    ),
    infoMap: mTrack(
      new THREE.MeshStandardMaterial({
        map: tTrack(createInfoBoardTexture('#1d4ed8', 'CITY MAP')),
        emissive: '#e0f2fe',
        emissiveIntensity: 0.18,
        roughness: 0.35,
      })
    ),
    trailMap: mTrack(
      new THREE.MeshStandardMaterial({
        map: tTrack(createInfoBoardTexture('#15803d', 'PARK TRAIL')),
        roughness: 0.55,
      })
    ),
    chalkMenu: mTrack(
      new THREE.MeshStandardMaterial({
        map: tTrack(createChalkMenuTexture()),
        roughness: 0.8,
      })
    ),
    adMats: [
      mTrack(new THREE.MeshStandardMaterial({ map: tTrack(createBillboardAdTexture('#0f172a', '#38bdf8', 'WORLD DRIVE')), emissive: '#bae6fd', emissiveIntensity: 0.25, roughness: 0.3 })),
      mTrack(new THREE.MeshStandardMaterial({ map: tTrack(createBillboardAdTexture('#7f1d1d', '#fbbf24', 'GRAND CAFE')), emissive: '#fef3c7', emissiveIntensity: 0.25, roughness: 0.3 })),
      mTrack(new THREE.MeshStandardMaterial({ map: tTrack(createBillboardAdTexture('#064e3b', '#34d399', 'ECO CITY')), emissive: '#d1fae5', emissiveIntensity: 0.25, roughness: 0.3 })),
      mTrack(new THREE.MeshStandardMaterial({ map: tTrack(createBillboardAdTexture('#312e81', '#f472b6', 'NIGHT LIVE')), emissive: '#fbcfe8', emissiveIntensity: 0.38, roughness: 0.2 })),
      mTrack(new THREE.MeshStandardMaterial({ map: tTrack(createBillboardAdTexture('#1e293b', '#f97316', 'AUTO STUDIO')), emissive: '#ffedd5', emissiveIntensity: 0.25, roughness: 0.3 })),
    ],
    ledAccent: mTrack(
      new THREE.MeshStandardMaterial({
        color: '#38bdf8',
        emissive: '#38bdf8',
        emissiveIntensity: 1.2,
        roughness: 0.2,
      })
    ),
  };

  // Register 5 distinct 3D models per every UrbanMicroPropKind!
  const catalog: Record<UrbanMicroPropKind, MicroArchetype[]> = {
    fountain: buildFountainModels(gTrack, mat),
    post_box: buildPostBoxModels(gTrack, mat),
    telephone: buildTelephoneModels(gTrack, mat),
    bicycle_parking: buildBicycleParkingModels(gTrack, mat),
    shelter: buildShelterModels(gTrack, mat),
    clock: buildClockModels(gTrack, mat),
    artwork: buildArtworkModels(gTrack, mat),
    information: buildInformationModels(gTrack, mat),
    billboard: buildBillboardModels(gTrack, mat),
    shop_cafe: buildShopCafeModels(gTrack, mat),
  };

  // Bucket placements per (kind, variant 0..4)
  const buckets = new Map<string, { arch: MicroArchetype; items: PlacementItem[] }>();
  const usedSpots: Vec2[] = [];
  let propCount = 0;

  const findRoadOrientation = (x: number, z: number): { yaw: number; y: number } => {
    let bestDistSq = 18 * 18;
    let bestRoad: RoadSegmentData | null = null;
    let bestCx = x;
    let bestCz = z;
    let bestUx = 1;
    let bestUz = 0;

    for (const r of drivableRoads) {
      for (let i = 0; i < r.points.length - 1; i++) {
        const a = r.points[i];
        const b = r.points[i + 1];
        const hit = distToSegmentSq(x, z, a.x, a.z, b.x, b.z);
        if (hit.distSq < bestDistSq) {
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const len = Math.hypot(dx, dz);
          if (len < 0.2) continue;
          bestDistSq = hit.distSq;
          bestRoad = r;
          bestCx = hit.cx;
          bestCz = hit.cz;
          bestUx = dx / len;
          bestUz = dz / len;
        }
      }
    }

    const flags = surfaceMap.getFlagsAt(x, z);
    let y = heightfield.getHeight(x, z);
    if (flags & WorldSurfaceMap.FLAG_SIDEWALK) y += 0.46;
    else if (flags & WorldSurfaceMap.FLAG_ROAD) y += 0.16;

    if (bestRoad) {
      const nx = -bestUz;
      const nz = bestUx;
      const side = (x - bestCx) * nx + (z - bestCz) * nz >= 0 ? 1 : -1;
      return { yaw: Math.atan2(-nx * side, -nz * side), y };
    }
    return { yaw: (hashString(`${x.toFixed(1)}_${z.toFixed(1)}`) % 628) * 0.01, y };
  };

  for (const mp of worldData.urbanMicroProps ?? []) {
    if (Math.abs(mp.x) > halfBound || Math.abs(mp.z) > halfBound) continue;
    const flags = surfaceMap.getFlagsAt(mp.x, mp.z);
    if (flags & (WorldSurfaceMap.FLAG_ROAD | WorldSurfaceMap.FLAG_WATER | WorldSurfaceMap.FLAG_SEA)) continue;
    // Allow shop_cafe & micro-props near buildings, but skip if buried deep inside a building interior
    if (mp.kind !== 'shop_cafe' && collisionWorld.isInsideAnyBuilding(mp.x, mp.z, 0.25)) continue;
    if (mp.kind === 'shop_cafe' && collisionWorld.isInsideAnyBuilding(mp.x, mp.z, -0.4)) continue;

    const minGap = mp.kind === 'shop_cafe' ? 5.0 : mp.kind === 'fountain' || mp.kind === 'shelter' ? 6.0 : 2.8;
    if (usedSpots.some((p) => (p.x - mp.x) ** 2 + (p.z - mp.z) ** 2 < minGap * minGap)) continue;
    usedSpots.push({ x: mp.x, z: mp.z });

    const variant = hashString(mp.id) % 5;
    const arch = catalog[mp.kind][variant];
    const { yaw, y } = findRoadOrientation(mp.x, mp.z);

    // Size accordingly if OSM gave an explicit polygon footprint for fountain/shelter/artwork/bike parking
    let scale = 1.0;
    if (mp.outer && mp.outer.length >= 3) {
      const c = polygonCentroid(mp.outer);
      let maxR = 0;
      for (const pt of mp.outer) {
        const d = Math.hypot(pt.x - c.x, pt.z - c.z);
        if (d > maxR) maxR = d;
      }
      if (mp.kind === 'fountain') scale = THREE.MathUtils.clamp(maxR / 2.2, 0.75, 2.6);
      else if (mp.kind === 'shelter') scale = THREE.MathUtils.clamp(maxR / 2.4, 0.8, 2.0);
      else if (mp.kind === 'artwork') scale = THREE.MathUtils.clamp(maxR / 1.4, 0.85, 2.2);
      else if (mp.kind === 'bicycle_parking') scale = THREE.MathUtils.clamp(maxR / 2.2, 0.85, 1.8);
    }

    const key = `${mp.kind}_${variant}`;
    let entry = buckets.get(key);
    if (!entry) {
      entry = { arch, items: [] };
      buckets.set(key, entry);
    }
    entry.items.push({ x: mp.x, y, z: mp.z, yaw, scale });
    propCount++;
  }

  const dummy = new THREE.Object3D();
  for (const [key, { arch, items }] of buckets.entries()) {
    if (items.length === 0) continue;
    for (let p = 0; p < arch.parts.length; p++) {
      const part = arch.parts[p];
      const inst = new THREE.InstancedMesh(part.geo, part.mat, items.length);
      inst.name = `Micro_${key}_${p}`;
      inst.castShadow = part.castShadow ?? true;
      inst.receiveShadow = true;
      for (let i = 0; i < items.length; i++) {
        dummy.position.set(items[i].x, items[i].y, items[i].z);
        dummy.rotation.set(0, items[i].yaw, 0);
        dummy.scale.setScalar(items[i].scale);
        dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
      }
      inst.instanceMatrix.needsUpdate = true;
      group.add(inst);
    }
    if (arch.colliderRadius > 0) {
      for (const it of items) {
        collisionWorld.addCircle({
          kind: 'prop',
          x: it.x,
          z: it.z,
          radius: arch.colliderRadius * it.scale,
          label: key,
        });
      }
    }
  }

  // =========================================================================
  // 3D NAMED STREET SIGNS (5 DISTINCT POST STYLES WITH REAL OSM ROAD NAMES)
  // =========================================================================
  const MAX_STREET_SIGNS = 36;
  const namedRoads = drivableRoads.filter((r) => r.name && r.name.trim().length > 1);
  const placedNames = new Set<string>();
  const signSpots: Vec2[] = [];
  const poleG = gTrack(new THREE.CylinderGeometry(0.04, 0.045, 2.85, 8));
  const finialG = gTrack(new THREE.SphereGeometry(0.075, 8, 8));
  const bladeG = gTrack(new THREE.BoxGeometry(1.18, 0.24, 0.04));

  let streetSignsBuilt = 0;
  for (const r of namedRoads) {
    if (streetSignsBuilt >= MAX_STREET_SIGNS) break;
    const cleanName = r.name!.trim();
    if (placedNames.has(cleanName)) continue;

    const p0 = r.points[0];
    const p1 = r.points[1];
    const dx = p1.x - p0.x;
    const dz = p1.z - p0.z;
    const len = Math.hypot(dx, dz);
    if (len < 3) continue;
    const ux = dx / len;
    const uz = dz / len;
    const nx = -uz;
    const nz = ux;
    const sx = p0.x + ux * 2.5 - nx * (r.width * 0.5 + 0.72);
    const sz = p0.z + uz * 2.5 - nz * (r.width * 0.5 + 0.72);
    if (Math.abs(sx) > halfBound || Math.abs(sz) > halfBound) continue;
    if (!inChunk(sx, sz)) continue;
    if (signSpots.some((p) => (p.x - sx) ** 2 + (p.z - sz) ** 2 < 24 * 24)) continue;
    if (collisionWorld.isInsideAnyBuilding(sx, sz, 0.4)) continue;

    placedNames.add(cleanName);
    signSpots.push({ x: sx, z: sz });

    const styleIdx = hashString(cleanName) % 5; // 5 distinct street sign styles!
    const sy = heightfield.getHeight(p0.x, p0.z) + (r.sidewalkRight ? 0.46 : 0.16);
    const bladeTex = tTrack(createStreetNameTexture(cleanName, styleIdx));
    const bladeMat = mTrack(new THREE.MeshStandardMaterial({ map: bladeTex, roughness: 0.42 }));

    const sg = new THREE.Group();
    sg.position.set(sx, sy, sz);
    sg.rotation.y = Math.atan2(ux, uz);

    const poleMat = styleIdx === 2 ? mat.darkIron : mat.steel;
    const pole = new THREE.Mesh(poleG, poleMat);
    pole.position.y = 1.425;
    pole.castShadow = true;
    sg.add(pole);

    if (styleIdx === 2) {
      // Ornate Cast-Iron Heritage Signpost finial
      const fin = new THREE.Mesh(finialG, mat.bronze);
      fin.position.y = 2.9;
      sg.add(fin);
    }

    const blade1 = new THREE.Mesh(bladeG, bladeMat);
    blade1.position.set(styleIdx === 3 ? 0.45 : 0, 2.66, 0.04);
    sg.add(blade1);

    if (styleIdx === 4) {
      // Dual-Blade Crossroads Signpost
      const blade2 = new THREE.Mesh(bladeG, bladeMat);
      blade2.position.set(0, 2.38, 0.04);
      blade2.rotation.y = Math.PI * 0.5;
      sg.add(blade2);
    }

    group.add(sg);
    collisionWorld.addCircle({ kind: 'prop', x: sx, z: sz, radius: 0.16, label: 'street_name_sign' });
    streetSignsBuilt++;
    propCount++;
  }

  return {
    group,
    propCount,
    update(elapsed: number, nightFactor: number) {
      mat.clockFace.emissiveIntensity = 0.18 + nightFactor * 1.45;
      mat.infoMap.emissiveIntensity = 0.15 + nightFactor * 1.35;
      mat.ledAccent.emissiveIntensity = 0.9 + nightFactor * 1.8;
      for (let i = 0; i < mat.adMats.length; i++) {
        mat.adMats[i].emissiveIntensity = (i === 3 ? 0.45 : 0.2) + nightFactor * 1.35;
      }
      mat.waterSpray.emissiveIntensity = 0.25 + 0.18 * Math.sin(elapsed * 4.2) + nightFactor * 0.7;
    },
    dispose() {
      disposableGeos.forEach((g) => g.dispose());
      disposableMats.forEach((m) => m.dispose());
      disposableTex.forEach((t) => t.dispose());
    },
  };
}

function pos(g: THREE.BufferGeometry, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0): THREE.BufferGeometry {
  if (rx) g.rotateX(rx);
  if (ry) g.rotateY(ry);
  if (rz) g.rotateZ(rz);
  g.translate(x, y, z);
  return g;
}

// ---------------------------------------------------------------------------
// 5 DISTINCT MODELS PER LABEL
// ---------------------------------------------------------------------------

function buildFountainModels(g: <T extends THREE.BufferGeometry>(x: T) => T, m: any): MicroArchetype[] {
  return [
    // 1. Tiered Classical Marble Fountain
    {
      colliderRadius: 2.1,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(2.2, 2.35, 0.58, 8)), 0, 0.29, 0), mat: m.marble },
        { geo: pos(g(new THREE.CylinderGeometry(1.9, 1.9, 0.12, 8)), 0, 0.52, 0), mat: m.waterSpray, castShadow: false },
        { geo: pos(g(new THREE.CylinderGeometry(0.42, 0.58, 1.35, 10)), 0, 0.95, 0), mat: m.marble },
        { geo: pos(g(new THREE.CylinderGeometry(1.15, 0.55, 0.34, 12)), 0, 1.62, 0), mat: m.marble },
        { geo: pos(g(new THREE.CylinderGeometry(0.55, 0.24, 0.24, 10)), 0, 2.32, 0), mat: m.marble },
        { geo: pos(g(new THREE.ConeGeometry(0.28, 0.95, 8)), 0, 2.85, 0), mat: m.waterSpray, castShadow: false },
      ],
    },
    // 2. Modern Granite Jet Plaza Fountain
    {
      colliderRadius: 2.0,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(2.1, 2.15, 0.32, 20)), 0, 0.16, 0), mat: m.granite },
        { geo: pos(g(new THREE.CylinderGeometry(1.85, 1.85, 0.08, 20)), 0, 0.32, 0), mat: m.waterSpray, castShadow: false },
        { geo: pos(g(new THREE.CylinderGeometry(0.08, 0.16, 1.8, 8)), 0, 1.2, 0), mat: m.waterSpray, castShadow: false },
        { geo: pos(g(new THREE.CylinderGeometry(0.06, 0.12, 1.15, 8)), 0.85, 0.9, 0), mat: m.waterSpray, castShadow: false },
        { geo: pos(g(new THREE.CylinderGeometry(0.06, 0.12, 1.15, 8)), -0.85, 0.9, 0), mat: m.waterSpray, castShadow: false },
      ],
    },
    // 3. Historic Pedestal Drinking Fountain
    {
      colliderRadius: 0.55,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.45, 0.52, 0.28, 10)), 0, 0.14, 0), mat: m.stone },
        { geo: pos(g(new THREE.CylinderGeometry(0.24, 0.3, 1.25, 10)), 0, 0.86, 0), mat: m.stone },
        { geo: pos(g(new THREE.CylinderGeometry(0.42, 0.26, 0.24, 12)), 0, 1.05, 0.28), mat: m.bronze },
        { geo: pos(g(new THREE.SphereGeometry(0.26, 10, 8)), 0, 1.56, 0), mat: m.bronze },
      ],
    },
    // 4. Minimalist Reflective Sphere Basin
    {
      colliderRadius: 1.9,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(3.5, 0.42, 3.5)), 0, 0.21, 0), mat: m.stone },
        { geo: pos(g(new THREE.BoxGeometry(3.05, 0.1, 3.05)), 0, 0.4, 0), mat: m.waterSpray, castShadow: false },
        { geo: pos(g(new THREE.SphereGeometry(0.75, 14, 12)), 0, 1.02, 0), mat: m.chrome },
      ],
    },
    // 5. Illuminated Spray Basin Fountain
    {
      colliderRadius: 1.8,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(1.9, 1.65, 0.62, 16)), 0, 0.31, 0), mat: m.stone },
        { geo: pos(g(new THREE.CylinderGeometry(1.68, 1.68, 0.1, 16)), 0, 0.6, 0), mat: m.waterSpray, castShadow: false },
        { geo: pos(g(new THREE.CylinderGeometry(0.55, 0.72, 0.42, 12)), 0, 0.82, 0), mat: m.granite },
        { geo: pos(g(new THREE.ConeGeometry(0.75, 1.45, 10)), 0, 1.72, 0), mat: m.waterSpray, castShadow: false },
      ],
    },
  ];
}

function buildPostBoxModels(g: <T extends THREE.BufferGeometry>(x: T) => T, m: any): MicroArchetype[] {
  return [
    // 1. Classic Red Cylindrical Pillar Box
    {
      colliderRadius: 0.32,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.24, 0.28, 1.28, 12)), 0, 0.64, 0), mat: m.red },
        { geo: pos(g(new THREE.SphereGeometry(0.27, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.5)), 0, 1.26, 0), mat: m.red },
        { geo: pos(g(new THREE.BoxGeometry(0.22, 0.06, 0.06)), 0, 1.05, 0.24), mat: m.darkIron },
      ],
    },
    // 2. Yellow European Post Box on Pedestal
    {
      colliderRadius: 0.28,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.055, 0.065, 1.0, 8)), 0, 0.5, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(0.44, 0.58, 0.34)), 0, 1.15, 0), mat: m.yellow },
        { geo: pos(g(new THREE.BoxGeometry(0.28, 0.06, 0.05)), 0, 1.32, 0.17), mat: m.darkIron },
      ],
    },
    // 3. Blue US Curved-Top Relay Mailbox
    {
      colliderRadius: 0.34,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(0.54, 0.86, 0.5)), 0, 0.65, 0), mat: m.blue },
        { geo: pos(g(new THREE.CylinderGeometry(0.25, 0.25, 0.54, 10)), 0, 1.08, 0, 0, 0, Math.PI * 0.5), mat: m.blue },
        { geo: pos(g(new THREE.BoxGeometry(0.46, 0.22, 0.42)), 0, 0.11, 0), mat: m.darkIron },
      ],
    },
    // 4. Modern Anthracite Parcel Locker Bank
    {
      colliderRadius: 0.45,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(1.15, 1.62, 0.52)), 0, 0.81, 0), mat: m.granite },
        { geo: pos(g(new THREE.BoxGeometry(1.22, 0.08, 0.62)), 0, 1.65, 0.04), mat: m.yellow },
        { geo: pos(g(new THREE.BoxGeometry(0.24, 0.34, 0.04)), 0, 1.12, 0.27), mat: m.ledAccent, castShadow: false },
      ],
    },
    // 5. Vintage Cast-Iron Pedestal Letterbox
    {
      colliderRadius: 0.28,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.18, 0.24, 1.18, 8)), 0, 0.59, 0), mat: m.green },
        { geo: pos(g(new THREE.ConeGeometry(0.26, 0.3, 8)), 0, 1.32, 0), mat: m.green },
        { geo: pos(g(new THREE.BoxGeometry(0.2, 0.05, 0.05)), 0, 0.96, 0.19), mat: m.bronze },
      ],
    },
  ];
}

function buildTelephoneModels(g: <T extends THREE.BufferGeometry>(x: T) => T, m: any): MicroArchetype[] {
  return [
    // 1. Classic Red K6 Phone Box
    {
      colliderRadius: 0.55,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(0.95, 2.25, 0.95)), 0, 1.125, 0), mat: m.red },
        { geo: pos(g(new THREE.BoxGeometry(0.99, 1.48, 0.72)), 0, 1.24, 0), mat: m.glass },
        { geo: pos(g(new THREE.BoxGeometry(0.72, 1.48, 0.99)), 0, 1.24, 0), mat: m.glass },
        { geo: pos(g(new THREE.SphereGeometry(0.52, 10, 6, 0, Math.PI * 2, 0, Math.PI * 0.45)), 0, 2.2, 0), mat: m.red },
      ],
    },
    // 2. Modern Curved Glass-and-Silver Booth
    {
      colliderRadius: 0.5,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(0.88, 2.28, 0.16)), 0, 1.14, -0.35), mat: m.steel },
        { geo: pos(g(new THREE.BoxGeometry(0.88, 1.85, 0.65)), 0, 1.35, 0), mat: m.glass },
        { geo: pos(g(new THREE.BoxGeometry(0.96, 0.14, 0.85)), 0, 2.3, 0), mat: m.blue },
      ],
    },
    // 3. Yellow Public Telephone Kiosk
    {
      colliderRadius: 0.48,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.08, 0.1, 2.25, 8)), 0, 1.125, -0.25), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(0.78, 0.86, 0.68)), 0, 1.72, 0), mat: m.yellow },
        { geo: pos(g(new THREE.BoxGeometry(0.32, 0.48, 0.2)), 0, 1.45, -0.05), mat: m.darkIron },
      ],
    },
    // 4. Open Stainless Pedestal Payphone Stand
    {
      colliderRadius: 0.35,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(0.38, 1.85, 0.24)), 0, 0.925, 0), mat: m.steel },
        { geo: pos(g(new THREE.BoxGeometry(0.56, 0.65, 0.48)), 0, 1.68, 0.14), mat: m.darkIron },
      ],
    },
    // 5. Smart-City Digital Wi-Fi / Phone Totem
    {
      colliderRadius: 0.4,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(0.82, 2.55, 0.26)), 0, 1.275, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(0.62, 1.48, 0.29)), 0, 1.45, 0), mat: m.infoMap, castShadow: false },
        { geo: pos(g(new THREE.BoxGeometry(0.84, 0.12, 0.28)), 0, 2.48, 0), mat: m.ledAccent, castShadow: false },
      ],
    },
  ];
}

function buildBicycleParkingModels(g: <T extends THREE.BufferGeometry>(x: T) => T, m: any): MicroArchetype[] {
  return [
    // 1. Inverted-U Sheffield Steel Racks
    {
      colliderRadius: 0.95,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(2.6, 0.06, 0.9)), 0, 0.03, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.TorusGeometry(0.36, 0.035, 6, 12, Math.PI)), -0.9, 0.46, 0), mat: m.steel },
        { geo: pos(g(new THREE.TorusGeometry(0.36, 0.035, 6, 12, Math.PI)), -0.3, 0.46, 0), mat: m.steel },
        { geo: pos(g(new THREE.TorusGeometry(0.36, 0.035, 6, 12, Math.PI)), 0.3, 0.46, 0), mat: m.steel },
        { geo: pos(g(new THREE.TorusGeometry(0.36, 0.035, 6, 12, Math.PI)), 0.9, 0.46, 0), mat: m.steel },
      ],
    },
    // 2. Wave / Serpentine Bike Rack
    {
      colliderRadius: 0.95,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(2.4, 0.06, 0.55)), 0, 0.03, 0), mat: m.steel },
        { geo: pos(g(new THREE.TorusGeometry(0.38, 0.04, 6, 12, Math.PI)), -0.75, 0.42, 0), mat: m.steel },
        { geo: pos(g(new THREE.TorusGeometry(0.38, 0.04, 6, 12, Math.PI)), 0, 0.42, 0), mat: m.steel },
        { geo: pos(g(new THREE.TorusGeometry(0.38, 0.04, 6, 12, Math.PI)), 0.75, 0.42, 0), mat: m.steel },
      ],
    },
    // 3. Covered Glass-Roof Bike Shelter
    {
      colliderRadius: 1.3,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.05, 0.05, 2.2, 8)), -1.45, 1.1, -0.75), mat: m.darkIron },
        { geo: pos(g(new THREE.CylinderGeometry(0.05, 0.05, 2.2, 8)), 1.45, 1.1, -0.75), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(3.2, 0.08, 1.9)), 0, 2.22, 0, 0.08), mat: m.glass },
        { geo: pos(g(new THREE.TorusGeometry(0.35, 0.03, 6, 10, Math.PI)), -0.8, 0.45, 0), mat: m.steel },
        { geo: pos(g(new THREE.TorusGeometry(0.35, 0.03, 6, 10, Math.PI)), 0.8, 0.45, 0), mat: m.steel },
      ],
    },
    // 4. City Bike-Share Docking Station with Docked Bikes
    {
      colliderRadius: 1.2,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(3.2, 0.14, 0.65)), 0, 0.07, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(0.45, 1.95, 0.25)), -1.5, 0.98, 0), mat: m.blue },
        { geo: pos(g(new THREE.TorusGeometry(0.32, 0.04, 6, 12)), -0.4, 0.36, 0.42, 0, Math.PI * 0.5), mat: m.darkIron },
        { geo: pos(g(new THREE.TorusGeometry(0.32, 0.04, 6, 12)), 0.55, 0.36, 0.42, 0, Math.PI * 0.5), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(0.14, 0.52, 1.1)), -0.4, 0.62, 0.35), mat: m.red },
        { geo: pos(g(new THREE.BoxGeometry(0.14, 0.52, 1.1)), 0.55, 0.62, 0.35), mat: m.red },
      ],
    },
    // 5. Ring-Post Architectural Bike Racks
    {
      colliderRadius: 0.85,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.055, 0.06, 0.92, 8)), -0.8, 0.46, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.TorusGeometry(0.24, 0.03, 6, 12)), -0.8, 0.68, 0), mat: m.steel },
        { geo: pos(g(new THREE.CylinderGeometry(0.055, 0.06, 0.92, 8)), 0, 0.46, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.TorusGeometry(0.24, 0.03, 6, 12)), 0, 0.68, 0), mat: m.steel },
        { geo: pos(g(new THREE.CylinderGeometry(0.055, 0.06, 0.92, 8)), 0.8, 0.46, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.TorusGeometry(0.24, 0.03, 6, 12)), 0.8, 0.68, 0), mat: m.steel },
      ],
    },
  ];
}

function buildShelterModels(g: <T extends THREE.BufferGeometry>(x: T) => T, m: any): MicroArchetype[] {
  return [
    // 1. Hexagonal Wooden Park Gazebo
    {
      colliderRadius: 2.1,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(2.2, 2.3, 0.22, 6)), 0, 0.11, 0), mat: m.wood },
        { geo: pos(g(new THREE.CylinderGeometry(0.09, 0.09, 2.55, 6)), 1.85, 1.4, 0), mat: m.wood },
        { geo: pos(g(new THREE.CylinderGeometry(0.09, 0.09, 2.55, 6)), -1.85, 1.4, 0), mat: m.wood },
        { geo: pos(g(new THREE.CylinderGeometry(0.09, 0.09, 2.55, 6)), 0.92, 1.4, 1.6), mat: m.wood },
        { geo: pos(g(new THREE.CylinderGeometry(0.09, 0.09, 2.55, 6)), -0.92, 1.4, -1.6), mat: m.wood },
        { geo: pos(g(new THREE.ConeGeometry(2.65, 1.35, 6)), 0, 3.25, 0), mat: m.terracotta },
      ],
    },
    // 2. Timber Picnic Pavilion + Table
    {
      colliderRadius: 2.0,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(0.16, 2.5, 0.16)), -1.8, 1.25, -1.3), mat: m.wood },
        { geo: pos(g(new THREE.BoxGeometry(0.16, 2.5, 0.16)), 1.8, 1.25, -1.3), mat: m.wood },
        { geo: pos(g(new THREE.BoxGeometry(0.16, 2.5, 0.16)), -1.8, 1.25, 1.3), mat: m.wood },
        { geo: pos(g(new THREE.BoxGeometry(0.16, 2.5, 0.16)), 1.8, 1.25, 1.3), mat: m.wood },
        { geo: pos(g(new THREE.BoxGeometry(4.3, 0.22, 3.3)), 0, 2.6, 0), mat: m.wood },
        { geo: pos(g(new THREE.BoxGeometry(1.9, 0.1, 0.9)), 0, 0.78, 0), mat: m.wood },
      ],
    },
    // 3. Modern Cantilever Steel Shade Pergola
    {
      colliderRadius: 1.8,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(0.18, 2.75, 0.18)), -1.7, 1.375, -1.2), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(0.18, 2.75, 0.18)), 1.7, 1.375, -1.2), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(4.0, 0.16, 2.8)), 0, 2.75, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(3.6, 0.08, 2.4)), 0, 2.82, 0), mat: m.wood },
      ],
    },
    // 4. Stone Trail Shelter
    {
      colliderRadius: 1.8,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(3.2, 2.15, 0.3)), 0, 1.075, -1.1), mat: m.stone },
        { geo: pos(g(new THREE.BoxGeometry(0.3, 2.15, 2.2)), -1.45, 1.075, 0), mat: m.stone },
        { geo: pos(g(new THREE.BoxGeometry(0.3, 2.15, 2.2)), 1.45, 1.075, 0), mat: m.stone },
        { geo: pos(g(new THREE.BoxGeometry(3.7, 0.24, 2.8)), 0, 2.32, 0, 0.14), mat: m.granite },
      ],
    },
    // 5. Tensioned Fabric Sail Shade Canopy
    {
      colliderRadius: 1.9,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.06, 0.08, 3.1, 8)), -1.8, 1.55, -1.5, 0, 0, 0.12), mat: m.steel },
        { geo: pos(g(new THREE.CylinderGeometry(0.06, 0.08, 2.7, 8)), 1.8, 1.35, -1.5, 0, 0, -0.12), mat: m.steel },
        { geo: pos(g(new THREE.CylinderGeometry(0.06, 0.08, 2.7, 8)), -1.8, 1.35, 1.5, 0, 0, 0.12), mat: m.steel },
        { geo: pos(g(new THREE.CylinderGeometry(0.06, 0.08, 3.1, 8)), 1.8, 1.55, 1.5, 0, 0, -0.12), mat: m.steel },
        { geo: pos(g(new THREE.BoxGeometry(3.8, 0.06, 3.2)), 0, 2.82, 0, 0.08, 0, -0.06), mat: m.cream },
      ],
    },
  ];
}

function buildClockModels(g: <T extends THREE.BufferGeometry>(x: T) => T, m: any): MicroArchetype[] {
  return [
    // 1. Victorian Cast-Iron Street Clock
    {
      colliderRadius: 0.35,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.14, 0.24, 3.2, 10)), 0, 1.6, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.CylinderGeometry(0.46, 0.46, 0.22, 16)), 0, 3.45, 0, Math.PI * 0.5), mat: m.darkIron },
        { geo: pos(g(new THREE.CylinderGeometry(0.4, 0.4, 0.26, 16)), 0, 3.45, 0, Math.PI * 0.5), mat: m.clockFace, castShadow: false },
      ],
    },
    // 2. Modern Square LED Pillar Clock
    {
      colliderRadius: 0.38,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(0.32, 3.3, 0.32)), 0, 1.65, 0), mat: m.steel },
        { geo: pos(g(new THREE.BoxGeometry(0.76, 0.76, 0.24)), 0, 3.55, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(0.66, 0.66, 0.28)), 0, 3.55, 0), mat: m.clockFace, castShadow: false },
      ],
    },
    // 3. Four-Faced Plaza Clock Towerette
    {
      colliderRadius: 0.58,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(0.95, 1.1, 0.95)), 0, 0.55, 0), mat: m.stone },
        { geo: pos(g(new THREE.BoxGeometry(0.68, 2.3, 0.68)), 0, 2.25, 0), mat: m.bronze },
        { geo: pos(g(new THREE.BoxGeometry(0.76, 0.76, 0.76)), 0, 3.65, 0), mat: m.clockFace, castShadow: false },
        { geo: pos(g(new THREE.ConeGeometry(0.58, 0.85, 4)), 0, 4.45, 0, 0, Math.PI * 0.25), mat: m.bronze },
      ],
    },
    // 4. Minimalist Swiss Cantilever Station Clock
    {
      colliderRadius: 0.28,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.06, 0.08, 3.4, 8)), 0, 1.7, 0), mat: m.steel },
        { geo: pos(g(new THREE.BoxGeometry(0.65, 0.08, 0.08)), 0.32, 3.25, 0), mat: m.steel },
        { geo: pos(g(new THREE.CylinderGeometry(0.38, 0.38, 0.16, 16)), 0.62, 3.25, 0, Math.PI * 0.5), mat: m.clockFace, castShadow: false },
      ],
    },
    // 5. Ornate Heritage Pedestal Clock
    {
      colliderRadius: 0.42,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.24, 0.38, 0.95, 10)), 0, 0.475, 0), mat: m.granite },
        { geo: pos(g(new THREE.CylinderGeometry(0.11, 0.16, 2.2, 10)), 0, 2.05, 0), mat: m.bronze },
        { geo: pos(g(new THREE.CylinderGeometry(0.45, 0.45, 0.24, 16)), 0, 3.42, 0, Math.PI * 0.5), mat: m.bronze },
        { geo: pos(g(new THREE.CylinderGeometry(0.38, 0.38, 0.28, 16)), 0, 3.42, 0, Math.PI * 0.5), mat: m.clockFace, castShadow: false },
      ],
    },
  ];
}

function buildArtworkModels(g: <T extends THREE.BufferGeometry>(x: T) => T, m: any): MicroArchetype[] {
  return [
    // 1. Twisted Metallic Torus Knot Sculpture
    {
      colliderRadius: 1.0,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(1.5, 0.85, 1.5)), 0, 0.425, 0), mat: m.granite },
        { geo: pos(g(new THREE.TorusKnotGeometry(0.75, 0.18, 40, 8)), 0, 1.85, 0), mat: m.chrome },
      ],
    },
    // 2. Abstract Stacked Corten Geometric Monolith
    {
      colliderRadius: 1.0,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(1.6, 0.4, 1.6)), 0, 0.2, 0), mat: m.stone },
        { geo: pos(g(new THREE.BoxGeometry(0.95, 1.2, 0.95)), 0, 1.0, 0, 0, 0.25), mat: m.corten },
        { geo: pos(g(new THREE.BoxGeometry(0.75, 1.1, 0.75)), 0.12, 2.1, -0.08, 0.15, 0.8), mat: m.bronze },
        { geo: pos(g(new THREE.BoxGeometry(0.55, 0.9, 0.55)), -0.06, 3.0, 0.06, -0.1, 1.4), mat: m.corten },
      ],
    },
    // 3. Classical Marble Column & Bust
    {
      colliderRadius: 0.85,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(1.3, 0.45, 1.3)), 0, 0.225, 0), mat: m.marble },
        { geo: pos(g(new THREE.CylinderGeometry(0.36, 0.42, 2.1, 12)), 0, 1.5, 0), mat: m.marble },
        { geo: pos(g(new THREE.BoxGeometry(0.92, 0.2, 0.92)), 0, 2.65, 0), mat: m.marble },
        { geo: pos(g(new THREE.SphereGeometry(0.36, 12, 10)), 0, 3.12, 0), mat: m.bronze },
      ],
    },
    // 4. Kinetic Stainless Sphere Arch
    {
      colliderRadius: 1.1,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(1.35, 1.45, 0.32, 16)), 0, 0.16, 0), mat: m.granite },
        { geo: pos(g(new THREE.TorusGeometry(1.18, 0.14, 10, 20, Math.PI)), 0, 0.32, 0), mat: m.steel },
        { geo: pos(g(new THREE.SphereGeometry(0.52, 14, 12)), 0, 1.35, 0), mat: m.chrome },
      ],
    },
    // 5. Contemporary Vivid Ribbon Totem
    {
      colliderRadius: 0.9,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(1.05, 1.15, 0.5, 12)), 0, 0.25, 0), mat: m.stone },
        { geo: pos(g(new THREE.ConeGeometry(0.58, 3.3, 6)), 0, 2.15, 0), mat: m.teal },
        { geo: pos(g(new THREE.TorusGeometry(0.68, 0.12, 8, 16)), 0, 2.0, 0, 0.6, 0.4), mat: m.red },
      ],
    },
  ];
}

function buildInformationModels(g: <T extends THREE.BufferGeometry>(x: T) => T, m: any): MicroArchetype[] {
  return [
    // 1. Wooden Trailhead Gabled Map Board
    {
      colliderRadius: 0.5,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(0.12, 2.2, 0.12)), -0.78, 1.1, 0), mat: m.wood },
        { geo: pos(g(new THREE.BoxGeometry(0.12, 2.2, 0.12)), 0.78, 1.1, 0), mat: m.wood },
        { geo: pos(g(new THREE.BoxGeometry(1.42, 1.05, 0.08)), 0, 1.45, 0), mat: m.trailMap },
        { geo: pos(g(new THREE.BoxGeometry(1.9, 0.12, 0.78)), 0, 2.24, 0, 0.15), mat: m.terracotta },
      ],
    },
    // 2. Illuminated City Wayfinding Totem
    {
      colliderRadius: 0.42,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(0.88, 2.45, 0.2)), 0, 1.225, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(0.76, 1.52, 0.23)), 0, 1.38, 0), mat: m.infoMap, castShadow: false },
        { geo: pos(g(new THREE.BoxGeometry(0.88, 0.22, 0.22)), 0, 2.34, 0), mat: m.blue },
      ],
    },
    // 3. Angled Heritage Plaque Lectern
    {
      colliderRadius: 0.35,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.055, 0.07, 1.02, 8)), 0, 0.51, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(0.95, 0.08, 0.62)), 0, 1.05, 0.05, 0.55), mat: m.bronze },
        { geo: pos(g(new THREE.BoxGeometry(0.84, 0.09, 0.52)), 0, 1.06, 0.06, 0.55), mat: m.trailMap },
      ],
    },
    // 4. Glass-Enclosed Community Notice Showcase
    {
      colliderRadius: 0.5,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.05, 0.055, 2.15, 8)), -0.82, 1.075, 0), mat: m.steel },
        { geo: pos(g(new THREE.CylinderGeometry(0.05, 0.055, 2.15, 8)), 0.82, 1.075, 0), mat: m.steel },
        { geo: pos(g(new THREE.BoxGeometry(1.52, 1.1, 0.14)), 0, 1.55, 0), mat: m.infoMap, castShadow: false },
      ],
    },
    // 5. Classic Green-Domed Morris Column Kiosk
    {
      colliderRadius: 0.72,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.65, 0.72, 0.45, 14)), 0, 0.225, 0), mat: m.green },
        { geo: pos(g(new THREE.CylinderGeometry(0.58, 0.58, 2.15, 14)), 0, 1.52, 0), mat: m.infoMap, castShadow: false },
        { geo: pos(g(new THREE.SphereGeometry(0.68, 14, 8, 0, Math.PI * 2, 0, Math.PI * 0.5)), 0, 2.58, 0), mat: m.green },
      ],
    },
  ];
}

function buildBillboardModels(g: <T extends THREE.BufferGeometry>(x: T) => T, m: any): MicroArchetype[] {
  return [
    // 1. Highway Monopole Mega Billboard
    {
      colliderRadius: 0.65,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.32, 0.42, 6.2, 10)), 0, 3.1, 0), mat: m.steel },
        { geo: pos(g(new THREE.BoxGeometry(7.2, 3.2, 0.35)), 0, 6.6, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(6.9, 2.9, 0.42)), 0, 6.6, 0), mat: m.adMats[0], castShadow: false },
      ],
    },
    // 2. Twin-Leg Roadside Billboard
    {
      colliderRadius: 0.6,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(0.24, 5.2, 0.24)), -2.1, 2.6, 0), mat: m.steel },
        { geo: pos(g(new THREE.BoxGeometry(0.24, 5.2, 0.24)), 2.1, 2.6, 0), mat: m.steel },
        { geo: pos(g(new THREE.BoxGeometry(5.8, 2.8, 0.26)), 0, 5.1, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(5.5, 2.55, 0.32)), 0, 5.1, 0), mat: m.adMats[1], castShadow: false },
      ],
    },
    // 3. Urban Backlit Citylight MUPI Display
    {
      colliderRadius: 0.45,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(0.36, 0.65, 0.28)), 0, 0.325, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(1.42, 2.05, 0.24)), 0, 1.62, 0), mat: m.steel },
        { geo: pos(g(new THREE.BoxGeometry(1.24, 1.82, 0.28)), 0, 1.62, 0), mat: m.adMats[2], castShadow: false },
      ],
    },
    // 4. Curved Digital LED Screen
    {
      colliderRadius: 0.65,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.28, 0.36, 4.6, 10)), 0, 2.3, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(5.4, 3.0, 0.38)), 0, 5.4, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(5.1, 2.7, 0.44)), 0, 5.4, 0), mat: m.adMats[3], castShadow: false },
      ],
    },
    // 5. V-Shaped Dual-Faced Roadside Hoarding
    {
      colliderRadius: 0.7,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.28, 0.36, 5.4, 10)), 0, 2.7, 0), mat: m.steel },
        { geo: pos(g(new THREE.BoxGeometry(5.2, 2.6, 0.24)), -0.35, 5.6, 0.45, 0, 0.24), mat: m.adMats[4], castShadow: false },
        { geo: pos(g(new THREE.BoxGeometry(5.2, 2.6, 0.24)), -0.35, 5.6, -0.45, 0, -0.24), mat: m.adMats[0], castShadow: false },
      ],
    },
  ];
}

function buildShopCafeModels(g: <T extends THREE.BufferGeometry>(x: T) => T, m: any): MicroArchetype[] {
  return [
    // 1. Bistro Table + 2 Chairs + Patio Umbrella
    {
      colliderRadius: 0.85,
      parts: [
        { geo: pos(g(new THREE.CylinderGeometry(0.45, 0.45, 0.06, 12)), 0, 0.76, 0), mat: m.wood },
        { geo: pos(g(new THREE.CylinderGeometry(0.05, 0.14, 0.76, 8)), 0, 0.38, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.CylinderGeometry(0.035, 0.04, 2.35, 8)), 0, 1.18, 0), mat: m.wood },
        { geo: pos(g(new THREE.ConeGeometry(1.25, 0.45, 8)), 0, 2.38, 0), mat: m.red },
        { geo: pos(g(new THREE.BoxGeometry(0.44, 0.46, 0.44)), -0.74, 0.23, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(0.44, 0.46, 0.44)), 0.74, 0.23, 0), mat: m.darkIron },
      ],
    },
    // 2. Sidewalk A-Frame Chalkboard Menu Sign
    {
      colliderRadius: 0.32,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(0.68, 1.05, 0.06)), 0, 0.52, 0.16, -0.22), mat: m.chalkMenu },
        { geo: pos(g(new THREE.BoxGeometry(0.68, 1.05, 0.06)), 0, 0.52, -0.16, 0.22), mat: m.chalkMenu },
      ],
    },
    // 3. Twin Terracotta Cafe Planter Boxes with Shrubs
    {
      colliderRadius: 0.65,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(0.68, 0.58, 0.68)), -0.75, 0.29, 0), mat: m.terracotta },
        { geo: pos(g(new THREE.IcosahedronGeometry(0.44, 1)), -0.75, 0.76, 0), mat: m.shrub },
        { geo: pos(g(new THREE.BoxGeometry(0.68, 0.58, 0.68)), 0.75, 0.29, 0), mat: m.terracotta },
        { geo: pos(g(new THREE.IcosahedronGeometry(0.44, 1)), 0.75, 0.76, 0), mat: m.shrub },
      ],
    },
    // 4. Outdoor Timber Streetery Picnic Bench
    {
      colliderRadius: 0.9,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(1.75, 0.08, 0.72)), 0, 0.75, 0), mat: m.wood },
        { geo: pos(g(new THREE.BoxGeometry(1.75, 0.06, 0.32)), 0, 0.44, 0.58), mat: m.wood },
        { geo: pos(g(new THREE.BoxGeometry(1.75, 0.06, 0.32)), 0, 0.44, -0.58), mat: m.wood },
        { geo: pos(g(new THREE.BoxGeometry(0.1, 0.74, 1.35)), -0.68, 0.37, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(0.1, 0.74, 1.35)), 0.68, 0.37, 0), mat: m.darkIron },
      ],
    },
    // 5. Illuminated Storefront Mini-Totem Sign
    {
      colliderRadius: 0.38,
      parts: [
        { geo: pos(g(new THREE.BoxGeometry(0.64, 1.92, 0.24)), 0, 0.96, 0), mat: m.darkIron },
        { geo: pos(g(new THREE.BoxGeometry(0.54, 1.35, 0.27)), 0, 1.12, 0), mat: m.adMats[1], castShadow: false },
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// PROCEDURAL CANVAS TEXTURES FOR CLOCKS, MAPS, BILLBOARDS & STREET SIGNS
// ---------------------------------------------------------------------------

function createClockDialTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#fefce8';
  ctx.fillRect(0, 0, 256, 256);
  ctx.strokeStyle = '#1e293b';
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.arc(128, 128, 114, 0, Math.PI * 2);
  ctx.stroke();

  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(128 + Math.cos(a) * 86, 128 + Math.sin(a) * 86);
    ctx.lineTo(128 + Math.cos(a) * 104, 128 + Math.sin(a) * 104);
    ctx.lineWidth = i % 3 === 0 ? 7 : 4;
    ctx.stroke();
  }
  // Hour & minute hands (10:10)
  ctx.lineWidth = 8;
  ctx.beginPath();
  ctx.moveTo(128, 128);
  ctx.lineTo(84, 96);
  ctx.stroke();
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(128, 128);
  ctx.lineTo(182, 82);
  ctx.stroke();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createInfoBoardTexture(headerHex: string, title: string): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, 256, 256);
  ctx.fillStyle = headerHex;
  ctx.fillRect(0, 0, 256, 46);
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 24px sans-serif';
  ctx.fillText(title, 20, 32);

  ctx.fillStyle = '#dbeafe';
  ctx.fillRect(16, 62, 224, 128);
  ctx.strokeStyle = '#ef4444';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(28, 170);
  ctx.lineTo(95, 118);
  ctx.lineTo(170, 145);
  ctx.lineTo(224, 84);
  ctx.stroke();

  ctx.fillStyle = '#475569';
  for (let y = 204; y < 246; y += 14) {
    ctx.fillRect(18, y, 210, 7);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createChalkMenuTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#8f5e3c';
  ctx.fillRect(0, 0, 128, 256);
  ctx.fillStyle = '#1e242b';
  ctx.fillRect(10, 10, 108, 236);
  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 20px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('CAFE', 64, 52);
  ctx.fillStyle = '#fde047';
  ctx.fillRect(24, 72, 80, 4);
  ctx.fillStyle = '#cbd5e1';
  for (let y = 96; y < 220; y += 22) ctx.fillRect(22, y, 84, 7);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createBillboardAdTexture(bgHex: string, accentHex: string, headline: string): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = bgHex;
  ctx.fillRect(0, 0, 512, 256);
  ctx.fillStyle = accentHex;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(160, 0);
  ctx.lineTo(110, 256);
  ctx.lineTo(0, 256);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 52px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(headline, 310, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createStreetNameTexture(roadName: string, styleIdx: number): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 128;
  const ctx = c.getContext('2d')!;

  const styles = [
    { bg: '#15803d', fg: '#ffffff', border: '#ffffff' }, // 0: US Green
    { bg: '#1d4ed8', fg: '#ffffff', border: '#ffffff' }, // 1: European Blue
    { bg: '#1e293b', fg: '#fde68a', border: '#d97706' }, // 2: Heritage Cast-Iron Gold
    { bg: '#f8fafc', fg: '#0f172a', border: '#0f172a' }, // 3: Modern White
    { bg: '#14532d', fg: '#ffffff', border: '#e2e8f0' }, // 4: Dual Crossroads Dark Green
  ];
  const st = styles[styleIdx % 5];
  ctx.fillStyle = st.bg;
  ctx.fillRect(0, 0, 512, 128);
  ctx.strokeStyle = st.border;
  ctx.lineWidth = 8;
  ctx.strokeRect(8, 8, 496, 112);

  const label = roadName.length > 22 ? roadName.slice(0, 21) + '…' : roadName;
  ctx.fillStyle = st.fg;
  ctx.font = label.length > 15 ? 'bold 34px sans-serif' : 'bold 44px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, 256, 66);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
