import * as THREE from 'three';
import { QualityPreset } from '../config/worldConfig';
import { ChunkBounds, MapWorldData, Vec2 } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { CollisionWorld } from '../physics/CollisionWorld';
import { polygonCentroid } from '../utils/math';
import { BarrierBuildResult, buildOsmBarriers } from './BarrierBuilder';
import { buildBuildings, BuildingBuildResult } from './BuildingGenerator';
import { buildLandmarkStructures, LandmarkStructuresHandle } from './LandmarkStructuresBuilder';
import { buildParksAndSports, ParksAndSportsHandle } from './ParksAndSportsBuilder';
import { ProceduralTextures } from './ProceduralTextures';
import { buildSceneProps, PropLibraryHandle } from './PropLibrary';
import { WorldSurfaceMap } from './RoadMask';
import { SatelliteProjectionUniforms } from './SatelliteProjection';
import { buildTrafficDetails, TrafficDetailsHandle } from './TrafficMarkingsBuilder';
import { buildTransitAndMarine, TransitAndMarineHandle } from './TransitAndMarineBuilder';
import { buildUrbanMicroProps, UrbanMicroPropsHandle } from './UrbanMicroPropsBuilder';
import { buildVegetationSystem, VegetationHandle } from './VegetationSystem';

interface ChunkSlot {
  key: string;
  gx: number;
  gz: number;
  cx: number;
  cz: number;
  bounds: ChunkBounds;
  box: THREE.Box3;
  data: MapWorldData;
  built: boolean;
  group: THREE.Group | null;
  buildings: BuildingBuildResult | null;
  veg: VegetationHandle | null;
  barriers: BarrierBuildResult | null;
  traffic: TrafficDetailsHandle | null;
  transit: TransitAndMarineHandle | null;
  landmarks: LandmarkStructuresHandle | null;
  parks: ParksAndSportsHandle | null;
  microProps: UrbanMicroPropsHandle | null;
  props: PropLibraryHandle | null;
}

export interface ChunkStats {
  builtChunks: number;
  totalChunks: number;
  visibleChunks: number;
  trees: number;
  props: number;
}

/**
 * Spatial 5×5 chunk streaming & frustum/distance LOD manager.
 * - Lazily builds ONLY chunks inside the camera's view area (plus immediate car collision ring),
 *   so off-screen / unvisited parts of the 1km map cost zero CPU & GPU memory until viewed.
 * - Every frame, frustum-culls chunks outside the camera view and applies tiered distance LOD
 *   (hiding grass, micro-props & rooftop details at far distance or high City View altitude).
 */
export class WorldChunkManager {
  readonly group = new THREE.Group();
  private readonly gridDim = 5;
  private readonly chunkSize: number;
  private readonly halfWorld: number;
  private chunks: ChunkSlot[] = [];

  private readonly frustum = new THREE.Frustum();
  private readonly projScreenMatrix = new THREE.Matrix4();
  private readonly activeLampLights: THREE.PointLight[] = [];

  private builtTreesTotal = 0;
  private builtPropsTotal = 0;
  private builtCount = 0;
  private visibleCount = 0;

  constructor(
    private readonly worldData: MapWorldData,
    private readonly heightfield: Heightfield,
    private readonly surfaceMap: WorldSurfaceMap,
    private readonly collisionWorld: CollisionWorld,
    private readonly textures: ProceduralTextures,
    private readonly sizeMeters: number,
    private readonly quality: QualityPreset,
    private readonly satUniforms?: SatelliteProjectionUniforms,
    private readonly roadSatUniforms?: SatelliteProjectionUniforms
  ) {
    this.group.name = 'WorldChunks';
    this.chunkSize = sizeMeters / this.gridDim;
    this.halfWorld = sizeMeters * 0.5;

    // Single shared pool of 4 dynamic night street-lamp PointLights across all visible chunks
    for (let i = 0; i < 4; i++) {
      const pl = new THREE.PointLight('#ffbe66', 0, 36, 1.7);
      this.group.add(pl);
      this.activeLampLights.push(pl);
    }

    this.partitionWorldIntoChunks();
  }

