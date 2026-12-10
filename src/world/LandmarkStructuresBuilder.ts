import * as THREE from 'three';
import { LandmarkStructureData, MapWorldData } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { WorldSurfaceMap } from './RoadMask';
import { createRng, ensureCCW, hashString, pointInPolygon, polygonCentroid } from '../utils/math';

export interface LandmarkStructuresHandle {
  group: THREE.Group;
  structureCount: number;
  update: (elapsed: number, nightFactor: number) => void;
  dispose: () => void;
}

/**
 * Builds real-world OpenStreetMap "Detailed Architecture & Structures":
 * - Landmarks & towers: lighthouses (with rotating night beam), historic/observation towers,
 *   communications towers/masts (with blinking red aviation beacons), water towers, industrial chimneys,
 *   construction tower cranes, civic monuments/memorials, storage tanks & silos.
 * - Power & utility infrastructure: high-voltage lattice pylons, utility poles, sagging catenary power lines,
 *   animated rotating wind turbines, and angled photovoltaic solar panel arrays.
 */
export function buildLandmarkStructures(
  worldData: MapWorldData,
  heightfield: Heightfield,
  surfaceMap: WorldSurfaceMap,
  collisionWorld: CollisionWorld,
  sizeMeters: number
): LandmarkStructuresHandle {
  const group = new THREE.Group();
  group.name = 'LandmarkStructures';

  const rng = createRng(hashString(worldData.placeName) + 8821);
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

  let structureCount = 0;

  // Shared materials
  const whitePaintMat = trackMat(new THREE.MeshStandardMaterial({ color: '#f1f5f9', roughness: 0.45, metalness: 0.08 }));
  const concreteMat = trackMat(new THREE.MeshStandardMaterial({ color: '#b4bcc6', roughness: 0.88, metalness: 0.04 }));
  const stoneMat = trackMat(new THREE.MeshStandardMaterial({ color: '#c4b8a5', roughness: 0.9, metalness: 0.04 }));
  const graniteMat = trackMat(new THREE.MeshStandardMaterial({ color: '#8d949c', roughness: 0.84, metalness: 0.08 }));
  const bronzeMat = trackMat(new THREE.MeshStandardMaterial({ color: '#6b5b42', roughness: 0.42, metalness: 0.72 }));
  const steelLatticeMat = trackMat(new THREE.MeshStandardMaterial({ color: '#94a3b8', roughness: 0.38, metalness: 0.82 }));
  const darkMetalMat = trackMat(new THREE.MeshStandardMaterial({ color: '#272e3a', roughness: 0.45, metalness: 0.72 }));
  const woodPoleMat = trackMat(new THREE.MeshStandardMaterial({ color: '#6e523a', roughness: 0.92 }));
  const craneYellowMat = trackMat(new THREE.MeshStandardMaterial({ color: '#eab308', roughness: 0.42, metalness: 0.25 }));
  const tankWhiteMat = trackMat(new THREE.MeshStandardMaterial({ color: '#e2e8f0', roughness: 0.36, metalness: 0.35 }));
  const brickChimneyTex = trackTex(createAviationStripeTexture('#9a4a38', '#e5e7eb'));
  const brickChimneyMat = trackMat(new THREE.MeshStandardMaterial({ map: brickChimneyTex, roughness: 0.85 }));
  const lighthouseTex = trackTex(createAviationStripeTexture('#dc2626', '#f8fafc'));
  const lighthouseMat = trackMat(new THREE.MeshStandardMaterial({ map: lighthouseTex, roughness: 0.42 }));
  const roofRedMat = trackMat(new THREE.MeshStandardMaterial({ color: '#b91c1c', roughness: 0.55 }));
  const solarPanelMat = trackMat(
    new THREE.MeshStandardMaterial({
      map: trackTex(createSolarGridTexture()),
      roughness: 0.2,
      metalness: 0.65,
    })
  );
  const aviationRedMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#ef4444',
      emissive: '#ef4444',
      emissiveIntensity: 1.8,
      roughness: 0.2,
    })
  );
  const lighthouseLanternMat = trackMat(
    new THREE.MeshStandardMaterial({
      color: '#fef9c3',
      emissive: '#fde047',
      emissiveIntensity: 1.6,
      roughness: 0.15,
    })
  );
  const lighthouseBeamMat = trackMat(
    new THREE.MeshBasicMaterial({
      color: '#fef08a',
      transparent: true,
      opacity: 0.14,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    })
  );

  // Animated groups
  const rotatingTurbineRotors: Array<{ obj: THREE.Object3D; speed: number; phase: number }> = [];
  const rotatingLighthouseBeams: Array<{ obj: THREE.Object3D; phase: number }> = [];
  const swayingCraneJibs: Array<{ obj: THREE.Object3D; baseYaw: number; phase: number }> = [];

  // Instanced buckets for high-count utility items
  const powerTowerTransforms: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  const powerPoleTransforms: Array<{ x: number; y: number; z: number; yaw: number }> = [];
  const solarPanelTransforms: Array<{ x: number; y: number; z: number; yaw: number }> = [];

  // Deduplicate nearby identical landmarks (OSM often maps both a node & way for the same tower/tank)
  const sortedLandmarks = [...(worldData.landmarks ?? [])].sort(
    (a, b) => (b.outer ? 1 : 0) - (a.outer ? 1 : 0)
  );
  const placedLandmarks: Array<{ x: number; z: number; kind: string }> = [];

  const getGroundY = (x: number, z: number): number => {
    const h = heightfield.getHeight(x, z);
    if (surfaceMap.hasSea && h < surfaceMap.seaLevel + 0.15) {
      return Math.max(h, surfaceMap.seaLevel);
    }
    return h;
  };

  for (const lm of sortedLandmarks) {
    if (Math.abs(lm.x) > halfBound || Math.abs(lm.z) > halfBound) continue;

    // Power towers & poles are batched into InstancedMeshes for crisp 60 FPS
    if (lm.kind === 'power_tower') {
      const y = getGroundY(lm.x, lm.z);
      powerTowerTransforms.push({ x: lm.x, y, z: lm.z, yaw: rng() * Math.PI });
      continue;
    }
    if (lm.kind === 'power_pole') {
      const y = getGroundY(lm.x, lm.z);
      powerPoleTransforms.push({ x: lm.x, y, z: lm.z, yaw: rng() * Math.PI });
      continue;
    }
    if (lm.kind === 'solar_array') {
      collectSolarPanels(lm, heightfield, halfBound, solarPanelTransforms);
      continue;
    }

    const dedupDist = lm.kind === 'monument' ? 6 : 12;
    if (
      placedLandmarks.some(
        (p) => p.kind === lm.kind && (p.x - lm.x) ** 2 + (p.z - lm.z) ** 2 < dedupDist * dedupDist
      )
    ) {
      continue;
    }
    placedLandmarks.push({ x: lm.x, z: lm.z, kind: lm.kind });

    const y = getGroundY(lm.x, lm.z);

    if (lm.kind === 'lighthouse') {
      const h = THREE.MathUtils.clamp(lm.height ?? 20, 12, 48);
      const r = THREE.MathUtils.clamp(lm.radius ?? 2.3, 1.5, 4.5);
      const lh = new THREE.Group();
      lh.position.set(lm.x, y, lm.z);

      const base = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(r * 1.15, r * 1.32, 2.2, 16)), stoneMat);
      base.position.y = 1.1;
      base.castShadow = true;
      lh.add(base);

      const shaft = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(r * 0.65, r, h - 4.2, 18)), lighthouseMat);
      shaft.position.y = 2.2 + (h - 4.2) * 0.5;
      shaft.castShadow = true;
      lh.add(shaft);

      const galleryY = h - 2.0;
      const gallery = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(r * 0.95, r * 0.72, 0.55, 18)), darkMetalMat);
      gallery.position.y = galleryY;
      lh.add(gallery);

      const lantern = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(r * 0.58, r * 0.58, 1.8, 14)), lighthouseLanternMat);
      lantern.position.y = galleryY + 1.15;
      lh.add(lantern);

      const domeCap = new THREE.Mesh(trackGeo(new THREE.ConeGeometry(r * 0.72, 1.7, 14)), roofRedMat);
      domeCap.position.y = galleryY + 2.85;
      lh.add(domeCap);

      // Rotating volumetric-style beacon light cone
      const beamPivot = new THREE.Group();
      beamPivot.position.y = galleryY + 1.15;
      const beamCone = new THREE.Mesh(trackGeo(new THREE.ConeGeometry(5.5, 58, 16, 1, true)), lighthouseBeamMat);
      beamCone.rotation.z = -Math.PI * 0.5;
      beamCone.position.x = 29;
      beamPivot.add(beamCone);
      lh.add(beamPivot);
      rotatingLighthouseBeams.push({ obj: beamPivot, phase: rng() * Math.PI * 2 });

      group.add(lh);
      collisionWorld.addCircle({ kind: 'prop', x: lm.x, z: lm.z, radius: r * 1.25, label: 'lighthouse' });
      structureCount++;
    } else if (lm.kind === 'tower') {
      const h = THREE.MathUtils.clamp(lm.height ?? 26, 12, 85);
      const r = THREE.MathUtils.clamp(lm.radius ?? 3.4, 1.8, 8.5);
      const tw = new THREE.Group();
      tw.position.set(lm.x, y, lm.z);

      const body = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(r * 0.88, r, h * 0.82, 16)), stoneMat);
      body.position.y = h * 0.41;
      body.castShadow = true;
      body.receiveShadow = true;
      tw.add(body);

      const deck = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(r * 1.06, r * 0.94, 1.4, 16)), graniteMat);
      deck.position.y = h * 0.82 + 0.7;
      deck.castShadow = true;
      tw.add(deck);

      const spire = new THREE.Mesh(trackGeo(new THREE.ConeGeometry(r * 0.92, h * 0.24, 16)), darkMetalMat);
      spire.position.y = h * 0.82 + 1.4 + h * 0.12;
      spire.castShadow = true;
      tw.add(spire);

      group.add(tw);
      collisionWorld.addCircle({ kind: 'prop', x: lm.x, z: lm.z, radius: r, label: 'tower' });
      structureCount++;
    } else if (lm.kind === 'communications_tower' || lm.kind === 'mast') {
      const h = THREE.MathUtils.clamp(lm.height ?? (lm.kind === 'mast' ? 32 : 54), 16, 160);
      const isMast = lm.kind === 'mast';
      const ct = new THREE.Group();
      ct.position.set(lm.x, y, lm.z);

      const shaftR = isMast ? 0.42 : 1.9;
      const shaft = new THREE.Mesh(
        trackGeo(new THREE.CylinderGeometry(shaftR * 0.35, shaftR, h * 0.82, isMast ? 6 : 14)),
        isMast ? steelLatticeMat : concreteMat
      );
      shaft.position.y = h * 0.41;
      shaft.castShadow = true;
      ct.add(shaft);

      if (!isMast) {
        // Observation / microwave pod 72% up
        const pod = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(4.4, 3.2, 4.2, 16)), whitePaintMat);
        pod.position.y = h * 0.72;
        pod.castShadow = true;
        ct.add(pod);

        const podWin = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(4.48, 4.48, 1.5, 16)), darkMetalMat);
        podWin.position.y = h * 0.73;
        ct.add(podWin);
      }

      const needle = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.06, 0.22, h * 0.26, 8)), steelLatticeMat);
      needle.position.y = h * 0.82 + h * 0.13;
      ct.add(needle);

      const avLamp = new THREE.Mesh(trackGeo(new THREE.SphereGeometry(0.38, 10, 8)), aviationRedMat);
      avLamp.position.y = h * 1.08;
      ct.add(avLamp);

      group.add(ct);
      collisionWorld.addCircle({ kind: 'prop', x: lm.x, z: lm.z, radius: Math.max(0.8, shaftR), label: lm.kind });
      structureCount++;
    } else if (lm.kind === 'water_tower') {
      const h = THREE.MathUtils.clamp(lm.height ?? 24, 14, 48);
      const wt = new THREE.Group();
      wt.position.set(lm.x, y, lm.z);

      const tankR = 4.2;
      const tankH = 5.4;
      const legH = h - tankH;
      const riser = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.55, 0.65, legH, 10)), steelLatticeMat);
      riser.position.y = legH * 0.5;
      wt.add(riser);

      const legGeo = trackGeo(new THREE.CylinderGeometry(0.18, 0.24, legH * 1.04, 8));
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * Math.PI * 2 + Math.PI * 0.25;
        const leg = new THREE.Mesh(legGeo, steelLatticeMat);
        leg.position.set(Math.cos(a) * 2.8, legH * 0.5, Math.sin(a) * 2.8);
        leg.rotation.z = Math.cos(a) * 0.08;
        leg.rotation.x = -Math.sin(a) * 0.08;
        leg.castShadow = true;
        wt.add(leg);
      }

      const tank = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(tankR, tankR * 0.96, tankH, 18)), tankWhiteMat);
      tank.position.y = legH + tankH * 0.5;
      tank.castShadow = true;
      wt.add(tank);

      const cap = new THREE.Mesh(trackGeo(new THREE.ConeGeometry(tankR * 1.04, 2.2, 18)), darkMetalMat);
      cap.position.y = legH + tankH + 1.1;
      wt.add(cap);

      group.add(wt);
      collisionWorld.addCircle({ kind: 'prop', x: lm.x, z: lm.z, radius: 3.4, label: 'water_tower' });
      structureCount++;
    } else if (lm.kind === 'chimney') {
      const h = THREE.MathUtils.clamp(lm.height ?? 36, 16, 110);
      const r = THREE.MathUtils.clamp(lm.radius ?? 1.8, 0.9, 4.5);
      const ch = new THREE.Group();
      ch.position.set(lm.x, y, lm.z);

      const stack = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(r * 0.58, r, h, 16)), brickChimneyMat);
      stack.position.y = h * 0.5;
      stack.castShadow = true;
      ch.add(stack);

      const avLamp = new THREE.Mesh(trackGeo(new THREE.SphereGeometry(0.32, 8, 8)), aviationRedMat);
      avLamp.position.y = h + 0.35;
      ch.add(avLamp);

      group.add(ch);
      collisionWorld.addCircle({ kind: 'prop', x: lm.x, z: lm.z, radius: r, label: 'chimney' });
      structureCount++;
    } else if (lm.kind === 'crane') {
      const h = THREE.MathUtils.clamp(lm.height ?? 38, 22, 80);
      const jibLen = Math.min(42, h * 0.88);
      const cr = new THREE.Group();
      cr.position.set(lm.x, y, lm.z);

      // Concrete base ballast + yellow lattice mast
      const ballast = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(3.8, 1.8, 3.8)), concreteMat);
      ballast.position.y = 0.9;
      ballast.castShadow = true;
      cr.add(ballast);

      const mast = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(1.5, h, 1.5)), craneYellowMat);
      mast.position.y = h * 0.5;
      mast.castShadow = true;
      cr.add(mast);

      // Rotating upper jib assembly
      const jibPivot = new THREE.Group();
      jibPivot.position.y = h;
      const baseYaw = rng() * Math.PI * 2;
      jibPivot.rotation.y = baseYaw;

      const cab = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(1.6, 2.2, 2.0)), whitePaintMat);
      cab.position.set(1.2, -0.6, 0.4);
      jibPivot.add(cab);

      const apex = new THREE.Mesh(trackGeo(new THREE.ConeGeometry(1.1, 5.5, 4)), craneYellowMat);
      apex.position.y = 2.75;
      jibPivot.add(apex);

      const mainJib = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(1.1, 1.25, jibLen)), craneYellowMat);
      mainJib.position.set(0, 0.5, jibLen * 0.5 - 4.0);
      mainJib.castShadow = true;
      jibPivot.add(mainJib);

      const counterJib = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(1.2, 1.0, 11)), craneYellowMat);
      counterJib.position.set(0, 0.4, -7.5);
      jibPivot.add(counterJib);

      const counterWeight = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(2.0, 2.4, 3.4)), concreteMat);
      counterWeight.position.set(0, 0.8, -11.4);
      jibPivot.add(counterWeight);

      const cable = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.05, 0.05, h * 0.45, 6)), darkMetalMat);
      cable.position.set(0, -h * 0.225, jibLen * 0.62);
      jibPivot.add(cable);

      const hookBlock = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.7, 0.9, 0.4)), craneYellowMat);
      hookBlock.position.set(0, -h * 0.45, jibLen * 0.62);
      jibPivot.add(hookBlock);

      cr.add(jibPivot);
      swayingCraneJibs.push({ obj: jibPivot, baseYaw, phase: rng() * Math.PI * 2 });

      group.add(cr);
      collisionWorld.addCircle({ kind: 'prop', x: lm.x, z: lm.z, radius: 2.1, label: 'crane' });
      structureCount++;
    } else if (lm.kind === 'monument') {
      const h = THREE.MathUtils.clamp(lm.height ?? 11, 5, 36);
      const mn = new THREE.Group();
      mn.position.set(lm.x, y, lm.z);

      const step1 = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(4.8, 0.55, 4.8)), graniteMat);
      step1.position.y = 0.275;
      step1.receiveShadow = true;
      mn.add(step1);

      const plinth = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(2.6, 2.1, 2.6)), stoneMat);
      plinth.position.y = 1.6;
      plinth.castShadow = true;
      mn.add(plinth);

      const obelisk = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.55, 0.95, h - 3.2, 4)), stoneMat);
      obelisk.position.y = 2.65 + (h - 3.2) * 0.5;
      obelisk.rotation.y = Math.PI * 0.25;
      obelisk.castShadow = true;
      mn.add(obelisk);

      const finial = new THREE.Mesh(trackGeo(new THREE.ConeGeometry(0.62, 1.3, 4)), bronzeMat);
      finial.position.y = h + 0.1;
      finial.rotation.y = Math.PI * 0.25;
      mn.add(finial);

      group.add(mn);
      collisionWorld.addCircle({ kind: 'prop', x: lm.x, z: lm.z, radius: 2.2, label: 'monument' });
      structureCount++;
    } else if (lm.kind === 'storage_tank' || lm.kind === 'silo') {
      const isSilo = lm.kind === 'silo';
      const r = THREE.MathUtils.clamp(lm.radius ?? (isSilo ? 4.2 : 8.5), 2.2, 26);
      const h = THREE.MathUtils.clamp(lm.height ?? (isSilo ? 19 : 11.5), 5, 42);
      const tk = new THREE.Group();
      tk.position.set(lm.x, y, lm.z);

      const body = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(r, r, h, 24)), tankWhiteMat);
      body.position.y = h * 0.5;
      body.castShadow = true;
      body.receiveShadow = true;
      tk.add(body);

      const cap = new THREE.Mesh(
        trackGeo(new THREE.SphereGeometry(r * 1.01, 24, 10, 0, Math.PI * 2, 0, Math.PI * 0.34)),
        tankWhiteMat
      );
      cap.scale.set(1, 0.35, 1);
      cap.position.y = h - r * 0.18;
      tk.add(cap);

      const rimBand = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(r * 1.02, r * 1.02, 0.38, 24)), steelLatticeMat);
      rimBand.position.y = h - 0.3;
      tk.add(rimBand);

      group.add(tk);
      collisionWorld.addCircle({ kind: 'prop', x: lm.x, z: lm.z, radius: r, label: lm.kind });
      structureCount++;
    } else if (lm.kind === 'wind_turbine') {
      const h = THREE.MathUtils.clamp(lm.height ?? 62, 28, 120);
      const bladeLen = h * 0.44;
      const wt = new THREE.Group();
      wt.position.set(lm.x, y, lm.z);
      wt.rotation.y = rng() * Math.PI * 2;

      const mast = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.95, 2.2, h, 16)), whitePaintMat);
      mast.position.y = h * 0.5;
      mast.castShadow = true;
      wt.add(mast);

      const nacelle = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(2.6, 2.5, 6.2)), whitePaintMat);
      nacelle.position.set(0, h + 0.5, -0.6);
      nacelle.castShadow = true;
      wt.add(nacelle);

      const rotor = new THREE.Group();
      rotor.position.set(0, h + 0.5, 2.8);

      const hub = new THREE.Mesh(trackGeo(new THREE.ConeGeometry(1.15, 2.4, 12)), whitePaintMat);
      hub.rotation.x = Math.PI * 0.5;
      hub.position.z = 0.7;
      rotor.add(hub);

      const bladeGeo = trackGeo(new THREE.BoxGeometry(0.75, bladeLen, 0.18));
      bladeGeo.translate(0, bladeLen * 0.5, 0);
      for (let b = 0; b < 3; b++) {
        const bladeHolder = new THREE.Group();
        bladeHolder.rotation.z = (b / 3) * Math.PI * 2;
        const blade = new THREE.Mesh(bladeGeo, whitePaintMat);
        blade.castShadow = true;
        bladeHolder.add(blade);
        rotor.add(bladeHolder);
      }

      wt.add(rotor);
      rotatingTurbineRotors.push({ obj: rotor, speed: 0.75 + rng() * 0.45, phase: rng() * Math.PI * 2 });

      group.add(wt);
      collisionWorld.addCircle({ kind: 'prop', x: lm.x, z: lm.z, radius: 2.3, label: 'wind_turbine' });
      structureCount++;
    }
  }

  // =========================================================================
  // INSTANCED POWER TOWERS (LATTICE PYLONS) & UTILITY POLES
  // =========================================================================
  if (powerTowerTransforms.length > 0) {
    structureCount += powerTowerTransforms.length;
    const pylonBody = trackGeo(new THREE.CylinderGeometry(0.75, 2.6, 24, 4));
    pylonBody.rotateY(Math.PI * 0.25);
    pylonBody.translate(0, 12, 0);
    const armLow = trackGeo(new THREE.BoxGeometry(10.5, 0.55, 0.65));
    armLow.translate(0, 16.5, 0);
    const armMid = trackGeo(new THREE.BoxGeometry(9.2, 0.5, 0.6));
    armMid.translate(0, 20.5, 0);
    const armTop = trackGeo(new THREE.BoxGeometry(6.8, 0.45, 0.55));
    armTop.translate(0, 23.8, 0);
    const spire = trackGeo(new THREE.ConeGeometry(0.85, 3.2, 4));
    spire.rotateY(Math.PI * 0.25);
    spire.translate(0, 25.6, 0);

    addInstancedList(
      group,
      'OsmPowerTowers',
      powerTowerTransforms,
      [
        { geo: pylonBody, mat: steelLatticeMat },
        { geo: armLow, mat: steelLatticeMat },
        { geo: armMid, mat: steelLatticeMat },
        { geo: armTop, mat: steelLatticeMat },
        { geo: spire, mat: steelLatticeMat },
      ],
      collisionWorld,
      2.1
    );
  }

  if (powerPoleTransforms.length > 0) {
    structureCount += powerPoleTransforms.length;
    const pole = trackGeo(new THREE.CylinderGeometry(0.12, 0.19, 10.2, 8));
    pole.translate(0, 5.1, 0);
    const cross = trackGeo(new THREE.BoxGeometry(2.3, 0.16, 0.16));
    cross.translate(0, 9.6, 0);
    addInstancedList(
      group,
      'OsmPowerPoles',
      powerPoleTransforms,
      [
        { geo: pole, mat: woodPoleMat },
        { geo: cross, mat: woodPoleMat },
      ],
      collisionWorld,
      0.28
    );
  }

  // =========================================================================
  // SAGGING CATENARY POWER LINES (from `way["power"="line|minor_line"]`)
  // =========================================================================
  const cableVerts: number[] = [];
  for (const pl of worldData.powerLines ?? []) {
    if (pl.points.length < 2) continue;
    const wireH = pl.isMajor ? 20.4 : 9.6;
    const lateralOffsets = pl.isMajor ? [-4.2, 0, 4.2] : [-0.95, 0.95];

    for (let i = 0; i < pl.points.length - 1; i++) {
      const a = pl.points[i];
      const b = pl.points[i + 1];
      if (
        (Math.abs(a.x) > halfBound + 40 && Math.abs(b.x) > halfBound + 40) ||
        (Math.abs(a.z) > halfBound + 40 && Math.abs(b.z) > halfBound + 40)
      ) {
        continue;
      }
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const span = Math.hypot(dx, dz);
      if (span < 2) continue;
      const nx = -dz / span;
      const nz = dx / span;
      const ya = getGroundY(a.x, a.z) + wireH;
      const yb = getGroundY(b.x, b.z) + wireH;
      const sag = Math.min(pl.isMajor ? 5.5 : 1.6, span * 0.032);
      const segs = 8;

      for (const lat of lateralOffsets) {
        for (let s = 0; s < segs; s++) {
          const t0 = s / segs;
          const t1 = (s + 1) / segs;
          const sag0 = 4 * t0 * (1 - t0) * sag;
          const sag1 = 4 * t1 * (1 - t1) * sag;
          cableVerts.push(
            a.x + dx * t0 + nx * lat,
            ya + (yb - ya) * t0 - sag0,
            a.z + dz * t0 + nz * lat,
            a.x + dx * t1 + nx * lat,
            ya + (yb - ya) * t1 - sag1,
            a.z + dz * t1 + nz * lat
          );
        }
      }
    }
    structureCount++;
  }

  if (cableVerts.length > 0) {
    const cableGeo = trackGeo(new THREE.BufferGeometry());
    cableGeo.setAttribute('position', new THREE.Float32BufferAttribute(cableVerts, 3));
    const cableMat = trackMat(new THREE.LineBasicMaterial({ color: '#1e293b' }));
    const cables = new THREE.LineSegments(cableGeo, cableMat);
    cables.name = 'OsmPowerCables';
    group.add(cables);
  }

  // =========================================================================
  // INSTANCED PHOTOVOLTAIC SOLAR PANEL ARRAYS
  // =========================================================================
  if (solarPanelTransforms.length > 0) {
    structureCount += solarPanelTransforms.length;
    const panelG = trackGeo(new THREE.BoxGeometry(2.6, 0.09, 1.55));
    panelG.rotateX(0.45); // Tilted toward sun
    panelG.translate(0, 1.05, 0);
    const postL = trackGeo(new THREE.CylinderGeometry(0.05, 0.06, 0.95, 6));
    postL.translate(-0.9, 0.475, 0);
    const postR = trackGeo(new THREE.CylinderGeometry(0.05, 0.06, 0.95, 6));
    postR.translate(0.9, 0.475, 0);

    addInstancedList(group, 'OsmSolarPanels', solarPanelTransforms, [
      { geo: panelG, mat: solarPanelMat },
      { geo: postL, mat: steelLatticeMat },
      { geo: postR, mat: steelLatticeMat },
    ]);
  }

  return {
    group,
    structureCount,
    update(elapsed: number, nightFactor: number) {
      // Blinking aviation obstruction red lights
      const blink = Math.sin(elapsed * 2.8) > 0.15 ? 1 : 0.15;
      aviationRedMat.emissiveIntensity = (0.9 + nightFactor * 2.2) * blink;

      // Lighthouse sweeping beam
      lighthouseLanternMat.emissiveIntensity = 0.8 + nightFactor * 3.0;
      lighthouseBeamMat.opacity = 0.04 + nightFactor * 0.24;
      for (const lb of rotatingLighthouseBeams) {
        lb.obj.rotation.y = elapsed * 0.75 + lb.phase;
      }

      // Smooth wind turbine blade rotation
      for (const wt of rotatingTurbineRotors) {
        wt.obj.rotation.z = -(elapsed * wt.speed + wt.phase);
      }

      // Subtle slow wind drift on tower crane jibs
      for (const cr of swayingCraneJibs) {
        cr.obj.rotation.y = cr.baseYaw + Math.sin(elapsed * 0.12 + cr.phase) * 0.18;
      }
    },
    dispose() {
      disposableGeos.forEach((g) => g.dispose());
      disposableMats.forEach((m) => m.dispose());
      disposableTex.forEach((t) => t.dispose());
    },
  };
}

