import * as THREE from 'three';
import { Sky } from 'three/examples/jsm/objects/Sky.js';

export class DayNightCycle {
  readonly sky: Sky;
  readonly daySkyDome: THREE.Mesh;
  readonly sunLight: THREE.DirectionalLight;
  readonly hemiLight: THREE.HemisphereLight;
  readonly moonMesh: THREE.Mesh;
  readonly starField: THREE.Points;
  readonly cloudDome: THREE.Mesh;
  readonly cloudGroup: THREE.Group;
  readonly sunDirection = new THREE.Vector3(0.4, 0.7, 0.4).normalize();

  private scene: THREE.Scene;
  private renderer: THREE.WebGLRenderer;
  private pmremGenerator: THREE.PMREMGenerator;
  private envTarget: THREE.WebGLRenderTarget | null = null;
  private lastEnvHour = -999;
  private hour = 14.5;
  private autoCycle = false;
  private elapsed = 0;

  private daySkyUniforms = {
    uSunDir: { value: new THREE.Vector3(0.4, 0.7, 0.4).normalize() },
    uOpacity: { value: 1.0 },
  };

  private cloudUniforms = {
    uTime: { value: 0 },
    uSunDir: { value: new THREE.Vector3(0.4, 0.7, 0.4).normalize() },
    uCloudColor: { value: new THREE.Color('#ffffff') },
    uShadowColor: { value: new THREE.Color('#7ca2c9') },
    uOpacity: { value: 0.72 },
  };
  private puffMat: THREE.MeshStandardMaterial;

