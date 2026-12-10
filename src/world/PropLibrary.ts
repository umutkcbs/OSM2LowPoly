import * as THREE from 'three';
import { QualityPreset } from '../config/worldConfig';
import { ChunkBounds, MapWorldData } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { WorldSurfaceMap } from './RoadMask';
import { createRng, hashString } from '../utils/math';

export interface PropPartDef {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  castShadow?: boolean;
  receiveShadow?: boolean;
}

export interface PropArchetype {
  id: string;
  parts: PropPartDef[];
  colliderRadius: number;
}

export interface PropInstance {
  x: number;
  y: number;
  z: number;
  yaw: number;
  scale: number;
}

export interface PropLibraryHandle {
  group: THREE.Group;
  totalProps: number;
  lampPositions: THREE.Vector3[];
  update: (elapsed: number, nightFactor: number, carPos: THREE.Vector3) => void;
  dispose: () => void;
}

/**
 * Extensible High-Poly Instanced Prop & Scene Detail Engine.
 */
export class PropLibrary {
  private archetypes = new Map<string, PropArchetype>();
  private instances = new Map<string, PropInstance[]>();
  private disposableGeos: THREE.BufferGeometry[] = [];
  private disposableMats: THREE.Material[] = [];

  registerArchetype(def: PropArchetype): void {
    this.archetypes.set(def.id, def);
    this.instances.set(def.id, []);
    for (const p of def.parts) {
      this.disposableGeos.push(p.geometry);
      this.disposableMats.push(p.material);
    }
  }

  place(id: string, x: number, y: number, z: number, yaw = 0, scale = 1, collisionWorld?: CollisionWorld): void {
    const def = this.archetypes.get(id);
    const list = this.instances.get(id);
    if (!def || !list) return;
    list.push({ x, y, z, yaw, scale });
    if (collisionWorld && def.colliderRadius > 0) {
      collisionWorld.addCircle({
        kind: 'prop',
        x,
        z,
        radius: def.colliderRadius * scale,
        label: id,
      });
    }
  }

  buildGroup(): { group: THREE.Group; totalProps: number } {
    const group = new THREE.Group();
    group.name = 'PropLibrary';
    const dummy = new THREE.Object3D();
    let totalProps = 0;

    for (const [id, list] of this.instances.entries()) {
      if (list.length === 0) continue;
      const def = this.archetypes.get(id)!;
      totalProps += list.length;

      for (let pIdx = 0; pIdx < def.parts.length; pIdx++) {
        const part = def.parts[pIdx];
        const inst = new THREE.InstancedMesh(part.geometry, part.material, list.length);
        inst.castShadow = part.castShadow ?? true;
        inst.receiveShadow = part.receiveShadow ?? true;
        inst.name = `Prop_${id}_${pIdx}`;

        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          dummy.position.set(item.x, item.y, item.z);
          dummy.rotation.set(0, item.yaw, 0);
          dummy.scale.setScalar(item.scale);
          dummy.updateMatrix();
          inst.setMatrixAt(i, dummy.matrix);
        }
        inst.instanceMatrix.needsUpdate = true;
        group.add(inst);
      }
    }

    return { group, totalProps };
  }

  dispose(): void {
    this.disposableGeos.forEach((g) => g.dispose());
    this.disposableMats.forEach((m) => m.dispose());
    this.disposableGeos = [];
    this.disposableMats = [];
  }
}

