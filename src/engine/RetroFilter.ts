import * as THREE from 'three';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';

/**
 * Cheap "indie horror / PS1" look applied after tone mapping, on the low-resolution buffer:
 * - colour depth reduction with 4x4 ordered (Bayer) dithering, done in *buffer* pixels so the
 *   dither pattern stays chunky after the canvas is upscaled with nearest-neighbour
 * - slight contrast crush + desaturation, warm shadows / cool highlights grade
 * - animated film grain, soft vignette and a touch of chromatic aberration at the edges
 * Hides aliasing, texture seams and pop-in better than a clean image does.
 */
const RetroShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uTime: { value: 0 },
    uLevels: { value: 28.0 },
    uGrain: { value: 0.06 },
    uVignette: { value: 0.42 },
    uAberration: { value: 1.0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 uResolution;
    uniform float uTime;
    uniform float uLevels;
    uniform float uGrain;
    uniform float uVignette;
    uniform float uAberration;
    varying vec2 vUv;

    float bayer4(vec2 p) {
      ivec2 i = ivec2(mod(p, 4.0));
      int idx = i.x + i.y * 4;
      // 4x4 Bayer matrix, normalised to [0,1)
      float m[16] = float[16](0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0);
      return m[idx] / 16.0;
    }

    float hash(vec2 p) {
      return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
    }

    void main() {
      vec2 c = vUv - 0.5;
      float r2 = dot(c, c);

      // Chromatic aberration grows toward the edges (in buffer pixels)
      vec2 ca = c * r2 * uAberration * 6.0 / uResolution;
      vec3 col;
      col.r = texture2D(tDiffuse, vUv + ca).r;
      col.g = texture2D(tDiffuse, vUv).g;
      col.b = texture2D(tDiffuse, vUv - ca).b;

      // Grade: gentle S-curve, slight desaturation, warm shadows / cool highlights
      float luma = dot(col, vec3(0.299, 0.587, 0.114));
      col = mix(vec3(luma), col, 0.82);
      col = col * col * (3.0 - 2.0 * col) * 0.35 + col * 0.65;
      col += vec3(0.025, 0.012, -0.01) * (1.0 - luma) + vec3(-0.012, 0.0, 0.02) * luma;

      // Film grain (changes every frame)
      float g = hash(gl_FragCoord.xy + fract(uTime * 7.13) * 91.7) - 0.5;
      col += g * uGrain;

      // Vignette
      col *= 1.0 - uVignette * smoothstep(0.12, 0.62, r2 * 1.6);

      // Colour depth reduction with ordered dithering
      float d = bayer4(gl_FragCoord.xy) - 0.5;
      col = floor(col * uLevels + 0.5 + d) / uLevels;

      gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    }
  `,
};

export function createRetroPass(): ShaderPass {
  const pass = new ShaderPass(RetroShader);
  return pass;
}
