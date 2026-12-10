import * as THREE from 'three';
import { CrossingData, RoadSegmentData, TurningCircleData, Vec2 } from '../core/types';
import { Heightfield } from '../map/ElevationLoader';
import { ProceduralTextures } from './ProceduralTextures';
import { WorldSurfaceMap } from './RoadMask';
import { DetectedRoundabout, detectAllRoundabouts } from './RoundaboutDetector';
import { patchMaterialWithWorldSatellite, SatelliteProjectionUniforms } from './SatelliteProjection';
import { clamp, distToSegmentSq } from '../utils/math';

export interface RoadBuildResult {
  group: THREE.Group;
  spawnPoint: { x: number; y: number; z: number; yaw: number };
  dispose: () => void;
}

interface RibbonBuffers {
  pos: number[];
  norm: number[];
  uv: number[];
  idx: number[];
}

function createBuffers(): RibbonBuffers {
  return { pos: [], norm: [], uv: [], idx: [] };
}

function resamplePolyline(pts: Vec2[], maxStep = 3.0): Vec2[] {
  if (pts.length < 2) return pts;
  const out: Vec2[] = [pts[0]];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const dist = Math.hypot(b.x - a.x, b.z - a.z);
    const steps = Math.max(1, Math.ceil(dist / maxStep));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      out.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
    }
  }
  return out;
}

/**
 * Clips a road polyline cleanly against the exact square terrain boundary [-bound, +bound]
 * using Liang-Barsky segment clipping so roads never extend past the terrain mesh into empty space.
 */
function clipPolylineToBounds(pts: Vec2[], bound: number): Vec2[][] {
  if (pts.length < 2) return [];
  const pieces: Vec2[][] = [];
  let current: Vec2[] = [];

  const clipSegment = (ax: number, az: number, bx: number, bz: number): [Vec2, Vec2] | null => {
    const dx = bx - ax;
    const dz = bz - az;
    let t0 = 0;
    let t1 = 1;
    const checks: Array<[number, number]> = [
      [-dx, ax + bound],
      [dx, bound - ax],
      [-dz, az + bound],
      [dz, bound - az],
    ];
    for (const [p, q] of checks) {
      if (Math.abs(p) < 1e-9) {
        if (q < 0) return null;
      } else {
        const r = q / p;
        if (p < 0) {
          if (r > t1) return null;
          if (r > t0) t0 = r;
        } else {
          if (r < t0) return null;
          if (r < t1) t1 = r;
        }
      }
    }
    if (t1 <= t0 + 1e-6) return null;
    return [
      { x: ax + dx * t0, z: az + dz * t0 },
      { x: ax + dx * t1, z: az + dz * t1 },
    ];
  };

  for (let i = 0; i < pts.length - 1; i++) {
    const clipped = clipSegment(pts[i].x, pts[i].z, pts[i + 1].x, pts[i + 1].z);
    if (!clipped) {
      if (current.length >= 2) pieces.push(current);
      current = [];
      continue;
    }
    const [p0, p1] = clipped;
    if (current.length === 0) {
      current.push(p0, p1);
    } else {
      const prev = current[current.length - 1];
      if (Math.hypot(prev.x - p0.x, prev.z - p0.z) < 0.05) {
        current.push(p1);
      } else {
        if (current.length >= 2) pieces.push(current);
        current = [p0, p1];
      }
    }
  }
  if (current.length >= 2) pieces.push(current);
  return pieces;
}

const ROAD_Y_OFFSET = 0.16;
const SIDEWALK_CURB_HEIGHT = 0.3; // Exact 30cm higher than road surface

