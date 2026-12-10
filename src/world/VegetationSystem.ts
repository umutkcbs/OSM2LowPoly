import * as THREE from 'three';
import { QualityPreset } from '../config/worldConfig';
import { ChunkBounds, MapWorldData, TreePoint } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { ProceduralTextures } from './ProceduralTextures';
import { WorldSurfaceMap } from './RoadMask';
import { createRng, fbm2D, hashString } from '../utils/math';

export interface VegetationHandle {
  group: THREE.Group;
  grassMesh: THREE.InstancedMesh | null;
  treeCount: number;
  grassCount: number;
  update: (elapsed: number) => void;
  dispose: () => void;
}

type Species = 'oak' | 'pine' | 'cypress' | 'palm' | 'birch';

export function buildVegetationSystem(
  worldData: MapWorldData,
  heightfield: Heightfield,
  surfaceMap: WorldSurfaceMap,
  collisionWorld: CollisionWorld,
  textures: ProceduralTextures,
  sizeMeters: number,
  quality: QualityPreset,
  bounds?: ChunkBounds
): VegetationHandle {
  const group = new THREE.Group();
  group.name = 'Vegetation';

  const windUniform = { value: 0 };
  const chunkSeed = bounds ? Math.round(bounds.minX * 31 + bounds.minZ * 17) : 0;
  const rng = createRng(hashString(worldData.placeName) + 881 + chunkSeed);
  const half = sizeMeters * 0.5 - 8;
  const minX = bounds ? Math.max(-half, bounds.minX) : -half;
  const maxX = bounds ? Math.min(half, bounds.maxX) : half;
  const minZ = bounds ? Math.max(-half, bounds.minZ) : -half;
  const maxZ = bounds ? Math.min(half, bounds.maxZ) : half;
  const spanX = Math.max(1, maxX - minX);
  const spanZ = Math.max(1, maxZ - minZ);
  const areaFrac = bounds ? Math.min(1, (spanX * spanZ) / (sizeMeters * sizeMeters)) : 1;
  const maxTreesForRegion = Math.max(6, Math.round(quality.maxTrees * areaFrac));
  const isWarmLatitude = Math.abs(worldData.centerLat) < 38;

  const placedTrees: Array<{ x: number; z: number; species: Species; scale: number }> = [];
  const treeGrid = new Set<string>();

  const tryPlaceTree = (x: number, z: number, species?: Species, scale?: number, minSpacing = 5.5) => {
    if (placedTrees.length >= maxTreesForRegion) return false;
    if (x < minX || x >= maxX || z < minZ || z >= maxZ) return false;
    if (surfaceMap.isRoadOrSidewalk(x, z) || surfaceMap.isWater(x, z)) return false;
    if (collisionWorld.isInsideAnyBuilding(x, z, 1.8)) return false;
    if (heightfield.getSlope(x, z) > 0.34) return false;
    // Beaches: no oaks or pines on the sand, just an occasional palm
    const onSand = (surfaceMap.getFlagsAt(x, z) & WorldSurfaceMap.FLAG_SAND) !== 0;
    if (onSand && (species ?? 'palm') !== 'palm') return false;
    if (onSand && !species && rng() > 0.12) return false;

    const gx = Math.round(x / minSpacing);
    const gz = Math.round(z / minSpacing);
    const key = `${gx},${gz}`;
    if (treeGrid.has(key)) return false;
    treeGrid.add(key);

    const pickedSpecies = species || (onSand ? 'palm' : pickSpecies(rng(), isWarmLatitude, surfaceMap.getFlagsAt(x, z)));
    const s = scale || 0.8 + rng() * 0.55;
    placedTrees.push({ x, z, species: pickedSpecies, scale: s });

    collisionWorld.addCircle({
      kind: 'tree',
      x,
      z,
      radius: 0.55 * s,
      label: pickedSpecies,
    });
    return true;
  };

  for (const t of worldData.explicitTrees as TreePoint[]) {
    tryPlaceTree(t.x, t.z, t.species, t.scale, 3.8);
  }

  for (const road of worldData.roads) {
    if (road.type === 'footway' || road.type === 'track' || road.type === 'motorway' || road.isBridge) continue;
    const spacing = road.type === 'primary' ? 13 : 17;
    const offset = road.width * 0.5 + (road.hasSidewalk ? road.sidewalkWidth + 1.1 : 1.6);
    for (let i = 0; i < road.points.length - 1; i++) {
      const a = road.points[i];
      const b = road.points[i + 1];
      const len = Math.hypot(b.x - a.x, b.z - a.z);
      if (len < 6) continue;
      const nx = -(b.z - a.z) / len;
      const nz = (b.x - a.x) / len;
      const steps = Math.floor(len / spacing);
      for (let s = 0; s < steps; s++) {
        const t = (s + 0.5) / Math.max(1, steps);
        const px = a.x + (b.x - a.x) * t;
        const pz = a.z + (b.z - a.z) * t;
        if (rng() < 0.82) tryPlaceTree(px + nx * offset, pz + nz * offset, isWarmLatitude && rng() < 0.35 ? 'palm' : 'oak', 0.85 + rng() * 0.28, 4.8);
        if (rng() < 0.82) tryPlaceTree(px - nx * offset, pz - nz * offset, isWarmLatitude && rng() < 0.35 ? 'palm' : 'birch', 0.85 + rng() * 0.28, 4.8);
      }
    }
  }

  let attempts = 0;
  const maxAttempts = maxTreesForRegion * 9;
  while (placedTrees.length < maxTreesForRegion && attempts < maxAttempts) {
    attempts++;
    const x = minX + rng() * spanX;
    const z = minZ + rng() * spanZ;
    const flags = surfaceMap.getFlagsAt(x, z);
    const inForest = (flags & WorldSurfaceMap.FLAG_FOREST) !== 0;
    const inPark = (flags & WorldSurfaceMap.FLAG_PARK) !== 0;
    const inPlaza = (flags & WorldSurfaceMap.FLAG_PLAZA) !== 0;
    const satGreen = surfaceMap.getImageryGreenness(x, z);
    const density = inForest
      ? 0.98
      : inPark
        ? 0.82
        : inPlaza
          ? 0.14
          : fbm2D(x * 0.008, z * 0.008, 3) * (0.58 + satGreen * 0.9);
    if (rng() > density * 0.88) continue;
    tryPlaceTree(x, z, undefined, undefined, inForest ? 3.8 : inPark ? 4.8 : inPlaza ? 10.0 : 6.0);
  }

  const speciesGroups: Record<Species, typeof placedTrees> = {
    oak: [],
    pine: [],
    cypress: [],
    palm: [],
    birch: [],
  };
  for (const t of placedTrees) speciesGroups[t.species].push(t);

  const trunkMat = new THREE.MeshStandardMaterial({
    color: '#6b4d3b',
    map: textures.barkMap,
    bumpMap: textures.barkBump,
    bumpScale: 0.14,
    roughness: 0.92,
  });
  const birchTrunkMat = new THREE.MeshStandardMaterial({
    color: '#dbd8cf',
    bumpMap: textures.barkBump,
    bumpScale: 0.09,
    roughness: 0.85,
  });

  const createFoliageMat = (baseHex: string) => {
    const mat = new THREE.MeshStandardMaterial({
      color: baseHex,
      map: textures.foliageMap,
      bumpMap: textures.foliageBump,
      bumpScale: 0.18,
      roughness: 0.84,
      metalness: 0.02,
    });
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = windUniform;
      shader.vertexShader = `uniform float uTime;\n` + shader.vertexShader;
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        /* glsl */ `
        #include <begin_vertex>
        float sway = sin(uTime * 1.8 + position.y * 0.8 + float(gl_InstanceID) * 1.37) * 0.09 * max(0.0, position.y - 1.5);
        transformed.x += sway;
        transformed.z += sway * 0.5;
        `
      );
    };
    return mat;
  };

  const oakMat = createFoliageMat('#3d7a36');
  const pineMat = createFoliageMat('#255934');
  const cypressMat = createFoliageMat('#2e633b');
  const palmMat = createFoliageMat('#4a8c3a');
  const birchMat = createFoliageMat('#659c42');

  const dummy = new THREE.Object3D();
  const cTmp = new THREE.Color();

  const populateSpecies = (
    list: typeof placedTrees,
    trunkGeo: THREE.BufferGeometry,
    canopyGeo: THREE.BufferGeometry,
    tMat: THREE.Material,
    cMat: THREE.Material,
    hueShift: number
  ) => {
    if (list.length === 0) return;
    const trunks = new THREE.InstancedMesh(trunkGeo, tMat, list.length);
    const canopies = new THREE.InstancedMesh(canopyGeo, cMat, list.length);
    trunks.castShadow = true;
    trunks.receiveShadow = true;
    canopies.castShadow = true;
    canopies.receiveShadow = true;

    list.forEach((t, i) => {
      const y = heightfield.getHeight(t.x, t.z);
      dummy.position.set(t.x, y, t.z);
      dummy.rotation.set(0, (i * 1.73) % (Math.PI * 2), 0);
      dummy.scale.setScalar(t.scale);
      dummy.updateMatrix();
      trunks.setMatrixAt(i, dummy.matrix);
      canopies.setMatrixAt(i, dummy.matrix);

      cTmp.setHSL(hueShift + ((i % 7) - 3) * 0.012, 0.44, 0.34 + (i % 5) * 0.03);
      canopies.setColorAt(i, cTmp);
    });

    group.add(trunks, canopies);
  };

  // High-poly multi-branching tree archetypes
  populateSpecies(speciesGroups.oak, makeBranchingTrunkGeo(0.3, 3.2), makeOrganicLeafClusterGeo(7, 4.3, 1.8), trunkMat, oakMat, 0.3);
  populateSpecies(speciesGroups.pine, makeTaperedTrunkGeo(0.22, 4.2), makeHighPolyPineGeo(), trunkMat, pineMat, 0.36);
  populateSpecies(speciesGroups.cypress, makeTaperedTrunkGeo(0.18, 2.8), makeHighPolyCypressGeo(), trunkMat, cypressMat, 0.34);
  populateSpecies(speciesGroups.palm, makeCurvedPalmTrunkGeo(), makeFeatheredPalmCanopyGeo(), trunkMat, palmMat, 0.28);
  populateSpecies(speciesGroups.birch, makeBranchingTrunkGeo(0.18, 3.4), makeOrganicLeafClusterGeo(6, 4.4, 1.5), birchTrunkMat, birchMat, 0.26);

  // High-poly multi-blade curved grass clumps
  const grassCountTarget = Math.max(20, Math.round(quality.grassInstances * areaFrac));
  const grassGeo = createCurvedGrassClumpGeometry();
  const grassMat = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    roughness: 0.88,
    side: THREE.DoubleSide,
  });
  grassMat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = windUniform;
    shader.vertexShader = `uniform float uTime;\n` + shader.vertexShader;
    shader.vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      /* glsl */ `
      #include <begin_vertex>
      float gSway = sin(uTime * 2.4 + float(gl_InstanceID) * 0.53) * 0.14 * position.y;
      transformed.x += gSway;
      transformed.z += gSway * 0.6;
      `
    );
  };

  const grassMatrices: THREE.Matrix4[] = [];
  const grassColors: THREE.Color[] = [];
  const gDummy = new THREE.Object3D();

  for (let i = 0; i < grassCountTarget * 3 && grassMatrices.length < grassCountTarget; i++) {
    const x = minX + rng() * spanX;
    const z = minZ + rng() * spanZ;
    if (surfaceMap.isRoadOrSidewalk(x, z) || surfaceMap.isWater(x, z)) continue;
    // Keep paved urban concrete plazas clean (no wild meadow grass blades sticking through stone plazas!)
    if (surfaceMap.getFlagsAt(x, z) & (WorldSurfaceMap.FLAG_PLAZA | WorldSurfaceMap.FLAG_SAND)) continue;
    if (collisionWorld.isInsideAnyBuilding(x, z, 0.35)) continue;
    if (heightfield.getSlope(x, z) > 0.34) continue;

    const y = heightfield.getHeight(x, z);
    gDummy.position.set(x, y - 0.04, z);
    gDummy.rotation.set(0, rng() * Math.PI * 2, 0);
    const s = 0.62 + rng() * 0.72;
    gDummy.scale.set(s, s * (0.7 + rng() * 0.48), s);
    gDummy.updateMatrix();
    grassMatrices.push(gDummy.matrix.clone());

    const shade = 0.2 + rng() * 0.11;
    grassColors.push(new THREE.Color().setHSL(0.28 + (rng() - 0.5) * 0.04, 0.46, shade));
  }

  let grassMesh: THREE.InstancedMesh | null = null;
  if (grassMatrices.length > 0) {
    grassMesh = new THREE.InstancedMesh(grassGeo, grassMat, grassMatrices.length);
    grassMatrices.forEach((m, i) => {
      grassMesh!.setMatrixAt(i, m);
      grassMesh!.setColorAt(i, grassColors[i]);
    });
    grassMesh.receiveShadow = true;
    grassMesh.name = 'InstancedGrass';
    group.add(grassMesh);
  } else {
    grassGeo.dispose();
  }

  return {
    group,
    grassMesh,
    treeCount: placedTrees.length,
    grassCount: grassMatrices.length,
    update(elapsed: number) {
      windUniform.value = elapsed;
    },
    dispose() {
      group.traverse((obj) => {
        if (obj instanceof THREE.InstancedMesh) obj.geometry.dispose();
      });
      trunkMat.dispose();
      birchTrunkMat.dispose();
      oakMat.dispose();
      pineMat.dispose();
      cypressMat.dispose();
      palmMat.dispose();
      birchMat.dispose();
      grassMat.dispose();
    },
  };
}

