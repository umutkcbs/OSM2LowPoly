import * as THREE from 'three';
import { BarrierData, BarrierKind, ChunkBounds, CrossingData, RoadSegmentData, Vec2 } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { ProceduralTextures } from './ProceduralTextures';
import { WorldSurfaceMap } from './RoadMask';
import { distToSegmentSq } from '../utils/math';

export interface BarrierBuildResult {
  group: THREE.Group;
  barrierCount: number;
  dispose: () => void;
}

interface MeshBuf {
  pos: number[];
  norm: number[];
  uv: number[];
  idx: number[];
}

function createBuf(): MeshBuf {
  return { pos: [], norm: [], uv: [], idx: [] };
}

function resampleBarrier(pts: Vec2[], maxStep = 2.5): Vec2[] {
  if (pts.length < 2) return pts;
  const out: Vec2[] = [pts[0]];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const d = Math.hypot(b.x - a.x, b.z - a.z);
    const steps = Math.max(1, Math.ceil(d / maxStep));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      out.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
    }
  }
  return out;
}

interface DividedMedianRun {
  pts: Vec2[];
  style: 'highway_jersey' | 'boulevard_planter';
  medianWidth: number;
}

/**
 * Builds terrain-following 3D barriers, guardrails, Jersey dividers, concrete boulevard medians,
 * median hedges & twin lamps, fences, walls, hedges, and handrails.
 */
