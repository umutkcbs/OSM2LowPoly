import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { MapWorldData, Vec2 } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { createRng, hashString } from '../utils/math';
import { BuildingIndex } from './BuildingIndex';
import { WorldSurfaceMap } from './RoadMask';

export interface BeachPropsHandle {
  group: THREE.Group;
  count: number;
  dispose: () => void;
}

/** Beach-club colour sets: [umbrella canopy, sunbed cushion]. */
const CLUB_COLORS: Array<[string, string]> = [
  ['#f4f1ea', '#1d4e89'], // white / navy
  ['#1d4e89', '#f4f1ea'], // navy / white
  ['#e9c46a', '#f4f1ea'], // straw yellow
  ['#e76f51', '#f4f1ea'], // coral
  ['#2a9d8f', '#f4f1ea'], // teal
  ['#c1121f', '#f4f1ea'], // red
  ['#f4f1ea', '#2a9d8f'], // white / teal
];

interface Placement {
  x: number;
  y: number;
  z: number;
  yaw: number; // facing the sea
  canopy: THREE.Color;
  cushion: THREE.Color;
  thatched: boolean;
}

/**
 * Lays out beach-club rows along the shoreline on sand: an umbrella with two sunbeds per spot,
 * rows parallel to the OSM coastline, everything facing the water. Each ~60 m stretch of beach
 * gets its own club colours; some stretches use straw (thatched) parasols.
 */