function pickSpecies(r: number, isWarm: boolean, flags: number): Species {
  if (flags & WorldSurfaceMap.FLAG_FOREST) {
    return r < 0.6 ? 'pine' : r < 0.85 ? 'oak' : 'birch';
  }
  if (isWarm) {
    if (r < 0.25) return 'palm';
    if (r < 0.55) return 'cypress';
    if (r < 0.8) return 'oak';
    return 'pine';
  }
  if (r < 0.42) return 'oak';
  if (r < 0.72) return 'pine';
  if (r < 0.9) return 'birch';
  return 'cypress';
}

function makeTaperedTrunkGeo(radius: number, height: number): THREE.BufferGeometry {
  const geo = new THREE.CylinderGeometry(radius * 0.45, radius * 1.15, height, 14, 3);
  geo.translate(0, height * 0.5, 0);
  return geo;
}

function makeBranchingTrunkGeo(radius: number, height: number): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const main = new THREE.CylinderGeometry(radius * 0.55, radius * 1.25, height, 14, 3);
  main.translate(0, height * 0.5, 0);
  parts.push(main);

  // 4 diverging upper limbs
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + 0.35;
    const limb = new THREE.CylinderGeometry(radius * 0.2, radius * 0.42, height * 0.62, 10, 2);
    limb.translate(0, height * 0.3, 0);
    limb.rotateZ(0.58);
    limb.rotateY(a);
    limb.translate(0, height * 0.68, 0);
    parts.push(limb);
  }
  return mergeGeos(parts);
}