export function buildRoadNetwork(
  roads: RoadSegmentData[],
  heightfield: Heightfield,
  textures: ProceduralTextures,
  surfaceMap?: WorldSurfaceMap,
  crossings: CrossingData[] = [],
  turningCircles: TurningCircleData[] = [],
  satUniforms?: SatelliteProjectionUniforms,
  roadSatUniforms?: SatelliteProjectionUniforms
): RoadBuildResult {
  const group = new THREE.Group();
  group.name = 'RoadNetwork';

  const asphaltBuf = createBuffers();
  const sidewalkBuf = createBuffers();
  const curbBuf = createBuffers();
  const lineBuf = createBuffers();

  // Detect both OSM-tagged and untagged geometric roundabouts so they render as smooth 3D circles
  const roundabouts = detectAllRoundabouts(roads);
  const roundaboutRoadIds = new Set<string>();
  for (const rb of roundabouts) {
    for (const id of rb.roadIds) roundaboutRoadIds.add(id);
  }

  // Precompute AABBs for exact analytical sidewalk-vs-other-road clipping (zero 2m raster holes!)
  const drivableRoads = roads.filter(
    (r) => r.type !== 'footway' && r.type !== 'track' && r.points.length >= 2
  );
  const drivableBoxes = drivableRoads.map((r) => {
    const pad = r.width * 0.5 + 1.0;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of r.points) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }
    return { minX: minX - pad, maxX: maxX + pad, minZ: minZ - pad, maxZ: maxZ + pad };
  });

  const isPointClippedForSidewalk = (x: number, z: number, ownRoadId: string): boolean => {
    // 1. Never draw sidewalks inside any roundabout's asphalt ring or central island!
    for (const rb of roundabouts) {
      const distSq = (x - rb.cx) ** 2 + (z - rb.cz) ** 2;
      if (distSq < (rb.outerRadius + 0.35) ** 2) return true;
    }
    // 2. Clip strictly against OTHER drivable roads (never against own road -> zero jagged holes!)
    for (let i = 0; i < drivableRoads.length; i++) {
      const other = drivableRoads[i];
      if (other.id === ownRoadId) continue;
      const box = drivableBoxes[i];
      if (x < box.minX || x > box.maxX || z < box.minZ || z > box.maxZ) continue;
      const halfOtherSq = (other.width * 0.5 + 0.25) ** 2;
      for (let s = 0; s < other.points.length - 1; s++) {
        const a = other.points[s];
        const b = other.points[s + 1];
        if (distToSegmentSq(x, z, a.x, a.z, b.x, b.z).distSq < halfOtherSq) {
          return true;
        }
      }
    }
    return false;
  };
  void surfaceMap;

  let bestSpawn: { x: number; y: number; z: number; yaw: number; score: number } = {
    x: 0,
    y: heightfield.getHeight(0, 0),
    z: 0,
    yaw: 0,
    score: -Infinity,
  };

  const worldHalfBound = heightfield.sizeMeters * 0.5 - 0.6;

  // Render every detected roundabout (inside terrain bounds) as a silky-smooth terrain-conforming 3D circular ring!
  for (const rb of roundabouts) {
    if (Math.abs(rb.cx) > worldHalfBound - rb.outerRadius || Math.abs(rb.cz) > worldHalfBound - rb.outerRadius) {
      continue;
    }
    appendSmoothRoundaboutRing(asphaltBuf, lineBuf, rb, ROAD_Y_OFFSET + 0.004, heightfield);
  }

  for (const road of roads) {
    if (road.points.length < 2) continue;
    const isFootway = road.type === 'footway' || road.type === 'track';
    const isRoundaboutWay = roundaboutRoadIds.has(road.id);
    if (isRoundaboutWay) continue;

    // Clip every road cleanly to the terrain mesh bounds so highways never float past the edge of the map!
    const clippedPieces = clipPolylineToBounds(road.points, worldHalfBound);
    if (clippedPieces.length === 0) continue;

    const halfW = road.width * 0.5;
    const targetBuf = isFootway ? sidewalkBuf : asphaltBuf;
    const roadOffsetY = isFootway ? 0.14 : ROAD_Y_OFFSET;

    for (const piece of clippedPieces) {
      // Finer 1.6m resampling eliminates polygon notches on curves and makes sidewalk clipping crisp!
      const pts = resamplePolyline(piece, isFootway ? 2.4 : 1.6);
      if (pts.length < 2) continue;

      if (!isFootway) {
        const midIdx = Math.floor(pts.length / 2);
        const p0 = pts[Math.max(0, midIdx - 1)];
        const p1 = pts[Math.min(pts.length - 1, midIdx)];
        const distCenter = Math.hypot(p0.x, p0.z);
        const priority =
          road.type === 'primary' || road.type === 'secondary'
            ? 200
            : road.type === 'tertiary' || road.type === 'residential'
              ? 140
              : 60;
        const score = priority - distCenter * 0.5 + road.width * 4;
        if (score > bestSpawn.score && distCenter < 280) {
          const yaw = Math.atan2(p1.x - p0.x, p1.z - p0.z);
          // On 4+ lane two-way roads with a 1m center concrete barrier, spawn in the right driving lane
          let spawnX = p0.x;
          let spawnZ = p0.z;
          if (!road.oneway && road.lanes >= 4 && !road.isRoundabout) {
            const sdx = p1.x - p0.x;
            const sdz = p1.z - p0.z;
            const sLen = Math.hypot(sdx, sdz) || 1;
            const rightX = sdz / sLen;
            const rightZ = -sdx / sLen;
            spawnX += rightX * (road.width * 0.25);
            spawnZ += rightZ * (road.width * 0.25);
          }
          bestSpawn = {
            x: spawnX,
            y: heightfield.getHeight(spawnX, spawnZ) + ROAD_Y_OFFSET + 0.05,
            z: spawnZ,
            yaw,
            score,
          };
        }
      }

      // Terrain-conforming asphalt surface (multi-column cross-section -> zero floating edges on hills!)
      appendTerrainRoadStrip(targetBuf, pts, -halfW, halfW, roadOffsetY, heightfield);
      if (!isFootway && pts.length >= 2) {
        const capR = Math.min(halfW, 6.5);
        appendTerrainDisc(asphaltBuf, pts[0].x, pts[0].z, capR, roadOffsetY, heightfield, 14);
        appendTerrainDisc(asphaltBuf, pts[pts.length - 1].x, pts[pts.length - 1].z, capR, roadOffsetY, heightfield, 14);
      }

      // Solid 30cm raised concrete sidewalks conforming to local terrain on slopes + closed 3D curb end-caps!
      if (!isFootway) {
        const swTopOffset = roadOffsetY + SIDEWALK_CURB_HEIGHT; // exactly +0.30m above road!
        if (road.sidewalkLeft) {
          appendSolidSidewalk(
            sidewalkBuf,
            curbBuf,
            pts,
            halfW,
            halfW + road.sidewalkWidth,
            roadOffsetY,
            swTopOffset,
            heightfield,
            (x, z) => isPointClippedForSidewalk(x, z, road.id)
          );
        }
        if (road.sidewalkRight) {
          appendSolidSidewalk(
            sidewalkBuf,
            curbBuf,
            pts,
            -halfW - road.sidewalkWidth,
            -halfW,
            roadOffsetY,
            swTopOffset,
            heightfield,
            (x, z) => isPointClippedForSidewalk(x, z, road.id)
          );
        }
      }

      // Narrow neighbourhood lanes have no painted centre line
      const unmarkedLane = (road.type === 'residential' || road.type === 'service') && road.width < 6.0;
      if (!isFootway && road.width >= 5.0 && !unmarkedLane) {
        const skipInsideRoundabout = (x: number, z: number): boolean => {
          for (const rb of roundabouts) {
            if ((x - rb.cx) ** 2 + (z - rb.cz) ** 2 < (rb.outerRadius + 0.4) ** 2) return true;
          }
          return false;
        };
        if (!road.oneway && road.lanes >= 4 && !road.isRoundabout) {
          // Divided 2+2 road: paint dashed lane dividers on each side of the 1m concrete median
          appendDashedLine(lineBuf, pts, roadOffsetY + 0.028, heightfield, road.width * 0.25, skipInsideRoundabout);
          appendDashedLine(lineBuf, pts, roadOffsetY + 0.028, heightfield, -road.width * 0.25, skipInsideRoundabout);
        } else if (road.lanes >= 3 && road.oneway) {
          // Wide 3+ lane one-way highway: paint 2 dashed lane dividers
          appendDashedLine(lineBuf, pts, roadOffsetY + 0.028, heightfield, road.width / 6, skipInsideRoundabout);
          appendDashedLine(lineBuf, pts, roadOffsetY + 0.028, heightfield, -road.width / 6, skipInsideRoundabout);
        } else {
          appendDashedLine(lineBuf, pts, roadOffsetY + 0.028, heightfield, 0, skipInsideRoundabout);
        }
      }
    }
  }

  // Render real OSM pedestrian crossings (replaces synthetic intersection crosswalks)
  appendOsmCrossings(lineBuf, roads, crossings, ROAD_Y_OFFSET + 0.025, heightfield);

  // Render OSM turning circles & mini-roundabout pads
  appendTurningCircles(asphaltBuf, lineBuf, roads, turningCircles, ROAD_Y_OFFSET + 0.005, heightfield);

  const asphaltMat = new THREE.MeshStandardMaterial({
    map: textures.asphaltMap,
    roughnessMap: textures.asphaltRoughness,
    bumpMap: textures.asphaltBump,
    bumpScale: 0.06,
    roughness: 0.96,
    metalness: 0.0,
    envMapIntensity: 0.22,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });

  const sidewalkMat = new THREE.MeshStandardMaterial({
    map: textures.sidewalkMap,
    bumpMap: textures.sidewalkBump,
    bumpScale: 0.06,
    color: '#b4bcc6',
    roughness: 0.94,
    metalness: 0.0,
    envMapIntensity: 0.25,
  });

  const curbMat = new THREE.MeshStandardMaterial({
    color: '#88919c',
    roughness: 0.94,
    metalness: 0.0,
    envMapIntensity: 0.25,
  });

  const lineMat = new THREE.MeshStandardMaterial({
    color: '#e6ebf0',
    roughness: 0.9,
    metalness: 0.0,
    envMapIntensity: 0.25,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });

  // Sidewalks & curbs follow the main "Project Satellite on All Meshes" toggle;
  // asphalt roads & markings follow the independent "Project Satellite on Roads" checkbox
  if (satUniforms) {
    patchMaterialWithWorldSatellite(sidewalkMat, satUniforms, 0.96);
    patchMaterialWithWorldSatellite(curbMat, satUniforms, 0.9);
  }
  if (roadSatUniforms) {
    patchMaterialWithWorldSatellite(asphaltMat, roadSatUniforms, 0.96);
    patchMaterialWithWorldSatellite(lineMat, roadSatUniforms, 0.65);
  }

  const addBufMesh = (buf: RibbonBuffers, mat: THREE.Material, name: string, castShadow = false) => {
    if (buf.idx.length === 0) return;
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(buf.pos, 3));
    geom.setAttribute('normal', new THREE.Float32BufferAttribute(buf.norm, 3));
    geom.setAttribute('uv', new THREE.Float32BufferAttribute(buf.uv, 2));
    geom.setIndex(buf.idx);
    const mesh = new THREE.Mesh(geom, mat);
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    mesh.name = name;
    group.add(mesh);
  };

  addBufMesh(asphaltBuf, asphaltMat, 'AsphaltRoads', false);
  addBufMesh(sidewalkBuf, sidewalkMat, 'Sidewalks', true);
  addBufMesh(curbBuf, curbMat, 'RoadCurbs', true);
  addBufMesh(lineBuf, lineMat, 'RoadMarkings', false);

  return {
    group,
    spawnPoint: { x: bestSpawn.x, y: bestSpawn.y, z: bestSpawn.z, yaw: bestSpawn.yaw },
    dispose() {
      group.traverse((obj) => {
        if (obj instanceof THREE.Mesh) obj.geometry.dispose();
      });
      asphaltMat.dispose();
      sidewalkMat.dispose();
      curbMat.dispose();
      lineMat.dispose();
    },
  };
}