  private createEmptyChunkData(): MapWorldData {
    return {
      placeName: this.worldData.placeName,
      centerLat: this.worldData.centerLat,
      centerLon: this.worldData.centerLon,
      isDemoFallback: this.worldData.isDemoFallback,
      roads: [],
      buildings: [],
      waters: [],
      coastlines: [],
      barriers: [],
      crossings: [],
      trafficCalming: [],
      trafficSigns: [],
      turningCircles: [],
      parkingAreas: [],
      fuelStations: [],
      roadControls: [],
      busStops: [],
      marineStructures: [],
      landmarks: [],
      powerLines: [],
      sportsPitches: [],
      swimmingPools: [],
      playgrounds: [],
      urbanMicroProps: [],
      shops: [],
      treeRows: [],
      naturalFeatures: [],
      landAreas: [],
      explicitTrees: [],
      pois: [],
    };
  }

  private getSlotForPoint(x: number, z: number): ChunkSlot {
    const gx = Math.max(0, Math.min(this.gridDim - 1, Math.floor((x + this.halfWorld) / this.chunkSize)));
    const gz = Math.max(0, Math.min(this.gridDim - 1, Math.floor((z + this.halfWorld) / this.chunkSize)));
    return this.chunks[gz * this.gridDim + gx];
  }

  private midpoint(pts: Vec2[]): Vec2 {
    if (pts.length === 0) return { x: 0, z: 0 };
    return pts[Math.floor(pts.length * 0.5)];
  }

