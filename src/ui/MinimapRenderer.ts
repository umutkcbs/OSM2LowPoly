import { MapWorldData } from '../core/types';
import { ImageryAnalysis } from '../map/ImageryLoader';

export type MinimapMode = 'vector' | 'satellite';

export class MinimapRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private worldData: MapWorldData | null = null;
  private imagery: ImageryAnalysis | null = null;
  private sizeMeters = 1000;
  private mode: MinimapMode = 'vector';
  private trafficDots: Float32Array | null = null;
  private places: Array<{ x: number; z: number; kind: 'cafe' | 'restaurant' | 'bar' }> = [];

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d')!;
  }

  setWorld(worldData: MapWorldData, sizeMeters: number, imagery: ImageryAnalysis | null = null): void {
    this.worldData = worldData;
    this.sizeMeters = sizeMeters;
    this.imagery = imagery;
  }

  toggleMode(): MinimapMode {
    this.mode = this.mode === 'vector' ? 'satellite' : 'vector';
    return this.mode;
  }

  getMode(): MinimapMode {
    return this.mode;
  }

  /** Cafe / restaurant / bar markers (drawn as upright icons on the rotating map). */
  setPlaces(places: Array<{ x: number; z: number; kind: 'cafe' | 'restaurant' | 'bar' }>): void {
    this.places = places;
  }

  /** Flat [x, z, x, z, ...] NPC car positions drawn as small dots on the next render. */
  setTrafficDots(dots: Float32Array | null): void {
    this.trafficDots = dots;
  }

  hasSatelliteImagery(): boolean {
    return this.imagery !== null;
  }

  render(
    carX: number,
    carZ: number,
    carYaw: number,
    parkedCar?: { x: number; z: number; yaw: number }
  ): void {
    const w = this.canvas.width;
    const h = this.canvas.height;
    const ctx = this.ctx;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#09111e';
    ctx.fillRect(0, 0, w, h);

    if (!this.worldData) return;

    // Fixed zoom (about 2.36 m per pixel), heading-up: the map turns so travel is always "up"
    const scale = 144 / 340;
    const mapRot = carYaw - Math.PI;
    ctx.save();
    ctx.translate(w * 0.5, h * 0.62);
    ctx.rotate(mapRot);
    ctx.scale(scale, scale);
    ctx.translate(-carX, -carZ);

    const halfWorld = this.sizeMeters * 0.5;

    if (this.mode === 'satellite' && this.imagery) {
      const satCanvas = this.imagery.satelliteTexture.image as HTMLCanvasElement;
      // Draw satellite imagery aligned exactly to [-halfWorld, +halfWorld]
      ctx.drawImage(satCanvas, -halfWorld, -halfWorld, this.sizeMeters, this.sizeMeters);
    } else {
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.25)';
      ctx.lineWidth = 3;
      ctx.strokeRect(-halfWorld, -halfWorld, this.sizeMeters, this.sizeMeters);

      ctx.fillStyle = 'rgba(14, 116, 144, 0.55)';
      for (const water of this.worldData.waters) {
        if (water.outer.length < 3) continue;
        ctx.beginPath();
        ctx.moveTo(water.outer[0].x, water.outer[0].z);
        for (let i = 1; i < water.outer.length; i++) ctx.lineTo(water.outer[i].x, water.outer[i].z);
        ctx.closePath();
        ctx.fill();
      }

      ctx.fillStyle = 'rgba(34, 197, 94, 0.24)';
      for (const area of this.worldData.landAreas) {
        if (area.outer.length < 3) continue;
        ctx.beginPath();
        ctx.moveTo(area.outer[0].x, area.outer[0].z);
        for (let i = 1; i < area.outer.length; i++) ctx.lineTo(area.outer[i].x, area.outer[i].z);
        ctx.closePath();
        ctx.fill();
      }

      ctx.fillStyle = 'rgba(148, 163, 184, 0.42)';
      for (const b of this.worldData.buildings) {
        if (b.outer.length < 3) continue;
        ctx.beginPath();
        ctx.moveTo(b.outer[0].x, b.outer[0].z);
        for (let i = 1; i < b.outer.length; i++) ctx.lineTo(b.outer[i].x, b.outer[i].z);
        ctx.closePath();
        ctx.fill();
      }

      ctx.strokeStyle = '#cbd5e1';
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const r of this.worldData.roads) {
        if (r.points.length < 2) continue;
        ctx.lineWidth = Math.max(2.5, r.width * 0.55);
        ctx.beginPath();
        ctx.moveTo(r.points[0].x, r.points[0].z);
        for (let i = 1; i < r.points.length; i++) ctx.lineTo(r.points[i].x, r.points[i].z);
        ctx.stroke();
      }
    }

    // Cafes / restaurants / bars: small round badges, kept upright while the map turns
    if (this.places.length > 0) {
      const ICON: Record<string, [string, string]> = {
        cafe: ['#b45309', '\u2615'],
        restaurant: ['#be123c', '\u{1F374}'],
        bar: ['#6d28d9', '\u{1F37A}'],
      };
      ctx.font = '9px "Segoe UI Emoji", "Apple Color Emoji", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const p of this.places) {
        if (Math.abs(p.x - carX) > 420 || Math.abs(p.z - carZ) > 420) continue;
        const [bg, glyph] = ICON[p.kind];
        ctx.save();
        ctx.translate(p.x, p.z);
        ctx.rotate(-mapRot);
        ctx.scale(1 / scale, 1 / scale);
        ctx.fillStyle = bg;
        ctx.strokeStyle = 'rgba(255,255,255,0.85)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(0, 0, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#fff';
        ctx.fillText(glyph, 0, 0.5);
        ctx.restore();
      }
    }

    if (this.trafficDots && this.trafficDots.length > 0) {
      ctx.fillStyle = '#f97316';
      const d = this.trafficDots;
      for (let i = 0; i + 1 < d.length; i += 2) {
        if (Math.abs(d[i] - carX) > 420 || Math.abs(d[i + 1] - carZ) > 420) continue;
        ctx.fillRect(d[i] - 2.6, d[i + 1] - 2.6, 5.2, 5.2);
      }
    }

    // When walking on foot, show a distinct marker so you can always find your scooter
    if (parkedCar) {
      ctx.save();
      ctx.translate(parkedCar.x, parkedCar.z);
      ctx.rotate(-parkedCar.yaw);
      ctx.fillStyle = '#fbbf24';
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 1.8;
      ctx.fillRect(-3.6, -6.2, 7.2, 12.4);
      ctx.strokeRect(-3.6, -6.2, 7.2, 12.4);
      ctx.restore();
    }

    ctx.restore();

    // Player marker: fixed, pointing up (the map rotates underneath)
    ctx.save();
    ctx.translate(w * 0.5, h * 0.62);
    ctx.fillStyle = '#38bdf8';
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(0, -8);
    ctx.lineTo(5.5, 6);
    ctx.lineTo(0, 3);
    ctx.lineTo(-5.5, 6);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    // North badge on the edge, pointing to where north is now
    const nx = Math.sin(mapRot) * 1;
    const ny = -Math.cos(mapRot) * 1;
    const cx = w * 0.5;
    const cy = h * 0.62;
    // distance from the marker to the canvas edge along that direction
    const tx = nx > 0 ? (w - 11 - cx) / nx : nx < 0 ? (11 - cx) / nx : Infinity;
    const ty = ny > 0 ? (h - 11 - cy) / ny : ny < 0 ? (11 - cy) / ny : Infinity;
    const t = Math.min(tx, ty);
    ctx.save();
    ctx.translate(cx + nx * t, cy + ny * t);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
    ctx.beginPath();
    ctx.arc(0, 0, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#f87171';
    ctx.font = 'bold 10px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', 0, 0.5);
    ctx.restore();
  }
}