/** Computes miter-corrected left normals along a polyline so road widths stay uniform around bends. */
function computeMiterNormals(pts: Vec2[]): Array<{ nx: number; nz: number }> {
  const n = pts.length;
  const out: Array<{ nx: number; nz: number }> = new Array(n);
  for (let i = 0; i < n; i++) {
    const hasPrev = i > 0;
    const hasNext = i < n - 1;
    let n1x = 0, n1z = 0;
    let n2x = 0, n2z = 0;

    if (hasPrev) {
      const dx = pts[i].x - pts[i - 1].x;
      const dz = pts[i].z - pts[i - 1].z;
      const l = Math.hypot(dx, dz) || 1;
      n1x = -dz / l;
      n1z = dx / l;
    }
    if (hasNext) {
      const dx = pts[i + 1].x - pts[i].x;
      const dz = pts[i + 1].z - pts[i].z;
      const l = Math.hypot(dx, dz) || 1;
      n2x = -dz / l;
      n2z = dx / l;
    }

    if (hasPrev && hasNext) {
      const bx = n1x + n2x;
      const bz = n1z + n2z;
      const bl = Math.hypot(bx, bz);
      if (bl < 0.05) {
        out[i] = { nx: n2x, nz: n2z };
      } else {
        const ux = bx / bl;
        const uz = bz / bl;
        const cosHalf = ux * n2x + uz * n2z;
        const miter = clamp(1 / Math.max(0.5, cosHalf), 1.0, 1.38);
        out[i] = { nx: ux * miter, nz: uz * miter };
      }
    } else if (hasNext) {
      out[i] = { nx: n2x, nz: n2z };
    } else {
      out[i] = { nx: n1x, nz: n1z };
    }
  }
  return out;
}