export function buildOsmBarriers(
  barriers: BarrierData[],
  heightfield: Heightfield,
  surfaceMap: WorldSurfaceMap,
  collisionWorld: CollisionWorld,
  textures: ProceduralTextures,
  roads: RoadSegmentData[] = [],
  crossings: CrossingData[] = [],
  bounds?: ChunkBounds
): BarrierBuildResult {
  const group = new THREE.Group();
  group.name = 'OsmBarriers';

  const halfBound = heightfield.sizeMeters * 0.5 - 0.8;
  const medianRuns = collectDividedRoadMedianPaths(roads, crossings, barriers, bounds, halfBound);

  if (barriers.length === 0 && medianRuns.length === 0) {
    return { group, barrierCount: 0, dispose: () => {} };
  }

  const wallBuf = createBuf();
  const jerseyBuf = createBuf();
  const boulevardCurbBuf = createBuf();
  const boulevardHedgeBuf = createBuf();
  const guardRailBuf = createBuf();
  const fencePanelBuf = createBuf();
  const hedgeBuf = createBuf();
  const handrailBuf = createBuf();
  // Garden walls (generated yards): plaster in a few tints, concrete coping/plinth
  const PLASTER_TINTS = ['#e9dfcc', '#f2efe8', '#d9b3a3', '#cfd2d3'];
  const plasterBufs = PLASTER_TINTS.map(() => createBuf());
  const copingBuf = createBuf();
  // Metal gates: frame rails, painted sheet panels (by paint), vertical bars + posts (instanced)
  const GATE_PAINTS = ['#6e2f35', '#2f4a3a', '#5a6068', '#b07a7a'];
  const gateFrameBuf = createBuf();
  const gateSheetBufs = GATE_PAINTS.map(() => createBuf());
  const gateBarMatrices: THREE.Matrix4[] = [];
  const gatePostMatrices: THREE.Matrix4[] = [];

  // Instanced posts for guardrails, fences & handrails + reflective delineators & twin boulevard lamps
  const metalPostMatrices: THREE.Matrix4[] = [];
  const fencePostMatrices: THREE.Matrix4[] = [];
  const delineatorMatrices: THREE.Matrix4[] = [];
  const twinLampMatrices: THREE.Matrix4[] = [];
  const dummy = new THREE.Object3D();

  const getBaseY = (x: number, z: number): number => {
    const base = heightfield.getHeight(x, z);
    const flags = surfaceMap.getFlagsAt(x, z);
    if (flags & WorldSurfaceMap.FLAG_SIDEWALK) return base + 0.46;
    if (flags & WorldSurfaceMap.FLAG_ROAD) return base + 0.16;
    return base;
  };

  for (const bar of barriers) {
    if (bar.points.length < 2) continue;
    const pts = resampleBarrier(bar.points, 2.5).filter(
      (p) => Math.abs(p.x) <= halfBound && Math.abs(p.z) <= halfBound
    );
    if (pts.length < 2) continue;

    // Register solid collision circles along the exact barrier path
    const colliderRadius =
      bar.kind === 'wall' || bar.kind === 'retaining_wall' || bar.kind === 'jersey_barrier'
        ? 0.42
        : bar.kind === 'hedge'
          ? 0.48
          : 0.28;

    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const len = Math.hypot(b.x - a.x, b.z - a.z);
      const colSteps = Math.max(1, Math.ceil(len / 1.4));
      for (let s = 0; s <= colSteps; s++) {
        const t = s / colSteps;
        collisionWorld.addCircle({
          kind: 'prop',
          x: a.x + (b.x - a.x) * t,
          z: a.z + (b.z - a.z) * t,
          radius: colliderRadius,
          label: `barrier_${bar.kind}`,
        });
      }
    }

    if (bar.material?.startsWith('plaster')) {
      const tint = Math.abs(parseInt(bar.material.split(':')[1] ?? '0', 10) || 0) % plasterBufs.length;
      appendExtrudedProfile(plasterBufs[tint], pts, 0.24, 0.24, -0.35, bar.height - 0.06, getBaseY);
      // coping stone on top + low plinth at the base
      appendExtrudedProfile(copingBuf, pts, 0.32, 0.3, bar.height - 0.06, bar.height + 0.02, getBaseY);
      appendExtrudedProfile(copingBuf, pts, 0.28, 0.28, -0.35, 0.22, getBaseY);
      continue;
    }
    if (bar.material?.startsWith('metal_gate')) {
      const [, style, paintIdx] = bar.material.split(':');
      const h = bar.height;
      // square posts at both ends
      for (const p of [pts[0], pts[pts.length - 1]]) {
        const next = pts[pts.length - 1];
        const prev = pts[0];
        dummy.position.set(p.x, getBaseY(p.x, p.z) - 0.05, p.z);
        dummy.rotation.set(0, Math.atan2(next.x - prev.x, next.z - prev.z), 0);
        dummy.scale.set(1.6, h + 0.2, 1.6);
        dummy.updateMatrix();
        gatePostMatrices.push(dummy.matrix.clone());
      }
      // top and bottom rails
      appendExtrudedProfile(gateFrameBuf, pts, 0.05, 0.05, h - 0.07, h, getBaseY);
      appendExtrudedProfile(gateFrameBuf, pts, 0.05, 0.05, 0.06, 0.13, getBaseY);
      if (style === 'sheet') {
        const pi = Math.abs(parseInt(paintIdx ?? '0', 10) || 0) % gateSheetBufs.length;
        appendExtrudedProfile(gateSheetBufs[pi], pts, 0.035, 0.035, 0.1, h - 0.04, getBaseY);
      } else {
        // vertical bars every 11 cm
        const a = pts[0];
        const b = pts[pts.length - 1];
        const len = Math.hypot(b.x - a.x, b.z - a.z);
        const yaw = Math.atan2(b.x - a.x, b.z - a.z);
        const n = Math.max(2, Math.round(len / 0.11));
        for (let k = 1; k < n; k++) {
          const t = k / n;
          const x = a.x + (b.x - a.x) * t;
          const z = a.z + (b.z - a.z) * t;
          dummy.position.set(x, getBaseY(x, z) + 0.1, z);
          dummy.rotation.set(0, yaw, 0);
          dummy.scale.set(0.24, h - 0.16, 0.24);
          dummy.updateMatrix();
          gateBarMatrices.push(dummy.matrix.clone());
        }
      }
      continue;
    }

    switch (bar.kind as BarrierKind) {
      case 'wall':
      case 'retaining_wall':
        appendExtrudedProfile(wallBuf, pts, 0.36, 0.34, -0.35, bar.height, getBaseY);
        break;
      case 'jersey_barrier':
        // Authentic New Jersey tapered concrete highway divider (wide base, narrow top)
        appendExtrudedProfile(jerseyBuf, pts, 0.58, 0.22, -0.1, bar.height, getBaseY);
        break;
      case 'hedge':
        appendExtrudedProfile(hedgeBuf, pts, 0.72, 0.62, -0.1, bar.height, getBaseY);
        break;
      case 'guard_rail':
        // Steel W-beam rail strip suspended between 0.42m and 0.76m + vertical steel posts
        appendExtrudedProfile(guardRailBuf, pts, 0.12, 0.12, 0.42, 0.76, getBaseY);
        collectPostsAlongPath(pts, 2.5, 0.78, getBaseY, metalPostMatrices, dummy);
        break;
      case 'fence':
        // Fence panel + top rail + spaced vertical posts
        appendExtrudedProfile(fencePanelBuf, pts, 0.08, 0.08, 0.05, bar.height, getBaseY);
        collectPostsAlongPath(pts, 2.5, bar.height + 0.06, getBaseY, fencePostMatrices, dummy);
        break;
      case 'handrail':
        appendExtrudedProfile(handrailBuf, pts, 0.06, 0.06, bar.height - 0.08, bar.height, getBaseY);
        appendExtrudedProfile(handrailBuf, pts, 0.04, 0.04, bar.height * 0.52, bar.height * 0.58, getBaseY);
        collectPostsAlongPath(pts, 2.0, bar.height, getBaseY, metalPostMatrices, dummy);
        break;
    }
  }

  // Divided road medians:
  // (1) Highway 1m concrete Jersey barriers on 2+2 motorways/trunks/4-lane arterials
  // (2) Raised concrete curbed boulevard medians + lush hedge + V-shaped twin lamps on divided town boulevards
  const getRoadMedianY = (x: number, z: number): number => {
    const base = heightfield.getHeight(x, z);
    const flags = surfaceMap.getFlagsAt(x, z);
    if (flags & WorldSurfaceMap.FLAG_ROAD) return base + 0.16;
    return base + 0.14;
  };

  for (const run of medianRuns) {
    const mPath = run.pts;
    if (mPath.length < 2) continue;

    if (run.style === 'highway_jersey') {
      appendExtrudedProfile(jerseyBuf, mPath, 0.6, 0.22, -0.08, 1.0, getRoadMedianY);

      for (let i = 0; i < mPath.length - 1; i++) {
        const a = mPath[i];
        const b = mPath[i + 1];
        const len = Math.hypot(b.x - a.x, b.z - a.z);
        const colSteps = Math.max(1, Math.ceil(len / 1.6));
        for (let s = 0; s <= colSteps; s++) {
          const t = s / colSteps;
          collisionWorld.addCircle({
            kind: 'prop',
            x: a.x + (b.x - a.x) * t,
            z: a.z + (b.z - a.z) * t,
            radius: 0.36,
            label: 'median_concrete_barrier',
          });
        }
      }

      let acc = 4;
      for (let i = 1; i < mPath.length - 1; i++) {
        acc += Math.hypot(mPath[i].x - mPath[i - 1].x, mPath[i].z - mPath[i - 1].z);
        if (acc >= 12) {
          acc = 0;
          const p = mPath[i];
          const next = mPath[Math.min(mPath.length - 1, i + 1)];
          const prev = mPath[Math.max(0, i - 1)];
          dummy.position.set(p.x, getRoadMedianY(p.x, p.z) + 1.04, p.z);
          dummy.rotation.set(0, Math.atan2(next.x - prev.x, next.z - prev.z), 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          delineatorMatrices.push(dummy.matrix.clone());
        }
      }
    } else {
      // Town / city divided boulevard: raised concrete curbed island + trimmed evergreen hedge + V-shaped twin lamps!
      const curbW = run.medianWidth;
      const hedgeW = Math.max(0.42, curbW - 0.34);
      appendExtrudedProfile(boulevardCurbBuf, mPath, curbW + 0.14, curbW, -0.18, 0.36, getRoadMedianY);
      appendExtrudedProfile(boulevardHedgeBuf, mPath, hedgeW, hedgeW * 0.84, 0.32, 0.84, getRoadMedianY);

      const colRad = Math.min(0.85, curbW * 0.45);
      for (let i = 0; i < mPath.length - 1; i++) {
        const a = mPath[i];
        const b = mPath[i + 1];
        const len = Math.hypot(b.x - a.x, b.z - a.z);
        const colSteps = Math.max(1, Math.ceil(len / 1.8));
        for (let s = 0; s <= colSteps; s++) {
          const t = s / colSteps;
          collisionWorld.addCircle({
            kind: 'prop',
            x: a.x + (b.x - a.x) * t,
            z: a.z + (b.z - a.z) * t,
            radius: colRad,
            label: 'ConcreteBoulevardMedian',
          });
        }
      }

      // Sleek V-shaped forked twin-arm boulevard streetlamps down the center of the concrete divider every 26m
      let lampAcc = 10;
      for (let i = 1; i < mPath.length - 1; i++) {
        lampAcc += Math.hypot(mPath[i].x - mPath[i - 1].x, mPath[i].z - mPath[i - 1].z);
        if (lampAcc >= 26) {
          lampAcc = 0;
          const p = mPath[i];
          const next = mPath[Math.min(mPath.length - 1, i + 1)];
          const prev = mPath[Math.max(0, i - 1)];
          dummy.position.set(p.x, getRoadMedianY(p.x, p.z) + 0.32, p.z);
          dummy.rotation.set(0, Math.atan2(next.x - prev.x, next.z - prev.z), 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          twinLampMatrices.push(dummy.matrix.clone());
        }
      }
    }
  }

  const wallMat = new THREE.MeshStandardMaterial({
    color: '#b8b2a6',
    map: textures.sidewalkMap,
    bumpMap: textures.sidewalkBump,
    bumpScale: 0.08,
    roughness: 0.92,
  });
  const jerseyMat = new THREE.MeshStandardMaterial({
    color: '#c4cad1',
    bumpMap: textures.sidewalkBump,
    bumpScale: 0.05,
    roughness: 0.9,
  });
  const guardRailMat = new THREE.MeshStandardMaterial({
    color: '#a8b2bd',
    roughness: 0.42,
    metalness: 0.76,
  });
  const fenceTex = createFencePatternTexture();
  const fenceMat = new THREE.MeshStandardMaterial({
    map: fenceTex,
    alphaTest: 0.35,
    transparent: true,
    side: THREE.DoubleSide,
    color: '#47525e',
    roughness: 0.55,
    metalness: 0.55,
  });
  const hedgeMat = new THREE.MeshStandardMaterial({
    color: '#2e662b',
    map: textures.foliageMap,
    bumpMap: textures.foliageBump,
    bumpScale: 0.22,
    roughness: 0.88,
  });
  const handrailMat = new THREE.MeshStandardMaterial({
    color: '#2b3440',
    roughness: 0.45,
    metalness: 0.72,
  });

  const addBuf = (buf: MeshBuf, mat: THREE.Material, name: string) => {
    if (buf.idx.length === 0) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(buf.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(buf.norm, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(buf.uv, 2));
    g.setIndex(buf.idx);
    const m = new THREE.Mesh(g, mat);
    m.castShadow = true;
    m.receiveShadow = true;
    m.name = name;
    group.add(m);
  };

  addBuf(wallBuf, wallMat, 'OsmWalls');
  const plasterMats = PLASTER_TINTS.map(
    (c) =>
      new THREE.MeshStandardMaterial({
        color: c,
        bumpMap: textures.sidewalkBump,
        bumpScale: 0.025,
        roughness: 0.95,
      })
  );
  plasterBufs.forEach((b, i) => addBuf(b, plasterMats[i], 'GardenWallPlaster'));
  const copingMat = new THREE.MeshStandardMaterial({ color: '#b9b5ad', roughness: 0.9 });
  addBuf(copingBuf, copingMat, 'GardenWallCoping');
  const gateMetalMat = new THREE.MeshStandardMaterial({ color: '#1f2328', roughness: 0.5, metalness: 0.7 });
  addBuf(gateFrameBuf, gateMetalMat, 'GateFrame');
  const gateSheetMats = GATE_PAINTS.map(
    (c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.55, metalness: 0.45, side: THREE.DoubleSide })
  );
  gateSheetBufs.forEach((b, i) => addBuf(b, gateSheetMats[i], 'GateSheet'));
  addBuf(jerseyBuf, jerseyMat, 'OsmJerseyBarriers');
  addBuf(boulevardCurbBuf, jerseyMat, 'ConcreteBoulevardMedian');
  addBuf(boulevardHedgeBuf, hedgeMat, 'BoulevardMedianHedge');
  addBuf(guardRailBuf, guardRailMat, 'OsmGuardRails');
  addBuf(fencePanelBuf, fenceMat, 'OsmFences');
  addBuf(hedgeBuf, hedgeMat, 'OsmHedges');
  addBuf(handrailBuf, handrailMat, 'OsmHandrails');

  const postGeo = new THREE.BoxGeometry(0.09, 1, 0.09);
  postGeo.translate(0, 0.5, 0);
  if (metalPostMatrices.length > 0) {
    const inst = new THREE.InstancedMesh(postGeo, guardRailMat, metalPostMatrices.length);
    metalPostMatrices.forEach((m, i) => inst.setMatrixAt(i, m));
    inst.castShadow = true;
    group.add(inst);
  }
  if (gatePostMatrices.length > 0) {
    const inst = new THREE.InstancedMesh(postGeo.clone(), gateMetalMat, gatePostMatrices.length);
    gatePostMatrices.forEach((m, i) => inst.setMatrixAt(i, m));
    inst.castShadow = true;
    inst.name = 'GatePosts';
    group.add(inst);
  }
  if (gateBarMatrices.length > 0) {
    const inst = new THREE.InstancedMesh(postGeo.clone(), gateMetalMat, gateBarMatrices.length);
    gateBarMatrices.forEach((m, i) => inst.setMatrixAt(i, m));
    inst.castShadow = true;
    inst.name = 'GateBars';
    group.add(inst);
  }
  if (fencePostMatrices.length > 0) {
    const inst = new THREE.InstancedMesh(postGeo.clone(), handrailMat, fencePostMatrices.length);
    fencePostMatrices.forEach((m, i) => inst.setMatrixAt(i, m));
    inst.castShadow = true;
    group.add(inst);
  }

  const delineatorMat = new THREE.MeshStandardMaterial({
    color: '#fbbf24',
    emissive: '#f59e0b',
    emissiveIntensity: 0.45,
    roughness: 0.35,
  });
  if (delineatorMatrices.length > 0) {
    const delGeo = new THREE.BoxGeometry(0.14, 0.14, 0.05);
    const inst = new THREE.InstancedMesh(delGeo, delineatorMat, delineatorMatrices.length);
    delineatorMatrices.forEach((m, i) => inst.setMatrixAt(i, m));
    inst.name = 'MedianReflectors';
    group.add(inst);
  }

  // Model: BoulevardTwinLamp (V-shaped forked double-arm boulevard streetlamp)
  const twinLampPoleMat = new THREE.MeshStandardMaterial({
    color: '#2c3540',
    roughness: 0.42,
    metalness: 0.74,
  });
  const twinLampGlowMat = new THREE.MeshStandardMaterial({
    color: '#fff4d6',
    emissive: '#ffcf7d',
    emissiveIntensity: 0.85,
    roughness: 0.2,
  });
  if (twinLampMatrices.length > 0) {
    const count = twinLampMatrices.length;
    const baseStem = new THREE.CylinderGeometry(0.085, 0.13, 2.9, 8);
    baseStem.translate(0, 1.45, 0);
    const leftArm = new THREE.CylinderGeometry(0.055, 0.075, 4.4, 7);
    leftArm.rotateZ(0.36);
    leftArm.translate(-0.78, 4.85, 0);
    const rightArm = new THREE.CylinderGeometry(0.055, 0.075, 4.4, 7);
    rightArm.rotateZ(-0.36);
    rightArm.translate(0.78, 4.85, 0);
    const leftHead = new THREE.BoxGeometry(0.68, 0.12, 0.24);
    leftHead.translate(-1.58, 6.65, 0);
    const rightHead = new THREE.BoxGeometry(0.68, 0.12, 0.24);
    rightHead.translate(1.58, 6.65, 0);
    const leftLens = new THREE.BoxGeometry(0.56, 0.05, 0.18);
    leftLens.translate(-1.58, 6.57, 0);
    const rightLens = new THREE.BoxGeometry(0.56, 0.05, 0.18);
    rightLens.translate(1.58, 6.57, 0);

    const lampParts: Array<{ geo: THREE.BufferGeometry; mat: THREE.Material; name: string }> = [
      { geo: baseStem, mat: twinLampPoleMat, name: 'BoulevardTwinLamp_Stem' },
      { geo: leftArm, mat: twinLampPoleMat, name: 'BoulevardTwinLamp_ArmL' },
      { geo: rightArm, mat: twinLampPoleMat, name: 'BoulevardTwinLamp_ArmR' },
      { geo: leftHead, mat: twinLampPoleMat, name: 'BoulevardTwinLamp_HeadL' },
      { geo: rightHead, mat: twinLampPoleMat, name: 'BoulevardTwinLamp_HeadR' },
      { geo: leftLens, mat: twinLampGlowMat, name: 'BoulevardTwinLamp_LensL' },
      { geo: rightLens, mat: twinLampGlowMat, name: 'BoulevardTwinLamp_LensR' },
    ];
    for (const part of lampParts) {
      const inst = new THREE.InstancedMesh(part.geo, part.mat, count);
      twinLampMatrices.forEach((m, i) => inst.setMatrixAt(i, m));
      inst.castShadow = part.mat === twinLampPoleMat;
      inst.name = part.name;
      group.add(inst);
    }
  }

  return {
    group,
    barrierCount: barriers.length + medianRuns.length,
    dispose() {
      group.traverse((obj) => {
        if (obj instanceof THREE.Mesh || obj instanceof THREE.InstancedMesh) {
          obj.geometry.dispose();
        }
      });
      fenceTex.dispose();
      wallMat.dispose();
      jerseyMat.dispose();
      guardRailMat.dispose();
      fenceMat.dispose();
      hedgeMat.dispose();
      handrailMat.dispose();
      delineatorMat.dispose();
      twinLampPoleMat.dispose();
      twinLampGlowMat.dispose();
      plasterMats.forEach((m) => m.dispose());
      copingMat.dispose();
      gateMetalMat.dispose();
      gateSheetMats.forEach((m) => m.dispose());
    },
  };
}

/**
 * Finds continuous median divider polylines for:
 * (A) Single two-way roads with 4+ total lanes (1m concrete Jersey barrier), and
 * (B) Paired parallel opposite-direction one-way roads (visible as twin split lanes on the minimap!):
 *     high-speed motorways/trunks get a 1m concrete Jersey barrier; town/city boulevards get a
 *     raised concrete curbed planter median (`ConcreteBoulevardMedian`) with lush hedge & twin lamps!
 */
function collectDividedRoadMedianPaths(
  roads: RoadSegmentData[],
  crossings: CrossingData[],
  existingBarriers: BarrierData[],
  bounds?: ChunkBounds,
  worldHalfBound = 499
): DividedMedianRun[] {
  const inBounds = (x: number, z: number): boolean =>
    Math.abs(x) <= worldHalfBound &&
    Math.abs(z) <= worldHalfBound &&
    (!bounds || (x >= bounds.minX && x < bounds.maxX && z >= bounds.minZ && z < bounds.maxZ));
  const drivable = roads.filter(
    (r) => r.type !== 'footway' && r.type !== 'track' && r.points.length >= 2
  );
  if (drivable.length === 0) return [];

  // Precompute road AABBs for fast intersection filtering
  const roadBoxes = drivable.map((r) => {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of r.points) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }
    return { minX, maxX, minZ, maxZ };
  });

  const isNearExistingBarrier = (x: number, z: number): boolean => {
    for (const b of existingBarriers) {
      for (let i = 0; i < b.points.length - 1; i++) {
        if (distToSegmentSq(x, z, b.points[i].x, b.points[i].z, b.points[i + 1].x, b.points[i + 1].z).distSq < 3.2 * 3.2) {
          return true;
        }
      }
    }
    return false;
  };

  const isNearCrossing = (x: number, z: number): boolean => {
    for (const c of crossings) {
      if ((c.x - x) ** 2 + (c.z - z) ** 2 < 6.0 * 6.0) return true;
    }
    return false;
  };

  const isBlockedByCrossRoad = (
    x: number,
    z: number,
    ux: number,
    uz: number,
    ignoreIdA: string,
    ignoreIdB: string,
    clearance: number
  ): boolean => {
    const clearSq = clearance * clearance;
    for (let idx = 0; idx < drivable.length; idx++) {
      const other = drivable[idx];
      if (other.id === ignoreIdA || other.id === ignoreIdB) continue;
      const box = roadBoxes[idx];
      if (x < box.minX - clearance || x > box.maxX + clearance || z < box.minZ - clearance || z > box.maxZ + clearance) {
        continue;
      }
      for (let i = 0; i < other.points.length - 1; i++) {
        const a = other.points[i];
        const b = other.points[i + 1];
        const hit = distToSegmentSq(x, z, a.x, a.z, b.x, b.z);
        if (hit.distSq < clearSq) {
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const len = Math.hypot(dx, dz) || 1;
          const dot = Math.abs((dx / len) * ux + (dz / len) * uz);
          // Leave clean intersection gap for crossing/joining side streets
          if (dot < 0.85 || hit.distSq < (other.width * 0.5 + 1.5) ** 2) {
            return true;
          }
        }
      }
    }
    return false;
  };

  const paths: DividedMedianRun[] = [];
  const flushRun = (run: Vec2[], style: DividedMedianRun['style'], medianWidth: number) => {
    if (run.length < 2) return;
    let totalLen = 0;
    for (let i = 0; i < run.length - 1; i++) {
      totalLen += Math.hypot(run[i + 1].x - run[i].x, run[i + 1].z - run[i].z);
    }
    if (totalLen >= 4.5) {
      paths.push({ pts: run, style, medianWidth });
    }
  };

  // Case A: Single two-way roads with 4+ lanes (2+ lanes each way) -> 1m concrete Jersey barrier
  for (const r of drivable) {
    if (r.oneway || r.lanes < 4 || r.isRoundabout || r.type === 'service') continue;
    const pts = resampleBarrier(r.points, 2.5);
    let run: Vec2[] = [];
    const clearance = r.width * 0.5 + 5.0;

    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const prev = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(pts.length - 1, i + 1)];
      const dx = next.x - prev.x;
      const dz = next.z - prev.z;
      const len = Math.hypot(dx, dz) || 1;
      const ux = dx / len;
      const uz = dz / len;

      const blocked =
        !inBounds(p.x, p.z) ||
        isNearCrossing(p.x, p.z) ||
        isNearExistingBarrier(p.x, p.z) ||
        isBlockedByCrossRoad(p.x, p.z, ux, uz, r.id, '', clearance);

      if (blocked) {
        flushRun(run, 'highway_jersey', 0.6);
        run = [];
      } else {
        run.push(p);
      }
    }
    flushRun(run, 'highway_jersey', 0.6);
  }

  // Case B: ALL paired parallel opposite-direction one-way dual carriageways (motorways down to town boulevards!)
  const oneways = drivable.filter(
    (r) =>
      r.oneway &&
      !r.isRoundabout &&
      r.type !== 'service'
  );

  for (let ai = 0; ai < oneways.length; ai++) {
    const rA = oneways[ai];
    const ptsA = resampleBarrier(rA.points, 2.8);
    let run: Vec2[] = [];
    let gapSum = 0;
    let gapCount = 0;
    let activeStyle: DividedMedianRun['style'] = 'boulevard_planter';

    const finishRun = () => {
      const avgGap = gapCount > 0 ? gapSum / gapCount : 1.1;
      const clampedW = Math.max(0.75, Math.min(1.85, avgGap * 0.82));
      flushRun(run, activeStyle, clampedW);
      run = [];
      gapSum = 0;
      gapCount = 0;
    };

    for (let i = 0; i < ptsA.length; i++) {
      const p = ptsA[i];
      const prev = ptsA[Math.max(0, i - 1)];
      const next = ptsA[Math.min(ptsA.length - 1, i + 1)];
      const dxA = next.x - prev.x;
      const dzA = next.z - prev.z;
      const lenA = Math.hypot(dxA, dzA) || 1;
      const uxA = dxA / lenA;
      const uzA = dzA / lenA;

      let bestPartner: RoadSegmentData | null = null;
      let bestMid: Vec2 | null = null;
      let bestDistSq = Infinity;
      let bestGap = 1.0;

      for (let bi = 0; bi < oneways.length; bi++) {
        const rB = oneways[bi];
        if (rA.id >= rB.id) continue; // Only emit once per ordered pair
        const combinedHalf = (rA.width + rB.width) * 0.5;
        const minCenterSep = Math.max(2.6, combinedHalf - 1.0);
        const maxCenterSep = combinedHalf + 7.2;
        const maxSq = maxCenterSep * maxCenterSep;
        const minSq = minCenterSep * minCenterSep;

        for (let j = 0; j < rB.points.length - 1; j++) {
          const b0 = rB.points[j];
          const b1 = rB.points[j + 1];
          const hit = distToSegmentSq(p.x, p.z, b0.x, b0.z, b1.x, b1.z);
          if (hit.distSq < minSq || hit.distSq > maxSq || hit.distSq >= bestDistSq) continue;

          const dxB = b1.x - b0.x;
          const dzB = b1.z - b0.z;
          const lenB = Math.hypot(dxB, dzB) || 1;
          const dot = (dxB / lenB) * uxA + (dzB / lenB) * uzA;
          // Must run in opposite direction!
          if (dot < -0.78) {
            bestDistSq = hit.distSq;
            bestPartner = rB;
            bestMid = { x: (p.x + hit.cx) * 0.5, z: (p.z + hit.cz) * 0.5 };
            bestGap = Math.max(0.75, Math.sqrt(hit.distSq) - combinedHalf + 0.5);
          }
        }
      }

      if (
        bestPartner &&
        bestMid &&
        inBounds(bestMid.x, bestMid.z) &&
        !isNearCrossing(bestMid.x, bestMid.z) &&
        !isNearExistingBarrier(bestMid.x, bestMid.z) &&
        !isBlockedByCrossRoad(bestMid.x, bestMid.z, uxA, uzA, rA.id, bestPartner.id, 6.8)
      ) {
        const isHighSpeed =
          rA.type === 'motorway' ||
          rA.type === 'trunk' ||
          bestPartner.type === 'motorway' ||
          bestPartner.type === 'trunk' ||
          (rA.type === 'primary' && rA.lanes >= 2 && bestPartner.lanes >= 2);
        const nextStyle: DividedMedianRun['style'] = isHighSpeed ? 'highway_jersey' : 'boulevard_planter';

        if (run.length > 0) {
          const last = run[run.length - 1];
          if (Math.hypot(bestMid.x - last.x, bestMid.z - last.z) > 6.5 || nextStyle !== activeStyle) {
            finishRun();
          }
        }
        activeStyle = nextStyle;
        run.push(bestMid);
        gapSum += bestGap;
        gapCount++;
      } else {
        finishRun();
      }
    }
    finishRun();
  }

  return paths;
}

