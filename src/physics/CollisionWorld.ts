import { Vec2 } from '../core/types';
import { clamp, distToSegmentSq, pointInPolygon } from '../utils/math';

export interface CircleCollider {
  kind: 'tree' | 'prop';
  x: number;
  z: number;
  radius: number;
  label: string;
}

export interface PolygonCollider {
  id: string;
  outer: Vec2[];
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface CollisionHit {
  pushX: number;
  pushZ: number;
  normalX: number;
  normalZ: number;
  kind: 'building' | 'tree' | 'prop' | 'boundary';
}

/** Spatial-hash 2D collision world for buildings (exact polygon footprints), trees, props, and world bounds. */
export class CollisionWorld {
  private readonly cellSize = 24;
  private readonly halfBound: number;
  private circleGrid = new Map<string, CircleCollider[]>();
  private polyGrid = new Map<string, PolygonCollider[]>();
  private allPolys: PolygonCollider[] = [];
  /** Moving colliders (live traffic) replaced every frame; kept as a flat list because it is small. */
  private dynamicCircles: CircleCollider[] = [];

  constructor(worldSizeMeters: number) {
    this.halfBound = worldSizeMeters * 0.5 - 6;
  }

  private cellKey(cx: number, cz: number): string {
    return `${cx},${cz}`;
  }

  addCircle(collider: CircleCollider): void {
    const minCx = Math.floor((collider.x - collider.radius) / this.cellSize);
    const maxCx = Math.floor((collider.x + collider.radius) / this.cellSize);
    const minCz = Math.floor((collider.z - collider.radius) / this.cellSize);
    const maxCz = Math.floor((collider.z + collider.radius) / this.cellSize);

    for (let cz = minCz; cz <= maxCz; cz++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        const key = this.cellKey(cx, cz);
        let list = this.circleGrid.get(key);
        if (!list) {
          list = [];
          this.circleGrid.set(key, list);
        }
        list.push(collider);
      }
    }
  }

