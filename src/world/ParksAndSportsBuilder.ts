import * as THREE from 'three';
import earcut from 'earcut';
import { MapWorldData, Vec2 } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { WorldSurfaceMap } from './RoadMask';
import { createRng, ensureCCW, hashString, pointInPolygon, polygonAreaSigned, polygonCentroid } from '../utils/math';

export interface ParksAndSportsHandle {
  group: THREE.Group;
  propCount: number;
  update: (elapsed: number, nightFactor: number) => void;
  dispose: () => void;
}

/**
 * Builds OSM Parks, Sports Pitches, Playgrounds, Swimming Pools, Tree Rows & Geological Micro-Details
 * with 5 distinct 3D models for every label, sized accurately to real-world footprints.
 */
export function buildParksAndSports(
  worldData: MapWorldData,
  heightfield: Heightfield,
  surfaceMap: WorldSurfaceMap,
  collisionWorld: CollisionWorld,
  sizeMeters: number
): ParksAndSportsHandle {
  const group = new THREE.Group();
  group.name = 'ParksAndSports';

  const halfBound = sizeMeters * 0.5 - 8;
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
  const trackTex = <T extends THREE.Texture>(t: T): T => {
    disposableTex.push(t);
    return t;
  };

  let propCount = 0;

  // Shared materials
  const whiteMat = trackMat(new THREE.MeshStandardMaterial({ color: '#f8fafc', roughness: 0.48 }));
  const steelMat = trackMat(new THREE.MeshStandardMaterial({ color: '#cbd5e1', roughness: 0.35, metalness: 0.78 }));
  const darkMetalMat = trackMat(new THREE.MeshStandardMaterial({ color: '#1e293b', roughness: 0.45, metalness: 0.7 }));
  const redPlayMat = trackMat(new THREE.MeshStandardMaterial({ color: '#dc2626', roughness: 0.42 }));
  const bluePlayMat = trackMat(new THREE.MeshStandardMaterial({ color: '#2563eb', roughness: 0.42 }));
  const yellowPlayMat = trackMat(new THREE.MeshStandardMaterial({ color: '#f59e0b', roughness: 0.42 }));
  const greenPlayMat = trackMat(new THREE.MeshStandardMaterial({ color: '#16a34a', roughness: 0.45 }));
  const domeWireMat = trackMat(new THREE.MeshStandardMaterial({ color: '#16a34a', wireframe: true, roughness: 0.4 }));
  const woodMat = trackMat(new THREE.MeshStandardMaterial({ color: '#9a6b44', roughness: 0.85 }));
  const orangeRimMat = trackMat(new THREE.MeshStandardMaterial({ color: '#ea580c', roughness: 0.38, metalness: 0.35 }));
  const netMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#f1f5f9', roughness: 0.8, transparent: true, opacity: 0.65, side: THREE.DoubleSide })
  );
  const floodlightMat = trackMat(
    new THREE.MeshStandardMaterial({ color: '#fffbeb', emissive: '#fef3c7', emissiveIntensity: 0.3, roughness: 0.2 })
  );
  const poolWaterMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#22d3ee',
      emissive: '#0891b2',
      emissiveIntensity: 0.14,
      roughness: 0.12,
      metalness: 0.15,
    })
  );
  const copingWhiteMat = trackMat(new THREE.MeshStandardMaterial({ color: '#e2e8f0', roughness: 0.85 }));
  const copingSandMat = trackMat(new THREE.MeshStandardMaterial({ color: '#d6c3a5', roughness: 0.88 }));
  const umbrellaRedMat = trackMat(new THREE.MeshStandardMaterial({ color: '#ef4444', roughness: 0.7 }));
  const umbrellaBlueMat = trackMat(new THREE.MeshStandardMaterial({ color: '#0284c7', roughness: 0.7 }));

  // Court textures
  const soccerTex = trackTex(createCourtTexture('#2f8545', '#36934e', 'soccer'));
  const basketballTex = trackTex(createCourtTexture('#b85437', '#2b5b84', 'basketball'));
  const tennisTex = trackTex(createCourtTexture('#25638f', '#b45338', 'tennis'));
  const volleyballTex = trackTex(createCourtTexture('#d8b888', '#3b82f6', 'volleyball'));
  const athleticsTex = trackTex(createCourtTexture('#a84632', '#2f8545', 'athletics'));

  const courtMats: Record<string, THREE.MeshStandardMaterial> = {
    soccer: trackMat(new THREE.MeshStandardMaterial({ map: soccerTex, roughness: 0.92, polygonOffset: true, polygonOffsetFactor: -1 })),
    basketball: trackMat(new THREE.MeshStandardMaterial({ map: basketballTex, roughness: 0.84, polygonOffset: true, polygonOffsetFactor: -1 })),
    tennis: trackMat(new THREE.MeshStandardMaterial({ map: tennisTex, roughness: 0.86, polygonOffset: true, polygonOffsetFactor: -1 })),
    volleyball: trackMat(new THREE.MeshStandardMaterial({ map: volleyballTex, roughness: 0.9, polygonOffset: true, polygonOffsetFactor: -1 })),
    athletics: trackMat(new THREE.MeshStandardMaterial({ map: athleticsTex, roughness: 0.9, polygonOffset: true, polygonOffsetFactor: -1 })),
  };

  // =========================================================================
  // 1. SPORTS PITCHES — 5 DISTINCT 3D MODELS SIZED TO EXACT OSM POLYGONS
  // =========================================================================
  for (const pitch of worldData.sportsPitches ?? []) {
    if (pitch.outer.length < 3) continue;
    const outer = ensureCCW(pitch.outer);
    const area = Math.abs(polygonAreaSigned(outer));
    if (area < 30 || area > 60000) continue;

    const frame = computeOrientedFrame(outer);
    if (Math.abs(frame.cx) > halfBound || Math.abs(frame.cz) > halfBound) continue;
    const y = heightfield.getHeight(frame.cx, frame.cz) + 0.14;

    const courtGeo = trackGeo(new THREE.PlaneGeometry(frame.width, frame.length));
    courtGeo.rotateX(-Math.PI * 0.5);
    const courtMesh = new THREE.Mesh(courtGeo, courtMats[pitch.sport]);
    courtMesh.position.set(frame.cx, y, frame.cz);
    courtMesh.rotation.y = frame.yaw;
    courtMesh.receiveShadow = true;
    group.add(courtMesh);

    const pGroup = new THREE.Group();
    pGroup.position.set(frame.cx, y, frame.cz);
    pGroup.rotation.y = frame.yaw;
    const hl = frame.length * 0.5;
    const hw = frame.width * 0.5;

    if (pitch.sport === 'soccer') {
      // Twin tubular soccer goals scaled to pitch width + 4 corner flags
      const goalW = THREE.MathUtils.clamp(frame.width * 0.24, 3.0, 7.32);
      const goalH = THREE.MathUtils.clamp(goalW * 0.36, 1.8, 2.44);
      for (const dir of [-1, 1]) {
        const gz = dir * (hl - 1.2);
        const postL = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.06, 0.06, goalH, 8)), whiteMat);
        postL.position.set(-goalW * 0.5, goalH * 0.5, gz);
        const postR = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.06, 0.06, goalH, 8)), whiteMat);
        postR.position.set(goalW * 0.5, goalH * 0.5, gz);
        const bar = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.06, 0.06, goalW + 0.12, 8)), whiteMat);
        bar.rotation.z = Math.PI * 0.5;
        bar.position.set(0, goalH, gz);
        const netBack = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(goalW, goalH * 0.92, 1.1)), netMat);
        netBack.position.set(0, goalH * 0.46, gz + dir * 0.6);
        pGroup.add(postL, postR, bar, netBack);
      }
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const fp = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.025, 0.025, 1.4, 6)), whiteMat);
          fp.position.set(sx * (hw - 0.35), 0.7, sz * (hl - 0.35));
          const fl = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.35, 0.25, 0.03)), yellowPlayMat);
          fl.position.set(sx * (hw - 0.52), 1.25, sz * (hl - 0.35));
          pGroup.add(fp, fl);
        }
      }
    } else if (pitch.sport === 'basketball') {
      // Twin cantilevered basketball hoop stanchions + backboards + orange rims
      for (const dir of [-1, 1]) {
        const hz = dir * (hl - 0.8);
        const pole = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.08, 0.1, 3.35, 8)), darkMetalMat);
        pole.position.set(0, 1.675, hz);
        pole.castShadow = true;
        const arm = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.14, 0.14, 1.05)), darkMetalMat);
        arm.position.set(0, 3.18, hz - dir * 0.48);
        const board = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(1.78, 1.08, 0.06)), whiteMat);
        board.position.set(0, 3.32, hz - dir * 0.95);
        const rim = new THREE.Mesh(trackGeo(new THREE.TorusGeometry(0.24, 0.028, 8, 16)), orangeRimMat);
        rim.rotation.x = Math.PI * 0.5;
        rim.position.set(0, 3.02, hz - dir * 1.22);
        pGroup.add(pole, arm, board, rim);
      }
    } else if (pitch.sport === 'tennis') {
      // Twin center net posts + white-taped mesh net across full court width
      const netW = Math.min(frame.width * 0.94, 11.4);
      const postL = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.05, 0.055, 1.1, 8)), greenPlayMat);
      postL.position.set(-netW * 0.5, 0.55, 0);
      const postR = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.05, 0.055, 1.1, 8)), greenPlayMat);
      postR.position.set(netW * 0.5, 0.55, 0);
      const netPlane = new THREE.Mesh(trackGeo(new THREE.PlaneGeometry(netW, 0.94)), netMat);
      netPlane.position.set(0, 0.52, 0);
      const tape = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(netW, 0.07, 0.04)), whiteMat);
      tape.position.set(0, 0.99, 0);
      pGroup.add(postL, postR, netPlane, tape);
    } else if (pitch.sport === 'volleyball') {
      // Tall twin poles + elevated volleyball net (2.4m high)
      const netW = Math.min(frame.width * 0.92, 9.6);
      const postL = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.055, 0.06, 2.55, 8)), yellowPlayMat);
      postL.position.set(-netW * 0.5, 1.275, 0);
      const postR = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.055, 0.06, 2.55, 8)), yellowPlayMat);
      postR.position.set(netW * 0.5, 1.275, 0);
      const netPlane = new THREE.Mesh(trackGeo(new THREE.PlaneGeometry(netW, 0.98)), netMat);
      netPlane.position.set(0, 1.95, 0);
      const tape = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(netW, 0.07, 0.04)), whiteMat);
      tape.position.set(0, 2.44, 0);
      pGroup.add(postL, postR, netPlane, tape);
    } else {
      // Athletics track field: 4 corner stadium floodlight masts
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const mast = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.14, 0.24, 11, 8)), steelMat);
          mast.position.set(sx * (hw + 0.8), 5.5, sz * (hl + 0.8));
          mast.castShadow = true;
          const head = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(1.6, 0.65, 0.35)), floodlightMat);
          head.position.set(sx * (hw + 0.8), 11.1, sz * (hl + 0.8));
          head.lookAt(0, 0, 0);
          pGroup.add(mast, head);
        }
      }
    }

    group.add(pGroup);
    propCount++;
  }

  // =========================================================================
  // 2. PLAYGROUNDS — 5 DISTINCT 3D EQUIPMENT MODELS
  // =========================================================================
  const spinningCarousels: THREE.Object3D[] = [];
  const placedPlaygrounds: Vec2[] = [];

  for (const pg of worldData.playgrounds ?? []) {
    if (Math.abs(pg.x) > halfBound || Math.abs(pg.z) > halfBound) continue;
    if (placedPlaygrounds.some((p) => (p.x - pg.x) ** 2 + (p.z - pg.z) ** 2 < 12 * 12)) continue;
    placedPlaygrounds.push({ x: pg.x, z: pg.z });

    const pgRng = createRng(hashString(pg.id));
    const slots: Vec2[] = [];
    if (pg.outer && pg.outer.length >= 3) {
      const outer = ensureCCW(pg.outer);
      const frame = computeOrientedFrame(outer);
      const maxSpan = Math.min(28, Math.max(frame.width, frame.length));
      const count = THREE.MathUtils.clamp(Math.floor(maxSpan / 5.5), 2, 5);
      for (let k = 0; k < count; k++) {
        const ang = (k / count) * Math.PI * 2 + pgRng();
        const rad = Math.min(frame.width, frame.length) * 0.24;
        const sx = frame.cx + Math.cos(ang) * rad;
        const sz = frame.cz + Math.sin(ang) * rad;
        if (pointInPolygon(sx, sz, outer)) slots.push({ x: sx, z: sz });
      }
    }
    if (slots.length === 0) {
      slots.push({ x: pg.x - 2.2, z: pg.z }, { x: pg.x + 2.2, z: pg.z }, { x: pg.x, z: pg.z + 2.4 });
    }

    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (Math.abs(s.x) > halfBound || Math.abs(s.z) > halfBound) continue;
      if (surfaceMap.getFlagsAt(s.x, s.z) & (WorldSurfaceMap.FLAG_ROAD | WorldSurfaceMap.FLAG_WATER | WorldSurfaceMap.FLAG_SEA)) continue;
      if (collisionWorld.isInsideAnyBuilding(s.x, s.z, 1.0)) continue;

      const variant = (hashString(pg.id) + i) % 5;
      const y = heightfield.getHeight(s.x, s.z);
      const eq = buildPlaygroundEquipment(variant, trackGeo, {
        redPlayMat,
        bluePlayMat,
        yellowPlayMat,
        greenPlayMat,
        domeWireMat,
        woodMat,
        steelMat,
        darkMetalMat,
      });
      eq.position.set(s.x, y, s.z);
      eq.rotation.y = pgRng() * Math.PI * 2;
      if (variant === 4) spinningCarousels.push(eq);
      group.add(eq);
      collisionWorld.addCircle({ kind: 'prop', x: s.x, z: s.z, radius: 1.35, label: 'playground_eq' });
      propCount++;
    }
  }

  // =========================================================================
  // 3. SWIMMING POOLS — 5 DISTINCT STYLES FITTED TO EXACT OSM POLYGONS
  // =========================================================================
  for (const pool of worldData.swimmingPools ?? []) {
    if (Math.abs(pool.x) > halfBound || Math.abs(pool.z) > halfBound) continue;
    const variant = hashString(pool.id) % 5;
    const copingMat = variant % 2 === 0 ? copingWhiteMat : copingSandMat;

    let frame: { cx: number; cz: number; width: number; length: number; yaw: number };
    let y: number;

    if (pool.outer && pool.outer.length >= 3) {
      const outer = ensureCCW(pool.outer);
      frame = computeOrientedFrame(outer);
      y = heightfield.getHeight(frame.cx, frame.cz) + 0.14;

      // Exact polygon coping border + water surface via earcut
      const flat: number[] = [];
      for (const p of outer) flat.push(p.x, p.z);
      const tris = earcut(flat, [], 2);
      if (tris.length > 0) {
        const pos: number[] = [];
        const norm: number[] = [];
        const idx: number[] = [];
        for (const p of outer) {
          pos.push(p.x, y + 0.08, p.z);
          norm.push(0, 1, 0);
        }
        for (let t = 0; t < tris.length; t += 3) {
          idx.push(tris[t], tris[t + 2], tris[t + 1]);
        }
        const waterGeo = trackGeo(new THREE.BufferGeometry());
        waterGeo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        waterGeo.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
        waterGeo.setIndex(idx);
        const wMesh = new THREE.Mesh(waterGeo, poolWaterMat);
        wMesh.receiveShadow = true;
        group.add(wMesh);

        // Raised perimeter stone coping rim
        for (let i = 0; i < outer.length; i++) {
          const a = outer[i];
          const b = outer[(i + 1) % outer.length];
          const len = Math.hypot(b.x - a.x, b.z - a.z);
          if (len < 0.2) continue;
          const rim = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.45, 0.18, len + 0.3)), copingMat);
          rim.position.set((a.x + b.x) * 0.5, y + 0.09, (a.z + b.z) * 0.5);
          rim.rotation.y = Math.atan2(b.x - a.x, b.z - a.z);
          rim.receiveShadow = true;
          group.add(rim);
        }
      }
    } else {
      frame = { cx: pool.x, cz: pool.z, width: 5.5, length: 9.5, yaw: (hashString(pool.id) % 6) * 0.5 };
      y = heightfield.getHeight(pool.x, pool.z) + 0.14;
      const rimBox = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(frame.width + 0.8, 0.16, frame.length + 0.8)), copingMat);
      rimBox.position.set(frame.cx, y + 0.08, frame.cz);
      rimBox.rotation.y = frame.yaw;
      const wBox = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(frame.width, 0.19, frame.length)), poolWaterMat);
      wBox.position.set(frame.cx, y + 0.095, frame.cz);
      wBox.rotation.y = frame.yaw;
      group.add(rimBox, wBox);
    }

    // 5 distinct poolside detail models sized to pool dimensions
    const dGroup = new THREE.Group();
    dGroup.position.set(frame.cx, y + 0.12, frame.cz);
    dGroup.rotation.y = frame.yaw;

    if (variant === 0) {
      // Model 1: Lap pool lane ropes
      const lanes = Math.min(4, Math.max(1, Math.floor(frame.width / 2.6)));
      for (let l = 1; l <= lanes; l++) {
        const lx = -frame.width * 0.5 + (l / (lanes + 1)) * frame.width;
        const rope = new THREE.Mesh(
          trackGeo(new THREE.CylinderGeometry(0.04, 0.04, Math.max(2, frame.length - 0.6), 6)),
          l % 2 === 0 ? redPlayMat : whiteMat
        );
        rope.rotation.x = Math.PI * 0.5;
        rope.position.set(lx, 0.04, 0);
        dGroup.add(rope);
      }
    } else if (variant === 1) {
      // Model 2: Resort pool with wooden sun loungers & chrome entry ladder
      for (const lz of [-1.4, 1.4]) {
        const lounger = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.75, 0.28, 1.95)), woodMat);
        lounger.position.set(frame.width * 0.5 + 1.15, 0.14, lz);
        lounger.rotation.y = Math.PI * 0.5;
        const cushion = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.68, 0.08, 1.85)), whiteMat);
        cushion.position.set(frame.width * 0.5 + 1.15, 0.31, lz);
        cushion.rotation.y = Math.PI * 0.5;
        dGroup.add(lounger, cushion);
      }
      const railL = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.03, 0.03, 0.9, 6)), steelMat);
      railL.position.set(frame.width * 0.5 - 0.05, 0.45, 0);
      const railR = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.03, 0.03, 0.9, 6)), steelMat);
      railR.position.set(frame.width * 0.5 - 0.05, 0.45, 0.55);
      dGroup.add(railL, railR);
    } else if (variant === 2) {
      // Model 3: Club pool with elevated diving springboard
      const stand = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.55, 0.72, 0.8)), steelMat);
      stand.position.set(0, 0.36, -frame.length * 0.5 - 0.45);
      const board = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.52, 0.08, 2.3)), whiteMat);
      board.position.set(0, 0.76, -frame.length * 0.5 + 0.35);
      dGroup.add(stand, board);
    } else if (variant === 3) {
      // Model 4: Kids splash pool with central mushroom fountain
      const stem = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.18, 0.22, 1.45, 10)), redPlayMat);
      stem.position.set(0, 0.725, 0);
      const cap = new THREE.Mesh(
        trackGeo(new THREE.SphereGeometry(0.95, 14, 8, 0, Math.PI * 2, 0, Math.PI * 0.5)),
        yellowPlayMat
      );
      cap.position.set(0, 1.38, 0);
      dGroup.add(stem, cap);
    } else {
      // Model 5: Luxury pool with twin patio umbrellas
      for (const uz of [-1.8, 1.8]) {
        const pole = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.04, 0.045, 2.35, 8)), woodMat);
        pole.position.set(frame.width * 0.5 + 1.1, 1.175, uz);
        const canopy = new THREE.Mesh(
          trackGeo(new THREE.ConeGeometry(1.45, 0.52, 8)),
          uz < 0 ? umbrellaRedMat : umbrellaBlueMat
        );
        canopy.position.set(frame.width * 0.5 + 1.1, 2.4, uz);
        canopy.castShadow = true;
        dGroup.add(pole, canopy);
      }
    }

    group.add(dGroup);
    propCount++;
  }

  // =========================================================================
  // 4. TREE ROWS (`natural=tree_row`) — 5 DISTINCT SPECIES / TREE MODELS
  // =========================================================================
  const treeRowBuckets: Array<Array<{ x: number; y: number; z: number; yaw: number; scale: number }>> = [
    [], [], [], [], [],
  ];
  for (const row of worldData.treeRows ?? []) {
    if (row.points.length < 2) continue;
    const speciesIdx = hashString(row.id) % 5;
    const rRng = createRng(hashString(row.id) + 31);
    let distAcc = 0;
    let nextTree = 0;
    for (let i = 0; i < row.points.length - 1; i++) {
      const a = row.points[i];
      const b = row.points[i + 1];
      const segLen = Math.hypot(b.x - a.x, b.z - a.z);
      if (segLen < 0.5) continue;
      while (nextTree <= distAcc + segLen) {
        const t = Math.max(0, Math.min(1, (nextTree - distAcc) / segLen));
        const tx = a.x + (b.x - a.x) * t;
        const tz = a.z + (b.z - a.z) * t;
        if (Math.abs(tx) <= halfBound && Math.abs(tz) <= halfBound) {
          const flags = surfaceMap.getFlagsAt(tx, tz);
          if (!(flags & (WorldSurfaceMap.FLAG_ROAD | WorldSurfaceMap.FLAG_WATER | WorldSurfaceMap.FLAG_SEA)) &&
              !collisionWorld.isInsideAnyBuilding(tx, tz, 1.1)) {
            treeRowBuckets[speciesIdx].push({
              x: tx,
              y: heightfield.getHeight(tx, tz),
              z: tz,
              yaw: rRng() * Math.PI * 2,
              scale: 0.82 + rRng() * 0.42,
            });
          }
        }
        nextTree += 7.5;
      }
      distAcc += segLen;
    }
  }

  const barkDark = trackMat(new THREE.MeshStandardMaterial({ color: '#5c4033', roughness: 0.94 }));
  const barkBirch = trackMat(new THREE.MeshStandardMaterial({ color: '#e2e0d8', roughness: 0.85 }));
  const folOak = trackMat(new THREE.MeshStandardMaterial({ color: '#3a6b35', roughness: 0.88 }));
  const folPine = trackMat(new THREE.MeshStandardMaterial({ color: '#244f35', roughness: 0.9 }));
  const folCypress = trackMat(new THREE.MeshStandardMaterial({ color: '#2c5e3a', roughness: 0.88 }));
  const folBirch = trackMat(new THREE.MeshStandardMaterial({ color: '#5c9642', roughness: 0.86 }));
  const folMaple = trackMat(new THREE.MeshStandardMaterial({ color: '#9c682b', roughness: 0.88 }));

  const treeSpeciesSpecs: Array<{ name: string; parts: Array<{ geo: THREE.BufferGeometry; mat: THREE.Material }> }> = [
    // 0: Broad Oak
    {
      name: 'TreeRow_Oak',
      parts: [
        { geo: shiftGeo(trackGeo(new THREE.CylinderGeometry(0.18, 0.28, 2.8, 8)), 0, 1.4, 0), mat: barkDark },
        { geo: shiftGeo(trackGeo(new THREE.IcosahedronGeometry(2.1, 1)), 0, 4.1, 0), mat: folOak },
        { geo: shiftGeo(trackGeo(new THREE.IcosahedronGeometry(1.4, 1)), 1.1, 3.6, 0.5), mat: folOak },
      ],
    },
    // 1: Layered Pine
    {
      name: 'TreeRow_Pine',
      parts: [
        { geo: shiftGeo(trackGeo(new THREE.CylinderGeometry(0.14, 0.24, 2.6, 8)), 0, 1.3, 0), mat: barkDark },
        { geo: shiftGeo(trackGeo(new THREE.ConeGeometry(2.0, 3.0, 9)), 0, 3.4, 0), mat: folPine },
        { geo: shiftGeo(trackGeo(new THREE.ConeGeometry(1.5, 2.7, 9)), 0, 5.1, 0), mat: folPine },
        { geo: shiftGeo(trackGeo(new THREE.ConeGeometry(0.95, 2.2, 9)), 0, 6.6, 0), mat: folPine },
      ],
    },
    // 2: Tall Mediterranean Cypress
    {
      name: 'TreeRow_Cypress',
      parts: [
        { geo: shiftGeo(trackGeo(new THREE.CylinderGeometry(0.12, 0.18, 1.8, 8)), 0, 0.9, 0), mat: barkDark },
        { geo: shiftGeo(trackGeo(new THREE.ConeGeometry(0.95, 7.6, 10)), 0, 5.2, 0), mat: folCypress },
      ],
    },
    // 3: Pale Silver Birch
    {
      name: 'TreeRow_Birch',
      parts: [
        { geo: shiftGeo(trackGeo(new THREE.CylinderGeometry(0.11, 0.17, 3.5, 8)), 0, 1.75, 0), mat: barkBirch },
        { geo: shiftGeo(trackGeo(new THREE.DodecahedronGeometry(1.65, 1)), 0, 4.6, 0), mat: folBirch },
        { geo: shiftGeo(trackGeo(new THREE.DodecahedronGeometry(1.15, 1)), -0.7, 3.8, 0.4), mat: folBirch },
      ],
    },
    // 4: Ornamental Autumn Maple
    {
      name: 'TreeRow_Maple',
      parts: [
        { geo: shiftGeo(trackGeo(new THREE.CylinderGeometry(0.16, 0.25, 2.6, 8)), 0, 1.3, 0), mat: barkDark },
        { geo: shiftGeo(trackGeo(new THREE.IcosahedronGeometry(1.95, 1)), 0, 3.9, 0), mat: folMaple },
        { geo: shiftGeo(trackGeo(new THREE.IcosahedronGeometry(1.3, 1)), -0.9, 3.5, -0.5), mat: folMaple },
      ],
    },
  ];

  for (let s = 0; s < 5; s++) {
    const items = treeRowBuckets[s];
    if (items.length === 0) continue;
    propCount += items.length;
    emitInstanced(group, treeSpeciesSpecs[s].name, items, treeSpeciesSpecs[s].parts, collisionWorld, 0.35);
  }

  // =========================================================================
  // 5. ROCKS, CLIFFS, PEAKS & EMBANKMENTS — 5 DISTINCT GEOLOGICAL MODELS
  // =========================================================================
  const rockBuckets: Array<Array<{ x: number; y: number; z: number; yaw: number; scale: number }>> = [
    [], [], [], [], [],
  ];
  for (const nf of worldData.naturalFeatures ?? []) {
    const nRng = createRng(hashString(nf.id) + 57);
    if (nf.kind === 'peak' && nf.points.length > 0) {
      const p = nf.points[0];
      if (Math.abs(p.x) <= halfBound && Math.abs(p.z) <= halfBound) {
        rockBuckets[4].push({ x: p.x, y: heightfield.getHeight(p.x, p.z), z: p.z, yaw: 0, scale: 1.35 });
      }
    } else if (nf.kind === 'rock' && nf.points.length > 0) {
      const p = nf.points[0];
      if (Math.abs(p.x) <= halfBound && Math.abs(p.z) <= halfBound) {
        const v = hashString(nf.id) % 4;
        rockBuckets[v].push({ x: p.x, y: heightfield.getHeight(p.x, p.z) - 0.25, z: p.z, yaw: nRng() * Math.PI * 2, scale: 1.2 + nRng() * 1.4 });
      }
    } else if ((nf.kind === 'cliff' || nf.kind === 'embankment') && nf.points.length >= 2) {
      const step = nf.kind === 'cliff' ? 6.5 : 8.0;
      let distAcc = 0;
      let nextPt = 0;
      for (let i = 0; i < nf.points.length - 1; i++) {
        const a = nf.points[i];
        const b = nf.points[i + 1];
        const segL = Math.hypot(b.x - a.x, b.z - a.z);
        if (segL < 0.5) continue;
        const segYaw = Math.atan2(b.x - a.x, b.z - a.z);
        while (nextPt <= distAcc + segL) {
          const t = Math.max(0, Math.min(1, (nextPt - distAcc) / segL));
          const rx = a.x + (b.x - a.x) * t;
          const rz = a.z + (b.z - a.z) * t;
          if (Math.abs(rx) <= halfBound && Math.abs(rz) <= halfBound) {
            const flags = surfaceMap.getFlagsAt(rx, rz);
            if (!(flags & WorldSurfaceMap.FLAG_ROAD)) {
              const v = nf.kind === 'cliff' ? (1 + (i % 3)) : (hashString(`${nf.id}_${i}`) % 4);
              rockBuckets[v].push({
                x: rx,
                y: heightfield.getHeight(rx, rz) - 0.35,
                z: rz,
                yaw: segYaw + (nRng() - 0.5) * 0.4,
                scale: nf.kind === 'cliff' ? 2.2 + nRng() * 1.4 : 1.3 + nRng() * 0.9,
              });
            }
          }
          nextPt += step;
        }
        distAcc += segL;
      }
    }
  }

  const rockLight = trackMat(new THREE.MeshStandardMaterial({ color: '#8a8f96', roughness: 0.95 }));
  const rockSlate = trackMat(new THREE.MeshStandardMaterial({ color: '#58606a', roughness: 0.94 }));
  const rockSand = trackMat(new THREE.MeshStandardMaterial({ color: '#a18f78', roughness: 0.96 }));
  const rockBasalt = trackMat(new THREE.MeshStandardMaterial({ color: '#3f454d', roughness: 0.92 }));

  const rockModelSpecs: Array<{ name: string; parts: Array<{ geo: THREE.BufferGeometry; mat: THREE.Material }> }> = [
    // 0: Granite Boulder
    { name: 'Geo_GraniteBoulder', parts: [{ geo: makeDisplacedRockGeo(trackGeo, 1.1, 0.72, 11), mat: rockLight }] },
    // 1: Stratified Cliff Slab
    {
      name: 'Geo_StratifiedSlab',
      parts: [
        { geo: shiftGeo(trackGeo(new THREE.BoxGeometry(2.6, 0.9, 1.5)), 0, 0.45, 0), mat: rockSand },
        { geo: shiftGeo(trackGeo(new THREE.BoxGeometry(2.1, 0.75, 1.2)), 0.15, 1.15, -0.1), mat: rockSand },
      ],
    },
    // 2: Angular Slate Crag
    { name: 'Geo_AngularCrag', parts: [{ geo: makeDisplacedRockGeo(trackGeo, 1.3, 1.45, 29), mat: rockSlate }] },
    // 3: Hexagonal Basalt Column Cluster
    {
      name: 'Geo_BasaltCluster',
      parts: [
        { geo: shiftGeo(trackGeo(new THREE.CylinderGeometry(0.45, 0.5, 2.2, 6)), 0, 1.1, 0), mat: rockBasalt },
        { geo: shiftGeo(trackGeo(new THREE.CylinderGeometry(0.4, 0.44, 1.6, 6)), 0.65, 0.8, 0.25), mat: rockBasalt },
        { geo: shiftGeo(trackGeo(new THREE.CylinderGeometry(0.38, 0.42, 1.3, 6)), -0.55, 0.65, 0.35), mat: rockBasalt },
      ],
    },
    // 4: Summit Cairn & Trig Marker
    {
      name: 'Geo_PeakCairn',
      parts: [
        { geo: shiftGeo(trackGeo(new THREE.ConeGeometry(1.15, 1.45, 7)), 0, 0.725, 0), mat: rockLight },
        { geo: shiftGeo(trackGeo(new THREE.CylinderGeometry(0.08, 0.12, 1.8, 8)), 0, 2.1, 0), mat: whiteMat },
        { geo: shiftGeo(trackGeo(new THREE.ConeGeometry(0.22, 0.45, 6)), 0, 3.15, 0), mat: redPlayMat },
      ],
    },
  ];

  for (let r = 0; r < 5; r++) {
    const items = rockBuckets[r];
    if (items.length === 0) continue;
    propCount += items.length;
    emitInstanced(group, rockModelSpecs[r].name, items, rockModelSpecs[r].parts, collisionWorld, 0.9);
  }

  return {
    group,
    propCount,
    update(elapsed: number, nightFactor: number) {
      floodlightMat.emissiveIntensity = 0.25 + nightFactor * 2.4;
      for (let i = 0; i < spinningCarousels.length; i++) {
        spinningCarousels[i].rotation.y = elapsed * 0.45 + i;
      }
    },
    dispose() {
      disposableGeos.forEach((g) => g.dispose());
      disposableMats.forEach((m) => m.dispose());
      disposableTex.forEach((t) => t.dispose());
    },
  };
}