/**
 * Builds a smooth 48-segment, 3-radial-band terrain-conforming circular asphalt ring
 * and crisp circular dashed lane markings that hug inclined hills seamlessly.
 */
function appendSmoothRoundaboutRing(
  asphaltBuf: RibbonBuffers,
  lineBuf: RibbonBuffers,
  rb: DetectedRoundabout,
  yOffset: number,
  heightfield: Heightfield
): void {
  const segs = 48;
  const radialBands = 3;
  const innerR = Math.max(0.8, rb.innerRadius - 0.15);
  const outerR = rb.outerRadius + 0.25;
  const midR = (innerR + outerR) * 0.5;
  const ringBase = asphaltBuf.pos.length / 3;
  const stride = radialBands + 1;

  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const arcDist = a * midR;

    for (let r = 0; r <= radialBands; r++) {
      const frac = r / radialBands;
      const rad = innerR + (outerR - innerR) * frac;
      const px = rb.cx + ca * rad;
      const pz = rb.cz + sa * rad;
      const py = heightfield.getHeight(px, pz) + yOffset;
      const n = heightfield.getNormal(px, pz);

      asphaltBuf.pos.push(px, py, pz);
      asphaltBuf.norm.push(n.nx, n.ny, n.nz);
      asphaltBuf.uv.push((rad - innerR) * 0.42, arcDist * 0.42);
    }

    if (i < segs) {
      for (let r = 0; r < radialBands; r++) {
        const v00 = ringBase + i * stride + r;
        const v01 = v00 + 1;
        const v10 = v00 + stride;
        const v11 = v10 + 1;
        // Verified upward +Y winding: (+T) x (+R) = +Y
        asphaltBuf.idx.push(v00, v10, v01, v01, v10, v11);
      }
    }
  }

  // Smooth circular dashed lane markings conforming to terrain height at every corner
  if (rb.roadWidth >= 6.4) {
    const dashCount = Math.max(10, Math.round((midR * Math.PI * 2) / 4.2));
    const dashHalfW = 0.095;
    for (let d = 0; d < dashCount; d++) {
      const a0 = ((d + 0.18) / dashCount) * Math.PI * 2;
      const a1 = ((d + 0.68) / dashCount) * Math.PI * 2;
      const c0 = Math.cos(a0), s0 = Math.sin(a0);
      const c1 = Math.cos(a1), s1 = Math.sin(a1);

      const x00 = rb.cx + c0 * (midR - dashHalfW), z00 = rb.cz + s0 * (midR - dashHalfW);
      const x01 = rb.cx + c0 * (midR + dashHalfW), z01 = rb.cz + s0 * (midR + dashHalfW);
      const x10 = rb.cx + c1 * (midR - dashHalfW), z10 = rb.cz + s1 * (midR - dashHalfW);
      const x11 = rb.cx + c1 * (midR + dashHalfW), z11 = rb.cz + s1 * (midR + dashHalfW);

      const y00 = heightfield.getHeight(x00, z00) + yOffset + 0.025;
      const y01 = heightfield.getHeight(x01, z01) + yOffset + 0.025;
      const y10 = heightfield.getHeight(x10, z10) + yOffset + 0.025;
      const y11 = heightfield.getHeight(x11, z11) + yOffset + 0.025;

      const v = lineBuf.pos.length / 3;
      lineBuf.pos.push(
        x00, y00, z00,
        x01, y01, z01,
        x10, y10, z10,
        x11, y11, z11
      );
      lineBuf.norm.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
      lineBuf.uv.push(0, 0, 1, 0, 0, 1, 1, 1);
      lineBuf.idx.push(v, v + 2, v + 1, v + 1, v + 2, v + 3);
    }
  }
}