export function buildBeachProps(
  worldData: MapWorldData,
  heightfield: Heightfield,
  surfaceMap: WorldSurfaceMap,
  collisionWorld: CollisionWorld,
  sizeMeters: number
): BeachPropsHandle {
  const group = new THREE.Group();
  group.name = 'BeachProps';
  const rng = createRng(hashString(worldData.placeName) + 4421);
  const half = sizeMeters * 0.5 - 4;
  const placements: Placement[] = [];
  const bIndex = new BuildingIndex(worldData.buildings);
  const taken = new Set<string>();

  const isSand = (x: number, z: number) => {
    if (Math.abs(x) > half || Math.abs(z) > half) return false;
    const f = surfaceMap.getFlagsAt(x, z);
    if (!(f & WorldSurfaceMap.FLAG_SAND)) return false;
    return !(
      f &
      (WorldSurfaceMap.FLAG_SEA |
        WorldSurfaceMap.FLAG_WATER |
        WorldSurfaceMap.FLAG_ROAD |
        WorldSurfaceMap.FLAG_SIDEWALK |
        WorldSurfaceMap.FLAG_PLAZA)
    );
  };

  const hasSand = worldData.landAreas.some((a) => a.kind === 'sand');
  if (hasSand && worldData.coastlines.length > 0) {
    const SPACING = 5.2; // along the shore
    const ROWS = [7, 12.5, 18, 23.5, 29]; // metres inland from the waterline
    for (const line of worldData.coastlines) {
      let along = 0;
      for (let i = 0; i < line.length - 1; i++) {
        const a: Vec2 = line[i];
        const b: Vec2 = line[i + 1];
        const len = Math.hypot(b.x - a.x, b.z - a.z);
        if (len < 0.5) continue;
        const dx = (b.x - a.x) / len;
        const dz = (b.z - a.z) / len;
        // OSM coastlines keep the sea on their right; right normal here is (-dz, dx)
        const seaX = -dz;
        const seaZ = dx;
        const yaw = Math.atan2(seaX, seaZ);
        for (let t = SPACING * 0.5 - (along % SPACING); t < len; t += SPACING) {
          const cx = a.x + dx * t;
          const cz = a.z + dz * t;
          const stretch = Math.floor((along + t) / 60);
          const club = CLUB_COLORS[(hashString(`${worldData.placeName}:${stretch}`) >>> 0) % CLUB_COLORS.length];
          const thatched = (hashString(`thatch:${stretch}`) >>> 0) % 5 === 0;
          for (const d of ROWS) {
            const x = cx - seaX * d;
            const z = cz - seaZ * d;
            // the whole spot (umbrella + beds) must be on open sand
            if (!isSand(x, z) || !isSand(x + dx * 1.3, z + dz * 1.3) || !isSand(x - dx * 1.3, z - dz * 1.3)) continue;
            if (bIndex.isInside(x, z, 2.0)) continue;
            if (rng() < 0.14) continue; // a few empty spots
            const key = `${Math.round(x / 3)},${Math.round(z / 3)}`;
            if (taken.has(key)) continue;
            taken.add(key);
            placements.push({
              x,
              y: heightfield.getHeight(x, z),
              z,
              yaw,
              canopy: new THREE.Color(club[0]),
              cushion: new THREE.Color(club[1]),
              thatched,
            });
          }
        }
        along += len;
      }
    }
  }

  if (placements.length === 0) return { group, count: 0, dispose: () => {} };

  // ---- Geometry (local +Z faces the sea) ----
  const poleGeo = new THREE.CylinderGeometry(0.035, 0.04, 2.35, 6);
  poleGeo.translate(0, 1.175, 0);
  const canopyGeo = new THREE.ConeGeometry(1.4, 0.45, 12, 1, true);
  canopyGeo.translate(0, 2.42, 0);
  const thatchGeo = new THREE.ConeGeometry(1.5, 0.75, 9, 2, false);
  thatchGeo.translate(0, 2.55, 0);

  // Sunbed: frame + legs + raised backrest at the land-side end
  const frameParts: THREE.BufferGeometry[] = [];
  const base = new THREE.BoxGeometry(0.64, 0.07, 1.95);
  base.translate(0, 0.3, 0);
  frameParts.push(base);
  for (const [lx, lz] of [
    [-0.27, -0.85],
    [0.27, -0.85],
    [-0.27, 0.85],
    [0.27, 0.85],
  ]) {
    const leg = new THREE.BoxGeometry(0.05, 0.28, 0.05);
    leg.translate(lx, 0.14, lz);
    frameParts.push(leg);
  }
  const back = new THREE.BoxGeometry(0.64, 0.06, 0.72);
  back.rotateX(-0.75);
  back.translate(0, 0.55, -0.82);
  frameParts.push(back);
  const frameGeo = mergeGeometries(frameParts.map((g) => g.toNonIndexed()));
  frameParts.forEach((g) => g.dispose());
  const cushionParts = [new THREE.BoxGeometry(0.58, 0.05, 1.2), new THREE.BoxGeometry(0.58, 0.05, 0.66)];
  cushionParts[0].translate(0, 0.36, 0.3);
  cushionParts[1].rotateX(-0.75);
  cushionParts[1].translate(0, 0.6, -0.79);
  const cushionGeo = mergeGeometries(cushionParts.map((g) => g.toNonIndexed()));
  cushionParts.forEach((g) => g.dispose());

  const poleMat = new THREE.MeshStandardMaterial({ color: '#e8e4da', roughness: 0.5, metalness: 0.3 });
  const canopyMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.85, side: THREE.DoubleSide });
  const thatchMat = new THREE.MeshStandardMaterial({ color: '#b08d57', roughness: 1.0, flatShading: true });
  const frameMat = new THREE.MeshStandardMaterial({ color: '#f1efe9', roughness: 0.6 });
  const cushionMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.9 });

  const fabric = placements.filter((p) => !p.thatched);
  const straw = placements.filter((p) => p.thatched);
  const poles = new THREE.InstancedMesh(poleGeo, poleMat, placements.length);
  const canopies = new THREE.InstancedMesh(canopyGeo, canopyMat, Math.max(1, fabric.length));
  const thatches = new THREE.InstancedMesh(thatchGeo, thatchMat, Math.max(1, straw.length));
  const frames = new THREE.InstancedMesh(frameGeo, frameMat, placements.length * 2);
  const cushions = new THREE.InstancedMesh(cushionGeo, cushionMat, placements.length * 2);
  canopies.count = fabric.length;
  thatches.count = straw.length;

  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const pos = new THREE.Vector3();
  const one = new THREE.Vector3(1, 1, 1);
  let fi = 0;
  let si = 0;
  placements.forEach((p, i) => {
    q.setFromAxisAngle(up, p.yaw);
    m.compose(pos.set(p.x, p.y, p.z), q, one);
    poles.setMatrixAt(i, m);
    if (p.thatched) thatches.setMatrixAt(si++, m);
    else {
      canopies.setMatrixAt(fi, m);
      canopies.setColorAt(fi, p.canopy);
      fi++;
    }
    // Two sunbeds side by side, slightly seaward of the pole, a touch of random angle
    const sideX = Math.cos(p.yaw);
    const sideZ = -Math.sin(p.yaw);
    const fwdX = Math.sin(p.yaw);
    const fwdZ = Math.cos(p.yaw);
    for (const s of [-1, 1]) {
      const bx = p.x + sideX * s * 0.72 + fwdX * 0.35;
      const bz = p.z + sideZ * s * 0.72 + fwdZ * 0.35;
      q.setFromAxisAngle(up, p.yaw + (rng() - 0.5) * 0.18);
      m.compose(pos.set(bx, heightfield.getHeight(bx, bz), bz), q, one);
      const k = i * 2 + (s < 0 ? 0 : 1);
      frames.setMatrixAt(k, m);
      cushions.setMatrixAt(k, m);
      cushions.setColorAt(k, p.cushion);
    }
    collisionWorld.addCircle({ kind: 'prop', x: p.x, z: p.z, radius: 0.12, label: 'beach_umbrella' });
  });

  for (const im of [poles, canopies, thatches, frames, cushions]) {
    im.castShadow = true;
    im.receiveShadow = true;
    im.instanceMatrix.needsUpdate = true;
    if (im.instanceColor) im.instanceColor.needsUpdate = true;
    group.add(im);
  }

  return {
    group,
    count: placements.length,
    dispose() {
      for (const g of [poleGeo, canopyGeo, thatchGeo, frameGeo, cushionGeo]) g.dispose();
      for (const mt of [poleMat, canopyMat, thatchMat, frameMat, cushionMat]) mt.dispose();
      for (const im of [poles, canopies, thatches, frames, cushions]) im.dispose();
    },
  };
}
