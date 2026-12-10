import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { MapWorldData, ShopData, Vec2 } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { PlayerController } from '../player/PlayerController';
import { createRng, distToSegmentSq, hashString } from '../utils/math';
import { BuildingIndex } from './BuildingIndex';
import { WorldSurfaceMap } from './RoadMask';

export interface CafeTerraceHandle {
  group: THREE.Group;
  /** Cafe / restaurant / bar positions (for minimap icons and ambience). */
  places: Array<{ x: number; z: number; kind: CafeKind; name?: string }>;
  tableCount: number;
  /** Advances the guests' idle animation (seconds). */
  update: (elapsed: number) => void;
  dispose: () => void;
}

/**
 * GPU idle animation for seated guests (instanced, so it costs nothing on the CPU).
 * Every guest gets its own phase from its position: slow breathing sway, now-and-then leaning in
 * or back while talking, head looking around and nodding, and the right forearm gesturing.
 * Local frame: +Z faces the table, hips at y~0.55.
 */
function addGuestAnimation(mat: THREE.MeshStandardMaterial, part: 'body' | 'head', uTime: { value: number }): void {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = uTime;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uTime;
        mat3 rotX(float a) { float c = cos(a), s = sin(a); return mat3(1.0, 0.0, 0.0, 0.0, c, s, 0.0, -s, c); }
        mat3 rotY(float a) { float c = cos(a), s = sin(a); return mat3(c, 0.0, -s, 0.0, 1.0, 0.0, s, 0.0, c); }`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        #ifdef USE_INSTANCING
          vec2 seedP = instanceMatrix[3].xz;
        #else
          vec2 seedP = vec2(0.0);
        #endif
        float ph = fract(sin(dot(seedP, vec2(12.9898, 78.233))) * 43758.5453) * 6.2831;
        float t = uTime;
        // Talking: lean in / sit back now and then (slow random-ish wave), plus breathing
        float talk = sin(t * 0.37 + ph) * sin(t * 0.13 + ph * 1.7);
        float lean = 0.06 * talk + 0.012 * sin(t * 1.6 + ph);
        ${
          part === 'head'
            ? `// Head: look around + small nods, around the neck
               vec3 neck = vec3(0.0, 1.02, -0.05);
               float look = 0.45 * sin(t * 0.29 + ph * 2.3) * smoothstep(0.2, 0.7, abs(sin(t * 0.11 + ph)));
               float nod = 0.07 * sin(t * 2.1 + ph) * max(0.0, talk);
               transformed = neck + rotY(look) * (rotX(nod) * (transformed - neck));`
            : `// Right forearm gestures (forearms are the boxes at |x| ~ 0.2, in front of the torso)
               if (transformed.x > 0.15 && transformed.z > 0.0 && transformed.y > 0.7) {
                 vec3 elbow = vec3(0.2, 0.78, 0.0);
                 float gest = max(0.0, sin(t * 0.8 + ph * 3.0)) * max(0.0, talk) * 0.9;
                 transformed = elbow + rotX(-gest - 0.15 * gest * sin(t * 6.0 + ph)) * (transformed - elbow);
               }`
        }
        // Upper body (torso, arms, head) pivots at the hips; legs stay put
        vec3 hip = vec3(0.0, 0.55, -0.06);
        float w = smoothstep(0.58, 0.68, transformed.y);
        vec3 leaned = hip + rotX(lean) * (transformed - hip);
        transformed = mix(transformed, leaned, w);`
      );
  };
}

export type CafeKind = 'cafe' | 'restaurant' | 'bar';

const UMBRELLA_COLORS = ['#b91c1c', '#f4f1ea', '#1d4e89', '#2f5d3a', '#e9c46a', '#7c2d12'];
const CLOTHES = ['#1e3a5f', '#991b1b', '#d6cfc2', '#1f4d3a', '#2563eb', '#e2e8f0', '#7c2d12', '#334155', '#a16207', '#0f766e', '#18181b', '#be185d'];
const SKIN = ['#f2cbb0', '#e3b393', '#c8926d', '#9e6b4c', '#f5d7c1', '#b47d58'];
const MAX_TABLES = 2400;