/**
 * Builds a multi-column terrain-conforming road strip where every vertex samples its exact
 * local terrain elevation and normal, eliminating floating road edges on cross-slopes and
 * preventing stair-step shelves at sloped junctions & roundabouts.
 */
function appendTerrainRoadStrip(
  buf: RibbonBuffers,
  pts: Vec2[],
  offsetL: number,
  offsetR: number,
  yOffset: number,
  heightfield: Heightfield
): void {
  const baseVert = buf.pos.length / 3;
  const norms = computeMiterNormals(pts);
  const totalW = Math.abs(offsetR - offsetL);
  const cols = totalW >= 9.0 ? 4 : totalW >= 4.0 ? 3 : 2;
  const stride = cols + 1;
  let distAcc = 0;

  for (let i = 0; i < pts.length; i++) {
    if (i > 0) {
      distAcc += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    }
    const { nx, nz } = norms[i];

    for (let c = 0; c <= cols; c++) {
      const frac = c / cols;
      const off = offsetL + (offsetR - offsetL) * frac;
      const vx = pts[i].x + nx * off;
      const vz = pts[i].z + nz * off;
      const vy = heightfield.getHeight(vx, vz) + yOffset;
      const nV = heightfield.getNormal(vx, vz);

      buf.pos.push(vx, vy, vz);
      buf.norm.push(nV.nx, nV.ny, nV.nz);
      buf.uv.push((off - offsetL) * 0.42, distAcc * 0.42);
    }

    if (i < pts.length - 1) {
      for (let c = 0; c < cols; c++) {
        const a = baseVert + i * stride + c;
        const b = a + 1;
        const cc = a + stride;
        const d = cc + 1;
        // Verified upward +Y normal: (b - a) x (cc - a) = (+N) x (+F) = +Y
        buf.idx.push(a, b, cc, b, d, cc);
      }
    }
  }
}

/**
 * Builds a solid 3D raised concrete sidewalk (top slab + inner curb + deep outer retaining wall +
 * closed vertical end-caps at every intersection cut) conforming cleanly to local terrain elevation
 * on both inner and outer edges so sidewalks never float on hills.
 */
function appendSolidSidewalk(
  topBuf: RibbonBuffers,
  curbBuf: RibbonBuffers,
  pts: Vec2[],
  offsetL: number,
  offsetR: number,
  roadOffsetY: number,
  swTopOffset: number,
  heightfield: Heightfield,
  isClipped: (x: number, z: number) => boolean
): void {
  const n = pts.length;
  if (n < 2) return;
  const norms = computeMiterNormals(pts);
  const segCount = n - 1;
  const segVisible: boolean[] = new Array(segCount);

  // Evaluate shared visibility for each 1.6m segment using 3 sample points across the sidewalk strip
  const midOff = (offsetL + offsetR) * 0.5;
  const innerOff = offsetL + (offsetR - offsetL) * 0.25;
  const outerOff = offsetL + (offsetR - offsetL) * 0.75;

  for (let i = 0; i < segCount; i++) {
    const mx = (pts[i].x + pts[i + 1].x) * 0.5;
    const mz = (pts[i].z + pts[i + 1].z) * 0.5;
    const nx = (norms[i].nx + norms[i + 1].nx) * 0.5;
    const nz = (norms[i].nz + norms[i + 1].nz) * 0.5;
    segVisible[i] =
      !isClipped(mx + nx * midOff, mz + nz * midOff) &&
      !isClipped(mx + nx * innerOff, mz + nz * innerOff) &&
      !isClipped(mx + nx * outerOff, mz + nz * outerOff);
  }

  // Smooth out isolated 1-segment slivers (< 1.8m) so no tiny floating sidewalk blocks appear at junctions
  for (let i = 0; i < segCount; i++) {
    const prev = i > 0 ? segVisible[i - 1] : false;
    const next = i < segCount - 1 ? segVisible[i + 1] : false;
    if (segVisible[i] && !prev && !next) {
      segVisible[i] = false;
    }
  }

  // Precompute terrain-conforming top/bottom corner positions per station
  const lxArr = new Float64Array(n);
  const lzArr = new Float64Array(n);
  const rxArr = new Float64Array(n);
  const rzArr = new Float64Array(n);
  const yTopLArr = new Float64Array(n);
  const yTopRArr = new Float64Array(n);
  const yBotLArr = new Float64Array(n);
  const yBotRArr = new Float64Array(n);
  const distArr = new Float64Array(n);
  const isLeftSide = offsetL >= 0;

  let distAcc = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0) distAcc += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    distArr[i] = distAcc;
    const { nx, nz } = norms[i];
    const lx = pts[i].x + nx * offsetL;
    const lz = pts[i].z + nz * offsetL;
    const rx = pts[i].x + nx * offsetR;
    const rz = pts[i].z + nz * offsetR;
    lxArr[i] = lx;
    lzArr[i] = lz;
    rxArr[i] = rx;
    rzArr[i] = rz;

    const hL = heightfield.getHeight(lx, lz);
    const hR = heightfield.getHeight(rx, rz);
    const hMin = Math.min(hL, hR);

    yTopLArr[i] = hL + swTopOffset;
    yTopRArr[i] = hR + swTopOffset;
    yBotLArr[i] = isLeftSide ? hL + roadOffsetY - 0.08 : hMin + roadOffsetY - 0.65;
    yBotRArr[i] = isLeftSide ? hMin + roadOffsetY - 0.65 : hR + roadOffsetY - 0.08;
  }

  const pushQuad = (
    buf: RibbonBuffers,
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    p3: [number, number, number],
    normal: [number, number, number],
    uv0: [number, number],
    uv1: [number, number],
    uv2: [number, number],
    uv3: [number, number]
  ) => {
    const v = buf.pos.length / 3;
    buf.pos.push(...p0, ...p1, ...p2, ...p3);
    buf.norm.push(...normal, ...normal, ...normal, ...normal);
    buf.uv.push(...uv0, ...uv1, ...uv2, ...uv3);
    buf.idx.push(v, v + 1, v + 2, v, v + 2, v + 3);
  };

  const swW = Math.abs(offsetR - offsetL);

  for (let i = 0; i < segCount; i++) {
    if (!segVisible[i]) continue;
    const j = i + 1;

    const u0 = distArr[i] * 0.42;
    const u1 = distArr[j] * 0.42;

    const lTop0: [number, number, number] = [lxArr[i], yTopLArr[i], lzArr[i]];
    const rTop0: [number, number, number] = [rxArr[i], yTopRArr[i], rzArr[i]];
    const rTop1: [number, number, number] = [rxArr[j], yTopRArr[j], rzArr[j]];
    const lTop1: [number, number, number] = [lxArr[j], yTopLArr[j], lzArr[j]];

    pushQuad(topBuf, lTop0, rTop0, rTop1, lTop1, [0, 1, 0], [0, u0], [swW * 0.42, u0], [swW * 0.42, u1], [0, u1]);

    const sdx = pts[j].x - pts[i].x;
    const sdz = pts[j].z - pts[i].z;
    const sLen = Math.hypot(sdx, sdz) || 1;
    const ux = sdx / sLen;
    const uz = sdz / sLen;
    const nx = -uz;
    const nz = ux;

    const lBot0: [number, number, number] = [lxArr[i], yBotLArr[i], lzArr[i]];
    const lBot1: [number, number, number] = [lxArr[j], yBotLArr[j], lzArr[j]];
    const rBot0: [number, number, number] = [rxArr[i], yBotRArr[i], rzArr[i]];
    const rBot1: [number, number, number] = [rxArr[j], yBotRArr[j], rzArr[j]];

    pushQuad(curbBuf, lBot0, lTop0, lTop1, lBot1, [-nx, 0, -nz], [u0, 0], [u0, 1], [u1, 1], [u1, 0]);
    pushQuad(curbBuf, rBot0, rBot1, rTop1, rTop0, [nx, 0, nz], [u0, 0], [u1, 0], [u1, 1], [u0, 1]);

    if (i === 0 || !segVisible[i - 1]) {
      pushQuad(curbBuf, lBot0, rBot0, rTop0, lTop0, [-ux, 0, -uz], [0, 0], [1, 0], [1, 1], [0, 1]);
    }
    if (i === segCount - 1 || !segVisible[i + 1]) {
      pushQuad(curbBuf, lBot1, lTop1, rTop1, rBot1, [ux, 0, uz], [0, 0], [0, 1], [1, 1], [1, 0]);
    }
  }
}

