import { BuildingData } from '../core/types';
import { distToSegmentSq, pointInPolygon } from '../utils/math';

/**
 * Spatial index over every OSM building footprint, available as soon as map data is loaded.
 * (The CollisionWorld only learns about buildings when their streaming chunk is built, so
 * whole-map placement code must not rely on it.)
 */
export class BuildingIndex {
  private cells = new Map<number, BuildingData[]>();
  private readonly cell = 16;

  constructor(buildings: BuildingData[]) {
    for (const b of buildings) {
      if (b.outer.length < 3) continue;
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (const p of b.outer) {
        x0 = Math.min(x0, p.x);
        x1 = Math.max(x1, p.x);
        z0 = Math.min(z0, p.z);
        z1 = Math.max(z1, p.z);
      }
      for (let cz = Math.floor(z0 / this.cell); cz <= Math.floor(z1 / this.cell); cz++) {
        for (let cx = Math.floor(x0 / this.cell); cx <= Math.floor(x1 / this.cell); cx++) {
          const k = this.key(cx, cz);
          let l = this.cells.get(k);
          if (!l) {
            l = [];
            this.cells.set(k, l);
          }
          l.push(b);
        }
      }
    }
  }

  private key(cx: number, cz: number): number {
    return (cx + 2000) * 5000 + (cz + 2000);
  }

  /** True if (x, z) is inside a footprint or within `margin` metres of one. */
  isInside(x: number, z: number, margin = 0): boolean {
    const seen = new Set<BuildingData>();
    for (let cz = Math.floor((z - margin) / this.cell); cz <= Math.floor((z + margin) / this.cell); cz++) {
      for (let cx = Math.floor((x - margin) / this.cell); cx <= Math.floor((x + margin) / this.cell); cx++) {
        const l = this.cells.get(this.key(cx, cz));
        if (!l) continue;
        for (const b of l) {
          if (seen.has(b)) continue;
          seen.add(b);
          if (pointInPolygon(x, z, b.outer)) return true;
          if (margin > 0) {
            const o = b.outer;
            for (let i = 0; i < o.length; i++) {
              const a = o[i];
              const c = o[(i + 1) % o.length];
              if (distToSegmentSq(x, z, a.x, a.z, c.x, c.z).distSq <= margin * margin) return true;
            }
          }
        }
      }
    }
    return false;
  }
}
