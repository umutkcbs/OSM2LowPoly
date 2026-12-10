import * as THREE from 'three';
import earcut from 'earcut';
import { PolygonFeature } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { WorldSurfaceMap } from './RoadMask';

export interface WaterSystemHandle {
  group: THREE.Group;
  update: (elapsed: number, sunDir: THREE.Vector3, isNight: boolean) => void;
  dispose: () => void;
}

export function buildWaterSystem(
  waters: PolygonFeature[],
  heightfield: Heightfield,
  surfaceMap: WorldSurfaceMap,
  sizeMeters: number
): WaterSystemHandle {
  const group = new THREE.Group();
  group.name = 'WaterSystem';

  const uniforms = {
    uTime: { value: 0 },
    uSunDir: { value: new THREE.Vector3(0.5, 0.7, 0.3).normalize() },
    uDeepColor: { value: new THREE.Color('#093352') },
    uShallowColor: { value: new THREE.Color('#1d7a94') },
    uSkyColor: { value: new THREE.Color('#8ecae6') },
  };

  const waterMat = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: true,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      uniform float uTime;
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        float wave = sin(wp.x * 0.18 + uTime * 1.45) * 0.08 + cos(wp.z * 0.22 + uTime * 1.15) * 0.08;
        wp.y += wave;
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uSunDir;
      uniform vec3 uDeepColor;
      uniform vec3 uShallowColor;
      uniform vec3 uSkyColor;
      varying vec3 vWorldPos;

      void main() {
        vec2 p = vWorldPos.xz;
        float w1 = sin(p.x * 0.35 + uTime * 1.6) * cos(p.y * 0.28 - uTime * 1.2);
        float w2 = sin((p.x + p.y) * 0.72 - uTime * 2.1);
        vec3 normal = normalize(vec3((w1 + w2 * 0.5) * 0.16, 1.0, (w1 - w2 * 0.5) * 0.16));

        vec3 viewDir = normalize(cameraPosition - vWorldPos);
        float fresnel = pow(1.0 - max(dot(viewDir, normal), 0.0), 3.0);

        vec3 baseCol = mix(uDeepColor, uShallowColor, 0.42 + 0.28 * w1);
        vec3 reflected = mix(baseCol, uSkyColor, clamp(fresnel * 0.85 + 0.14, 0.0, 1.0));

        vec3 halfVec = normalize(uSunDir + viewDir);
        float spec = pow(max(dot(normal, halfVec), 0.0), 96.0);
        vec3 col = reflected + vec3(1.0, 0.96, 0.85) * spec * 1.15;

        gl_FragColor = vec4(col, 0.90);
      }
    `,
  });

  // 1. Inland water polygons (lakes, rivers, canals, fountains)
  const positions: number[] = [];
  const indices: number[] = [];
  let vertOffset = 0;

  for (const w of waters) {
    if (w.kind === 'sea' || w.outer.length < 3) continue;
    const flatCoords: number[] = [];
    const holeIndices: number[] = [];
    let minH = Infinity;

    const allPts = [...w.outer];
    for (const p of w.outer) {
      flatCoords.push(p.x, p.z);
      const h = heightfield.getHeight(p.x, p.z);
      if (h < minH) minH = h;
    }

    for (const hole of w.holes) {
      if (hole.length < 3) continue;
      holeIndices.push(flatCoords.length / 2);
      for (const p of hole) {
        flatCoords.push(p.x, p.z);
        allPts.push(p);
      }
    }

    const tris = earcut(flatCoords, holeIndices, 2);
    if (tris.length === 0) continue;

    const waterY = minH + 0.25;
    for (const p of allPts) {
      positions.push(p.x, waterY, p.z);
    }
    for (const idx of tris) {
      indices.push(vertOffset + idx);
    }
    vertOffset += allPts.length;
  }

  if (indices.length > 0) {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geom.setIndex(indices);
    geom.computeVertexNormals();
    const mesh = new THREE.Mesh(geom, waterMat);
    mesh.name = 'InlandWater';
    group.add(mesh);
  }

  // 2. Sea & Ocean Surface (follows depressed seabed inside 1km map + extends toward horizon on sea edges)
  if (surfaceMap.hasSea) {
    const seaGeo = new THREE.PlaneGeometry(sizeMeters, sizeMeters, 140, 140);
    seaGeo.rotateX(-Math.PI / 2);
    const seaMesh = new THREE.Mesh(seaGeo, waterMat);
    seaMesh.position.y = surfaceMap.seaLevel;
    seaMesh.name = 'SeaSurface';
    group.add(seaMesh);

    // Outer ocean ring extending out to 3km around coastal edges (leaving center 1km open so inland valleys stay dry)
    const outerHalf = sizeMeters * 1.8;
    const innerHalf = sizeMeters * 0.5;
    const shape = new THREE.Shape();
    shape.moveTo(-outerHalf, -outerHalf);
    shape.lineTo(outerHalf, -outerHalf);
    shape.lineTo(outerHalf, outerHalf);
    shape.lineTo(-outerHalf, outerHalf);
    shape.closePath();

    const hole = new THREE.Path();
    hole.moveTo(-innerHalf, -innerHalf);
    hole.lineTo(-innerHalf, innerHalf);
    hole.lineTo(innerHalf, innerHalf);
    hole.lineTo(innerHalf, -innerHalf);
    hole.closePath();
    shape.holes.push(hole);

    const horizonGeo = new THREE.ShapeGeometry(shape);
    horizonGeo.rotateX(-Math.PI / 2);
    const horizonSea = new THREE.Mesh(horizonGeo, waterMat);
    horizonSea.position.y = surfaceMap.seaLevel - 0.12;
    horizonSea.name = 'HorizonSea';
    group.add(horizonSea);
  }

  return {
    group,
    update(elapsed: number, sunDir: THREE.Vector3, isNight: boolean) {
      uniforms.uTime.value = elapsed;
      uniforms.uSunDir.value.copy(sunDir);
      uniforms.uSkyColor.value.set(isNight ? '#0f1f3d' : '#8ecae6');
      uniforms.uDeepColor.value.set(isNight ? '#041021' : '#093352');
      uniforms.uShallowColor.value.set(isNight ? '#0b2945' : '#1d7a94');
    },
    dispose() {
      group.traverse((obj) => {
        if (obj instanceof THREE.Mesh) obj.geometry.dispose();
      });
      waterMat.dispose();
    },
  };
}