/**
 * Arc-length dashed lane line generator that works cleanly at any polyline resampling density
 * and conforms every dash corner to exact local terrain elevation so road lines always stay visible.
 */
function appendDashedLine(
  buf: RibbonBuffers,
  pts: Vec2[],
  yOffset: number,
  heightfield: Heightfield,
  lateralOffset = 0,
  shouldSkip?: (x: number, z: number) => boolean
): void {
  if (pts.length < 2) return;
  const norms = computeMiterNormals(pts);

  // Build offset centerline polyline along the lane divider
  const linePts: Vec2[] = new Array(pts.length);
  const cumDist = new Float64Array(pts.length);
  for (let i = 0; i < pts.length; i++) {
    linePts[i] = {
      x: pts[i].x + norms[i].nx * lateralOffset,
      z: pts[i].z + norms[i].nz * lateralOffset,
    };
    if (i > 0) {
      cumDist[i] = cumDist[i - 1] + Math.hypot(linePts[i].x - linePts[i - 1].x, linePts[i].z - linePts[i - 1].z);
    }
  }

  const totalLen = cumDist[pts.length - 1];
  if (totalLen < 2.2) return;

  const dashLen = 2.8;
  const gapLen = 3.0;
  const cycle = dashLen + gapLen;
  const dashHalfW = 0.095;

  // Helper to sample position & unit forward direction at arc distance `s`
  let segCursor = 0;
  const sampleAt = (s: number): { x: number; z: number; ux: number; uz: number } => {
    while (segCursor < pts.length - 2 && cumDist[segCursor + 1] < s) {
      segCursor++;
    }
    const s0 = cumDist[segCursor];
    const s1 = cumDist[segCursor + 1];
    const segL = Math.max(1e-5, s1 - s0);
    const t = clamp((s - s0) / segL, 0, 1);
    const a = linePts[segCursor];
    const b = linePts[segCursor + 1];
    return {
      x: a.x + (b.x - a.x) * t,
      z: a.z + (b.z - a.z) * t,
      ux: (b.x - a.x) / segL,
      uz: (b.z - a.z) / segL,
    };
  };

  for (let dStart = 1.2; dStart + 0.9 < totalLen - 0.8; dStart += cycle) {
    const dEnd = Math.min(dStart + dashLen, totalLen - 0.8);
    if (dEnd - dStart < 0.7) continue;

    // Split each dash into 2 sub-quads so dashes smoothly bend over hill crests and curves
    const dMid = (dStart + dEnd) * 0.5;
    const pA = sampleAt(dStart);
    const pM = sampleAt(dMid);
    const pB = sampleAt(dEnd);

    if (shouldSkip && (shouldSkip(pM.x, pM.z) || shouldSkip(pA.x, pA.z) || shouldSkip(pB.x, pB.z))) {
      continue;
    }

    const emitSubQuad = (
      s0: { x: number; z: number; ux: number; uz: number },
      s1: { x: number; z: number; ux: number; uz: number }
    ) => {
      const dx = s1.x - s0.x;
      const dz = s1.z - s0.z;
      const len = Math.hypot(dx, dz);
      if (len < 0.15) return;
      const nx = (-dz / len) * dashHalfW;
      const nz = (dx / len) * dashHalfW;

      const x0 = s0.x + nx, z0 = s0.z + nz;
      const x1 = s0.x - nx, z1 = s0.z - nz;
      const x2 = s1.x + nx, z2 = s1.z + nz;
      const x3 = s1.x - nx, z3 = s1.z - nz;

      const y0 = heightfield.getHeight(x0, z0) + yOffset;
      const y1 = heightfield.getHeight(x1, z1) + yOffset;
      const y2 = heightfield.getHeight(x2, z2) + yOffset;
      const y3 = heightfield.getHeight(x3, z3) + yOffset;

      const v = buf.pos.length / 3;
      buf.pos.push(x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3);
      buf.norm.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
      buf.uv.push(0, 0, 1, 0, 0, 1, 1, 1);
      buf.idx.push(v, v + 2, v + 1, v + 1, v + 2, v + 3);
    };

    emitSubQuad(pA, pM);
    emitSubQuad(pM, pB);
  }
}

