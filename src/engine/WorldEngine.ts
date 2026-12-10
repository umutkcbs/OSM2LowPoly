import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { createRetroPass } from './RetroFilter';

/** Fraction of the screen resolution the 3D scene is rendered at (then stretched to fill). */
const RENDER_SCALES = [1, 0.75, 0.5, 0.35];
const LS_SCALE = 'wd3d.renderScale';
const LS_RETRO = 'wd3d.retroFilter';

import { QUALITY_PRESETS, QualityLevel, WORLD_CONFIG } from '../config/worldConfig';
import { CameraMode, MapWorldData, TerrainLayerMode } from '../core/types';
import { createProceduralHeightfield, Heightfield, loadHeightfield } from '../map/ElevationLoader';
import { createDemoFallbackWorld } from '../map/FallbackWorld';
import { GeoProjection } from '../map/GeoProjection';
import { ImageryAnalysis, loadSatelliteImageryAndCanny, SatelliteQuality } from '../map/ImageryLoader';
import { LocationCache } from '../map/LocationCache';
import { loadOsmWorld } from '../map/OsmLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { ProceduralTextures } from '../world/ProceduralTextures';
import { WorldSurfaceMap } from '../world/RoadMask';
import { buildTerrainMesh, TerrainHandle } from '../world/TerrainBuilder';
import { buildWaterSystem, WaterSystemHandle } from '../world/WaterSystem';
import { buildRoadNetwork } from '../world/RoadBuilder';
import { buildPedestrianSystem, PedestrianSystemHandle } from '../world/PedestrianSystem';
import { buildBeachProps } from '../world/BeachPropsBuilder';
import { fitStreetsAndYards } from '../world/StreetFitting';
import { buildCafeTerraces } from '../world/CafeTerraceBuilder';
import { buildTrafficSystem, TrafficDensity, TrafficObstacle, TrafficSystemHandle } from '../world/TrafficSystem';
import { WorldChunkManager } from '../world/WorldChunkManager';
import { SatelliteProjectionUniforms } from '../world/SatelliteProjection';
import { DayNightCycle } from '../environment/DayNightCycle';
import { createScooterMesh } from '../vehicle/ScooterMesh';
import { CarController, CarInputs, CrashEvent } from '../vehicle/CarController';
import { RiderRagdoll } from '../player/Ragdoll';
import { AudioCar, AudioSystem } from '../audio/AudioSystem';
import { PlayerController, PlayerInputs } from '../player/PlayerController';
import { ChaseCamera } from '../camera/ChaseCamera';
import { MinimapRenderer } from '../ui/MinimapRenderer';
import { HudAndSearch } from '../ui/HudAndSearch';

export class WorldEngine {
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private composer: EffectComposer;
  private bloomPass: UnrealBloomPass;
  private retroPass: ShaderPass;
  private renderScale = 0.5;
  private retroOn = true;
  private dayNight: DayNightCycle;
  private chaseCam: ChaseCamera;
  private textures: ProceduralTextures;
  private car: CarController;
  private player: PlayerController;
  private isOnFoot = false;
  private audio: AudioSystem;
  private lastThrottle = 0;
  private ambienceTimer = 0;
  private ambience = { seaDistance: Infinity, greenery: 0, pedestrians: 0, cafe: 0 };
  private cafePlaces: Array<{ x: number; z: number }> = [];
  private terraceUpdate: ((elapsed: number) => void) | null = null;
  private audioCars: AudioCar[] = [];
  private paused = false;
  /** Set while we release the pointer on purpose (orbit camera, new location), so it doesn't pause. */
  private releasingPointer = false;
  private isRagdoll = false;
  private ragdoll: RiderRagdoll;
  private ragdollGround = new THREE.Vector3();
  private savedDrivingCameraMode: CameraMode = 'chase';
  private lastCarSpeedKmh = 0;
  private minimap: MinimapRenderer;
  private hud: HudAndSearch;
  private cache = new LocationCache();

  private quality: QualityLevel = 'high';
  private satelliteQuality: SatelliteQuality = '2k';
  private headlightsMode: 'auto' | 'on' | 'off' = 'auto';
  private terrainLayerMode: TerrainLayerMode = 'hybrid';
  private projectSatOnAllMeshes = false;
  private projectSatOnRoads = false;
  private satUniforms: SatelliteProjectionUniforms = {
    uSatTex: { value: null },
    uSatAll: { value: 0 },
    uWorldSize: { value: WORLD_CONFIG.worldSizeMeters },
  };
  private roadSatUniforms: SatelliteProjectionUniforms = {
    uSatTex: { value: null },
    uSatAll: { value: 0 },
    uWorldSize: { value: WORLD_CONFIG.worldSizeMeters },
  };

  private worldGroup = new THREE.Group();
  private projection = new GeoProjection(WORLD_CONFIG.defaultPlace.lat, WORLD_CONFIG.defaultPlace.lon);
  private rawHeightfield: Heightfield | null = null;
  private heightfield: Heightfield | null = null;
  private imagery: ImageryAnalysis | null = null;
  private surfaceMap: WorldSurfaceMap | null = null;
  private terrainHandle: TerrainHandle | null = null;
  private collisionWorld = new CollisionWorld(WORLD_CONFIG.worldSizeMeters);
  private waterHandle: WaterSystemHandle | null = null;
  private pedestrianHandle: PedestrianSystemHandle | null = null;
  private trafficHandle: TrafficSystemHandle | null = null;
  private trafficDensity: TrafficDensity = 'normal';
  private trafficObstacles: TrafficObstacle[] = [
    { x: 0, z: 0, vx: 0, vz: 0, radius: 1.0 },
    { x: 0, z: 0, vx: 0, vz: 0, radius: 0.7 },
  ];
  private chunkManager: WorldChunkManager | null = null;
  private activeWorldData: MapWorldData | null = null;
  private activeBadgeText = 'Ready';
  private disposables: Array<() => void> = [];

  private keys = new Set<string>();
  private clock = new THREE.Clock();
  private elapsed = 0;
  private fpsFrames = 0;
  private fpsTimer = 0;
  private currentFps = 60;
  private loadSeq = 0;