export function cafeKindOf(shop: ShopData): CafeKind {
  const t = (shop.rawTag ?? '').toLowerCase();
  if (t === 'bar' || t === 'pub' || t === 'biergarten') return 'bar';
  if (t === 'restaurant' || t === 'fast_food' || t === 'food_court') return 'restaurant';
  return 'cafe';
}

interface Table {
  x: number;
  y: number;
  z: number;
  yaw: number; // chairs sit along this axis
  umbrella: THREE.Color | null;
  seats: Array<{ x: number; y: number; z: number; yaw: number; occupied: boolean }>;
}

/**
 * Street terraces for OSM cafes, restaurants and bars: rows of tables with chairs (and parasols
 * for most cafes) along the frontage between the building and the road, with seated guests.
 */
export function buildCafeTerraces(
  worldData: MapWorldData,
  heightfield: Heightfield,
  surfaceMap: WorldSurfaceMap,
  collisionWorld: CollisionWorld,
  sizeMeters: number
): CafeTerraceHandle {
  const group = new THREE.Group();
  group.name = 'CafeTerraces';
  const half = sizeMeters * 0.5 - 3;
  const shops = (worldData.shops ?? []).filter((s) => s.category === 'cafe' && Math.abs(s.x) < half && Math.abs(s.z) < half);
  const places = shops.map((s) => ({ x: s.x, z: s.z, kind: cafeKindOf(s), name: s.name }));
  const roads = worldData.roads.filter((r) => r.type !== 'footway' && r.type !== 'track' && r.points.length >= 2);

  const bIndex = new BuildingIndex(worldData.buildings);
  const tables: Table[] = [];
  const placed: Vec2[] = [];
  const free = (x: number, z: number) => {
    if (Math.abs(x) > half || Math.abs(z) > half) return false;
    const f = surfaceMap.getFlagsAt(x, z);
    if (f & (WorldSurfaceMap.FLAG_ROAD | WorldSurfaceMap.FLAG_SEA | WorldSurfaceMap.FLAG_WATER)) return false;
    if (bIndex.isInside(x, z, 0.7)) return false;
    for (const p of placed) if ((p.x - x) ** 2 + (p.z - z) ** 2 < 1.75 * 1.75) return false;
    return true;
  };

  for (const shop of shops) {
    if (tables.length >= MAX_TABLES) break;
    const rng = createRng(hashString(`${shop.id}:terrace`));
    const kind = cafeKindOf(shop);
    const umbrellaColor =
      kind === 'bar' ? null : rng() < 0.7 ? new THREE.Color(UMBRELLA_COLORS[Math.floor(rng() * UMBRELLA_COLORS.length)]) : null;
    // Share the table budget fairly when a district has hundreds of places
    const fair = Math.max(2, Math.floor(MAX_TABLES / Math.max(1, shops.length)));
    const want = Math.min(fair, kind === 'restaurant' ? 6 : 4 + Math.floor(rng() * 4));

    // Nearest road: terrace runs parallel to it on the shop's side
    let best = { d2: 25 * 25, cx: 0, cz: 0, ux: 1, uz: 0, edge: 3 };
    for (const r of roads) {
      for (let i = 0; i < r.points.length - 1; i++) {
        const a = r.points[i];
        const b = r.points[i + 1];
        const res = distToSegmentSq(shop.x, shop.z, a.x, a.z, b.x, b.z);
        if (res.distSq < best.d2) {
          const len = Math.hypot(b.x - a.x, b.z - a.z) || 1;
          best = { d2: res.distSq, cx: res.cx, cz: res.cz, ux: (b.x - a.x) / len, uz: (b.z - a.z) / len, edge: r.width * 0.5 };
        }
      }
    }
    const candidates: Array<{ x: number; z: number; yaw: number }> = [];
    if (best.d2 < 25 * 25) {
      let nx = shop.x - best.cx;
      let nz = shop.z - best.cz;
      const nl = Math.hypot(nx, nz) || 1;
      nx /= nl;
      nz /= nl;
      const yaw = Math.atan2(best.ux, best.uz);
      const along = (shop.x - best.cx) * best.ux + (shop.z - best.cz) * best.uz;
      for (const off of [best.edge + 1.4, best.edge + 3.1, best.edge + 4.8]) {
        for (const k of [0, 1, -1, 2, -2, 3, -3]) {
          const t = along + k * 1.9;
          candidates.push({ x: best.cx + best.ux * t + nx * off, z: best.cz + best.uz * t + nz * off, yaw });
        }
      }
    }
    // Fallback (plazas, pedestrian streets): a ring around the entrance
    for (const r of [3, 5]) {
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        candidates.push({ x: shop.x + Math.cos(a) * r, z: shop.z + Math.sin(a) * r, yaw: a });
      }
    }

    let n = 0;
    for (const c of candidates) {
      if (n >= want || tables.length >= MAX_TABLES) break;
      if (!free(c.x, c.z)) continue;
      // chairs on both sides must be free too
      const sx = Math.sin(c.yaw) * 0.68;
      const sz = Math.cos(c.yaw) * 0.68;
      if (bIndex.isInside(c.x + sx, c.z + sz, 0.3) || bIndex.isInside(c.x - sx, c.z - sz, 0.3)) continue;
      placed.push({ x: c.x, z: c.z });
      const y = PlayerController.getWalkSurfaceY(c.x, c.z, heightfield, surfaceMap);
      const seats: Table['seats'] = [];
      for (const s of [1, -1]) {
        const px = c.x + sx * s;
        const pz = c.z + sz * s;
        seats.push({
          x: px,
          y: PlayerController.getWalkSurfaceY(px, pz, heightfield, surfaceMap),
          z: pz,
          yaw: c.yaw + (s > 0 ? Math.PI : 0), // face the table
          occupied: rng() < 0.45,
        });
      }
      tables.push({ x: c.x, y, z: c.z, yaw: c.yaw, umbrella: umbrellaColor && rng() < 0.85 ? umbrellaColor : null, seats });
      collisionWorld.addCircle({ kind: 'prop', x: c.x, z: c.z, radius: 0.5, label: 'cafe_table' });
      n++;
    }
  }

  if (tables.length === 0) return { group, places, tableCount: 0, update: () => {}, dispose: () => {} };

  // ---- Geometry ----
  const tableGeo = mergeGeometries(
    [
      new THREE.CylinderGeometry(0.42, 0.42, 0.04, 14).translate(0, 0.75, 0),
      new THREE.CylinderGeometry(0.03, 0.03, 0.73, 6).translate(0, 0.375, 0),
      new THREE.CylinderGeometry(0.22, 0.24, 0.03, 10).translate(0, 0.015, 0),
    ].map((g) => g.toNonIndexed())
  );
  const chairGeo = mergeGeometries(
    [
      new THREE.BoxGeometry(0.42, 0.04, 0.42).translate(0, 0.46, 0),
      new THREE.BoxGeometry(0.42, 0.44, 0.04).translate(0, 0.7, -0.2),
      ...[-0.18, 0.18].flatMap((x) => [-0.18, 0.18].map((z) => new THREE.BoxGeometry(0.03, 0.46, 0.03).translate(x, 0.23, z))),
    ].map((g) => g.toNonIndexed())
  );
  const poleGeo = new THREE.CylinderGeometry(0.025, 0.025, 2.3, 6).translate(0, 1.15, 0);
  const canopyGeo = new THREE.ConeGeometry(1.15, 0.4, 8, 1, true).translate(0, 2.35, 0);
  // Seated guest (local +Z faces the table): torso, head, thighs, shins, forearms on the table
  const bodyGeo = mergeGeometries(
    [
      new THREE.BoxGeometry(0.36, 0.5, 0.22).translate(0, 0.76, -0.06),
      new THREE.BoxGeometry(0.34, 0.14, 0.44).translate(0, 0.53, 0.14),
      new THREE.BoxGeometry(0.3, 0.44, 0.12).translate(0, 0.24, 0.34),
      new THREE.BoxGeometry(0.1, 0.1, 0.36).translate(-0.2, 0.78, 0.18),
      new THREE.BoxGeometry(0.1, 0.1, 0.36).translate(0.2, 0.78, 0.18),
    ].map((g) => g.toNonIndexed())
  );
  const headGeo = new THREE.SphereGeometry(0.11, 10, 8).translate(0, 1.14, -0.04);
  const cupGeo = new THREE.CylinderGeometry(0.04, 0.035, 0.08, 8).translate(0.08, 0.81, 0.38);

  const tableMat = new THREE.MeshStandardMaterial({ color: '#2b2f33', roughness: 0.5, metalness: 0.5 });
  const chairMat = new THREE.MeshStandardMaterial({ color: '#8a6a4a', roughness: 0.8 });
  const poleMat = new THREE.MeshStandardMaterial({ color: '#d9d4c7', roughness: 0.6 });
  const canopyMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.85, side: THREE.DoubleSide });
  const bodyMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.85 });
  const headMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.7 });
  const uTime = { value: 0 };
  addGuestAnimation(bodyMat, 'body', uTime);
  addGuestAnimation(headMat, 'head', uTime);
  const cupMat = new THREE.MeshStandardMaterial({ color: '#f8fafc', roughness: 0.4 });

  const seatCount = tables.length * 2;
  const occupied = tables.flatMap((t) => t.seats.filter((s) => s.occupied));
  const withUmbrella = tables.filter((t) => t.umbrella);
  const tablesIm = new THREE.InstancedMesh(tableGeo, tableMat, tables.length);
  const chairsIm = new THREE.InstancedMesh(chairGeo, chairMat, seatCount);
  const polesIm = new THREE.InstancedMesh(poleGeo, poleMat, Math.max(1, withUmbrella.length));
  const canopiesIm = new THREE.InstancedMesh(canopyGeo, canopyMat, Math.max(1, withUmbrella.length));
  const bodiesIm = new THREE.InstancedMesh(bodyGeo, bodyMat, Math.max(1, occupied.length));
  const headsIm = new THREE.InstancedMesh(headGeo, headMat, Math.max(1, occupied.length));
  const cupsIm = new THREE.InstancedMesh(cupGeo, cupMat, Math.max(1, occupied.length));
  polesIm.count = canopiesIm.count = withUmbrella.length;
  bodiesIm.count = headsIm.count = cupsIm.count = occupied.length;

  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const one = new THREE.Vector3(1, 1, 1);
  const v = new THREE.Vector3();
  const rng = createRng(hashString(worldData.placeName) + 707);
  let si = 0;
  let ui = 0;
  let oi = 0;
  tables.forEach((t, i) => {
    q.setFromAxisAngle(up, t.yaw);
    m.compose(v.set(t.x, t.y, t.z), q, one);
    tablesIm.setMatrixAt(i, m);
    if (t.umbrella) {
      polesIm.setMatrixAt(ui, m);
      canopiesIm.setMatrixAt(ui, m);
      canopiesIm.setColorAt(ui, t.umbrella);
      ui++;
    }
    for (const s of t.seats) {
      q.setFromAxisAngle(up, s.yaw);
      m.compose(v.set(s.x, s.y, s.z), q, one);
      chairsIm.setMatrixAt(si++, m);
      if (s.occupied) {
        bodiesIm.setMatrixAt(oi, m);
        bodiesIm.setColorAt(oi, new THREE.Color(CLOTHES[Math.floor(rng() * CLOTHES.length)]));
        headsIm.setMatrixAt(oi, m);
        headsIm.setColorAt(oi, new THREE.Color(SKIN[Math.floor(rng() * SKIN.length)]));
        cupsIm.setMatrixAt(oi, m);
        oi++;
      }
    }
  });
  const all = [tablesIm, chairsIm, polesIm, canopiesIm, bodiesIm, headsIm, cupsIm];
  bodiesIm.frustumCulled = false;
  headsIm.frustumCulled = false;
  for (const im of all) {
    im.castShadow = true;
    im.receiveShadow = true;
    im.instanceMatrix.needsUpdate = true;
    if (im.instanceColor) im.instanceColor.needsUpdate = true;
    group.add(im);
  }

  return {
    group,
    places,
    tableCount: tables.length,
    update(elapsed: number) {
      uTime.value = elapsed;
    },
    dispose() {
      for (const im of all) {
        im.geometry.dispose();
        im.dispose();
      }
      for (const mt of [tableMat, chairMat, poleMat, canopyMat, bodyMat, headMat, cupMat]) mt.dispose();
    },
  };
}