function buildPlaygroundEquipment(
  variant: number,
  trackGeo: <T extends THREE.BufferGeometry>(g: T) => T,
  mats: Record<string, THREE.Material>
): THREE.Group {
  const g = new THREE.Group();
  if (variant === 0) {
    // 1. Twin Swing Set
    for (const sx of [-1.5, 1.5]) {
      const l1 = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.045, 0.05, 2.7, 8)), mats.redPlayMat);
      l1.position.set(sx, 1.28, -0.55);
      l1.rotation.x = 0.24;
      const l2 = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.045, 0.05, 2.7, 8)), mats.redPlayMat);
      l2.position.set(sx, 1.28, 0.55);
      l2.rotation.x = -0.24;
      g.add(l1, l2);
    }
    const bar = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.055, 0.055, 3.2, 8)), mats.bluePlayMat);
    bar.rotation.z = Math.PI * 0.5;
    bar.position.y = 2.52;
    g.add(bar);
    for (const x of [-0.62, 0.62]) {
      const c1 = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.015, 0.015, 1.85, 6)), mats.steelMat);
      c1.position.set(x - 0.22, 1.58, 0);
      const c2 = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.015, 0.015, 1.85, 6)), mats.steelMat);
      c2.position.set(x + 0.22, 1.58, 0);
      const seat = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.5, 0.06, 0.24)), mats.yellowPlayMat);
      seat.position.set(x, 0.64, 0);
      g.add(c1, c2, seat);
    }
  } else if (variant === 1) {
    // 2. Slide Tower
    for (const sx of [-0.65, 0.65]) {
      for (const sz of [-0.65, 0.65]) {
        const post = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.11, 2.8, 0.11)), mats.woodMat);
        post.position.set(sx, 1.4, sz);
        g.add(post);
      }
    }
    const deck = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(1.45, 0.12, 1.45)), mats.woodMat);
    deck.position.y = 1.65;
    const roof = new THREE.Mesh(trackGeo(new THREE.ConeGeometry(1.25, 0.85, 4)), mats.redPlayMat);
    roof.rotation.y = Math.PI * 0.25;
    roof.position.y = 3.15;
    const chute = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.62, 0.08, 2.7)), mats.yellowPlayMat);
    chute.position.set(0, 0.92, 1.75);
    chute.rotation.x = 0.56;
    g.add(deck, roof, chute);
  } else if (variant === 2) {
    // 3. Seesaw / Teeter-Totter
    const pivot = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.08, 0.14, 0.65, 8)), mats.darkMetalMat);
    pivot.position.y = 0.325;
    const plank = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.28, 0.09, 3.1)), mats.bluePlayMat);
    plank.position.y = 0.68;
    plank.rotation.x = 0.14;
    const seatA = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.32, 0.08, 0.38)), mats.redPlayMat);
    seatA.position.set(0, 0.94, -1.25);
    const seatB = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.32, 0.08, 0.38)), mats.yellowPlayMat);
    seatB.position.set(0, 0.54, 1.25);
    g.add(pivot, plank, seatA, seatB);
  } else if (variant === 3) {
    // 4. Geodesic Climbing Dome
    const domeWire = new THREE.Mesh(trackGeo(new THREE.IcosahedronGeometry(1.55, 1)), mats.domeWireMat);
    domeWire.position.y = 0.72;
    const baseRing = new THREE.Mesh(trackGeo(new THREE.TorusGeometry(1.48, 0.055, 8, 18)), mats.yellowPlayMat);
    baseRing.rotation.x = Math.PI * 0.5;
    baseRing.position.y = 0.12;
    g.add(domeWire, baseRing);
  } else {
    // 5. Spinning Merry-Go-Round Carousel
    const disc = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(1.38, 1.42, 0.14, 18)), mats.bluePlayMat);
    disc.position.y = 0.22;
    const hub = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.18, 0.2, 0.85, 10)), mats.yellowPlayMat);
    hub.position.y = 0.68;
    g.add(disc, hub);
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * Math.PI * 2;
      const rail = new THREE.Mesh(trackGeo(new THREE.TorusGeometry(0.45, 0.035, 6, 12, Math.PI)), mats.redPlayMat);
      rail.position.set(Math.cos(a) * 0.85, 0.35, Math.sin(a) * 0.85);
      rail.rotation.y = -a;
      g.add(rail);
    }
  }
  return g;
}