  addBuildingPolygon(id: string, outer: Vec2[]): void {
    if (outer.length < 3) return;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const p of outer) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }

    const poly: PolygonCollider = { id, outer, minX, maxX, minZ, maxZ };
    this.allPolys.push(poly);

    const minCx = Math.floor(minX / this.cellSize);
    const maxCx = Math.floor(maxX / this.cellSize);
    const minCz = Math.floor(minZ / this.cellSize);
    const maxCz = Math.floor(maxZ / this.cellSize);

    for (let cz = minCz; cz <= maxCz; cz++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        const key = this.cellKey(cx, cz);
        let list = this.polyGrid.get(key);
        if (!list) {
          list = [];
          this.polyGrid.set(key, list);
        }
        list.push(poly);
      }
    }
  }

  /** Replaces the moving collider set (traffic cars near the player). */
  setDynamicCircles(list: CircleCollider[]): void {
    this.dynamicCircles = list;
  }

  /** Fast check if a point lies inside any building footprint (used for prop/tree avoidance too). */
  isInsideAnyBuilding(x: number, z: number, margin = 0): boolean {
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    const polys = this.polyGrid.get(this.cellKey(cx, cz));
    if (!polys) return false;
    for (const poly of polys) {
      if (x < poly.minX - margin || x > poly.maxX + margin || z < poly.minZ - margin || z > poly.maxZ + margin) {
        continue;
      }
      if (pointInPolygon(x, z, poly.outer)) return true;
      if (margin > 0) {
        for (let i = 0; i < poly.outer.length; i++) {
          const a = poly.outer[i];
          const b = poly.outer[(i + 1) % poly.outer.length];
          if (distToSegmentSq(x, z, a.x, a.z, b.x, b.z).distSq <= margin * margin) return true;
        }
      }
    }
    return false;
  }

  /** Resolves collisions for a vehicle represented by 2 bounding circles (front & rear axle) for crisp OBB-like car collisions. */
  resolveVehicle(
    frontX: number,
    frontZ: number,
    rearX: number,
    rearZ: number,
    axleRadius: number
  ): CollisionHit | null {
    const probes = [
      { x: frontX, z: frontZ },
      { x: rearX, z: rearZ },
    ];

    let totalPushX = 0;
    let totalPushZ = 0;
    let hitNormalX = 0;
    let hitNormalZ = 0;
    let hitKind: CollisionHit['kind'] | null = null;

    for (const probe of probes) {
      const px = probe.x + totalPushX;
      const pz = probe.z + totalPushZ;

      // World boundary walls
      if (px < -this.halfBound) {
        const pen = -this.halfBound - px;
        totalPushX += pen;
        hitNormalX = 1;
        hitNormalZ = 0;
        hitKind = 'boundary';
      } else if (px > this.halfBound) {
        const pen = this.halfBound - px;
        totalPushX += pen;
        hitNormalX = -1;
        hitNormalZ = 0;
        hitKind = 'boundary';
      }
      if (pz < -this.halfBound) {
        const pen = -this.halfBound - pz;
        totalPushZ += pen;
        hitNormalX = 0;
        hitNormalZ = 1;
        hitKind = 'boundary';
      } else if (pz > this.halfBound) {
        const pen = this.halfBound - pz;
        totalPushZ += pen;
        hitNormalX = 0;
        hitNormalZ = -1;
        hitKind = 'boundary';
      }

      const minCx = Math.floor((px - axleRadius - 1) / this.cellSize);
      const maxCx = Math.floor((px + axleRadius + 1) / this.cellSize);
      const minCz = Math.floor((pz - axleRadius - 1) / this.cellSize);
      const maxCz = Math.floor((pz + axleRadius + 1) / this.cellSize);

      for (const c of this.dynamicCircles) {
        const dx = px + totalPushX - c.x;
        const dz = pz + totalPushZ - c.z;
        const minD = axleRadius + c.radius;
        const distSq = dx * dx + dz * dz;
        if (distSq < minD * minD) {
          const dist = Math.sqrt(distSq) || 0.001;
          const nx = dx / dist;
          const nz = dz / dist;
          const pen = minD - dist;
          totalPushX += nx * pen;
          totalPushZ += nz * pen;
          hitNormalX = nx;
          hitNormalZ = nz;
          hitKind = c.kind;
        }
      }

      const seenCircles = new Set<CircleCollider>();
      const seenPolys = new Set<PolygonCollider>();

      for (let cz = minCz; cz <= maxCz; cz++) {
        for (let cx = minCx; cx <= maxCx; cx++) {
          const key = this.cellKey(cx, cz);

          const circles = this.circleGrid.get(key);
          if (circles) {
            for (const c of circles) {
              if (seenCircles.has(c)) continue;
              seenCircles.add(c);
              const dx = px + totalPushX - c.x;
              const dz = pz + totalPushZ - c.z;
              const minD = axleRadius + c.radius;
              const distSq = dx * dx + dz * dz;
              if (distSq < minD * minD) {
                const dist = Math.sqrt(distSq) || 0.001;
                const nx = dx / dist;
                const nz = dz / dist;
                const pen = minD - dist;
                totalPushX += nx * pen;
                totalPushZ += nz * pen;
                hitNormalX = nx;
                hitNormalZ = nz;
                hitKind = c.kind;
              }
            }
          }

          const polys = this.polyGrid.get(key);
          if (polys) {
            for (const poly of polys) {
              if (seenPolys.has(poly)) continue;
              seenPolys.add(poly);
              const cpx = px + totalPushX;
              const cpz = pz + totalPushZ;
              if (
                cpx < poly.minX - axleRadius ||
                cpx > poly.maxX + axleRadius ||
                cpz < poly.minZ - axleRadius ||
                cpz > poly.maxZ + axleRadius
              ) {
                continue;
              }

              // Find closest edge of polygon
              let bestDistSq = Infinity;
              let bestCx = cpx;
              let bestCz = cpz;
              const pts = poly.outer;
              for (let i = 0; i < pts.length; i++) {
                const a = pts[i];
                const b = pts[(i + 1) % pts.length];
                const res = distToSegmentSq(cpx, cpz, a.x, a.z, b.x, b.z);
                if (res.distSq < bestDistSq) {
                  bestDistSq = res.distSq;
                  bestCx = res.cx;
                  bestCz = res.cz;
                }
              }

              const inside = pointInPolygon(cpx, cpz, pts);
              if (inside || bestDistSq < axleRadius * axleRadius) {
                const dist = Math.sqrt(bestDistSq) || 0.001;
                let nx = (cpx - bestCx) / dist;
                let nz = (cpz - bestCz) / dist;
                let pen = axleRadius - dist;
                if (inside) {
                  nx = -nx;
                  nz = -nz;
                  pen = axleRadius + dist;
                }
                pen = clamp(pen, 0, axleRadius * 2.5);
                totalPushX += nx * pen;
                totalPushZ += nz * pen;
                hitNormalX = nx;
                hitNormalZ = nz;
                hitKind = 'building';
              }
            }
          }
        }
      }
    }

    if (!hitKind) return null;
    const nLen = Math.hypot(hitNormalX, hitNormalZ) || 1;
    return {
      pushX: totalPushX,
      pushZ: totalPushZ,
      normalX: hitNormalX / nLen,
      normalZ: hitNormalZ / nLen,
      kind: hitKind,
    };
  }
}