/**
 * Places pedestrian zebra crosswalks strictly from real OpenStreetMap `highway=crossing` nodes,
 * snapped and oriented to the exact drivable road segment they lie on.
 */
function appendOsmCrossings(
  buf: RibbonBuffers,
  roads: RoadSegmentData[],
  crossings: CrossingData[],
  yOffset: number,
  heightfield: Heightfield
): void {
  if (crossings.length === 0) return;

  const drivableRoads = roads.filter(
    (r) => r.type !== 'footway' && r.type !== 'track' && r.points.length >= 2
  );
  if (drivableRoads.length === 0) return;

  const placed: Array<{ x: number; z: number }> = [];
  const minSpacingSq = 5.5 * 5.5;

  for (const cr of crossings) {
    let bestDistSq = 12 * 12;
    let bestRoad: RoadSegmentData | null = null;
    let bestCx = cr.x;
    let bestCz = cr.z;
    let bestUx = 1;
    let bestUz = 0;

    for (const r of drivableRoads) {
      for (let i = 0; i < r.points.length - 1; i++) {
        const a = r.points[i];
        const b = r.points[i + 1];
        const hit = distToSegmentSq(cr.x, cr.z, a.x, a.z, b.x, b.z);
        if (hit.distSq < bestDistSq) {
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const len = Math.hypot(dx, dz);
          if (len < 0.2) continue;
          bestDistSq = hit.distSq;
          bestRoad = r;
          bestCx = hit.cx;
          bestCz = hit.cz;
          bestUx = dx / len;
          bestUz = dz / len;
        }
      }
    }

    if (!bestRoad) continue;
    if (placed.some((p) => (p.x - bestCx) ** 2 + (p.z - bestCz) ** 2 < minSpacingSq)) continue;
    placed.push({ x: bestCx, z: bestCz });

    emitZebraCrosswalk(
      buf,
      bestCx,
      bestCz,
      bestUx,
      bestUz,
      bestRoad.width,
      yOffset,
      heightfield,
      !bestRoad.oneway
    );
  }
}

/** Builds circular asphalt turning-circle pads and painted mini-roundabout rings from OSM nodes. */
function appendTurningCircles(
  asphaltBuf: RibbonBuffers,
  lineBuf: RibbonBuffers,
  roads: RoadSegmentData[],
  circles: TurningCircleData[],
  yOffset: number,
  heightfield: Heightfield
): void {
  if (circles.length === 0) return;

  for (const tc of circles) {
    let radius = tc.isMiniRoundabout ? 5.6 : 6.4;
    // Scale slightly with nearest road width if available
    let bestDistSq = 10 * 10;
    for (const r of roads) {
      if (r.type === 'footway' || r.type === 'track') continue;
      for (let i = 0; i < r.points.length - 1; i++) {
        const h = distToSegmentSq(tc.x, tc.z, r.points[i].x, r.points[i].z, r.points[i + 1].x, r.points[i + 1].z);
        if (h.distSq < bestDistSq) {
          bestDistSq = h.distSq;
          radius = Math.max(4.5, r.width * (tc.isMiniRoundabout ? 0.72 : 0.88));
        }
      }
    }

    appendTerrainDisc(asphaltBuf, tc.x, tc.z, radius, yOffset, heightfield, 20);
    if (tc.isMiniRoundabout) {
      appendTerrainDisc(lineBuf, tc.x, tc.z, Math.min(2.1, radius * 0.34), yOffset + 0.025, heightfield, 18);
    }
  }
}