function makeOrganicLeafClusterGeo(clusterCount: number, baseY: number, spread: number): THREE.BufferGeometry {
  const clusters: THREE.BufferGeometry[] = [];
  for (let i = 0; i < clusterCount; i++) {
    const r = i === 0 ? spread * 0.78 : spread * (0.48 + (i % 3) * 0.12);
    const g = new THREE.IcosahedronGeometry(r, 2); // 162 verts per cluster -> smooth organic foliage
    const pos = g.attributes.position as THREE.BufferAttribute;
    for (let v = 0; v < pos.count; v++) {
      const vx = pos.getX(v);
      const vy = pos.getY(v);
      const vz = pos.getZ(v);
      const n = 1 + 0.16 * Math.sin(vx * 3.1 + i) * Math.cos(vz * 2.9 - vy);
      pos.setXYZ(v, vx * n, vy * n * 0.85, vz * n);
    }
    if (i === 0) {
      g.translate(0, baseY + 0.6, 0);
    } else {
      const a = ((i - 1) / (clusterCount - 1)) * Math.PI * 2;
      g.translate(Math.cos(a) * spread * 0.65, baseY + ((i % 2) * 0.5 - 0.15), Math.sin(a) * spread * 0.65);
    }
    clusters.push(g);
  }
  return mergeGeos(clusters);
}