  constructor(canvas: HTMLCanvasElement) {
    const preset = QUALITY_PRESETS[this.quality];

    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, preset.pixelRatioMax));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.02;

    this.scene = new THREE.Scene();
    this.scene.environmentIntensity = 0.72;
    this.scene.add(this.worldGroup);

    this.chaseCam = new ChaseCamera(canvas, window.innerWidth / window.innerHeight);
    this.dayNight = new DayNightCycle(this.scene, this.renderer, preset.shadowMapSize);

    const msaaTarget = new THREE.WebGLRenderTarget(window.innerWidth, window.innerHeight, {
      samples: 4,
      type: THREE.HalfFloatType,
    });
    this.composer = new EffectComposer(this.renderer, msaaTarget);
    this.composer.setPixelRatio(Math.min(window.devicePixelRatio, preset.pixelRatioMax));
    this.composer.addPass(new RenderPass(this.scene, this.chaseCam.camera));
    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(window.innerWidth, window.innerHeight),
      0.18,
      0.35,
      1.35
    );
    this.bloomPass.enabled = preset.bloomEnabled;
    this.composer.addPass(this.bloomPass);
    this.composer.addPass(new OutputPass());
    this.retroPass = createRetroPass();
    this.composer.addPass(this.retroPass);

    const savedScale = parseFloat(localStorage.getItem(LS_SCALE) ?? '');
    if (RENDER_SCALES.includes(savedScale)) this.renderScale = savedScale;
    const savedRetro = localStorage.getItem(LS_RETRO);
    if (savedRetro !== null) this.retroOn = savedRetro === '1';
    this.applyResolution();

    this.textures = new ProceduralTextures();
    const scooterMesh = createScooterMesh('#e63946');
    this.car = new CarController(scooterMesh, this.scene);
    this.player = new PlayerController(this.scene);
    this.ragdoll = new RiderRagdoll(this.scene);
    this.audio = new AudioSystem();

    this.minimap = new MinimapRenderer(document.getElementById('minimap-canvas') as HTMLCanvasElement);

    this.hud = new HudAndSearch({
      onSelectPlace: (name, lat, lon, isDemo) => this.loadLocation(name, lat, lon, isDemo),
      onTimeChange: (hour) => this.dayNight.setTimeOfDay(hour),
      onAutoCycleChange: (enabled) => this.dayNight.setAutoCycle(enabled),
      onPaintChange: (hex) => this.car.mesh.setPaintColor(hex),
      onCycleCamera: () => this.cycleCamera(),
      onToggleFirstPerson: () => this.toggleFirstPerson(),
      onToggleCityBuilderCam: () => this.toggleCityBuilderCam(),
      onCycleLights: () => this.cycleHeadlights(),
      onResetCar: () => this.car.reset(),
      onToggleQuality: () => this.toggleQuality(),
      onTerrainLayerChange: (mode) => this.setTerrainLayer(mode),
      onToggleMinimap: () => this.toggleMinimapMode(),
      onProjectSatelliteAllChange: (enabled) => this.setProjectSatelliteAll(enabled),
      onProjectSatelliteRoadsChange: (enabled) => this.setProjectSatelliteRoads(enabled),
      onSatelliteQualityChange: (q) => this.setSatelliteQuality(q),
      onClearCache: () => this.clearLocationCache(),
      onCycleTraffic: () => this.cycleTraffic(),
      onCycleRenderScale: () => this.cycleRenderScale(),
      onToggleRetro: () => this.toggleRetro(),
      onToggleSound: () => this.audio.toggleSfx(),
      onToggleMusic: () => this.toggleMusic(),
    });
    this.hud.setRenderLabels(this.renderScale, this.retroOn);
    this.hud.setAudioLabels(this.audio.isSfxOn(), this.audio.isMusicOn());
    this.audio.onMusicMissing = () => this.hud.setAudioLabels(this.audio.isSfxOn(), false, false);

    this.bindKeyboardAndResize();
    this.bindPointerLockAndPause();
  }

  /** Clicking the 3D view captures the mouse for free look (except in the drag-based orbit camera). */
  private bindPointerLockAndPause(): void {
    const canvas = this.renderer.domElement;
    canvas.addEventListener('click', () => {
      if (!this.activeWorldData) return;
      if (this.paused) {
        this.resume();
        return;
      }
      this.lockPointer();
    });
    document.addEventListener('pointerlockchange', () => {
      const locked = document.pointerLockElement === canvas;
      if (locked) {
        if (this.paused) this.setPaused(false);
        return;
      }
      if (this.releasingPointer) {
        this.releasingPointer = false;
        return;
      }
      // Lost the lock without asking for it: the player pressed ESC
      if (this.activeWorldData) this.setPaused(true);
    });
    document.getElementById('pause-resume-btn')?.addEventListener('click', () => this.resume());
  }

  private lockPointer(): void {
    const canvas = this.renderer.domElement;
    if (this.chaseCam.getMode() === 'orbit' || document.pointerLockElement === canvas) return;
    try {
      const r = canvas.requestPointerLock() as unknown as Promise<void> | undefined;
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch {
      /* pointer lock unavailable: drag-look still works */
    }
  }

  private releasePointer(): void {
    if (document.pointerLockElement) {
      this.releasingPointer = true;
      document.exitPointerLock();
    }
  }

  /** Orbit camera is mouse-drag based, so it hands the cursor back (without pausing). */
  private cycleCamera(): CameraMode {
    const mode = this.chaseCam.cycleMode(this.car.getPosition());
    if (mode === 'orbit') this.releasePointer();
    return mode;
  }

  private resume(): void {
    this.setPaused(false);
    this.lockPointer();
  }

  private setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    this.keys.clear();
    document.getElementById('pause-overlay')?.classList.toggle('hidden', !paused);
    this.audio.setPaused(paused);
    if (!paused) this.clock.getDelta(); // don't feed the paused time into the first frame back
  }

  start(): void {
    // Do not auto-load a default place; wait for the user to enter/choose a location.
    this.car.mesh.root.visible = false;
    this.refreshCacheBadge();
    this.animate();
  }

  private async refreshCacheBadge(): Promise<void> {
    const count = await this.cache.countSavedLocations();
    this.hud.setCacheCount(count);
  }

  private async clearLocationCache(): Promise<void> {
    await this.cache.clearAll();
    this.hud.setCacheCount(0);
    this.hud.showToast('Cleared locally saved map & satellite cache');
  }

  private toggleFirstPerson(): CameraMode {
    if (this.isOnFoot) {
      const nextFp = !this.chaseCam.isOnFootFirstPerson();
      if (this.chaseCam.getMode() === 'city_builder') {
        this.chaseCam.setMode('chase', this.player.getPosition());
      }
      this.chaseCam.setOnFootFirstPerson(nextFp);
      this.player.setVisible(!nextFp);
      return nextFp ? 'first_person' : 'chase';
    }
    const next: CameraMode = this.chaseCam.getMode() === 'first_person' ? 'chase' : 'first_person';
    this.chaseCam.setMode(next, this.car.getPosition());
    return next;
  }

  private toggleCityBuilderCam(): CameraMode {
    const focus = this.isOnFoot ? this.player.getPosition() : this.car.getPosition();
    const next: CameraMode = this.chaseCam.getMode() === 'city_builder' ? 'chase' : 'city_builder';
    this.chaseCam.setMode(next, focus);
    if (this.isOnFoot) {
      this.player.setVisible(next === 'city_builder' || !this.chaseCam.isOnFootFirstPerson());
    }
    if (next === 'city_builder') {
      this.hud.showToast('City View: Drag mouse to rotate/tilt, scroll to zoom, double-click to reset');
    }
    return next;
  }

  private toggleExitEnterVehicle(): void {
    if (!this.heightfield || !this.surfaceMap || !this.activeWorldData) return;
    if (this.isRagdoll) return;

    if (!this.isOnFoot) {
      // Step OUT of the vehicle
      if (this.lastCarSpeedKmh >= 28) {
        this.hud.showToast('Slow down to step out of the vehicle');
        return;
      }

      const carPos = this.car.getPosition();
      const carYaw = this.car.getYaw();
      const fwdX = Math.sin(carYaw);
      const fwdZ = Math.cos(carYaw);
      // Driver side (LHD left = +X local = (cos(yaw), -sin(yaw)))
      const leftX = Math.cos(carYaw);
      const leftZ = -Math.sin(carYaw);

      const candidates: Array<{ x: number; z: number }> = [
        { x: carPos.x + leftX * 1.05, z: carPos.z + leftZ * 1.05 }, // Left side of scooter
        { x: carPos.x - leftX * 1.05, z: carPos.z - leftZ * 1.05 }, // Right side of scooter
        { x: carPos.x - fwdX * 1.85, z: carPos.z - fwdZ * 1.85 }, // Behind scooter
        { x: carPos.x + fwdX * 1.85, z: carPos.z + fwdZ * 1.85 }, // In front of scooter
      ];

      let chosen = candidates[0];
      for (const c of candidates) {
        if (!this.collisionWorld.isInsideAnyBuilding(c.x, c.z, 0.45)) {
          chosen = c;
          break;
        }
      }

      const exitY = PlayerController.getWalkSurfaceY(chosen.x, chosen.z, this.heightfield, this.surfaceMap);
      this.savedDrivingCameraMode = this.chaseCam.getMode();
      const startInFp = this.savedDrivingCameraMode === 'first_person';

      this.isOnFoot = true;
      this.car.mesh.setFirstPersonMode(false);
      this.car.mesh.setRiderVisible?.(false);
      this.car.setParkedOnKickstand(true);
      this.player.spawnAt(chosen.x, exitY, chosen.z, carYaw);
      this.player.setVisible(!startInFp);

      if (this.chaseCam.getMode() === 'first_person' || this.chaseCam.getMode() === 'hood' || this.chaseCam.getMode() === 'orbit') {
        this.chaseCam.setMode('chase', this.player.getPosition());
      }
      this.chaseCam.setOnFootState(true, carYaw, startInFp);
      this.hud.showToast('On Foot: WASD walk, Shift sprint, Space jump, Drag mouse to look, F to ride scooter');
    } else {
      // Mount scooter when nearby
      const dist = this.player.getPosition().distanceTo(this.car.getPosition());
      if (dist > 4.2) {
        this.hud.showToast(`Walk closer to your scooter (${Math.round(dist)} m away) or press R to reset`);
        return;
      }

      const wasFallen = this.car.isFallen();
      if (wasFallen) this.car.standUp();
      this.returnToVehicle();
      this.hud.showToast(wasFallen ? 'Picked the scooter back up' : 'Mounted Scooter Motorcycle');
    }
  }

  private returnToVehicle(): void {
    if (this.isRagdoll) {
      // R (reset) or a new world while flying through the air: cancel the ragdoll
      this.isRagdoll = false;
      this.ragdoll.stop();
      this.isOnFoot = true;
    }
    if (!this.isOnFoot) return;
    this.isOnFoot = false;
    this.player.deactivate();
    this.car.mesh.setRiderVisible?.(true);
    this.car.setParkedOnKickstand(false);
    this.chaseCam.setOnFootState(false);
    this.chaseCam.setMode(this.savedDrivingCameraMode, this.car.getPosition());
    this.hud.setCameraButtonLabel(this.savedDrivingCameraMode);
    this.hud.setInteractPrompt(null);
  }

  /** Rider thrown off: bike tumbles on its own, rider becomes a ragdoll until it comes to rest. */
  private startRagdoll(crash: CrashEvent): void {
    // Last rendered pose of the bike body = the moment before the crash
    const bikeMatrix = this.car.mesh.bodyGroup.matrixWorld.clone();
    const vel = crash.velocity.clone();
    vel.y = Math.max(vel.y, 0);
    const kick = crash.kind === 'impact' ? 2.5 + Math.min(4, vel.length() * 0.12) : -2.2;
    this.ragdoll.start(bikeMatrix, vel, crash.forward, kick);
    this.isRagdoll = true;
    this.savedDrivingCameraMode = this.chaseCam.getMode();
    this.car.mesh.setFirstPersonMode(false);
    this.car.setParkedOnKickstand(true);
    const m = this.chaseCam.getMode();
    if (m === 'first_person' || m === 'hood' || m === 'orbit') this.chaseCam.setMode('chase', this.car.getPosition());
    this.chaseCam.setOnFootState(true, this.car.getYaw(), false);
    this.chaseCam.boostAmount = 0;
    this.hud.setCameraButtonLabel(this.chaseCam.getMode());
    this.hud.showToast(crash.kind === 'loop' ? 'Looped the wheelie!' : 'Crashed!');
  }

  private finishRagdoll(): void {
    if (!this.heightfield || !this.surfaceMap) return;
    const pel = this.ragdoll.getPelvis();
    const yaw = this.ragdoll.getYaw();
    let x = pel.x;
    let z = pel.z;
    // Stand up outside of any building footprint
    if (this.collisionWorld.isInsideAnyBuilding(x, z, 0.45)) {
      const bp = this.car.getPosition();
      x = bp.x + 1.4;
      z = bp.z;
    }
    const y = PlayerController.getWalkSurfaceY(x, z, this.heightfield, this.surfaceMap);
    this.ragdoll.stop();
    this.isRagdoll = false;
    this.isOnFoot = true;
    this.player.spawnAt(x, y, z, yaw);
    this.player.setVisible(true);
    this.chaseCam.setOnFootState(true, yaw, false);
    this.hud.showToast('Walk back to your scooter and press F to pick it up');
  }

  private setTerrainLayer(mode: TerrainLayerMode): void {
    this.terrainLayerMode = mode;
    if (this.terrainHandle) {
      this.terrainHandle.setLayerMode(this.projectSatOnAllMeshes ? 'satellite' : mode);
    }
    if (!this.imagery && (mode === 'satellite' || mode === 'canny')) {
      this.hud.showToast('Satellite imagery unavailable in offline/demo mode');
    }
  }

  private async setSatelliteQuality(q: SatelliteQuality): Promise<void> {
    this.satelliteQuality = q;
    if (!this.activeWorldData || this.activeWorldData.isDemoFallback) {
      this.hud.showToast(`Satellite resolution set to ${q.toUpperCase()} for next location`);
      return;
    }

    const seq = this.loadSeq;
    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
    const { centerLat, centerLon } = this.activeWorldData;
    this.hud.setLoading(true, `Loading Satellite (${q.toUpperCase()})`, 'Checking local cache...', 15);

    let nextImg = await this.cache.getImagery(
      centerLat,
      centerLon,
      WORLD_CONFIG.worldSizeMeters,
      q,
      maxAniso
    );
    let fromCache = nextImg !== null;

    if (!nextImg) {
      nextImg = await loadSatelliteImageryAndCanny(
        this.projection,
        WORLD_CONFIG.worldSizeMeters,
        q,
        maxAniso,
        (done, total, z) => {
          const pct = Math.round(15 + (done / Math.max(1, total)) * 80);
          this.hud.setLoading(
            true,
            `Upgrading Satellite (${q.toUpperCase()})`,
            `Fetching Zoom ${z} aerial tiles (${done}/${total})...`,
            pct
          );
        }
      );
      if (nextImg) {
        void this.cache.saveImagery(centerLat, centerLon, WORLD_CONFIG.worldSizeMeters, q, nextImg);
      }
    }

    this.hud.setLoading(false);
    if (seq !== this.loadSeq) {
      nextImg?.dispose();
      return;
    }

    if (!nextImg) {
      this.hud.showToast('Could not fetch higher-resolution satellite imagery here');
      return;
    }

    const hadImagery = this.imagery !== null;
    if (this.imagery) this.imagery.dispose();
    this.imagery = nextImg;
    this.satUniforms.uSatTex.value = nextImg.satelliteTexture;
    this.satUniforms.uSatAll.value = this.projectSatOnAllMeshes ? 1 : 0;
    this.roadSatUniforms.uSatTex.value = nextImg.satelliteTexture;
    this.roadSatUniforms.uSatAll.value = this.projectSatOnRoads ? 1 : 0;

    if (hadImagery && this.terrainHandle) {
      this.terrainHandle.updateImagery(nextImg);
      this.terrainHandle.setLayerMode(this.projectSatOnAllMeshes ? 'satellite' : this.terrainLayerMode);
    } else if (this.rawHeightfield) {
      this.rebuildWorldScene(this.activeWorldData, this.rawHeightfield, nextImg);
    }
    this.minimap.setWorld(this.activeWorldData, WORLD_CONFIG.worldSizeMeters, nextImg);

    this.hud.showToast(
      `Satellite ${fromCache ? 'loaded from cache' : 'upgraded'}: ${nextImg.textureResolution}×${nextImg.textureResolution} (Zoom ${nextImg.zoomUsed})`
    );
  }

  private setProjectSatelliteAll(enabled: boolean): void {
    this.projectSatOnAllMeshes = enabled;
    this.satUniforms.uSatAll.value = enabled && this.imagery ? 1 : 0;
    if (this.terrainHandle) {
      this.terrainHandle.setLayerMode(enabled && this.imagery ? 'satellite' : this.terrainLayerMode);
    }
    if (enabled && !this.imagery && this.activeWorldData) {
      this.hud.showToast('Satellite imagery unavailable for this location');
    } else if (enabled) {
      this.hud.showToast('Projecting satellite imagery onto terrain, sidewalks & buildings');
    }
  }

  private setProjectSatelliteRoads(enabled: boolean): void {
    this.projectSatOnRoads = enabled;
    this.roadSatUniforms.uSatAll.value = enabled && this.imagery ? 1 : 0;
    if (enabled && !this.imagery && this.activeWorldData) {
      this.hud.showToast('Satellite imagery unavailable for this location');
    } else if (enabled) {
      this.hud.showToast('Projecting satellite imagery onto roads');
    }
  }

  private toggleMinimapMode(): 'vector' | 'satellite' {
    const next = this.minimap.toggleMode();
    if (next === 'satellite' && !this.minimap.hasSatelliteImagery()) {
      this.hud.showToast('Satellite imagery unavailable in offline/demo mode');
    }
    return next;
  }

  /** Toggles music; null (with a hint) when there is no song.mp3 to play. */
  private toggleMusic(): boolean | null {
    if (!this.audio.hasMusic()) {
      this.hud.showToast('No music: put a song.mp3 in the project folder to play one');
      return null;
    }
    return this.audio.toggleMusic();
  }

  private cycleTraffic(): string {
    const order: TrafficDensity[] = ['off', 'light', 'normal', 'heavy'];
    this.trafficDensity = order[(order.indexOf(this.trafficDensity) + 1) % order.length];
    const label = this.trafficDensity.charAt(0).toUpperCase() + this.trafficDensity.slice(1);
    if (this.trafficHandle) {
      const n = this.trafficHandle.setDensity(this.trafficDensity);
      this.hud.showToast(this.trafficDensity === 'off' ? 'NPC traffic off' : `NPC traffic: ${label} (${n} cars)`);
    } else {
      this.hud.showToast(`NPC traffic set to ${label} for the next location`);
    }
    return label;
  }

  private cycleHeadlights(): 'auto' | 'on' | 'off' {
    const order: Array<'auto' | 'on' | 'off'> = ['auto', 'on', 'off'];
    this.headlightsMode = order[(order.indexOf(this.headlightsMode) + 1) % order.length];
    return this.headlightsMode;
  }

  /** Renders the scene at renderScale x the screen resolution; the canvas is stretched to fill. */
  private applyResolution(): void {
    const preset = QUALITY_PRESETS[this.quality];
    const pr = Math.min(window.devicePixelRatio, preset.pixelRatioMax) * this.renderScale;
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(w, h);
    this.composer.setPixelRatio(pr);
    this.composer.setSize(w, h);
    this.retroPass.enabled = this.retroOn;
    this.retroPass.uniforms.uResolution.value.set(Math.round(w * pr), Math.round(h * pr));
    // Retro: keep the big chunky pixels sharp. Clean mode: smooth bilinear upscale.
    this.renderer.domElement.style.imageRendering = this.retroOn && this.renderScale < 1 ? 'pixelated' : 'auto';
  }

  private cycleRenderScale(): number {
    const i = RENDER_SCALES.indexOf(this.renderScale);
    this.renderScale = RENDER_SCALES[(i + 1) % RENDER_SCALES.length];
    localStorage.setItem(LS_SCALE, String(this.renderScale));
    this.applyResolution();
    const w = Math.round(window.innerWidth * this.renderer.getPixelRatio());
    const h = Math.round(window.innerHeight * this.renderer.getPixelRatio());
    this.hud.showToast(`Render resolution ${Math.round(this.renderScale * 100)}% (${w}x${h})`);
    return this.renderScale;
  }

  private toggleRetro(): boolean {
    this.retroOn = !this.retroOn;
    localStorage.setItem(LS_RETRO, this.retroOn ? '1' : '0');
    this.applyResolution();
    return this.retroOn;
  }

  private toggleQuality(): QualityLevel {
    this.quality = this.quality === 'high' ? 'medium' : 'high';
    const preset = QUALITY_PRESETS[this.quality];
    this.applyResolution();
    this.dayNight.setShadowQuality(preset.shadowMapSize);
    this.bloomPass.enabled = preset.bloomEnabled;
    if (this.activeWorldData && this.rawHeightfield) {
      this.rebuildWorldScene(this.activeWorldData, this.rawHeightfield, this.imagery);
    }
    this.hud.showToast(`Graphics detail switched to ${this.quality.toUpperCase()}`);
    return this.quality;
  }

  async loadLocation(placeName: string, lat: number, lon: number, forceDemo = false): Promise<void> {
    const seq = ++this.loadSeq;
    this.releasePointer();
    this.setPaused(false);
    document.getElementById('welcome-prompt')?.classList.add('hidden');
    this.hud.setLoading(
      true,
      `Building ${placeName}`,
      'Fetching DEM height tiles, OSM vectors & satellite imagery for Canny edge detection...',
      20
    );

    this.projection = new GeoProjection(lat, lon);

    let heightfield: Heightfield;
    let mapData: MapWorldData;
    let imagery: ImageryAnalysis | null = null;
    let loadedFromCache = false;

    if (forceDemo) {
      heightfield = createProceduralHeightfield(WORLD_CONFIG.worldSizeMeters, WORLD_CONFIG.heightGridSize);
      mapData = createDemoFallbackWorld(placeName, lat, lon);
      this.hud.setLoading(true, `Building ${placeName}`, 'Generating procedural coastal city...', 60);
    } else {
      const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
      this.hud.setLoading(true, `Loading ${placeName}`, 'Checking local IndexedDB cache...', 14);

      const [cachedLoc, cachedImg] = await Promise.all([
        this.cache.getLocation(lat, lon, WORLD_CONFIG.worldSizeMeters),
        this.cache.getImagery(lat, lon, WORLD_CONFIG.worldSizeMeters, this.satelliteQuality, maxAniso),
      ]);
      if (seq !== this.loadSeq) {
        cachedImg?.dispose();
        return;
      }

      if (cachedLoc) {
        heightfield = cachedLoc.heightfield;
        mapData = cachedLoc.mapData;
        loadedFromCache = true;
      } else {
        this.hud.setLoading(
          true,
          `Building ${placeName}`,
          'Downloading DEM height tiles & OpenStreetMap geometry...',
          22
        );
        const [hf, osm] = await Promise.all([
          loadHeightfield(this.projection, WORLD_CONFIG.worldSizeMeters, WORLD_CONFIG.heightGridSize),
          loadOsmWorld(placeName, lat, lon, this.projection, WORLD_CONFIG.worldSizeMeters),
        ]);
        if (seq !== this.loadSeq) {
          cachedImg?.dispose();
          return;
        }
        heightfield = hf;
        mapData = osm;
      }

      if (cachedImg) {
        imagery = cachedImg;
      } else {
        imagery = await loadSatelliteImageryAndCanny(
          this.projection,
          WORLD_CONFIG.worldSizeMeters,
          this.satelliteQuality,
          maxAniso,
          (done, total, z) => {
            if (seq === this.loadSeq) {
              const pct = Math.round(35 + (done / Math.max(1, total)) * 35);
              this.hud.setLoading(
                true,
                `Building ${placeName}`,
                `Fetching Zoom ${z} satellite tiles (${done}/${total})...`,
                pct
              );
            }
          }
        );
        if (seq !== this.loadSeq) {
          imagery?.dispose();
          return;
        }
        if (imagery) {
          void this.cache.saveImagery(lat, lon, WORLD_CONFIG.worldSizeMeters, this.satelliteQuality, imagery);
        }
      }

      if (!loadedFromCache) {
        if (imagery) {
          this.hud.setLoading(
            true,
            `Analyzing ${placeName}`,
            'Running Canny edge curb detection to refine road widths & sidewalks...',
            74
          );
          imagery.refineRoadsWithCanny(mapData.roads);
        }
        // Save clean pre-carve heightfield + refined OSM data locally for instant future loads
        await this.cache.saveLocation(lat, lon, WORLD_CONFIG.worldSizeMeters, mapData, heightfield);
        void this.refreshCacheBadge();
      }
    }

    if (seq !== this.loadSeq) {
      imagery?.dispose();
      return;
    }
    this.hud.setLoading(
      true,
      `Constructing ${placeName}`,
      loadedFromCache ? 'Restoring 3D terrain, roads & buildings from local cache...' : 'Building sea, terrain, roads, buildings & props...',
      86
    );

    await new Promise((r) => requestAnimationFrame(r));
    if (seq !== this.loadSeq) {
      imagery?.dispose();
      return;
    }

    if (this.imagery && this.imagery !== imagery) {
      this.imagery.dispose();
    }
    this.activeWorldData = mapData;
    this.rawHeightfield = heightfield.clone();
    this.imagery = imagery;
    this.rebuildWorldScene(mapData, this.rawHeightfield, imagery);

    this.hud.setLoading(false);
    const badge = mapData.isDemoFallback
      ? 'Demo City'
      : loadedFromCache
        ? 'Cached Local'
        : imagery
          ? 'DEM + OSM + Canny'
          : heightfield.source === 'terrarium'
            ? 'DEM + OSM'
            : 'OSM + Synth DEM';
    const seaTag = this.surfaceMap?.hasSea ? ' · Sea active' : '';
    const cacheTag = loadedFromCache ? ' (from local cache)' : ' (saved locally)';
    this.hud.showToast(
      mapData.isDemoFallback
        ? 'Loaded Procedural Demo City'
        : `Loaded ${placeName} — ${mapData.buildings.length} buildings, ${mapData.roads.length} roads${seaTag}${cacheTag}`
    );
    this.activeBadgeText = badge;
    const cStats = this.chunkManager?.getStats();
    this.hud.setWorldStats(
      {
        buildings: mapData.buildings.length,
        roads: mapData.roads.length,
        trees: cStats?.trees ?? 0,
        props: cStats?.props ?? 0,
      },
      badge
    );
  }

  private clearActiveWorld(): void {
    for (const fn of this.disposables) fn();
    this.disposables = [];
    while (this.worldGroup.children.length > 0) {
      this.worldGroup.remove(this.worldGroup.children[0]);
    }
    this.terrainHandle = null;
    this.waterHandle = null;
    this.pedestrianHandle = null;
    this.trafficHandle = null;
    this.minimap.setTrafficDots(null);
    this.chunkManager = null;
    this.terraceUpdate = null;
  }

  private rebuildWorldScene(
    mapData: MapWorldData,
    sourceHeightfield: Heightfield,
    imagery: ImageryAnalysis | null
  ): void {
    this.clearActiveWorld();
    // Calibrate untagged street widths to the building corridor and wall off small-house yards
    mapData = fitStreetsAndYards(mapData);
    const sizeMeters = WORLD_CONFIG.worldSizeMeters;
    const quality = QUALITY_PRESETS[this.quality];
    const heightfield = sourceHeightfield.clone();
    this.heightfield = heightfield;

    this.collisionWorld = new CollisionWorld(sizeMeters);
    this.satUniforms.uSatTex.value = imagery ? imagery.satelliteTexture : null;
    this.satUniforms.uWorldSize.value = sizeMeters;
    this.satUniforms.uSatAll.value = this.projectSatOnAllMeshes && imagery ? 1 : 0;
    this.roadSatUniforms.uSatTex.value = imagery ? imagery.satelliteTexture : null;
    this.roadSatUniforms.uWorldSize.value = sizeMeters;
    this.roadSatUniforms.uSatAll.value = this.projectSatOnRoads && imagery ? 1 : 0;

    // 1. Surface mask (coastlines, sea, sidewalks, road carving, imagery greenness)
    this.surfaceMap = new WorldSurfaceMap(mapData, heightfield, sizeMeters, imagery);

    // 2. Detailed Terrain Mesh with Satellite & Canny Edge projection
    this.terrainHandle = buildTerrainMesh(
      heightfield,
      this.surfaceMap,
      this.textures,
      imagery,
      sizeMeters,
      WORLD_CONFIG.terrainSegments,
      this.projectSatOnAllMeshes && imagery ? 'satellite' : this.terrainLayerMode
    );
    this.worldGroup.add(this.terrainHandle.mesh);
    this.disposables.push(() => this.terrainHandle?.dispose());

    // 3. Water & Sea System (always preserved)
    this.waterHandle = buildWaterSystem(mapData.waters, heightfield, this.surfaceMap, sizeMeters);
    this.worldGroup.add(this.waterHandle.group);
    this.disposables.push(() => this.waterHandle?.dispose());

    // 4. Roads, Asymmetric Sidewalks, Curbs, Markings, Real OSM Crossings & Turning Circles
    const roadRes = buildRoadNetwork(
      mapData.roads,
      heightfield,
      this.textures,
      this.surfaceMap,
      mapData.crossings ?? [],
      mapData.turningCircles ?? [],
      this.satUniforms,
      this.roadSatUniforms
    );
    this.worldGroup.add(roadRes.group);
    this.disposables.push(() => roadRes.dispose());

    // 5. Place car & camera first so the ChunkManager knows the exact initial view frustum!
    this.returnToVehicle();
    const sp = roadRes.spawnPoint;
    this.car.mesh.root.visible = true;
    this.car.setSpawn(sp.x, sp.y, sp.z, sp.yaw);
    this.chaseCam.snapToCar(this.car.getPosition(), sp.yaw);

    // 6. Spatial 5×5 Chunk Streaming & Frustum/LOD Manager — only builds chunks in the current view area!
    this.chunkManager = new WorldChunkManager(
      mapData,
      heightfield,
      this.surfaceMap,
      this.collisionWorld,
      this.textures,
      sizeMeters,
      quality,
      this.satUniforms,
      this.roadSatUniforms
    );
    this.worldGroup.add(this.chunkManager.group);
    this.chunkManager.buildInitialView(this.chaseCam.camera, this.car.getPosition());
    this.disposables.push(() => this.chunkManager?.dispose());

    // 6c. Cafe / restaurant / bar terraces with seated guests (+ minimap icons, ambience)
    const terraces = buildCafeTerraces(mapData, heightfield, this.surfaceMap, this.collisionWorld, sizeMeters);
    if (terraces.tableCount > 0) this.worldGroup.add(terraces.group);
    this.disposables.push(() => terraces.dispose());
    this.cafePlaces = terraces.places;
    this.terraceUpdate = (t: number) => terraces.update(t);
    this.minimap.setPlaces(terraces.places);

    // 6b. Beach clubs: umbrellas & sunbeds in rows along the shoreline on OSM beaches
    const beach = buildBeachProps(mapData, heightfield, this.surfaceMap, this.collisionWorld, sizeMeters);
    if (beach.count > 0) this.worldGroup.add(beach.group);
    this.disposables.push(() => beach.dispose());

    // 7. Dynamic Sidewalk & Crosswalk Pedestrian Crowd (scaled by urban vs. rural density!)
    const maxPeds = this.quality === 'high' ? 200 : 120;
    this.pedestrianHandle = buildPedestrianSystem(mapData, heightfield, this.surfaceMap, sizeMeters, maxPeds);
    if (this.pedestrianHandle.count > 0) {
      this.worldGroup.add(this.pedestrianHandle.group);
    }
    this.disposables.push(() => this.pedestrianHandle?.dispose());

    // 8. NPC traffic on the OSM lane graph (drives at posted limits, yields at junctions & crosswalks)
    const maxCars = this.quality === 'high' ? 170 : 110;
    this.trafficHandle = buildTrafficSystem(
      mapData,
      heightfield,
      this.collisionWorld,
      sizeMeters,
      maxCars,
      this.trafficDensity,
      this.car.getPosition()
    );
    this.worldGroup.add(this.trafficHandle.group);
    const traffic = this.trafficHandle;
    this.pedestrianHandle.setVehicleProbe((x, z) => traffic.probeCrosswalk(x, z));
    this.disposables.push(() => traffic.dispose());
    if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
      (window as unknown as { __wd3dTraffic?: TrafficSystemHandle }).__wd3dTraffic = traffic;
    }

    this.minimap.setWorld(mapData, sizeMeters, imagery);
  }

  private readInputs(): CarInputs {
    if (this.isOnFoot || this.isRagdoll) {
      // Keep the parked scooter held with the handbrake while the player is walking
      return { throttle: 0, steer: 0, handbrake: true };
    }
    const forward = this.keys.has('KeyW') || this.keys.has('ArrowUp') ? 1 : 0;
    const backward = this.keys.has('KeyS') || this.keys.has('ArrowDown') ? 1 : 0;
    const left = this.keys.has('KeyA') || this.keys.has('ArrowLeft') ? 1 : 0;
    const right = this.keys.has('KeyD') || this.keys.has('ArrowRight') ? 1 : 0;
    return {
      throttle: forward - backward,
      steer: left - right,
      handbrake: this.keys.has('Space'),
      wheelie: this.keys.has('KeyQ'),
      boost: this.keys.has('ShiftLeft') || this.keys.has('ShiftRight'),
    };
  }

  private readPlayerInputs(): PlayerInputs {
    const forward = (this.keys.has('KeyW') || this.keys.has('ArrowUp') ? 1 : 0) -
      (this.keys.has('KeyS') || this.keys.has('ArrowDown') ? 1 : 0);
    const strafe = (this.keys.has('KeyD') || this.keys.has('ArrowRight') ? 1 : 0) -
      (this.keys.has('KeyA') || this.keys.has('ArrowLeft') ? 1 : 0);
    return {
      forward,
      strafe,
      sprint: this.keys.has('ShiftLeft') || this.keys.has('ShiftRight'),
      jump: this.keys.has('Space'),
    };
  }

  private bindKeyboardAndResize(): void {
    window.addEventListener('keydown', (e) => {
      if (document.activeElement === document.getElementById('place-search-input')) return;
      if (e.code === 'Escape' && this.activeWorldData) {
        // ESC with the pointer locked is handled by the browser (pointerlockchange -> pause)
        if (this.paused) this.resume();
        else if (!document.pointerLockElement) this.setPaused(true);
        return;
      }
      if (this.paused) return;
      this.keys.add(e.code);
      if (e.code === 'Space') e.preventDefault();
      if (e.code === 'KeyF' && !e.repeat) {
        this.toggleExitEnterVehicle();
      } else if (e.code === 'KeyC') {
        if (this.isOnFoot) {
          this.hud.setCameraButtonLabel(this.toggleFirstPerson());
        } else {
          this.hud.setCameraButtonLabel(this.cycleCamera());
        }
      } else if (e.code === 'KeyV') {
        this.hud.setCameraButtonLabel(this.toggleFirstPerson());
      } else if (e.code === 'KeyB') {
        this.hud.setCameraButtonLabel(this.toggleCityBuilderCam());
      } else if (e.code === 'KeyM' && !e.repeat) {
        const on = this.toggleMusic();
        if (on !== null) {
          this.hud.setAudioLabels(this.audio.isSfxOn(), on);
          this.hud.showToast(on ? 'Music on' : 'Music off');
        }
      } else if (e.code === 'KeyT' && !e.repeat) {
        this.hud.setTrafficButtonLabel(this.cycleTraffic());
      } else if (e.code === 'KeyL') {
        this.hud.setLightsButtonLabel(this.cycleHeadlights());
      } else if (e.code === 'KeyR') {
        this.returnToVehicle();
        this.car.reset();
        this.hud.showToast('Vehicle reset onto road');
      }
    });

    window.addEventListener('keyup', (e) => {
      this.keys.delete(e.code);
    });
    // Alt-tab would otherwise leave Q or Shift "held"
    window.addEventListener('blur', () => this.keys.clear());

    window.addEventListener('resize', () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      this.chaseCam.camera.aspect = w / h;
      this.chaseCam.camera.updateProjectionMatrix();
      this.applyResolution();
    });
  }

  /** Feeds the audio mixer: bike engine, nearby traffic, and ambience sampled around the listener. */
  private updateAudio(dt: number, nightFactor: number): void {
    if (!this.surfaceMap || !this.activeWorldData) return;
    const listener = this.isRagdoll
      ? this.ragdoll.getPelvis()
      : this.isOnFoot
        ? this.player.getPosition()
        : this.car.getPosition();

    this.ambienceTimer -= dt;
    if (this.ambienceTimer <= 0) {
      this.ambienceTimer = 0.4;
      const sm = this.surfaceMap;
      // Nearest sea/water: rings of probes around the listener
      let seaDist = Infinity;
      outer: for (const r of [6, 14, 26, 42, 64, 95, 140]) {
        for (let k = 0; k < 16; k++) {
          const a = (k / 16) * Math.PI * 2;
          const f = sm.getFlagsAt(listener.x + Math.cos(a) * r, listener.z + Math.sin(a) * r);
          if (f & (WorldSurfaceMap.FLAG_SEA | WorldSurfaceMap.FLAG_WATER)) {
            seaDist = r;
            break outer;
          }
        }
      }
      // Greenery: share of park / forest ground within ~45 m
      let green = 0;
      let total = 0;
      for (const r of [10, 25, 45]) {
        for (let k = 0; k < 12; k++) {
          const a = (k / 12) * Math.PI * 2 + r;
          const f = sm.getFlagsAt(listener.x + Math.cos(a) * r, listener.z + Math.sin(a) * r);
          total++;
          if (f & (WorldSurfaceMap.FLAG_PARK | WorldSurfaceMap.FLAG_FOREST)) green++;
          else if (!(f & (WorldSurfaceMap.FLAG_ROAD | WorldSurfaceMap.FLAG_SIDEWALK | WorldSurfaceMap.FLAG_PLAZA | WorldSurfaceMap.FLAG_SEA))) green += 0.35;
        }
      }
      this.ambience.seaDistance = seaDist;
      this.ambience.greenery = Math.min(1, green / total);
      this.ambience.pedestrians = this.pedestrianHandle ? this.pedestrianHandle.countNear(listener.x, listener.z, 40) : 0;
      // Busy terraces nearby: nearest place + how many within 35 m
      let nearestCafe = Infinity;
      let cafesNear = 0;
      for (const c of this.cafePlaces) {
        const d = Math.hypot(c.x - listener.x, c.z - listener.z);
        if (d < nearestCafe) nearestCafe = d;
        if (d < 35) cafesNear++;
      }
      this.ambience.cafe = Math.max(0, 1 - Math.max(0, nearestCafe - 6) / 34) * Math.min(1, 0.55 + cafesNear * 0.15);
      this.audioCars = this.trafficHandle ? this.trafficHandle.getNearestCars(listener.x, listener.z, 4, 90) : [];
    } else if (this.trafficHandle) {
      // keep car voices tracking smoothly between ambience samples
      this.audioCars = this.trafficHandle.getNearestCars(listener.x, listener.z, 4, 90);
    }

    const bp = this.car.getPosition();
    this.audio.update({
      dt,
      camera: this.chaseCam.camera,
      bike: {
        x: bp.x,
        y: bp.y,
        z: bp.z,
        rpm: this.car.getRpm(),
        throttle: this.isOnFoot || this.isRagdoll ? 0 : this.lastThrottle,
        speedKmh: this.lastCarSpeedKmh,
        running: !this.isOnFoot && !this.isRagdoll && !this.car.isFallen(),
        boosting: this.car.isBoosting(),
      },
      seaDistance: this.ambience.seaDistance,
      greenery: this.ambience.greenery,
      night: nightFactor,
      pedestrians: this.ambience.pedestrians,
      cafe: this.ambience.cafe,
      cars: this.audioCars,
    });
  }

  private animate = (): void => {
    requestAnimationFrame(this.animate);
    const dt = Math.min(this.clock.getDelta(), 0.05);
    if (this.paused) {
      // Frozen frame: keep showing the scene, simulate nothing
      this.composer.render();
      return;
    }
    this.elapsed += dt;

    this.fpsFrames++;
    this.fpsTimer += dt;
    if (this.fpsTimer >= 0.5) {
      this.currentFps = Math.round(this.fpsFrames / this.fpsTimer);
      this.fpsFrames = 0;
      this.fpsTimer = 0;
    }

    const activeFocusPos = this.isOnFoot ? this.player.getPosition() : this.car.getPosition();
    this.dayNight.update(dt, activeFocusPos);
    const nightFactor = this.dayNight.getNightFactor();

    if (this.waterHandle) {
      this.waterHandle.update(this.elapsed, this.dayNight.sunDirection, nightFactor > 0.5);
    }

    if (this.heightfield && this.surfaceMap) {
      const inputs = this.readInputs();
      this.lastThrottle = Math.max(0, inputs.throttle);
      const snap = this.car.update(
        dt,
        inputs,
        this.heightfield,
        this.surfaceMap,
        this.collisionWorld,
        this.headlightsMode,
        nightFactor
      );
      this.lastCarSpeedKmh = snap.speedKmh;

      const crash = this.car.consumeCrash();
      if (crash && !this.isOnFoot && !this.isRagdoll) {
        this.audio.playImpact(1, true);
        this.startRagdoll(crash);
      }
      const bump = this.car.consumeImpact();
      if (bump > 0 && !crash) this.audio.playImpact(bump / 9, false);

      // Boost FOV + HUD gauges
      const riding = !this.isOnFoot && !this.isRagdoll;
      const boostTarget = riding && this.car.isBoosting() ? 1 : 0;
      this.chaseCam.boostAmount += (boostTarget - this.chaseCam.boostAmount) * Math.min(1, dt * 4);
      this.hud.updateBikeGauges(this.car.getBoost(), riding && this.car.isBoosting());

      if (this.isRagdoll) {
        const done = this.ragdoll.update(dt, this.heightfield, this.surfaceMap, this.collisionWorld);
        const pel = this.ragdoll.getPelvis();
        this.ragdollGround.set(
          pel.x,
          PlayerController.getWalkSurfaceY(pel.x, pel.z, this.heightfield, this.surfaceMap),
          pel.z
        );
        this.chaseCam.updateOnFoot(dt, this.ragdollGround, 0, this.heightfield);
        this.hud.setInteractPrompt(null);
        const geo = this.projection.unproject(pel.x, pel.z);
        this.hud.updateOnFootTelemetry(
          0,
          false,
          this.ragdoll.getYaw(),
          snap.surface,
          geo.lat,
          geo.lon,
          this.heightfield.baseElevation + pel.y,
          this.currentFps
        );
        this.minimap.render(pel.x, pel.z, this.ragdoll.getYaw(), { x: snap.x, z: snap.z, yaw: snap.yaw });
        if (done) this.finishRagdoll();
      } else if (this.isOnFoot) {
        const pSnap = this.player.update(
          dt,
          this.readPlayerInputs(),
          this.chaseCam.getOnFootYaw(),
          this.heightfield,
          this.surfaceMap,
          this.collisionWorld,
          this.car.getPosition(),
          this.car.getYaw()
        );

        this.car.mesh.setFirstPersonMode(false);
        this.chaseCam.updateOnFoot(dt, this.player.getPosition(), pSnap.walkBob, this.heightfield);

        const distToCar = this.player.getPosition().distanceTo(this.car.getPosition());
        if (distToCar <= 4.2) {
          this.hud.setInteractPrompt(
            this.car.isFallen() ? 'Press <kbd>F</kbd> to Pick Up Scooter' : 'Press <kbd>F</kbd> to Ride Scooter'
          );
        } else {
          this.hud.setInteractPrompt(null);
        }

        const geo = this.projection.unproject(pSnap.x, pSnap.z);
        this.hud.updateOnFootTelemetry(
          pSnap.speedKmh,
          pSnap.sprinting,
          pSnap.yaw,
          pSnap.surface,
          geo.lat,
          geo.lon,
          this.heightfield.baseElevation + pSnap.y,
          this.currentFps
        );
        this.minimap.render(pSnap.x, pSnap.z, pSnap.yaw, {
          x: snap.x,
          z: snap.z,
          yaw: snap.yaw,
        });
      } else {
        this.car.mesh.setFirstPersonMode(this.chaseCam.getMode() === 'first_person');
        this.chaseCam.update(
          dt,
          this.car.mesh.bodyGroup,
          this.car.getPosition(),
          this.car.getYaw(),
          this.car.getSteerAngle(),
          snap.speedKmh,
          this.car.getImpactShake(),
          this.heightfield
        );
        this.hud.setInteractPrompt(null);

        const geo = this.projection.unproject(snap.x, snap.z);
        this.hud.updateTelemetry(
          snap,
          geo.lat,
          geo.lon,
          this.heightfield.baseElevation + snap.y,
          this.currentFps
        );
        this.minimap.render(snap.x, snap.z, snap.yaw);
      }

      if (this.pedestrianHandle) {
        const carFwd = new THREE.Vector3(Math.sin(snap.yaw), 0, Math.cos(snap.yaw)).multiplyScalar(snap.speedKmh / 3.6);
        this.pedestrianHandle.update(
          dt,
          this.isOnFoot ? this.player.getPosition() : this.car.getPosition(),
          this.car.getPosition(),
          carFwd,
          snap.speedKmh
        );
      }

      if (this.trafficHandle) {
        const scooter = this.trafficObstacles[0];
        const scooterPos = this.car.getPosition();
        const sv = snap.speedKmh / 3.6;
        scooter.x = scooterPos.x;
        scooter.z = scooterPos.z;
        scooter.vx = Math.sin(snap.yaw) * sv;
        scooter.vz = Math.cos(snap.yaw) * sv;
        const walker = this.trafficObstacles[1];
        if (this.isRagdoll) {
          const pp = this.ragdoll.getPelvis();
          walker.x = pp.x;
          walker.z = pp.z;
        } else if (this.isOnFoot) {
          const pp = this.player.getPosition();
          walker.x = pp.x;
          walker.z = pp.z;
        } else {
          walker.x = 1e6;
          walker.z = 1e6;
        }
        this.trafficHandle.update({
          dt,
          focus: activeFocusPos,
          obstacles: this.trafficObstacles,
          pedestrians: this.pedestrianHandle ? this.pedestrianHandle.getCrossingPedestrians() : [],
          nightFactor,
        });
        this.minimap.setTrafficDots(this.trafficHandle.getCarPositions());
      }

      if (this.chunkManager) {
        const builtNew = this.chunkManager.update(
          this.chaseCam.camera,
          this.isOnFoot ? this.player.getPosition() : this.car.getPosition(),
          this.elapsed,
          nightFactor
        );
        if (builtNew && this.activeWorldData) {
          const cStats = this.chunkManager.getStats();
          this.hud.setWorldStats(
            {
              buildings: this.activeWorldData.buildings.length,
              roads: this.activeWorldData.roads.length,
              trees: cStats.trees,
              props: cStats.props,
            },
            this.activeBadgeText
          );
        }
      }
    }

    this.terraceUpdate?.(this.elapsed);
    this.updateAudio(dt, nightFactor);
    this.hud.updateTimeLabel(this.dayNight.getHour());
    this.retroPass.uniforms.uTime.value = this.elapsed;
    this.composer.render();
  };
}