/**
 * Builds a circular asphalt or marking disc whose center, mid-ring, and rim vertices each conform
 * to exact local terrain elevation, eliminating floating flat discs on hills.
 */
function appendTerrainDisc(
  buf: RibbonBuffers,
  cx: number,
  cz: number,
  radius: number,
  yOffset: number,
  heightfield: Heightfield,
  segments = 20
): void {
  const centerIdx = buf.pos.length / 3;
  const cy = heightfield.getHeight(cx, cz) + yOffset;
  const cn = heightfield.getNormal(cx, cz);
  buf.pos.push(cx, cy, cz);
  buf.norm.push(cn.nx, cn.ny, cn.nz);
  buf.uv.push(0.5, 0.5);

  const ringFracs = radius > 3.2 ? [0.55, 1.0] : [1.0];
  const ringStarts: number[] = [];

  for (const frac of ringFracs) {
    ringStarts.push(buf.pos.length / 3);
    const rad = radius * frac;
    for (let i = 0; i <= segments; i++) {
      const a = (i / segments) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const px = cx + ca * rad;
      const pz = cz + sa * rad;
      const py = heightfield.getHeight(px, pz) + yOffset;
      const pn = heightfield.getNormal(px, pz);
      buf.pos.push(px, py, pz);
      buf.norm.push(pn.nx, pn.ny, pn.nz);
      buf.uv.push(0.5 + ca * 0.5 * frac, 0.5 + sa * 0.5 * frac);
    }
  }

  // Center fan -> first ring (upward +Y winding: center -> next -> curr)
  const r0 = ringStarts[0];
  for (let i = 0; i < segments; i++) {
    buf.idx.push(centerIdx, r0 + i + 1, r0 + i);
  }
  // Subsequent concentric rings (+T x +R = +Y upward)
  for (let r = 1; r < ringStarts.length; r++) {
    const prev = ringStarts[r - 1];
    const curr = ringStarts[r];
    for (let i = 0; i < segments; i++) {
      const a0 = prev + i;
      const a1 = prev + i + 1;
      const b0 = curr + i;
      const b1 = curr + i + 1;
      buf.idx.push(a0, a1, b0, b0, a1, b1);
    }
  }
}

function emitZebraCrosswalk(
  buf: RibbonBuffers,
  cx: number,
  cz: number,
  ux: number,
  uz: number,
  roadW: number,
  yOffset: number,
  heightfield: Heightfield,
  bothStopBars = true
): void {
  const nx = -uz;
  const nz = ux;
  const usableHalf = Math.max(1.5, roadW * 0.5 - 0.5);
  const stripeStep = 0.9;
  const stripeHalfW = 0.22;
  const halfLen = 1.25;
  const count = Math.max(2, Math.floor((usableHalf * 2) / stripeStep));

  const pushQuad = (qx: number, qz: number, hwLateral: number, hlAlong: number) => {
    const v = buf.pos.length / 3;
    const p0x = qx - nx * hwLateral - ux * hlAlong;
    const p0z = qz - nz * hwLateral - uz * hlAlong;
    const p1x = qx + nx * hwLateral - ux * hlAlong;
    const p1z = qz + nz * hwLateral - uz * hlAlong;
    const p2x = qx - nx * hwLateral + ux * hlAlong;
    const p2z = qz - nz * hwLateral + uz * hlAlong;
    const p3x = qx + nx * hwLateral + ux * hlAlong;
    const p3z = qz + nz * hwLateral + uz * hlAlong;

    const y0 = heightfield.getHeight(p0x, p0z) + yOffset;
    const y1 = heightfield.getHeight(p1x, p1z) + yOffset;
    const y2 = heightfield.getHeight(p2x, p2z) + yOffset;
    const y3 = heightfield.getHeight(p3x, p3z) + yOffset;

    buf.pos.push(p0x, y0, p0z, p1x, y1, p1z, p2x, y2, p2z, p3x, y3, p3z);
    buf.norm.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
    buf.uv.push(0, 0, 1, 0, 0, 1, 1, 1);
    // Outward +Y winding: (p1-p0)=+N, (p2-p0)=+U -> (+N) x (+U) = +Y, so use (0, 1, 2, 1, 3, 2)
    buf.idx.push(v, v + 1, v + 2, v + 1, v + 3, v + 2);
  };

  for (let s = 0; s < count; s++) {
    const lat = -usableHalf + (s + 0.5) * ((usableHalf * 2) / count);
    pushQuad(cx + nx * lat, cz + nz * lat, stripeHalfW, halfLen);
  }

  // Stop bar(s) 0.9m before the crosswalk (split into 3 spans across road width so stop bars hug slopes!)
  const stopDist = halfLen + 0.9;
  const spans = 3;
  const spanHalfW = usableHalf / spans;
  for (let s = 0; s < spans; s++) {
    const lat = -usableHalf + (s + 0.5) * (spanHalfW * 2);
    pushQuad(cx - ux * stopDist + nx * lat, cz - uz * stopDist + nz * lat, spanHalfW, 0.16);
    if (bothStopBars) {
      pushQuad(cx + ux * stopDist + nx * lat, cz + uz * stopDist + nz * lat, spanHalfW, 0.16);
    }
  }
}