function collectPostsAlongPath(
  pts: Vec2[],
  spacing: number,
  height: number,
  getBaseY: (x: number, z: number) => number,
  out: THREE.Matrix4[],
  dummy: THREE.Object3D
): void {
  let acc = 0;
  for (let i = 0; i < pts.length; i++) {
    if (i > 0) acc += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    if (i === 0 || i === pts.length - 1 || acc >= spacing) {
      acc = 0;
      const p = pts[i];
      const next = pts[Math.min(pts.length - 1, i + 1)];
      const prev = pts[Math.max(0, i - 1)];
      dummy.position.set(p.x, getBaseY(p.x, p.z) - 0.05, p.z);
      dummy.rotation.set(0, Math.atan2(next.x - prev.x, next.z - prev.z), 0);
      dummy.scale.set(1, height + 0.05, 1);
      dummy.updateMatrix();
      out.push(dummy.matrix.clone());
    }
  }
}

/**
 * Extrudes a closed 3-face trapezoidal/rectangular barrier prism (Left wall, Right wall, Top cap)
 * seamlessly along a terrain-following polyline with outward normals.
 */
function appendExtrudedProfile(
  buf: MeshBuf,
  pts: Vec2[],
  widthBottom: number,
  widthTop: number,
  yBotOff: number,
  yTopOff: number,
  getBaseY: (x: number, z: number) => number
): void {
  const hb = widthBottom * 0.5;
  const ht = widthTop * 0.5;
  let distAcc = 0;

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.15) continue;

    const nx = -dz / len;
    const nz = dx / len;
    const ya = getBaseY(a.x, a.z);
    const yb = getBaseY(b.x, b.z);
    const u0 = distAcc * 0.5;
    const u1 = (distAcc + len) * 0.5;
    distAcc += len;

    const pushFace = (
      p0: [number, number, number],
      p1: [number, number, number],
      p2: [number, number, number],
      p3: [number, number, number],
      n: [number, number, number],
      uv0: [number, number],
      uv1: [number, number],
      uv2: [number, number],
      uv3: [number, number]
    ) => {
      const v = buf.pos.length / 3;
      buf.pos.push(...p0, ...p1, ...p2, ...p3);
      buf.norm.push(...n, ...n, ...n, ...n);
      buf.uv.push(...uv0, ...uv1, ...uv2, ...uv3);
      buf.idx.push(v, v + 1, v + 2, v, v + 2, v + 3);
    };

    const aLB: [number, number, number] = [a.x + nx * hb, ya + yBotOff, a.z + nz * hb];
    const bLB: [number, number, number] = [b.x + nx * hb, yb + yBotOff, b.z + nz * hb];
    const bLT: [number, number, number] = [b.x + nx * ht, yb + yTopOff, b.z + nz * ht];
    const aLT: [number, number, number] = [a.x + nx * ht, ya + yTopOff, a.z + nz * ht];

    const aRB: [number, number, number] = [a.x - nx * hb, ya + yBotOff, a.z - nz * hb];
    const bRB: [number, number, number] = [b.x - nx * hb, yb + yBotOff, b.z - nz * hb];
    const bRT: [number, number, number] = [b.x - nx * ht, yb + yTopOff, b.z - nz * ht];
    const aRT: [number, number, number] = [a.x - nx * ht, ya + yTopOff, a.z - nz * ht];

    // +N side face: (+F) x (+Y) = +N
    pushFace(aLB, bLB, bLT, aLT, [nx, 0, nz], [u0, 0], [u1, 0], [u1, 1], [u0, 1]);
    // -N side face: (+Y) x (+F) = -N
    pushFace(aRB, aRT, bRT, bRB, [-nx, 0, -nz], [u0, 0], [u0, 1], [u1, 1], [u1, 0]);
    // Top cap: (+F) x (-N) = +Y
    pushFace(aLT, bLT, bRT, aRT, [0, 1, 0], [u0, 0], [u1, 0], [u1, 0.3], [u0, 0.3]);
  }
}

function createFencePatternTexture(): THREE.CanvasTexture {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, size, size);

  // Horizontal top & bottom rails
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 8, size, 16);
  ctx.fillRect(0, size - 24, size, 16);

  // Crisp vertical iron/steel pickets
  for (let x = 8; x < size; x += 24) {
    ctx.fillRect(x, 8, 7, size - 16);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