  private partitionWorldIntoChunks(): void {
    const pad = 26;
    for (let gz = 0; gz < this.gridDim; gz++) {
      for (let gx = 0; gx < this.gridDim; gx++) {
        const minX = -this.halfWorld + gx * this.chunkSize;
        const maxX = minX + this.chunkSize;
        const minZ = -this.halfWorld + gz * this.chunkSize;
        const maxZ = minZ + this.chunkSize;
        const cx = (minX + maxX) * 0.5;
        const cz = (minZ + maxZ) * 0.5;

        // Sample terrain elevation across chunk to build an accurate 3D frustum Box3
        let minY = Infinity;
        let maxY = -Infinity;
        for (let sx = 0; sx <= 3; sx++) {
          for (let sz = 0; sz <= 3; sz++) {
            const h = this.heightfield.getHeight(minX + (sx / 3) * this.chunkSize, minZ + (sz / 3) * this.chunkSize);
            if (h < minY) minY = h;
            if (h > maxY) maxY = h;
          }
        }
        if (this.surfaceMap.hasSea) {
          minY = Math.min(minY, this.surfaceMap.seaLevel - 2);
          maxY = Math.max(maxY, this.surfaceMap.seaLevel + 2);
        }

        const box = new THREE.Box3(
          new THREE.Vector3(minX - pad, minY - 10, minZ - pad),
          new THREE.Vector3(maxX + pad, maxY + 130, maxZ + pad)
        );

        this.chunks.push({
          key: `${gx}_${gz}`,
          gx,
          gz,
          cx,
          cz,
          bounds: { minX, maxX, minZ, maxZ },
          box,
          data: this.createEmptyChunkData(),
          built: false,
          group: null,
          buildings: null,
          veg: null,
          barriers: null,
          traffic: null,
          transit: null,
          landmarks: null,
          parks: null,
          microProps: null,
          props: null,
        });
      }
    }

    // Assign roads to every chunk whose padded AABB overlaps the road (read-only context for snapping/props)
    const roadPad = 26;
    for (const r of this.worldData.roads) {
      if (r.points.length < 2) continue;
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const p of r.points) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }
      const gx0 = Math.max(0, Math.floor((minX - roadPad + this.halfWorld) / this.chunkSize));
      const gx1 = Math.min(this.gridDim - 1, Math.floor((maxX + roadPad + this.halfWorld) / this.chunkSize));
      const gz0 = Math.max(0, Math.floor((minZ - roadPad + this.halfWorld) / this.chunkSize));
      const gz1 = Math.min(this.gridDim - 1, Math.floor((maxZ + roadPad + this.halfWorld) / this.chunkSize));
      for (let gz = gz0; gz <= gz1; gz++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          this.chunks[gz * this.gridDim + gx].data.roads.push(r);
        }
      }
    }

    // Assign every discrete feature to exactly ONE chunk (zero duplication!)
    for (const b of this.worldData.buildings) {
      const c = polygonCentroid(b.outer);
      this.getSlotForPoint(c.x, c.z).data.buildings.push(b);
    }
    for (const bar of this.worldData.barriers ?? []) {
      const m = this.midpoint(bar.points);
      this.getSlotForPoint(m.x, m.z).data.barriers!.push(bar);
    }
    for (const cr of this.worldData.crossings ?? []) {
      this.getSlotForPoint(cr.x, cr.z).data.crossings!.push(cr);
    }
    for (const tc of this.worldData.trafficCalming ?? []) {
      this.getSlotForPoint(tc.x, tc.z).data.trafficCalming!.push(tc);
    }
    for (const ts of this.worldData.trafficSigns ?? []) {
      this.getSlotForPoint(ts.x, ts.z).data.trafficSigns!.push(ts);
    }
    for (const pk of this.worldData.parkingAreas ?? []) {
      const c = polygonCentroid(pk.outer);
      this.getSlotForPoint(c.x, c.z).data.parkingAreas!.push(pk);
    }
    for (const fs of this.worldData.fuelStations ?? []) {
      this.getSlotForPoint(fs.x, fs.z).data.fuelStations!.push(fs);
    }
    for (const rc of this.worldData.roadControls ?? []) {
      this.getSlotForPoint(rc.x, rc.z).data.roadControls!.push(rc);
    }
    for (const bs of this.worldData.busStops ?? []) {
      this.getSlotForPoint(bs.x, bs.z).data.busStops!.push(bs);
    }
    for (const ms of this.worldData.marineStructures ?? []) {
      const m = ms.isPolygon ? polygonCentroid(ms.points) : this.midpoint(ms.points);
      this.getSlotForPoint(m.x, m.z).data.marineStructures!.push(ms);
    }
    for (const lm of this.worldData.landmarks ?? []) {
      this.getSlotForPoint(lm.x, lm.z).data.landmarks!.push(lm);
    }
    for (const pl of this.worldData.powerLines ?? []) {
      const m = this.midpoint(pl.points);
      this.getSlotForPoint(m.x, m.z).data.powerLines!.push(pl);
    }
    for (const sp of this.worldData.sportsPitches ?? []) {
      const c = polygonCentroid(sp.outer);
      this.getSlotForPoint(c.x, c.z).data.sportsPitches!.push(sp);
    }
    for (const sw of this.worldData.swimmingPools ?? []) {
      this.getSlotForPoint(sw.x, sw.z).data.swimmingPools!.push(sw);
    }
    for (const pg of this.worldData.playgrounds ?? []) {
      this.getSlotForPoint(pg.x, pg.z).data.playgrounds!.push(pg);
    }
    for (const mp of this.worldData.urbanMicroProps ?? []) {
      this.getSlotForPoint(mp.x, mp.z).data.urbanMicroProps!.push(mp);
    }
    // Distribute OSM shops to every chunk within 16m so shops near chunk borders always match their building
    for (const sh of this.worldData.shops ?? []) {
      const gx0 = Math.max(0, Math.floor((sh.x - 16 + this.halfWorld) / this.chunkSize));
      const gx1 = Math.min(this.gridDim - 1, Math.floor((sh.x + 16 + this.halfWorld) / this.chunkSize));
      const gz0 = Math.max(0, Math.floor((sh.z - 16 + this.halfWorld) / this.chunkSize));
      const gz1 = Math.min(this.gridDim - 1, Math.floor((sh.z + 16 + this.halfWorld) / this.chunkSize));
      for (let gz = gz0; gz <= gz1; gz++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          this.chunks[gz * this.gridDim + gx].data.shops!.push(sh);
        }
      }
    }
    for (const tr of this.worldData.treeRows ?? []) {
      const m = this.midpoint(tr.points);
      this.getSlotForPoint(m.x, m.z).data.treeRows!.push(tr);
    }
    for (const nf of this.worldData.naturalFeatures ?? []) {
      const m = this.midpoint(nf.points);
      this.getSlotForPoint(m.x, m.z).data.naturalFeatures!.push(nf);
    }
    for (const t of this.worldData.explicitTrees) {
      this.getSlotForPoint(t.x, t.z).data.explicitTrees.push(t);
    }
    for (const poi of this.worldData.pois) {
      this.getSlotForPoint(poi.x, poi.z).data.pois.push(poi);
    }
  }

  private buildChunk(slot: ChunkSlot): void {
    if (slot.built) return;
    slot.built = true;

    const cGroup = new THREE.Group();
    cGroup.name = `Chunk_${slot.key}`;

    // 1. Buildings first so CollisionWorld knows footprints before trees/props place!
    if (slot.data.buildings.length > 0) {
      slot.buildings = buildBuildings(
        slot.data.buildings,
        this.heightfield,
        this.collisionWorld,
        this.textures,
        this.satUniforms,
        slot.data.roads,
        this.surfaceMap,
        slot.data.shops ?? []
      );
      cGroup.add(slot.buildings.group);
    }

    // 2. Vegetation (trees + grass) bounded strictly to this chunk
    slot.veg = buildVegetationSystem(
      slot.data,
      this.heightfield,
      this.surfaceMap,
      this.collisionWorld,
      this.textures,
      this.sizeMeters,
      this.quality,
      slot.bounds
    );
    cGroup.add(slot.veg.group);
    this.builtTreesTotal += slot.veg.treeCount;

    // 3. OSM Barriers & 1m Concrete Highway Medians bounded to this chunk
    slot.barriers = buildOsmBarriers(
      slot.data.barriers ?? [],
      this.heightfield,
      this.surfaceMap,
      this.collisionWorld,
      this.textures,
      slot.data.roads,
      this.worldData.crossings ?? [],
      slot.bounds
    );
    if (slot.barriers.barrierCount > 0) {
      cGroup.add(slot.barriers.group);
    }

    // 4. Traffic Signs, Speed Bumps, Roundabouts, Parking, Fuel/EV & Controls
    slot.traffic = buildTrafficDetails(
      slot.data,
      this.heightfield,
      this.surfaceMap,
      this.collisionWorld,
      this.textures,
      this.sizeMeters,
      this.satUniforms,
      this.roadSatUniforms,
      slot.bounds
    );
    if (slot.traffic.detailCount > 0) {
      cGroup.add(slot.traffic.group);
    }

    // 5. Bus Stops, Shelters, Piers, Docks, Breakwaters & Marinas
    if ((slot.data.busStops?.length ?? 0) > 0 || (slot.data.marineStructures?.length ?? 0) > 0) {
      slot.transit = buildTransitAndMarine(
        slot.data,
        this.heightfield,
        this.surfaceMap,
        this.collisionWorld,
        this.sizeMeters,
        this.satUniforms,
        this.roadSatUniforms
      );
      cGroup.add(slot.transit.group);
    }

    // 6. Landmarks, Towers, Lighthouses, Cranes, Tanks & Power Infrastructure
    if ((slot.data.landmarks?.length ?? 0) > 0 || (slot.data.powerLines?.length ?? 0) > 0) {
      slot.landmarks = buildLandmarkStructures(
        slot.data,
        this.heightfield,
        this.surfaceMap,
        this.collisionWorld,
        this.sizeMeters
      );
      cGroup.add(slot.landmarks.group);
    }

    // 7. Parks, Sports Pitches, Playgrounds, Swimming Pools, Tree Rows & Rocks
    if (
      (slot.data.sportsPitches?.length ?? 0) > 0 ||
      (slot.data.swimmingPools?.length ?? 0) > 0 ||
      (slot.data.playgrounds?.length ?? 0) > 0 ||
      (slot.data.treeRows?.length ?? 0) > 0 ||
      (slot.data.naturalFeatures?.length ?? 0) > 0
    ) {
      slot.parks = buildParksAndSports(
        slot.data,
        this.heightfield,
        this.surfaceMap,
        this.collisionWorld,
        this.sizeMeters
      );
      cGroup.add(slot.parks.group);
    }

    // 8. Urban Street Micro-Props & Named Street Signs
    slot.microProps = buildUrbanMicroProps(
      slot.data,
      this.heightfield,
      this.surfaceMap,
      this.collisionWorld,
      this.sizeMeters,
      slot.bounds
    );
    if (slot.microProps.propCount > 0) {
      cGroup.add(slot.microProps.group);
    }

    // 9. Street Props (Lamps, Signals, Benches, Hydrants, Bollards, Trash Bins, Boulders, Shrubs)
    //    PointLights are managed centrally by WorldChunkManager so total GPU PointLights stay at 4.
    slot.props = buildSceneProps(
      slot.data,
      this.heightfield,
      this.surfaceMap,
      this.collisionWorld,
      this.sizeMeters,
      this.quality,
      slot.bounds,
      false
    );
    cGroup.add(slot.props.group);

    this.builtPropsTotal +=
      (slot.props?.totalProps ?? 0) +
      (slot.traffic?.detailCount ?? 0) +
      (slot.transit?.detailCount ?? 0) +
      (slot.landmarks?.structureCount ?? 0) +
      (slot.parks?.propCount ?? 0) +
      (slot.microProps?.propCount ?? 0);

    slot.group = cGroup;
    this.group.add(cGroup);
    this.builtCount++;
  }

  /** Synchronously builds ONLY the initial view area + immediate car spawn chunk for fast startup. */
  buildInitialView(camera: THREE.PerspectiveCamera, carPos: THREE.Vector3): void {
    camera.updateMatrixWorld();
    this.projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projScreenMatrix);

    // Always build the spawn chunk immediately so car collisions & immediate surroundings are ready
    const spawnSlot = this.getSlotForPoint(carPos.x, carPos.z);
    this.buildChunk(spawnSlot);

    // Build chunks currently visible inside the initial camera view within 360m
    for (const slot of this.chunks) {
      if (slot.built) continue;
      const distCar = Math.hypot(slot.cx - carPos.x, slot.cz - carPos.z);
      if (distCar <= 360 && this.frustum.intersectsBox(slot.box)) {
        this.buildChunk(slot);
      }
    }
  }

  /**
   * Per-frame frustum culling, tiered distance LOD, and lazy 1-chunk-per-frame streaming
   * for newly viewed areas. Returns true if a new chunk was built this frame.
   */
  update(
    camera: THREE.PerspectiveCamera,
    carPos: THREE.Vector3,
    elapsed: number,
    nightFactor: number
  ): boolean {
    camera.updateMatrixWorld();
    this.projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projScreenMatrix);

    // Adapt view distances smoothly between ground driving cameras and high-altitude City View
    const camAlt = Math.max(0, camera.position.y - carPos.y);
    const isAerial = camAlt > 35;
    const viewDist = isAerial ? THREE.MathUtils.clamp(camAlt * 2.5 + 180, 420, 1200) : 390;
    const detailDist = isAerial ? THREE.MathUtils.clamp(camAlt * 1.85 + 130, 320, 820) : 275;
    const microDist = isAerial ? (camAlt < 115 ? 190 : 0) : 165;

    let builtThisFrame = false;
    let visibleCount = 0;
    const unbuiltQueue: Array<{ slot: ChunkSlot; priority: number }> = [];
    const nearestLamps: Array<{ distSq: number; pos: THREE.Vector3 }> = [];

    for (const slot of this.chunks) {
      const distCar = Math.hypot(slot.cx - carPos.x, slot.cz - carPos.z);
      const distCam = Math.hypot(slot.cx - camera.position.x, slot.cz - camera.position.z);
      const minDist = Math.min(distCar, distCam);
      const inFrustum = this.frustum.intersectsBox(slot.box);
      const shouldBeActive = (inFrustum && minDist <= viewDist) || distCar <= 135;

      if (!slot.built) {
        if (shouldBeActive) {
          // Prioritize car collision chunk first, then closest visible chunks
          unbuiltQueue.push({ slot, priority: distCar <= 135 ? distCar - 500 : minDist });
        }
        continue;
      }

      const visible = inFrustum && minDist <= viewDist;
      if (slot.group) {
        slot.group.visible = visible;
      }
      if (!visible) continue;

      visibleCount++;
      const showDetails = minDist <= detailDist;
      const showMicro = minDist <= microDist;

      // Tiered LOD visibility inside the visible chunk
      if (slot.buildings) {
        slot.buildings.roofDetails.visible = showDetails;
        slot.buildings.setNightEmissive(nightFactor);
      }
      if (slot.veg) {
        slot.veg.group.visible = showDetails;
        if (slot.veg.grassMesh) {
          slot.veg.grassMesh.visible = showMicro;
        }
        if (showDetails) slot.veg.update(elapsed);
      }
      if (slot.barriers) {
        slot.barriers.group.visible = showDetails;
      }
      if (slot.traffic) {
        slot.traffic.group.visible = showDetails;
        if (showDetails) slot.traffic.update(elapsed, nightFactor);
      }
      if (slot.transit) {
        slot.transit.group.visible = showDetails;
        if (showDetails) slot.transit.update(elapsed, nightFactor);
      }
      if (slot.landmarks) {
        slot.landmarks.update(elapsed, nightFactor);
      }
      if (slot.parks) {
        slot.parks.group.visible = showDetails;
        if (showDetails) slot.parks.update(elapsed, nightFactor);
      }
      if (slot.microProps) {
        slot.microProps.group.visible = showMicro;
        if (showMicro) slot.microProps.update(elapsed, nightFactor);
      }
      if (slot.props) {
        slot.props.group.visible = showMicro;
        if (showMicro) {
          slot.props.update(elapsed, nightFactor, carPos);
          if (nightFactor >= 0.12) {
            for (const lp of slot.props.lampPositions) {
              const dSq = (lp.x - carPos.x) ** 2 + (lp.z - carPos.z) ** 2;
              if (dSq < 110 * 110) nearestLamps.push({ distSq: dSq, pos: lp });
            }
          }
        }
      }
    }

    // Time-sliced lazy build: build at most 1 newly-viewed chunk per frame (2 when zoomed high in City View)
    if (unbuiltQueue.length > 0) {
      unbuiltQueue.sort((a, b) => a.priority - b.priority);
      const budget = isAerial && camAlt > 110 ? 2 : 1;
      for (let i = 0; i < Math.min(budget, unbuiltQueue.length); i++) {
        this.buildChunk(unbuiltQueue[i].slot);
        builtThisFrame = true;
      }
    }

    // Update shared 4-PointLight street lamp pool for night driving
    if (nightFactor < 0.12 || nearestLamps.length === 0) {
      for (const pl of this.activeLampLights) pl.intensity = 0;
    } else {
      nearestLamps.sort((a, b) => a.distSq - b.distSq);
      for (let i = 0; i < this.activeLampLights.length; i++) {
        const pl = this.activeLampLights[i];
        if (i < nearestLamps.length) {
          pl.position.copy(nearestLamps[i].pos);
          pl.intensity = nightFactor * 28;
        } else {
          pl.intensity = 0;
        }
      }
    }

    this.visibleCount = visibleCount;
    return builtThisFrame;
  }

  getStats(): ChunkStats {
    return {
      builtChunks: this.builtCount,
      totalChunks: this.chunks.length,
      visibleChunks: this.visibleCount,
      trees: this.builtTreesTotal,
      props: this.builtPropsTotal,
    };
  }

  dispose(): void {
    for (const slot of this.chunks) {
      slot.buildings?.dispose();
      slot.veg?.dispose();
      slot.barriers?.dispose();
      slot.traffic?.dispose();
      slot.transit?.dispose();
      slot.landmarks?.dispose();
      slot.parks?.dispose();
      slot.microProps?.dispose();
      slot.props?.dispose();
    }
    this.chunks = [];
  }
}