  constructor(scene: THREE.Scene, renderer: THREE.WebGLRenderer, shadowMapSize: number) {
    this.scene = scene;
    this.renderer = renderer;
    this.pmremGenerator = new THREE.PMREMGenerator(renderer);
    this.pmremGenerator.compileEquirectangularShader();

    // Physical Atmospheric Sky (handles dawn, golden hour, sunset & night seamlessly)
    this.sky = new Sky();
    this.sky.scale.setScalar(12000);
    const skyUniforms = this.sky.material.uniforms;
    skyUniforms['turbidity'].value = 4.2;
    skyUniforms['rayleigh'].value = 1.65;
    skyUniforms['mieCoefficient'].value = 0.003;
    skyUniforms['mieDirectionalG'].value = 0.78;
    scene.add(this.sky);

    // Photorealistic Daytime Atmospheric Sky Dome (calibrated below bloom threshold & ACES desaturation
    // so daytime sky renders deep realistic azure blue from horizon to zenith instead of Preetham whiteout)
    const daySkyGeo = new THREE.SphereGeometry(5000, 48, 28);
    const daySkyMat = new THREE.ShaderMaterial({
      uniforms: this.daySkyUniforms,
      transparent: true,
      depthWrite: false,
      side: THREE.BackSide,
      fog: false,
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          vec4 wp = modelMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uSunDir;
        uniform float uOpacity;
        varying vec3 vDir;

        void main() {
          vec3 d = normalize(vDir);
          float h = clamp(d.y, 0.0, 1.0);

          // Linear colors calibrated for exposure=0.50 + ACESFilmicToneMapping + bloom threshold 1.35:
          // Deep cobalt zenith -> crisp Mediterranean azure mid-sky -> natural atmospheric blue horizon
          vec3 zenithCol  = vec3(0.022, 0.145, 0.68);
          vec3 midSkyCol  = vec3(0.068, 0.345, 1.08);
          vec3 horizonCol = vec3(0.34,  0.63,  1.04);

          vec3 skyCol = mix(horizonCol, midSkyCol, smoothstep(0.0, 0.22, h));
          skyCol = mix(skyCol, zenithCol, smoothstep(0.16, 0.78, h));

          // Subtle natural Mie forward-scatter warmth around the sun + crisp solar disc
          vec3 sunD = normalize(uSunDir);
          float sunDot = max(dot(d, sunD), 0.0);
          float sunGlow = pow(sunDot, 10.0) * 0.26 + pow(sunDot, 48.0) * 0.42;
          float sunDisc = smoothstep(0.9991, 0.9997, sunDot) * 2.4;

          skyCol += vec3(0.55, 0.50, 0.38) * sunGlow;
          skyCol += vec3(1.15, 1.08, 0.92) * sunDisc;

          // Slightly darker earth-reflection tone below horizon line
          vec3 belowCol = vec3(0.24, 0.44, 0.72);
          skyCol = mix(belowCol, skyCol, smoothstep(-0.04, 0.02, d.y));

          gl_FragColor = vec4(skyCol, uOpacity);
        }
      `,
    });
    this.daySkyDome = new THREE.Mesh(daySkyGeo, daySkyMat);
    this.daySkyDome.renderOrder = -1;
    scene.add(this.daySkyDome);

    // Procedural FBM Cloud Layer Dome (drifts smoothly across sky, reacts to sun & sunset)
    const cloudGeo = new THREE.SphereGeometry(4600, 48, 24, 0, Math.PI * 2, 0, Math.PI * 0.48);
    const cloudMat = new THREE.ShaderMaterial({
      uniforms: this.cloudUniforms,
      transparent: true,
      depthWrite: false,
      side: THREE.BackSide,
      fog: false,
      vertexShader: /* glsl */ `
        varying vec3 vWorldDir;
        void main() {
          vWorldDir = normalize(position);
          vec4 wp = modelMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform vec3 uSunDir;
        uniform vec3 uCloudColor;
        uniform vec3 uShadowColor;
        uniform float uOpacity;
        varying vec3 vWorldDir;

        float hash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
        }
        float noise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(hash(i + vec2(0.0, 0.0)), hash(i + vec2(1.0, 0.0)), u.x),
            mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
            u.y
          );
        }
        float fbm(vec2 p) {
          float v = 0.0;
          float a = 0.5;
          mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
          for (int i = 0; i < 5; i++) {
            v += a * noise(p);
            p = rot * p * 2.05;
            a *= 0.5;
          }
          return v;
        }

        void main() {
          float elev = clamp(vWorldDir.y, 0.02, 1.0);
          vec2 uv = vWorldDir.xz / (elev + 0.16) * 1.15;
          uv += vec2(uTime * 0.012, uTime * 0.006);

          float n = fbm(uv * 1.8);
          float detail = fbm(uv * 4.5 - vec2(uTime * 0.008, 0.0));
          float density = smoothstep(0.58, 0.88, n * 0.78 + detail * 0.28);

          // Fade near horizon so crisp blue sky shows cleanly above buildings and hills
          float horizonFade = smoothstep(0.06, 0.28, vWorldDir.y);
          float sunDot = max(dot(normalize(vWorldDir), normalize(uSunDir)), 0.0);
          float silverLining = pow(sunDot, 12.0) * 0.35;

          vec3 col = mix(uShadowColor, uCloudColor, smoothstep(0.28, 0.84, n) + silverLining);
          gl_FragColor = vec4(col, density * horizonFade * uOpacity);
        }
      `,
    });
    this.cloudDome = new THREE.Mesh(cloudGeo, cloudMat);
    scene.add(this.cloudDome);

    // 3D Drifting Cumulus Cloud Clusters overhead for parallax depth
    this.cloudGroup = new THREE.Group();
    this.puffMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      roughness: 0.96,
      metalness: 0.0,
      transparent: true,
      opacity: 0.82,
      fog: true,
    });
    const puffGeo = new THREE.IcosahedronGeometry(1, 2);
    for (let c = 0; c < 18; c++) {
      const cluster = new THREE.Group();
      const angle = (c / 18) * Math.PI * 2 + (c % 3) * 0.2;
      const dist = 320 + (c % 5) * 190;
      cluster.position.set(
        Math.cos(angle) * dist,
        240 + (c % 4) * 35,
        Math.sin(angle) * dist
      );
      const puffs = 4 + (c % 3);
      for (let p = 0; p < puffs; p++) {
        const m = new THREE.Mesh(puffGeo, this.puffMat);
        m.position.set((p - puffs * 0.5) * 26, (p % 2) * 10, ((p * 17) % 19) - 9);
        const rx = 28 + (p % 3) * 12;
        const ry = 13 + (p % 2) * 6;
        m.scale.set(rx, ry, rx * 0.78);
        cluster.add(m);
      }
      this.cloudGroup.add(cluster);
    }
    scene.add(this.cloudGroup);

    // Moon disc
    this.moonMesh = new THREE.Mesh(
      new THREE.SphereGeometry(28, 16, 16),
      new THREE.MeshBasicMaterial({ color: '#e2e8f0' })
    );
    scene.add(this.moonMesh);

    // Starfield dome for night
    const starCount = 1400;
    const starPos = new Float32Array(starCount * 3);
    for (let i = 0; i < starCount; i++) {
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(Math.random() * 0.92 + 0.08);
      const r = 4200;
      starPos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      starPos[i * 3 + 1] = r * Math.cos(phi);
      starPos[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
    this.starField = new THREE.Points(
      starGeo,
      new THREE.PointsMaterial({ color: '#f8fafc', size: 12, transparent: true, opacity: 0, fog: false })
    );
    scene.add(this.starField);

    // Directional Sun/Moon Shadow Light
    this.sunLight = new THREE.DirectionalLight('#fff8eb', 1.85);
    this.sunLight.castShadow = true;
    this.setShadowQuality(shadowMapSize);
    const d = 145;
    this.sunLight.shadow.camera.left = -d;
    this.sunLight.shadow.camera.right = d;
    this.sunLight.shadow.camera.top = d;
    this.sunLight.shadow.camera.bottom = -d;
    this.sunLight.shadow.camera.near = 10;
    this.sunLight.shadow.camera.far = 650;
    this.sunLight.shadow.bias = -0.0005;
    this.sunLight.shadow.normalBias = 0.03;
    scene.add(this.sunLight);
    scene.add(this.sunLight.target);

    // Sky-Ground Bounce Hemisphere Light
    this.hemiLight = new THREE.HemisphereLight('#8dc4eb', '#45543a', 0.55);
    scene.add(this.hemiLight);

    scene.fog = new THREE.FogExp2('#9dc3e6', 0.00038);

    this.setTimeOfDay(this.hour);
  }

  setShadowQuality(size: number): void {
    this.sunLight.shadow.mapSize.set(size, size);
    if (this.sunLight.shadow.map) {
      this.sunLight.shadow.map.dispose();
      this.sunLight.shadow.map = null;
    }
  }

  setAutoCycle(enabled: boolean): void {
    this.autoCycle = enabled;
  }

  getHour(): number {
    return this.hour;
  }

  getNightFactor(): number {
    const sunElev = this.sunDirection.y;
    return THREE.MathUtils.clamp(1 - (sunElev + 0.08) / 0.3, 0, 1);
  }

  setTimeOfDay(hour: number): void {
    this.hour = ((hour % 24) + 24) % 24;

    const dayAngle = ((this.hour - 6) / 24) * Math.PI * 2;
    const elevation = Math.sin(dayAngle) * 1.15;
    const azimuth = Math.cos(dayAngle);

    this.sunDirection.set(azimuth * 0.85, elevation, -0.52).normalize();
    this.sky.material.uniforms['sunPosition'].value.copy(this.sunDirection);
    this.daySkyUniforms.uSunDir.value.copy(this.sunDirection);
    this.cloudUniforms.uSunDir.value.copy(this.sunDirection);

    const sunY = this.sunDirection.y;
    const isDay = sunY > -0.05;
    const dayBlend = THREE.MathUtils.clamp((sunY + 0.1) / 0.35, 0, 1);
    const sunsetBlend = THREE.MathUtils.clamp(1 - Math.abs(sunY - 0.08) / 0.22, 0, 1);
    // Ramps smoothly from 0 at dawn/sunset to 1 during daytime so dawn stays untouched while midday is realistic deep blue
    const middayFactor = THREE.MathUtils.smoothstep(sunY, 0.18, 0.50);
    this.daySkyUniforms.uOpacity.value = middayFactor;
    this.daySkyDome.visible = middayFactor > 0.005;

    // Calibrate exposure dynamically: ~0.50 in bright midday so blue sky & concrete stay rich, ~1.05 at night
    this.renderer.toneMappingExposure = THREE.MathUtils.lerp(1.05, 0.50, dayBlend);
    this.scene.environmentIntensity = THREE.MathUtils.lerp(0.45, 0.72, dayBlend);

    const dawnDayFog = new THREE.Color('#9cc2e6');
    const vividDayFog = new THREE.Color('#6da8e2');
    const dayFog = dawnDayFog.clone().lerp(vividDayFog, middayFactor);
    const sunsetFog = new THREE.Color('#df8b6b');
    const nightFog = new THREE.Color('#091124');

    const fogColor = nightFog.clone().lerp(dayFog, dayBlend).lerp(sunsetFog, sunsetBlend * 0.72);
    if (this.scene.fog instanceof THREE.FogExp2) {
      this.scene.fog.color.copy(fogColor);
      this.scene.fog.density = THREE.MathUtils.lerp(0.00095, 0.00024, dayBlend);
    }

    // Balanced sun intensity so highlights stay crisp without whiteout
    const daySunCol = new THREE.Color('#fff8ec');
    const sunsetSunCol = new THREE.Color('#ff8b4a');
    const moonCol = new THREE.Color('#7ca3db');

    if (isDay) {
      this.sunLight.color.copy(daySunCol).lerp(sunsetSunCol, sunsetBlend * 0.85);
      this.sunLight.intensity = 0.45 + dayBlend * 1.45;
    } else {
      this.sunLight.color.copy(moonCol);
      this.sunLight.intensity = 0.42;
    }

    this.hemiLight.color.set('#84bfe6').lerp(new THREE.Color('#1d2d50'), 1 - dayBlend);
    this.hemiLight.groundColor.set('#4c593c').lerp(new THREE.Color('#0c1220'), 1 - dayBlend);
    this.hemiLight.intensity = 0.22 + dayBlend * 0.38;

    // Cloud colors across day / sunset / night
    const cDay = new THREE.Color('#f8fafc');
    const cSunset = new THREE.Color('#ffaa7a');
    const cNight = new THREE.Color('#1f2e4d');
    const sDay = new THREE.Color('#9cb4cf');
    const sSunset = new THREE.Color('#8c566e');
    const sNight = new THREE.Color('#0d1629');

    this.cloudUniforms.uCloudColor.value
      .copy(cNight)
      .lerp(cDay, dayBlend)
      .lerp(cSunset, sunsetBlend * 0.8);
    this.cloudUniforms.uShadowColor.value
      .copy(sNight)
      .lerp(sDay, dayBlend)
      .lerp(sSunset, sunsetBlend * 0.75);
    this.cloudUniforms.uOpacity.value = THREE.MathUtils.lerp(0.55, 0.66, dayBlend);

    this.puffMat.color.copy(this.cloudUniforms.uCloudColor.value);
    this.puffMat.opacity = THREE.MathUtils.lerp(0.42, 0.70, dayBlend);

    const nightFactor = this.getNightFactor();
    this.moonMesh.visible = nightFactor > 0.1;
    (this.starField.material as THREE.PointsMaterial).opacity = nightFactor * 0.92;

    // Keep physical Preetham sky balanced for dawn/sunset & IBL reflections (daySkyDome handles clear midday azure)
    this.sky.material.uniforms['turbidity'].value = THREE.MathUtils.lerp(4.2, 1.5, middayFactor);
    this.sky.material.uniforms['rayleigh'].value = THREE.MathUtils.lerp(0.35, 1.45, dayBlend);
    this.sky.material.uniforms['mieCoefficient'].value = THREE.MathUtils.lerp(0.003, 0.0012, middayFactor);
    this.sky.material.uniforms['mieDirectionalG'].value = THREE.MathUtils.lerp(0.78, 0.72, middayFactor);

    if (Math.abs(this.hour - this.lastEnvHour) > 0.45) {
      this.lastEnvHour = this.hour;
      this.updateEnvironmentMap();
    }
  }

  private updateEnvironmentMap(): void {
    const envScene = new THREE.Scene();
    const skyClone = new Sky();
    skyClone.scale.setScalar(1000);
    skyClone.material.uniforms['sunPosition'].value.copy(this.sunDirection);
    skyClone.material.uniforms['turbidity'].value = this.sky.material.uniforms['turbidity'].value;
    skyClone.material.uniforms['rayleigh'].value = this.sky.material.uniforms['rayleigh'].value;
    envScene.add(skyClone);

    const nextTarget = this.pmremGenerator.fromScene(envScene, 0.04);
    if (this.envTarget) this.envTarget.dispose();
    this.envTarget = nextTarget;
    this.scene.environment = nextTarget.texture;
    skyClone.geometry.dispose();
    skyClone.material.dispose();
  }

  update(dt: number, focusPos: THREE.Vector3): void {
    this.elapsed += dt;
    this.cloudUniforms.uTime.value = this.elapsed;

    if (this.autoCycle) {
      this.setTimeOfDay(this.hour + dt * 0.32);
    }

    const activeDir =
      this.sunDirection.y > -0.05
        ? this.sunDirection
        : new THREE.Vector3(-this.sunDirection.x, Math.max(0.28, -this.sunDirection.y), -this.sunDirection.z).normalize();

    const snap = 2.0;
    const tx = Math.round(focusPos.x / snap) * snap;
    const tz = Math.round(focusPos.z / snap) * snap;
    this.sunLight.target.position.set(tx, focusPos.y, tz);
    this.sunLight.position.set(tx, focusPos.y, tz).addScaledVector(activeDir, 240);

    this.moonMesh.position
      .copy(focusPos)
      .addScaledVector(
        new THREE.Vector3(-this.sunDirection.x, Math.max(0.18, -this.sunDirection.y), -this.sunDirection.z).normalize(),
        1800
      );
    this.starField.position.copy(focusPos);
    this.daySkyDome.position.set(focusPos.x, 0, focusPos.z);
    this.cloudDome.position.set(focusPos.x, 0, focusPos.z);

    // Drift 3D clouds gently in wind
    this.cloudGroup.position.set(
      focusPos.x + Math.sin(this.elapsed * 0.015) * 90,
      0,
      focusPos.z + Math.cos(this.elapsed * 0.011) * 60
    );
  }

  dispose(): void {
    if (this.envTarget) this.envTarget.dispose();
    this.pmremGenerator.dispose();
    this.sky.geometry.dispose();
    this.sky.material.dispose();
    this.daySkyDome.geometry.dispose();
    (this.daySkyDome.material as THREE.Material).dispose();
    this.cloudDome.geometry.dispose();
    (this.cloudDome.material as THREE.Material).dispose();
    this.cloudGroup.traverse((o) => {
      if (o instanceof THREE.Mesh) o.geometry.dispose();
    });
    this.puffMat.dispose();
    this.moonMesh.geometry.dispose();
    (this.moonMesh.material as THREE.Material).dispose();
    this.starField.geometry.dispose();
    (this.starField.material as THREE.Material).dispose();
  }
}