function makeHighPolyPineGeo(): THREE.BufferGeometry {
  const tiers: THREE.BufferGeometry[] = [];
  for (let t = 0; t < 4; t++) {
    const r = 2.1 - t * 0.38;
    const h = 2.6 - t * 0.25;
    const c = new THREE.ConeGeometry(r, h, 16, 3);
    const pos = c.attributes.position as THREE.BufferAttribute;
    for (let v = 0; v < pos.count; v++) {
      const vx = pos.getX(v);
      const vy = pos.getY(v);
      const vz = pos.getZ(v);
      const ang = Math.atan2(vz, vx);
      const ripple = 1 + 0.14 * Math.sin(ang * 7 + t);
      pos.setXYZ(v, vx * ripple, vy - Math.hypot(vx, vz) * 0.08, vz * ripple);
    }
    c.translate(0, 2.8 + t * 1.35, 0);
    tiers.push(c);
  }
  return mergeGeos(tiers);
}

function makeHighPolyCypressGeo(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 4; i++) {
    const g = new THREE.SphereGeometry(0.95 - i * 0.14, 14, 10);
    g.scale(0.82, 1.75, 0.82);
    g.translate(0, 2.3 + i * 1.25, 0);
    parts.push(g);
  }
  return mergeGeos(parts);
}

