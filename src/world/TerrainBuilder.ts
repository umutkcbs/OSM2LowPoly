import * as THREE from 'three';
import { TerrainLayerMode } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { ImageryAnalysis } from '../map/ImageryLoader';
import { ProceduralTextures } from './ProceduralTextures';
import { WorldSurfaceMap } from './RoadMask';
import { fbm2D, smoothstep } from '../utils/math';

export interface TerrainHandle {
  mesh: THREE.Mesh;
  setLayerMode: (mode: TerrainLayerMode) => void;
  updateImagery: (imagery: ImageryAnalysis | null) => void;
  dispose: () => void;
}

export function buildTerrainMesh(
  heightfield: Heightfield,
  surfaceMap: WorldSurfaceMap,
  textures: ProceduralTextures,
  imagery: ImageryAnalysis | null,
  sizeMeters: number,
  segments: number,
  initialMode: TerrainLayerMode = 'hybrid'
): TerrainHandle {
  const geom = new THREE.PlaneGeometry(sizeMeters, sizeMeters, segments, segments);
  geom.rotateX(-Math.PI / 2);

  const pos = geom.attributes.position as THREE.BufferAttribute;
  const uvAttr = geom.attributes.uv as THREE.BufferAttribute;
  const colors = new Float32Array(pos.count * 3);

  const cGrass = new THREE.Color('#4a7c3a');
  const cLushGrass = new THREE.Color('#396b2e');
  const cDryGrass = new THREE.Color('#738444');
  const cRock = new THREE.Color('#6f6c66');
  const cSand = new THREE.Color('#ccb88d');
  const cForestFloor = new THREE.Color('#325429');
  const cUrbanGround = new THREE.Color('#666c73');
  const cUrbanPlaza = new THREE.Color('#969ea8');
  const cSeabed = new THREE.Color('#3a5459');
  const tmp = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    let y = heightfield.getHeight(x, z);

    // Ensure uv maps cleanly 0..1 across the exact [-size/2, +size/2] satellite canvas
    uvAttr.setXY(i, (x + sizeMeters * 0.5) / sizeMeters, 1 - (z + sizeMeters * 0.5) / sizeMeters);

    const slope = heightfield.getSlope(x, z);
    const flags = surfaceMap.getFlagsAt(x, z);
    const n = fbm2D(x * 0.025, z * 0.025, 3);

    tmp.copy(cGrass).lerp(cLushGrass, smoothstep(0.35, 0.75, n));
    tmp.lerp(cDryGrass, smoothstep(0.65, 0.92, n) * 0.5);

    if (flags & WorldSurfaceMap.FLAG_SAND) {
      tmp.lerp(cSand, 0.92);
    } else if (flags & WorldSurfaceMap.FLAG_FOREST) {
      tmp.lerp(cForestFloor, 0.75);
    } else if (flags & WorldSurfaceMap.FLAG_PARK) {
      tmp.lerp(cLushGrass, 0.7);
    } else if (flags & (WorldSurfaceMap.FLAG_ROAD | WorldSurfaceMap.FLAG_SIDEWALK)) {
      tmp.lerp(cUrbanGround, 0.85);
    } else if (flags & WorldSurfaceMap.FLAG_PLAZA) {
      tmp.copy(cUrbanPlaza).lerp(cUrbanGround, smoothstep(0.3, 0.8, n) * 0.28);
    }

    if (flags & WorldSurfaceMap.FLAG_SEA) {
      tmp.lerp(cSeabed, 0.85);
      // Depress seabed beneath sea level so coastal water mesh covers it cleanly with depth
      y = Math.min(y, surfaceMap.seaLevel - 2.6);
    } else if (flags & WorldSurfaceMap.FLAG_WATER) {
      tmp.lerp(cSand, 0.65);
      y -= 1.4;
    }

    pos.setY(i, y);

    const rockFactor = smoothstep(0.14, 0.36, slope);
    tmp.lerp(cRock, rockFactor);

    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }

  geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geom.computeVertexNormals();

  // Custom shader injection on MeshStandardMaterial to blend Satellite Ortho-Imagery & Canny Edges
  const satMixUniform = { value: imagery ? (initialMode === 'satellite' ? 1.0 : initialMode === 'hybrid' ? 0.62 : 0.0) : 0.0 };
  const cannyModeUniform = { value: initialMode === 'canny' && imagery ? 1.0 : 0.0 };
  const satTexUniform = { value: imagery ? imagery.satelliteTexture : null };
  const cannyTexUniform = { value: imagery ? imagery.cannyTexture : null };
  let activeImagery = imagery;

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    map: textures.terrainNoiseMap,
    bumpMap: textures.terrainBumpMap,
    bumpScale: 0.32,
    roughness: 0.92,
    metalness: 0.02,
  });

  if (imagery) {
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uSatTex = satTexUniform;
      shader.uniforms.uCannyTex = cannyTexUniform;
      shader.uniforms.uSatMix = satMixUniform;
      shader.uniforms.uCannyMode = cannyModeUniform;
      shader.uniforms.uWorldSize = { value: sizeMeters };

      shader.vertexShader =
        `varying vec2 vWorldUv;\n` +
        shader.vertexShader.replace(
          '#include <uv_vertex>',
          `#include <uv_vertex>\nvWorldUv = vec2((position.x + ${sizeMeters.toFixed(1)} * 0.5) / ${sizeMeters.toFixed(1)}, 1.0 - (position.z + ${sizeMeters.toFixed(1)} * 0.5) / ${sizeMeters.toFixed(1)});`
        );

      shader.fragmentShader =
        `uniform sampler2D uSatTex;\nuniform sampler2D uCannyTex;\nuniform float uSatMix;\nuniform float uCannyMode;\nvarying vec2 vWorldUv;\n` +
        shader.fragmentShader.replace(
          '#include <color_fragment>',
          /* glsl */ `
          #include <color_fragment>
          vec3 satCol = texture2D(uSatTex, vWorldUv).rgb;
          vec3 cannyCol = texture2D(uCannyTex, vWorldUv).rgb;
          diffuseColor.rgb = mix(diffuseColor.rgb, satCol, uSatMix);
          diffuseColor.rgb = mix(diffuseColor.rgb, cannyCol, uCannyMode);
          `
        );
    };
  }

  const mesh = new THREE.Mesh(geom, mat);
  mesh.receiveShadow = true;
  mesh.name = 'Terrain';

  const setLayerMode = (mode: TerrainLayerMode) => {
    if (!activeImagery) {
      satMixUniform.value = 0;
      cannyModeUniform.value = 0;
      return;
    }
    if (mode === 'hybrid') {
      satMixUniform.value = 0.62;
      cannyModeUniform.value = 0;
    } else if (mode === 'satellite') {
      satMixUniform.value = 1.0;
      cannyModeUniform.value = 0;
    } else if (mode === 'canny') {
      satMixUniform.value = 0;
      cannyModeUniform.value = 1.0;
    } else {
      satMixUniform.value = 0;
      cannyModeUniform.value = 0;
    }
  };

  return {
    mesh,
    setLayerMode,
    updateImagery(next: ImageryAnalysis | null) {
      activeImagery = next;
      satTexUniform.value = next ? next.satelliteTexture : null;
      cannyTexUniform.value = next ? next.cannyTexture : null;
    },
    dispose() {
      geom.dispose();
      mat.dispose();
    },
  };
}
