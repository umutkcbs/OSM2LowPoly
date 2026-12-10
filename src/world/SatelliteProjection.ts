import * as THREE from 'three';

export interface SatelliteProjectionUniforms {
  uSatTex: { value: THREE.Texture | null };
  uSatAll: { value: number };
  uWorldSize: { value: number };
}

/**
 * Patches any MeshStandardMaterial so that when `uSatAll > 0.5`, the world-aligned
 * satellite ortho-imagery is projected directly onto the mesh's 3D world geometry
 * while preserving PBR lighting, shadows, and emissive maps.
 */
export function patchMaterialWithWorldSatellite(
  mat: THREE.MeshStandardMaterial,
  uniforms: SatelliteProjectionUniforms,
  blendWeight = 0.95
): void {
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey?.bind(mat);

  mat.customProgramCacheKey = () => {
    const base = prevKey ? prevKey() : '';
    return `${base}|satproj:${blendWeight.toFixed(2)}`;
  };

  mat.onBeforeCompile = (shader, renderer) => {
    if (prevCompile) prevCompile(shader, renderer);

    shader.uniforms.uSatTex = uniforms.uSatTex;
    shader.uniforms.uSatAll = uniforms.uSatAll;
    shader.uniforms.uWorldSize = uniforms.uWorldSize;

    shader.vertexShader =
      `varying vec3 vSatWorldPos;\n` +
      shader.vertexShader.replace(
        '#include <project_vertex>',
        /* glsl */ `
        #include <project_vertex>
        vSatWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        `
      );

    shader.fragmentShader =
      `uniform sampler2D uSatTex;\nuniform float uSatAll;\nuniform float uWorldSize;\nvarying vec3 vSatWorldPos;\n` +
      shader.fragmentShader.replace(
        '#include <color_fragment>',
        /* glsl */ `
        #include <color_fragment>
        if (uSatAll > 0.5) {
          vec2 satUv = clamp(
            vec2(
              (vSatWorldPos.x + uWorldSize * 0.5) / uWorldSize,
              1.0 - (vSatWorldPos.z + uWorldSize * 0.5) / uWorldSize
            ),
            0.0,
            1.0
          );
          vec3 satSample = texture2D(uSatTex, satUv).rgb;
          diffuseColor.rgb = mix(diffuseColor.rgb, satSample, ${blendWeight.toFixed(2)});
        }
        `
      );
  };
}