function makeCurvedPalmTrunkGeo(): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(0.28, 2.1, 0.1),
    new THREE.Vector3(0.45, 4.3, 0.2),
    new THREE.Vector3(0.32, 6.2, 0.12),
  ]);
  return new THREE.TubeGeometry(curve, 18, 0.2, 12, false);
}

function makeFeatheredPalmCanopyGeo(): THREE.BufferGeometry {
  const crownX = 0.32;
  const crownY = 6.15;
  const crownZ = 0.12;
  const fronds: THREE.BufferGeometry[] = [];

  // Outer arching ring of 9 full fronds built at local origin before scaling & placing at crown top
  for (let i = 0; i < 9; i++) {
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(1.1, 0.9, 0),
      new THREE.Vector3(2.25, 0.2, 0),
      new THREE.Vector3(3.1, -1.05, 0),
    ]);
    const f = new THREE.TubeGeometry(curve, 12, 0.13, 6, false);
    f.scale(1, 0.55, 2.1);
    f.rotateY((i / 9) * Math.PI * 2 + (i % 2) * 0.14);
    f.translate(crownX, crownY, crownZ);
    fronds.push(f);
  }

  // Inner upper tier of 6 more upright young fronds for a lush full palm crown
  for (let i = 0; i < 6; i++) {
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0.08, 0),
      new THREE.Vector3(0.75, 1.15, 0),
      new THREE.Vector3(1.55, 1.25, 0),
      new THREE.Vector3(2.2, 0.65, 0),
    ]);
    const f = new THREE.TubeGeometry(curve, 10, 0.11, 6, false);
    f.scale(1, 0.52, 1.85);
    f.rotateY((i / 6) * Math.PI * 2 + 0.35);
    f.translate(crownX, crownY + 0.08, crownZ);
    fronds.push(f);
  }

  return mergeGeos(fronds);
}

function createCurvedGrassClumpGeometry(): THREE.BufferGeometry {
  const blades: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 5; i++) {
    const g = new THREE.PlaneGeometry(0.18, 0.68, 1, 3);
    g.translate(0, 0.34, 0);
    const pos = g.attributes.position as THREE.BufferAttribute;
    for (let v = 0; v < pos.count; v++) {
      const y = pos.getY(v);
      const t = y / 0.68;
      pos.setX(v, pos.getX(v) * (1 - t * 0.88));
      pos.setZ(v, t * t * 0.22); // graceful blade arch
    }
    g.rotateY((i * Math.PI * 2) / 5);
    g.translate(Math.cos(i) * 0.08, 0, Math.sin(i) * 0.08);
    blades.push(g);
  }
  return mergeGeos(blades);
}

function mergeGeos(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let totalVerts = 0;
  let totalIdx = 0;
  for (const g of geos) {
    totalVerts += g.attributes.position.count;
    totalIdx += g.index ? g.index.count : g.attributes.position.count;
  }
  const pos = new Float32Array(totalVerts * 3);
  const norm = new Float32Array(totalVerts * 3);
  const idx = new Uint32Array(totalIdx);
  let vOff = 0;
  let iOff = 0;

  for (const g of geos) {
    const p = g.attributes.position as THREE.BufferAttribute;
    const n = g.attributes.normal as THREE.BufferAttribute;
    pos.set(p.array as Float32Array, vOff * 3);
    if (n) norm.set(n.array as Float32Array, vOff * 3);
    if (g.index) {
      const gi = g.index.array;
      for (let k = 0; k < gi.length; k++) idx[iOff + k] = gi[k] + vOff;
      iOff += gi.length;
    } else {
      for (let k = 0; k < p.count; k++) idx[iOff + k] = vOff + k;
      iOff += p.count;
    }
    vOff += p.count;
    g.dispose();
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  out.computeVertexNormals();
  return out;
}