export function buildSceneProps(
  worldData: MapWorldData,
  heightfield: Heightfield,
  surfaceMap: WorldSurfaceMap,
  collisionWorld: CollisionWorld,
  sizeMeters: number,
  quality: QualityPreset,
  bounds?: ChunkBounds,
  enablePointLights = true
): PropLibraryHandle {
  const lib = new PropLibrary();
  const chunkSeed = bounds ? Math.round(bounds.minX * 29 + bounds.minZ * 13) : 0;
  const rng = createRng(hashString(worldData.placeName) + 1903 + chunkSeed);

  const darkMetal = new THREE.MeshStandardMaterial({ color: '#242c3a', roughness: 0.42, metalness: 0.78 });
  const galvSteel = new THREE.MeshStandardMaterial({ color: '#9ca3af', roughness: 0.36, metalness: 0.8 });
  const lampBulbMat = new THREE.MeshStandardMaterial({
    color: '#fff7d6',
    emissive: '#ffcf70',
    emissiveIntensity: 0.1,
    roughness: 0.18,
  });
  const redSignalMat = new THREE.MeshStandardMaterial({ color: '#ef4444', emissive: '#ef4444', emissiveIntensity: 1.5 });
  const amberSignalMat = new THREE.MeshStandardMaterial({ color: '#f59e0b', emissive: '#f59e0b', emissiveIntensity: 0.15 });
  const greenSignalMat = new THREE.MeshStandardMaterial({ color: '#22c55e', emissive: '#22c55e', emissiveIntensity: 0.1 });
  const woodMat = new THREE.MeshStandardMaterial({ color: '#8f5d3e', roughness: 0.8 });
  const hydrantMat = new THREE.MeshStandardMaterial({ color: '#dc2626', roughness: 0.38, metalness: 0.3 });
  const bollardReflectMat = new THREE.MeshStandardMaterial({ color: '#facc15', emissive: '#eab308', emissiveIntensity: 0.25 });
  const glassMat = new THREE.MeshPhysicalMaterial({
    color: '#93c5fd',
    roughness: 0.1,
    metalness: 0.1,
    clearcoat: 1.0,
    transparent: true,
    opacity: 0.38,
  });
  const rockMat = new THREE.MeshStandardMaterial({ color: '#6b7075', roughness: 0.94 });
  const shrubMat = new THREE.MeshStandardMaterial({ color: '#3b7334', roughness: 0.86 });

  const stopTex = createStopSignTexture();
  const stopSignMat = new THREE.MeshStandardMaterial({ map: stopTex, roughness: 0.4 });

  // 1. High-Poly Curved Swan-Neck Street Lamp (fluted base + TubeGeometry arm + luminaire shell + LED panel)
  const lampArmCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 5.2, 0),
    new THREE.Vector3(0, 6.05, 0.45),
    new THREE.Vector3(0, 6.22, 1.25),
    new THREE.Vector3(0, 6.12, 1.55),
  ]);
  const lampHeadShape = new THREE.Shape();
  lampHeadShape.moveTo(-0.18, 0);
  lampHeadShape.lineTo(0.18, 0);
  lampHeadShape.lineTo(0.13, 0.1);
  lampHeadShape.lineTo(-0.13, 0.1);
  lampHeadShape.closePath();

  lib.registerArchetype({
    id: 'street_lamp',
    colliderRadius: 0.28,
    parts: [
      { geometry: translateGeo(new THREE.CylinderGeometry(0.14, 0.22, 0.75, 16), 0, 0.375, 0), material: darkMetal },
      { geometry: translateGeo(new THREE.CylinderGeometry(0.075, 0.12, 5.1, 16), 0, 2.9, 0), material: darkMetal },
      { geometry: new THREE.TubeGeometry(lampArmCurve, 16, 0.055, 12, false), material: darkMetal },
      {
        geometry: translateGeo(
          new THREE.ExtrudeGeometry(lampHeadShape, { depth: 0.56, bevelEnabled: true, bevelSize: 0.02, bevelThickness: 0.02, bevelSegments: 2 }),
          0,
          6.08,
          1.3
        ),
        material: darkMetal,
      },
      { geometry: translateGeo(new THREE.BoxGeometry(0.28, 0.04, 0.46), 0, 6.07, 1.58), material: lampBulbMat, castShadow: false },
    ],
  });

  // 2. Curved Cantilever 3-Aspect Traffic Signal with Sun Visors
  const sigCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 4.4, 0),
    new THREE.Vector3(0, 5.2, 0.45),
    new THREE.Vector3(0, 5.35, 1.2),
  ]);
  const visorGeo = new THREE.CylinderGeometry(0.13, 0.13, 0.18, 14, 1, true, -Math.PI * 0.45, Math.PI * 0.9);
  visorGeo.rotateX(Math.PI / 2);

  lib.registerArchetype({
    id: 'traffic_signal',
    colliderRadius: 0.3,
    parts: [
      { geometry: translateGeo(new THREE.CylinderGeometry(0.16, 0.22, 0.5, 16), 0, 0.25, 0), material: darkMetal },
      { geometry: translateGeo(new THREE.CylinderGeometry(0.1, 0.14, 4.5, 16), 0, 2.35, 0), material: darkMetal },
      { geometry: new THREE.TubeGeometry(sigCurve, 14, 0.07, 12, false), material: darkMetal },
      { geometry: translateGeo(new THREE.BoxGeometry(0.42, 1.25, 0.32), 0, 4.95, 1.2), material: darkMetal },
      { geometry: translateGeo(visorGeo.clone(), 0, 5.32, 1.4), material: darkMetal },
      { geometry: translateGeo(visorGeo.clone(), 0, 4.95, 1.4), material: darkMetal },
      { geometry: translateGeo(visorGeo.clone(), 0, 4.58, 1.4), material: darkMetal },
      { geometry: translateGeo(new THREE.SphereGeometry(0.1, 14, 12), 0, 5.32, 1.35), material: redSignalMat, castShadow: false },
      { geometry: translateGeo(new THREE.SphereGeometry(0.1, 14, 12), 0, 4.95, 1.35), material: amberSignalMat, castShadow: false },
      { geometry: translateGeo(new THREE.SphereGeometry(0.1, 14, 12), 0, 4.58, 1.35), material: greenSignalMat, castShadow: false },
    ],
  });

  // 3. Detailed Cast-Iron & Contoured-Slat Park Bench
  const legFrameShape = new THREE.Shape();
  legFrameShape.moveTo(-0.28, 0);
  legFrameShape.lineTo(-0.22, 0.46);
  legFrameShape.lineTo(0.24, 0.46);
  legFrameShape.lineTo(0.32, 0.92);
  legFrameShape.lineTo(0.26, 0.92);
  legFrameShape.lineTo(0.18, 0.42);
  legFrameShape.lineTo(-0.24, 0.42);
  legFrameShape.lineTo(-0.24, 0);
  legFrameShape.closePath();

  const legGeo = new THREE.ExtrudeGeometry(legFrameShape, {
    depth: 0.06,
    bevelEnabled: true,
    bevelSize: 0.01,
    bevelThickness: 0.01,
    bevelSegments: 2,
  });
  legGeo.rotateY(Math.PI / 2);

  lib.registerArchetype({
    id: 'bench',
    colliderRadius: 0.72,
    parts: [
      { geometry: translateGeo(legGeo.clone(), -0.82, 0, 0), material: darkMetal },
      { geometry: translateGeo(legGeo.clone(), 0.78, 0, 0), material: darkMetal },
      { geometry: translateGeo(new THREE.BoxGeometry(1.9, 0.05, 0.14), 0, 0.46, 0.15), material: woodMat },
      { geometry: translateGeo(new THREE.BoxGeometry(1.9, 0.05, 0.14), 0, 0.46, -0.02), material: woodMat },
      { geometry: translateGeo(new THREE.BoxGeometry(1.9, 0.05, 0.14), 0, 0.46, -0.18), material: woodMat },
      { geometry: translateGeo(new THREE.BoxGeometry(1.9, 0.14, 0.05), 0, 0.65, -0.23, 0, 0.18), material: woodMat },
      { geometry: translateGeo(new THREE.BoxGeometry(1.9, 0.14, 0.05), 0, 0.83, -0.26, 0, 0.18), material: woodMat },
    ],
  });

  // 4. High-Poly Fluted Fire Hydrant (Lathe profile + nozzles + top nut)
  const hydrantProfile = [
    new THREE.Vector2(0.0, 0.0),
    new THREE.Vector2(0.22, 0.0),
    new THREE.Vector2(0.22, 0.08),
    new THREE.Vector2(0.16, 0.12),
    new THREE.Vector2(0.15, 0.62),
    new THREE.Vector2(0.18, 0.66),
    new THREE.Vector2(0.16, 0.78),
    new THREE.Vector2(0.08, 0.85),
    new THREE.Vector2(0.05, 0.92),
    new THREE.Vector2(0.0, 0.92),
  ];
  lib.registerArchetype({
    id: 'hydrant',
    colliderRadius: 0.32,
    parts: [
      { geometry: new THREE.LatheGeometry(hydrantProfile, 20), material: hydrantMat },
      { geometry: translateGeo(new THREE.CylinderGeometry(0.065, 0.065, 0.46, 12), 0, 0.5, 0, Math.PI / 2), material: hydrantMat },
      { geometry: translateGeo(new THREE.CylinderGeometry(0.075, 0.075, 0.14, 12), 0, 0.5, 0.16, 0, Math.PI / 2), material: galvSteel },
    ],
  });

  // 5. Beveled Safety Bollard
  const bollardProfile = [
    new THREE.Vector2(0.0, 0.0),
    new THREE.Vector2(0.14, 0.0),
    new THREE.Vector2(0.11, 0.06),
    new THREE.Vector2(0.1, 0.84),
    new THREE.Vector2(0.08, 0.91),
    new THREE.Vector2(0.0, 0.93),
  ];
  lib.registerArchetype({
    id: 'bollard',
    colliderRadius: 0.22,
    parts: [
      { geometry: new THREE.LatheGeometry(bollardProfile, 18), material: darkMetal },
      { geometry: translateGeo(new THREE.CylinderGeometry(0.104, 0.104, 0.14, 18), 0, 0.7, 0), material: bollardReflectMat, castShadow: false },
    ],
  });

  // 6. Slatted Urban Trash Bin with Domed Hood
  lib.registerArchetype({
    id: 'trash_bin',
    colliderRadius: 0.3,
    parts: [
      { geometry: translateGeo(new THREE.CylinderGeometry(0.24, 0.21, 0.76, 18), 0, 0.38, 0), material: darkMetal },
      { geometry: translateGeo(new THREE.SphereGeometry(0.25, 18, 10, 0, Math.PI * 2, 0, Math.PI * 0.5), 0, 0.84, 0), material: galvSteel },
      { geometry: translateGeo(new THREE.CylinderGeometry(0.04, 0.04, 0.16, 10), -0.18, 0.8, 0), material: darkMetal },
      { geometry: translateGeo(new THREE.CylinderGeometry(0.04, 0.04, 0.16, 10), 0.18, 0.8, 0), material: darkMetal },
    ],
  });

  // 7. Octagonal Textured STOP Sign with Mounting Bracket
  lib.registerArchetype({
    id: 'road_sign',
    colliderRadius: 0.2,
    parts: [
      { geometry: translateGeo(new THREE.CylinderGeometry(0.042, 0.048, 2.55, 12), 0, 1.275, 0), material: galvSteel },
      { geometry: translateGeo(new THREE.CylinderGeometry(0.4, 0.4, 0.035, 8), 0, 2.38, 0.04, 0, Math.PI / 2), material: stopSignMat },
    ],
  });

  // 8. Curved Cantilever Glass Bus Shelter
  const roofArc = new THREE.Shape();
  roofArc.moveTo(-0.85, 0);
  roofArc.quadraticCurveTo(0, 0.28, 0.85, 0.08);
  roofArc.lineTo(0.85, 0.14);
  roofArc.quadraticCurveTo(0, 0.34, -0.85, 0.06);
  roofArc.closePath();
  const shelterRoofGeo = new THREE.ExtrudeGeometry(roofArc, { depth: 3.4, bevelEnabled: true, bevelSize: 0.02, bevelThickness: 0.02, bevelSegments: 2 });
  shelterRoofGeo.rotateY(Math.PI / 2);

  lib.registerArchetype({
    id: 'bus_shelter',
    colliderRadius: 1.4,
    parts: [
      { geometry: translateGeo(shelterRoofGeo, -1.7, 2.35, 0), material: darkMetal },
      { geometry: translateGeo(new THREE.BoxGeometry(3.2, 2.3, 0.05), 0, 1.2, -0.68), material: glassMat },
      { geometry: translateGeo(new THREE.CylinderGeometry(0.055, 0.06, 2.4, 12), -1.62, 1.2, -0.68), material: darkMetal },
      { geometry: translateGeo(new THREE.CylinderGeometry(0.055, 0.06, 2.4, 12), 1.62, 1.2, -0.68), material: darkMetal },
      { geometry: translateGeo(new THREE.CylinderGeometry(0.055, 0.06, 2.4, 12), 0, 1.2, -0.68), material: darkMetal },
      { geometry: translateGeo(new THREE.BoxGeometry(1.9, 0.07, 0.42), 0, 0.48, -0.28), material: woodMat },
    ],
  });

  // 9. Corrugated W-Beam Steel Guardrail
  const wBeamShape = new THREE.Shape();
  wBeamShape.moveTo(0, -0.15);
  wBeamShape.lineTo(0.07, -0.08);
  wBeamShape.lineTo(0.02, 0);
  wBeamShape.lineTo(0.07, 0.08);
  wBeamShape.lineTo(0, 0.15);
  wBeamShape.lineTo(-0.02, 0.15);
  wBeamShape.lineTo(0.04, 0.08);
  wBeamShape.lineTo(0, 0);
  wBeamShape.lineTo(0.04, -0.08);
  wBeamShape.lineTo(-0.02, -0.15);
  wBeamShape.closePath();
  const wBeamGeo = new THREE.ExtrudeGeometry(wBeamShape, { depth: 3.8, bevelEnabled: false });
  wBeamGeo.rotateY(Math.PI / 2);

  lib.registerArchetype({
    id: 'guardrail',
    colliderRadius: 0.8,
    parts: [
      { geometry: translateGeo(new THREE.BoxGeometry(0.11, 0.74, 0.11), -1.4, 0.37, 0), material: galvSteel },
      { geometry: translateGeo(new THREE.BoxGeometry(0.11, 0.74, 0.11), 1.4, 0.37, 0), material: galvSteel },
      { geometry: translateGeo(wBeamGeo, -1.9, 0.58, 0), material: galvSteel },
    ],
  });

  // 10. High-Subdivision Displaced Natural Boulder
  const rockGeo = new THREE.IcosahedronGeometry(1.0, 2);
  const rPos = rockGeo.attributes.position as THREE.BufferAttribute;
  for (let v = 0; v < rPos.count; v++) {
    const vx = rPos.getX(v);
    const vy = rPos.getY(v);
    const vz = rPos.getZ(v);
    const disp = 0.86 + 0.24 * Math.sin(vx * 3.2 + vz * 2.1) * Math.cos(vy * 3.7);
    rPos.setXYZ(v, vx * disp, vy * disp * 0.75 + 0.45, vz * disp);
  }
  rockGeo.computeVertexNormals();
  lib.registerArchetype({
    id: 'boulder',
    colliderRadius: 1.0,
    parts: [{ geometry: rockGeo, material: rockMat }],
  });

  // 11. Multi-Cluster Organic Shrub
  const shrubClusters: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 4; i++) {
    const sg = new THREE.IcosahedronGeometry(i === 0 ? 0.52 : 0.38, 2);
    const a = (i / 3) * Math.PI * 2;
    sg.translate(i === 0 ? 0 : Math.cos(a) * 0.32, i === 0 ? 0.42 : 0.28, i === 0 ? 0 : Math.sin(a) * 0.32);
    shrubClusters.push(sg);
  }
  lib.registerArchetype({
    id: 'shrub',
    colliderRadius: 0,
    parts: [{ geometry: mergeGeosLocal(shrubClusters), material: shrubMat }],
  });

  const lampPositions: THREE.Vector3[] = [];
  const usedSpots = new Set<string>();
  const half = sizeMeters * 0.5 - 10;
  const minX = bounds ? Math.max(-half, bounds.minX) : -half;
  const maxX = bounds ? Math.min(half, bounds.maxX) : half;
  const minZ = bounds ? Math.max(-half, bounds.minZ) : -half;
  const maxZ = bounds ? Math.min(half, bounds.maxZ) : half;
  const spanX = Math.max(1, maxX - minX);
  const spanZ = Math.max(1, maxZ - minZ);
  const areaFrac = bounds ? Math.min(1, (spanX * spanZ) / (sizeMeters * sizeMeters)) : 1;

  const canPlaceProp = (x: number, z: number, minGap = 2.5, allowSidewalk = true): boolean => {
    if (x < minX || x >= maxX || z < minZ || z >= maxZ) return false;
    const flags = surfaceMap.getFlagsAt(x, z);
    if (flags & WorldSurfaceMap.FLAG_ROAD) return false;
    if (flags & (WorldSurfaceMap.FLAG_WATER | WorldSurfaceMap.FLAG_SEA)) return false;
    if (!allowSidewalk && (flags & WorldSurfaceMap.FLAG_SIDEWALK)) return false;
    if (collisionWorld.isInsideAnyBuilding(x, z, 0.7)) return false;

    const key = `${Math.round(x / minGap)},${Math.round(z / minGap)}`;
    if (usedSpots.has(key)) return false;
    usedSpots.add(key);
    return true;
  };

  const getSurfaceElevation = (x: number, z: number): number => {
    const base = heightfield.getHeight(x, z);
    const flags = surfaceMap.getFlagsAt(x, z);
    if (flags & WorldSurfaceMap.FLAG_SIDEWALK) return base + 0.46;
    if (flags & WorldSurfaceMap.FLAG_ROAD) return base + 0.16;
    return base;
  };

  for (const poi of worldData.pois) {
    if (!canPlaceProp(poi.x, poi.z, 2.0, true)) continue;
    const y = getSurfaceElevation(poi.x, poi.z);
    if (poi.kind === 'street_lamp') {
      lib.place('street_lamp', poi.x, y, poi.z, rng() * Math.PI * 2, 1, collisionWorld);
      lampPositions.push(new THREE.Vector3(poi.x, y + 6, poi.z));
    } else {
      lib.place(poi.kind === 'waste_basket' ? 'trash_bin' : poi.kind, poi.x, y, poi.z, rng() * Math.PI * 2, 1, collisionWorld);
    }
  }

  const density = quality.propDensity;
  for (const road of worldData.roads) {
    if (road.type === 'footway' || road.type === 'track') continue;
    const halfW = road.width * 0.5;
    const curbOffset = halfW + 0.85;

    for (let i = 0; i < road.points.length - 1; i++) {
      const a = road.points[i];
      const b = road.points[i + 1];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const len = Math.hypot(dx, dz);
      if (len < 4) continue;
      const yaw = Math.atan2(dx, dz);
      const nx = -dz / len;
      const nz = dx / len;

      const roadPropY = (cx: number, cz: number, side: number): number => {
        const hasSw = side > 0 ? road.sidewalkLeft : road.sidewalkRight;
        const centerY = heightfield.getHeight(cx, cz);
        return hasSw ? centerY + 0.46 : centerY + 0.16;
      };

      const lampStep = Math.round(28 / density);
      const numLamps = Math.floor(len / lampStep);
      for (let s = 0; s < numLamps; s++) {
        const t = (s + 0.5) / Math.max(1, numLamps);
        const side = (i + s) % 2 === 0 ? 1 : -1;
        const cx = a.x + dx * t;
        const cz = a.z + dz * t;
        const lx = cx + nx * curbOffset * side;
        const lz = cz + nz * curbOffset * side;
        if (canPlaceProp(lx, lz, 4.0, true)) {
          const ly = roadPropY(cx, cz, side);
          const faceRoadYaw = Math.atan2(-nx * side, -nz * side);
          lib.place('street_lamp', lx, ly, lz, faceRoadYaw, 1, collisionWorld);
          lampPositions.push(new THREE.Vector3(lx, ly + 6, lz));
        }
      }

      // Place guardrails strictly on OSM-tagged bridges (roadside barriers come from OSM way["barrier"])
      if (road.isBridge) {
        const grSteps = Math.floor(len / 4.2);
        for (let s = 0; s < grSteps; s++) {
          const t = (s + 0.5) / Math.max(1, grSteps);
          const cx = a.x + dx * t;
          const cz = a.z + dz * t;
          for (const side of [-1, 1]) {
            const gx = cx + nx * (halfW + 0.45) * side;
            const gz = cz + nz * (halfW + 0.45) * side;
            if (canPlaceProp(gx, gz, 2.2, true)) {
              lib.place('guardrail', gx, roadPropY(cx, cz, side), gz, yaw + Math.PI * 0.5, 1, collisionWorld);
            }
          }
        }
      }

      if (road.hasSidewalk && rng() < 0.65 * density) {
        const side = rng() < 0.5 ? 1 : -1;
        const hasSw = side > 0 ? road.sidewalkLeft : road.sidewalkRight;
        if (hasSw) {
          const t = 0.25 + rng() * 0.5;
          const cx = a.x + dx * t;
          const cz = a.z + dz * t;
          const swOffset = halfW + Math.min(road.sidewalkWidth * 0.62, 1.25);
          const fx = cx + nx * swOffset * side;
          const fz = cz + nz * swOffset * side;
          if (canPlaceProp(fx, fz, 3.5, true)) {
            const fy = roadPropY(cx, cz, side);
            const r = rng();
            const faceYaw = Math.atan2(-nx * side, -nz * side);
            if (r < 0.34) lib.place('bench', fx, fy, fz, faceYaw, 1, collisionWorld);
            else if (r < 0.56) lib.place('hydrant', fx, fy, fz, faceYaw, 1, collisionWorld);
            else if (r < 0.78) lib.place('trash_bin', fx, fy, fz, faceYaw, 1, collisionWorld);
            else lib.place('bollard', fx, fy, fz, faceYaw, 1, collisionWorld);
          }
        }
      }

      if ((road.type === 'primary' || road.type === 'secondary') && i === 0 && rng() < 0.45) {
        const tx = a.x + nx * curbOffset;
        const tz = a.z + nz * curbOffset;
        if (canPlaceProp(tx, tz, 6.0, true)) {
          lib.place('traffic_signal', tx, roadPropY(a.x, a.z, 1), tz, yaw + Math.PI, 1, collisionWorld);
        }
      }
    }
  }

  const boulderTarget = Math.max(2, Math.round(160 * density * areaFrac));
  for (let i = 0; i < boulderTarget * 4; i++) {
    const x = minX + rng() * spanX;
    const z = minZ + rng() * spanZ;
    const slope = heightfield.getSlope(x, z);
    const flags = surfaceMap.getFlagsAt(x, z);
    const isPark = (flags & WorldSurfaceMap.FLAG_PARK) !== 0;

    if (slope > 0.16 && rng() < 0.45 && canPlaceProp(x, z, 4.5, false)) {
      lib.place('boulder', x, heightfield.getHeight(x, z) - 0.2, z, rng() * Math.PI * 2, 0.7 + rng() * 1.4, collisionWorld);
    } else if ((isPark || rng() < 0.18) && slope < 0.22 && canPlaceProp(x, z, 3.0, false)) {
      lib.place('shrub', x, heightfield.getHeight(x, z), z, rng() * Math.PI * 2, 0.7 + rng() * 0.8);
    }
  }

  const { group, totalProps } = lib.buildGroup();

  const activeLampLights: THREE.PointLight[] = [];
  if (enablePointLights) {
    for (let i = 0; i < 4; i++) {
      const pl = new THREE.PointLight('#ffbe66', 0, 36, 1.7);
      group.add(pl);
      activeLampLights.push(pl);
    }
  }

  return {
    group,
    totalProps,
    lampPositions,
    update(elapsed: number, nightFactor: number, carPos: THREE.Vector3) {
      lampBulbMat.emissiveIntensity = 0.08 + nightFactor * 2.8;

      const cycle = elapsed % 12;
      redSignalMat.emissiveIntensity = cycle < 5 ? 1.8 : 0.08;
      amberSignalMat.emissiveIntensity = cycle >= 5 && cycle < 6.5 ? 1.8 : 0.08;
      greenSignalMat.emissiveIntensity = cycle >= 6.5 ? 1.8 : 0.08;

      if (nightFactor < 0.12 || lampPositions.length === 0) {
        for (const pl of activeLampLights) pl.intensity = 0;
        return;
      }

      const nearest: Array<{ distSq: number; pos: THREE.Vector3 }> = [];
      for (let i = 0; i < lampPositions.length; i++) {
        const lp = lampPositions[i];
        const dSq = (lp.x - carPos.x) ** 2 + (lp.z - carPos.z) ** 2;
        if (dSq < 110 * 110) {
          nearest.push({ distSq: dSq, pos: lp });
        }
      }
      nearest.sort((a, b) => a.distSq - b.distSq);

      for (let i = 0; i < activeLampLights.length; i++) {
        const pl = activeLampLights[i];
        if (i < nearest.length) {
          pl.position.copy(nearest[i].pos);
          pl.intensity = nightFactor * 28;
        } else {
          pl.intensity = 0;
        }
      }
    },
    dispose() {
      group.traverse((obj) => {
        if (obj instanceof THREE.InstancedMesh) obj.geometry.dispose();
      });
      stopTex.dispose();
      lib.dispose();
    },
  };
}

function createStopSignTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#dc2626';
  ctx.fillRect(0, 0, 256, 256);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 14;
  ctx.strokeRect(12, 12, 232, 232);
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 62px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('STOP', 128, 132);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function translateGeo(
  geo: THREE.BufferGeometry,
  x: number,
  y: number,
  z: number,
  rotZ = 0,
  rotX = 0
): THREE.BufferGeometry {
  if (rotZ !== 0) geo.rotateZ(rotZ);
  if (rotX !== 0) geo.rotateX(rotX);
  geo.translate(x, y, z);
  return geo;
}

function mergeGeosLocal(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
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