function collectSolarPanels(
  lm: LandmarkStructureData,
  heightfield: Heightfield,
  halfBound: number,
  out: Array<{ x: number; y: number; z: number; yaw: number }>
): void {
  const MAX_SOLAR = 280;
  if (out.length >= MAX_SOLAR) return;

  if (!lm.outer || lm.outer.length < 3) {
    const y = heightfield.getHeight(lm.x, lm.z);
    out.push({ x: lm.x, y, z: lm.z, yaw: 0 });
    return;
  }

  const outer = ensureCCW(lm.outer);
  const c = polygonCentroid(outer);
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const p of outer) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }

  // Cap grid step so huge solar farms stay fast
  const spanX = maxX - minX;
  const spanZ = maxZ - minZ;
  const stepX = Math.max(3.2, spanX / 12);
  const stepZ = Math.max(3.0, spanZ / 10);

  let added = 0;
  for (let z = minZ + 1.5; z <= maxZ - 1.5 && out.length < MAX_SOLAR; z += stepZ) {
    for (let x = minX + 1.5; x <= maxX - 1.5 && out.length < MAX_SOLAR; x += stepX) {
      if (Math.abs(x) > halfBound || Math.abs(z) > halfBound) continue;
      if (!pointInPolygon(x, z, outer)) continue;
      out.push({ x, y: heightfield.getHeight(x, z), z, yaw: 0 });
      added++;
    }
  }
  if (added === 0 && Math.abs(c.x) <= halfBound && Math.abs(c.z) <= halfBound) {
    out.push({ x: c.x, y: heightfield.getHeight(c.x, c.z), z: c.z, yaw: 0 });
  }
}