function computeOrientedFrame(outer: Vec2[]): {
  cx: number;
  cz: number;
  width: number;
  length: number;
  yaw: number;
} {
  let bestLen = 0;
  let ux = 0;
  let uz = 1;
  for (let i = 0; i < outer.length; i++) {
    const a = outer[i];
    const b = outer[(i + 1) % outer.length];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len > bestLen) {
      bestLen = len;
      ux = dx / len;
      uz = dz / len;
    }
  }
  const vx = -uz;
  const vz = ux;
  const c = polygonCentroid(outer);

  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const p of outer) {
    const du = (p.x - c.x) * ux + (p.z - c.z) * uz;
    const dv = (p.x - c.x) * vx + (p.z - c.z) * vz;
    if (du < minU) minU = du;
    if (du > maxU) maxU = du;
    if (dv < minV) minV = dv;
    if (dv > maxV) maxV = dv;
  }

  const midU = (minU + maxU) * 0.5;
  const midV = (minV + maxV) * 0.5;
  return {
    cx: c.x + ux * midU + vx * midV,
    cz: c.z + uz * midU + vz * midV,
    length: Math.max(4, maxU - minU),
    width: Math.max(4, maxV - minV),
    yaw: Math.atan2(ux, uz),
  };
}

function createCourtTexture(primary: string, secondary: string, kind: string): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 512;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = primary;
  ctx.fillRect(0, 0, 256, 512);

  if (kind === 'soccer') {
    ctx.fillStyle = secondary;
    for (let y = 0; y < 512; y += 64) ctx.fillRect(0, y, 256, 32);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 5;
    ctx.strokeRect(14, 14, 228, 484);
    ctx.beginPath();
    ctx.moveTo(14, 256);
    ctx.lineTo(242, 256);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(128, 256, 36, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeRect(64, 14, 128, 64);
    ctx.strokeRect(64, 434, 128, 64);
  } else if (kind === 'basketball') {
    ctx.fillStyle = secondary;
    ctx.fillRect(18, 18, 220, 476);
    ctx.fillStyle = primary;
    ctx.fillRect(88, 18, 80, 96);
    ctx.fillRect(88, 398, 80, 96);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 5;
    ctx.strokeRect(18, 18, 220, 476);
    ctx.beginPath();
    ctx.moveTo(18, 256);
    ctx.lineTo(238, 256);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(128, 256, 32, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(128, 42, 82, 0.1 * Math.PI, 0.9 * Math.PI);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(128, 470, 82, 1.1 * Math.PI, 1.9 * Math.PI);
    ctx.stroke();
  } else if (kind === 'tennis') {
    ctx.fillStyle = secondary;
    ctx.fillRect(28, 28, 200, 456);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 4;
    ctx.strokeRect(28, 28, 200, 456);
    ctx.strokeRect(52, 28, 152, 456);
    ctx.strokeRect(52, 134, 152, 244);
    ctx.beginPath();
    ctx.moveTo(128, 134);
    ctx.lineTo(128, 378);
    ctx.moveTo(28, 256);
    ctx.lineTo(228, 256);
    ctx.stroke();
  } else if (kind === 'volleyball') {
    ctx.fillStyle = secondary;
    ctx.fillRect(24, 32, 208, 448);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 5;
    ctx.strokeRect(24, 32, 208, 448);
    ctx.beginPath();
    ctx.moveTo(24, 256);
    ctx.lineTo(232, 256);
    ctx.moveTo(24, 180);
    ctx.lineTo(232, 180);
    ctx.moveTo(24, 332);
    ctx.lineTo(232, 332);
    ctx.stroke();
  } else {
    // Athletics track oval + green infield
    ctx.fillStyle = secondary;
    ctx.beginPath();
    ctx.roundRect(46, 56, 164, 400, 82);
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 3;
    for (const off of [10, 22, 34]) {
      ctx.beginPath();
      ctx.roundRect(46 - off, 56 - off, 164 + off * 2, 400 + off * 2, 82 + off);
      ctx.stroke();
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeDisplacedRockGeo(
  trackGeo: <T extends THREE.BufferGeometry>(g: T) => T,
  rad: number,
  yScale: number,
  seed: number
): THREE.BufferGeometry {
  const g = trackGeo(new THREE.IcosahedronGeometry(rad, 1));
  const p = g.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < p.count; i++) {
    const vx = p.getX(i);
    const vy = p.getY(i);
    const vz = p.getZ(i);
    const d = 0.84 + 0.28 * Math.sin(vx * 2.9 + seed) * Math.cos(vz * 3.1 - seed) + 0.12 * Math.sin(vy * 4.2);
    p.setXYZ(i, vx * d, vy * d * yScale + rad * yScale * 0.52, vz * d);
  }
  g.computeVertexNormals();
  return g;
}

function shiftGeo(g: THREE.BufferGeometry, x: number, y: number, z: number): THREE.BufferGeometry {
  g.translate(x, y, z);
  return g;
}

function emitInstanced(
  group: THREE.Group,
  name: string,
  items: Array<{ x: number; y: number; z: number; yaw: number; scale: number }>,
  parts: Array<{ geo: THREE.BufferGeometry; mat: THREE.Material }>,
  collisionWorld?: CollisionWorld,
  colliderRadius = 0
): void {
  const dummy = new THREE.Object3D();
  for (let p = 0; p < parts.length; p++) {
    const inst = new THREE.InstancedMesh(parts[p].geo, parts[p].mat, items.length);
    inst.name = `${name}_${p}`;
    inst.castShadow = true;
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
  if (collisionWorld && colliderRadius > 0) {
    for (const it of items) {
      collisionWorld.addCircle({ kind: 'prop', x: it.x, z: it.z, radius: colliderRadius * it.scale, label: name });
    }
  }
}