function addInstancedList(
  group: THREE.Group,
  name: string,
  items: Array<{ x: number; y: number; z: number; yaw: number }>,
  parts: Array<{ geo: THREE.BufferGeometry; mat: THREE.Material; castShadow?: boolean }>,
  collisionWorld?: CollisionWorld,
  colliderRadius = 0
): void {
  const dummy = new THREE.Object3D();
  for (let p = 0; p < parts.length; p++) {
    const inst = new THREE.InstancedMesh(parts[p].geo, parts[p].mat, items.length);
    inst.name = `${name}_${p}`;
    inst.castShadow = parts[p].castShadow ?? true;
    inst.receiveShadow = true;
    for (let i = 0; i < items.length; i++) {
      dummy.position.set(items[i].x, items[i].y, items[i].z);
      dummy.rotation.set(0, items[i].yaw, 0);
      dummy.scale.setScalar(1);
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
    }
    inst.instanceMatrix.needsUpdate = true;
    group.add(inst);
  }
  if (collisionWorld && colliderRadius > 0) {
    for (const it of items) {
      collisionWorld.addCircle({ kind: 'prop', x: it.x, z: it.z, radius: colliderRadius, label: name });
    }
  }
}

function createAviationStripeTexture(colorA: string, colorB: string): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  for (let i = 0; i < 6; i++) {
    ctx.fillStyle = i % 2 === 0 ? colorA : colorB;
    ctx.fillRect(0, Math.round((i * 256) / 6), 128, Math.ceil(256 / 6));
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createSolarGridTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#0f274c';
  ctx.fillRect(0, 0, 256, 128);
  ctx.strokeStyle = '#94a3b8';
  ctx.lineWidth = 3;
  for (let x = 0; x <= 256; x += 32) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, 128);
    ctx.stroke();
  }
  for (let y = 0; y <= 128; y += 32) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(256, y);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
