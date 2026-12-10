import * as THREE from 'three';
import { BuildingStyle } from '../core/types';
import { createRng } from '../utils/math';

export interface FacadeTextureSet {
  map: THREE.CanvasTexture;
  emissiveMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
}

/** High-DPI procedural PBR texture factory with color, roughness, emissive, and bump maps. */
export class ProceduralTextures {
  readonly asphaltMap: THREE.CanvasTexture;
  readonly asphaltRoughness: THREE.CanvasTexture;
  readonly asphaltBump: THREE.CanvasTexture;
  readonly sidewalkMap: THREE.CanvasTexture;
  readonly sidewalkBump: THREE.CanvasTexture;
  readonly roofTileMap: THREE.CanvasTexture;
  readonly roofTileBump: THREE.CanvasTexture;
  readonly barkMap: THREE.CanvasTexture;
  readonly barkBump: THREE.CanvasTexture;
  readonly foliageMap: THREE.CanvasTexture;
  readonly foliageBump: THREE.CanvasTexture;
  readonly terrainNoiseMap: THREE.CanvasTexture;
  readonly terrainBumpMap: THREE.CanvasTexture;
  private facadeCache = new Map<BuildingStyle, FacadeTextureSet>();

  constructor() {
    this.asphaltMap = this.createAsphaltTexture('color');
    this.asphaltRoughness = this.createAsphaltTexture('roughness');
    this.asphaltBump = this.createAsphaltTexture('bump');

    const sw = this.createSidewalkTextures();
    this.sidewalkMap = sw.map;
    this.sidewalkBump = sw.bump;

    const rt = this.createRoofTileTextures();
    this.roofTileMap = rt.map;
    this.roofTileBump = rt.bump;

    const bk = this.createBarkTextures();
    this.barkMap = bk.map;
    this.barkBump = bk.bump;

    const fl = this.createFoliageTextures();
    this.foliageMap = fl.map;
    this.foliageBump = fl.bump;

    const td = this.createTerrainDetailTextures();
    this.terrainNoiseMap = td.map;
    this.terrainBumpMap = td.bump;
  }

  getFacadeSet(style: BuildingStyle): FacadeTextureSet {
    const cached = this.facadeCache.get(style);
    if (cached) return cached;
    const set = this.createFacadeTextureSet(style);
    this.facadeCache.set(style, set);
    return set;
  }

  private createAsphaltTexture(mode: 'color' | 'roughness' | 'bump'): THREE.CanvasTexture {
    const size = 512;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const rng = createRng(mode === 'color' ? 301 : mode === 'roughness' ? 912 : 1441);

    ctx.fillStyle = mode === 'color' ? '#666d75' : mode === 'roughness' ? '#e8e8e8' : '#808080';
    ctx.fillRect(0, 0, size, size);

    const img = ctx.getImageData(0, 0, size, size);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const grain = (rng() - 0.5) * (mode === 'bump' ? 80 : mode === 'roughness' ? 40 : 26);
      const spec = rng() < 0.05 ? (mode === 'color' ? 24 : 38) : 0;
      const v = grain + spec;
      d[i] = Math.max(0, Math.min(255, d[i] + v));
      d[i + 1] = Math.max(0, Math.min(255, d[i + 1] + v));
      d[i + 2] = Math.max(0, Math.min(255, d[i + 2] + v));
    }
    ctx.putImageData(img, 0, 0);

    // Subtle longitudinal weathered tire wear tracks
    if (mode === 'color') {
      ctx.fillStyle = 'rgba(0,0,0,0.05)';
      ctx.fillRect(size * 0.18, 0, size * 0.16, size);
      ctx.fillRect(size * 0.66, 0, size * 0.16, size);
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    if (mode === 'color') tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    return tex;
  }

  private createSidewalkTextures(): { map: THREE.CanvasTexture; bump: THREE.CanvasTexture } {
    const size = 512;
    const colC = document.createElement('canvas');
    colC.width = size;
    colC.height = size;
    const cCtx = colC.getContext('2d')!;

    const bmpC = document.createElement('canvas');
    bmpC.width = size;
    bmpC.height = size;
    const bCtx = bmpC.getContext('2d')!;
    const rng = createRng(771);

    cCtx.fillStyle = '#cdd3db';
    cCtx.fillRect(0, 0, size, size);
    bCtx.fillStyle = '#b4b4b4';
    bCtx.fillRect(0, 0, size, size);

    // Paving stone grid with crisp light concrete contrast
    const step = 64;
    for (let y = 0; y < size; y += step) {
      for (let x = 0; x < size; x += step) {
        const shade = (rng() - 0.5) * 16;
        cCtx.fillStyle = `rgb(${204 + shade},${210 + shade},${218 + shade})`;
        cCtx.fillRect(x + 2, y + 2, step - 4, step - 4);
      }
    }

    cCtx.strokeStyle = 'rgba(40,46,56,0.42)';
    cCtx.lineWidth = 3;
    bCtx.strokeStyle = '#383838';
    bCtx.lineWidth = 4;
    for (let i = 0; i <= size; i += step) {
      cCtx.beginPath();
      cCtx.moveTo(i, 0);
      cCtx.lineTo(i, size);
      cCtx.moveTo(0, i);
      cCtx.lineTo(size, i);
      cCtx.stroke();

      bCtx.beginPath();
      bCtx.moveTo(i, 0);
      bCtx.lineTo(i, size);
      bCtx.moveTo(0, i);
      bCtx.lineTo(size, i);
      bCtx.stroke();
    }

    for (let i = 0; i < 3500; i++) {
      const px = rng() * size;
      const py = rng() * size;
      cCtx.fillStyle = rng() > 0.5 ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)';
      cCtx.fillRect(px, py, 2, 2);
      bCtx.fillStyle = rng() > 0.5 ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.08)';
      bCtx.fillRect(px, py, 2, 2);
    }

    const map = new THREE.CanvasTexture(colC);
    map.wrapS = THREE.RepeatWrapping;
    map.wrapT = THREE.RepeatWrapping;
    map.colorSpace = THREE.SRGBColorSpace;
    map.anisotropy = 8;

    const bump = new THREE.CanvasTexture(bmpC);
    bump.wrapS = THREE.RepeatWrapping;
    bump.wrapT = THREE.RepeatWrapping;
    return { map, bump };
  }

  private createRoofTileTextures(): { map: THREE.CanvasTexture; bump: THREE.CanvasTexture } {
    const size = 512;
    const colC = document.createElement('canvas');
    colC.width = size;
    colC.height = size;
    const cCtx = colC.getContext('2d')!;

    const bmpC = document.createElement('canvas');
    bmpC.width = size;
    bmpC.height = size;
    const bCtx = bmpC.getContext('2d')!;
    const rng = createRng(404);

    cCtx.fillStyle = '#924b3a';
    cCtx.fillRect(0, 0, size, size);
    bCtx.fillStyle = '#888888';
    bCtx.fillRect(0, 0, size, size);

    for (let y = 0; y < size; y += 24) {
      const grad = cCtx.createLinearGradient(0, y, 0, y + 24);
      grad.addColorStop(0, 'rgba(255,255,255,0.08)');
      grad.addColorStop(0.85, 'rgba(0,0,0,0.05)');
      grad.addColorStop(1, 'rgba(0,0,0,0.28)');
      cCtx.fillStyle = grad;
      cCtx.fillRect(0, y, size, 24);

      const bGrad = bCtx.createLinearGradient(0, y, 0, y + 24);
      bGrad.addColorStop(0, '#dcdcdc');
      bGrad.addColorStop(0.88, '#969696');
      bGrad.addColorStop(1, '#323232');
      bCtx.fillStyle = bGrad;
      bCtx.fillRect(0, y, size, 24);

      const offset = (y / 24) % 2 === 0 ? 0 : 16;
      for (let x = offset; x < size; x += 32) {
        const s = (rng() - 0.5) * 20;
        cCtx.fillStyle = `rgba(${120 + s},${60 + s * 0.5},${45},0.16)`;
        cCtx.fillRect(x + 1, y + 1, 29, 21);
        bCtx.fillStyle = '#404040';
        bCtx.fillRect(x, y, 2, 24);
      }
    }

    const map = new THREE.CanvasTexture(colC);
    map.wrapS = THREE.RepeatWrapping;
    map.wrapT = THREE.RepeatWrapping;
    map.repeat.set(3, 3);
    map.colorSpace = THREE.SRGBColorSpace;
    map.anisotropy = 8;

    const bump = new THREE.CanvasTexture(bmpC);
    bump.wrapS = THREE.RepeatWrapping;
    bump.wrapT = THREE.RepeatWrapping;
    bump.repeat.set(3, 3);
    return { map, bump };
  }

  private createBarkTextures(): { map: THREE.CanvasTexture; bump: THREE.CanvasTexture } {
    const size = 256;
    const colC = document.createElement('canvas');
    colC.width = size;
    colC.height = size;
    const cCtx = colC.getContext('2d')!;
    const bmpC = document.createElement('canvas');
    bmpC.width = size;
    bmpC.height = size;
    const bCtx = bmpC.getContext('2d')!;
    const rng = createRng(993);

    cCtx.fillStyle = '#5c4334';
    cCtx.fillRect(0, 0, size, size);
    bCtx.fillStyle = '#808080';
    bCtx.fillRect(0, 0, size, size);

    for (let i = 0; i < 420; i++) {
      const x = rng() * size;
      const y = rng() * size;
      const w = 2 + rng() * 5;
      const h = 18 + rng() * 54;
      const dark = rng() > 0.45;
      cCtx.fillStyle = dark ? 'rgba(30,20,14,0.35)' : 'rgba(130,104,84,0.25)';
      cCtx.fillRect(x, y, w, h);
      bCtx.fillStyle = dark ? 'rgba(30,30,30,0.45)' : 'rgba(220,220,220,0.35)';
      bCtx.fillRect(x, y, w, h);
    }

    const map = new THREE.CanvasTexture(colC);
    map.wrapS = THREE.RepeatWrapping;
    map.wrapT = THREE.RepeatWrapping;
    map.colorSpace = THREE.SRGBColorSpace;

    const bump = new THREE.CanvasTexture(bmpC);
    bump.wrapS = THREE.RepeatWrapping;
    bump.wrapT = THREE.RepeatWrapping;
    return { map, bump };
  }

  private createFoliageTextures(): { map: THREE.CanvasTexture; bump: THREE.CanvasTexture } {
    const size = 256;
    const colC = document.createElement('canvas');
    colC.width = size;
    colC.height = size;
    const cCtx = colC.getContext('2d')!;
    const bmpC = document.createElement('canvas');
    bmpC.width = size;
    bmpC.height = size;
    const bCtx = bmpC.getContext('2d')!;
    const rng = createRng(2027);

    cCtx.fillStyle = '#cfcfcf';
    cCtx.fillRect(0, 0, size, size);
    bCtx.fillStyle = '#707070';
    bCtx.fillRect(0, 0, size, size);

    for (let i = 0; i < 900; i++) {
      const x = rng() * size;
      const y = rng() * size;
      const rx = 4 + rng() * 8;
      const ry = 3 + rng() * 5;
      const rot = rng() * Math.PI;
      const shade = 140 + Math.floor(rng() * 115);
      cCtx.fillStyle = `rgb(${shade * 0.88},${shade},${shade * 0.85})`;
      cCtx.beginPath();
      cCtx.ellipse(x, y, rx, ry, rot, 0, Math.PI * 2);
      cCtx.fill();

      const bVal = 90 + Math.floor(rng() * 165);
      bCtx.fillStyle = `rgb(${bVal},${bVal},${bVal})`;
      bCtx.beginPath();
      bCtx.ellipse(x, y, rx, ry, rot, 0, Math.PI * 2);
      bCtx.fill();
    }

    const map = new THREE.CanvasTexture(colC);
    map.wrapS = THREE.RepeatWrapping;
    map.wrapT = THREE.RepeatWrapping;
    map.colorSpace = THREE.SRGBColorSpace;
    const bump = new THREE.CanvasTexture(bmpC);
    bump.wrapS = THREE.RepeatWrapping;
    bump.wrapT = THREE.RepeatWrapping;
    return { map, bump };
  }

  private createTerrainDetailTextures(): { map: THREE.CanvasTexture; bump: THREE.CanvasTexture } {
    const size = 512;
    const colC = document.createElement('canvas');
    colC.width = size;
    colC.height = size;
    const cCtx = colC.getContext('2d')!;

    const bmpC = document.createElement('canvas');
    bmpC.width = size;
    bmpC.height = size;
    const bCtx = bmpC.getContext('2d')!;
    const rng = createRng(5521);

    cCtx.fillStyle = '#e2e2e2';
    cCtx.fillRect(0, 0, size, size);
    bCtx.fillStyle = '#808080';
    bCtx.fillRect(0, 0, size, size);

    for (let i = 0; i < 14000; i++) {
      const x = rng() * size;
      const y = rng() * size;
      const w = 1 + rng() * 3.5;
      const v = 180 + Math.floor(rng() * 75);
      cCtx.fillStyle = `rgb(${v},${v},${v})`;
      cCtx.fillRect(x, y, w, w);

      const bv = 70 + Math.floor(rng() * 130);
      bCtx.fillStyle = `rgb(${bv},${bv},${bv})`;
      bCtx.fillRect(x, y, w, w);
    }

    const map = new THREE.CanvasTexture(colC);
    map.wrapS = THREE.RepeatWrapping;
    map.wrapT = THREE.RepeatWrapping;
    map.repeat.set(110, 110);

    const bump = new THREE.CanvasTexture(bmpC);
    bump.wrapS = THREE.RepeatWrapping;
    bump.wrapT = THREE.RepeatWrapping;
    bump.repeat.set(110, 110);
    return { map, bump };
  }

  private createFacadeTextureSet(style: BuildingStyle): FacadeTextureSet {
    const w = 1024;
    const h = 1024;
    const colCanvas = document.createElement('canvas');
    colCanvas.width = w;
    colCanvas.height = h;
    const cCtx = colCanvas.getContext('2d')!;

    const emCanvas = document.createElement('canvas');
    emCanvas.width = w;
    emCanvas.height = h;
    const eCtx = emCanvas.getContext('2d')!;

    const rghCanvas = document.createElement('canvas');
    rghCanvas.width = w;
    rghCanvas.height = h;
    const rCtx = rghCanvas.getContext('2d')!;

    const bmpCanvas = document.createElement('canvas');
    bmpCanvas.width = w;
    bmpCanvas.height = h;
    const bCtx = bmpCanvas.getContext('2d')!;

    const rng = createRng(style.length * 1709 + style.charCodeAt(0) * 53 + style.charCodeAt(style.length - 1) * 97);

    // Default clear
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, w, h);
    bCtx.fillStyle = '#bcbcbc';
    bCtx.fillRect(0, 0, w, h);
    rCtx.fillStyle = '#c4c4c4';
    rCtx.fillRect(0, 0, w, h);

    const drawWindow = (
      x: number,
      y: number,
      ww: number,
      wh: number,
      opts: {
        litChance?: number;
        glassHue?: number;
        glassSat?: number;
        glassLight?: number;
        arched?: boolean;
        panesX?: number;
        panesY?: number;
        frameCol?: string;
        shutterCol?: string;
        balcony?: 'glass' | 'iron' | 'none';
      } = {}
    ) => {
      const litChance = opts.litChance ?? 0.45;
      const hue = opts.glassHue ?? 208;
      const sat = opts.glassSat ?? 26;
      const light = opts.glassLight ?? 20;

      // Optional shutters (Mediterranean / Suburban)
      if (opts.shutterCol) {
        const sw = ww * 0.28;
        cCtx.fillStyle = opts.shutterCol;
        cCtx.fillRect(x - sw - 4, y, sw, wh);
        cCtx.fillRect(x + ww + 4, y, sw, wh);
        bCtx.fillStyle = '#e5e5e5';
        bCtx.fillRect(x - sw - 4, y, sw, wh);
        bCtx.fillRect(x + ww + 4, y, sw, wh);
        cCtx.fillStyle = 'rgba(0,0,0,0.22)';
        for (let ly = y + 6; ly < y + wh - 4; ly += 10) {
          cCtx.fillRect(x - sw - 2, ly, sw - 4, 2);
          cCtx.fillRect(x + ww + 6, ly, sw - 4, 2);
        }
      }

      // Outer frame / stone surround
      if (opts.frameCol) {
        cCtx.fillStyle = opts.frameCol;
        bCtx.fillStyle = '#f2f2f2';
        if (opts.arched) {
          cCtx.beginPath();
          cCtx.arc(x + ww * 0.5, y + ww * 0.42, ww * 0.5 + 7, Math.PI, 0);
          cCtx.lineTo(x + ww + 7, y + wh + 7);
          cCtx.lineTo(x - 7, y + wh + 7);
          cCtx.closePath();
          cCtx.fill();
          bCtx.fillRect(x - 7, y - 7, ww + 14, wh + 14);
        } else {
          cCtx.fillRect(x - 7, y - 7, ww + 14, wh + 14);
          bCtx.fillRect(x - 7, y - 7, ww + 14, wh + 14);
        }
      }

      // Window recess & glossy glass
      const fillWinShape = (ctx: CanvasRenderingContext2D) => {
        if (opts.arched) {
          ctx.beginPath();
          ctx.arc(x + ww * 0.5, y + ww * 0.42, ww * 0.5, Math.PI, 0);
          ctx.lineTo(x + ww, y + wh);
          ctx.lineTo(x, y + wh);
          ctx.closePath();
          ctx.fill();
        } else {
          ctx.fillRect(x, y, ww, wh);
        }
      };

      bCtx.fillStyle = '#303030';
      fillWinShape(bCtx);

      rCtx.fillStyle = '#181818';
      fillWinShape(rCtx);

      cCtx.fillStyle = `hsl(${hue}, ${sat}%, ${light + Math.floor(rng() * 14)}%)`;
      fillWinShape(cCtx);

      // Subtle interior curtain/blind variation
      if (rng() < 0.48) {
        cCtx.fillStyle = 'rgba(225,230,240,0.16)';
        cCtx.fillRect(x + 4, y + 8, ww * 0.36, wh * 0.7);
      }

      // Night lit window glow
      if (rng() < litChance) {
        const warm = rng();
        eCtx.fillStyle =
          warm < 0.72
            ? `rgb(${238 + Math.floor(rng() * 17)}, ${192 + Math.floor(rng() * 35)}, ${118 + Math.floor(rng() * 45)})`
            : `rgb(185, 222, 255)`;
        fillWinShape(eCtx);
      }

      // Mullions / grid bars
      const px = opts.panesX ?? 2;
      const py = opts.panesY ?? 2;
      cCtx.fillStyle = 'rgba(20,25,32,0.68)';
      eCtx.fillStyle = 'rgba(0,0,0,0.75)';
      bCtx.fillStyle = '#dcdcdc';
      for (let ix = 1; ix < px; ix++) {
        const mx = x + (ww * ix) / px - 2;
        cCtx.fillRect(mx, y, 4, wh);
        eCtx.fillRect(mx, y, 4, wh);
        bCtx.fillRect(mx, y, 4, wh);
      }
      for (let iy = 1; iy < py; iy++) {
        const my = y + (wh * iy) / py - 2;
        cCtx.fillRect(x, my, ww, 4);
        eCtx.fillRect(x, my, ww, 4);
        bCtx.fillRect(x, my, ww, 4);
      }

      // Balcony railing overlay
      if (opts.balcony === 'glass') {
        cCtx.fillStyle = 'rgba(180,210,235,0.42)';
        cCtx.fillRect(x - 10, y + wh - 42, ww + 20, 44);
        cCtx.fillStyle = '#cbd5e1';
        cCtx.fillRect(x - 12, y + wh - 44, ww + 24, 6);
        bCtx.fillStyle = '#ffffff';
        bCtx.fillRect(x - 12, y + wh - 44, ww + 24, 46);
      } else if (opts.balcony === 'iron') {
        cCtx.fillStyle = '#1f242b';
        cCtx.fillRect(x - 8, y + wh - 36, ww + 16, 5);
        for (let bx = x - 6; bx <= x + ww + 6; bx += 10) {
          cCtx.fillRect(bx, y + wh - 34, 3, 36);
        }
        bCtx.fillStyle = '#f0f0f0';
        bCtx.fillRect(x - 8, y + wh - 36, ww + 16, 38);
      }
    };

    const floors = 4;
    const floorH = h / floors;

    // 14 distinct architectural styles!
    switch (style) {
      case 'skyscraper_glass':
      case 'skyscraper': {
        cCtx.fillStyle = '#20364a';
        cCtx.fillRect(0, 0, w, h);
        rCtx.fillStyle = '#2b2b2b';
        rCtx.fillRect(0, 0, w, h);
        for (let f = 0; f < floors; f++) {
          const fy = f * floorH;
          cCtx.fillStyle = '#152536';
          cCtx.fillRect(0, fy, w, 34);
          bCtx.fillStyle = '#ececec';
          bCtx.fillRect(0, fy, w, 24);
          for (let c = 0; c < 10; c++) {
            drawWindow(c * (w / 10) + 5, fy + 38, w / 10 - 10, floorH - 44, {
              litChance: 0.62,
              glassHue: 202,
              glassSat: 40,
              glassLight: 26,
              panesX: 1,
              panesY: 1,
            });
          }
        }
        break;
      }

      case 'skyscraper_brutalist': {
        cCtx.fillStyle = '#5d656e';
        cCtx.fillRect(0, 0, w, h);
        for (let f = 0; f < floors; f++) {
          const fy = f * floorH;
          // Continuous horizontal dark ribbon window band
          cCtx.fillStyle = '#3a414a';
          cCtx.fillRect(0, fy, w, 72);
          bCtx.fillStyle = '#ececec';
          bCtx.fillRect(0, fy, w, 72);
          for (let c = 0; c < 8; c++) {
            drawWindow(c * 128 + 4, fy + 76, 120, floorH - 110, {
              litChance: 0.56,
              glassHue: 210,
              glassSat: 22,
              glassLight: 16,
              panesX: 2,
              panesY: 1,
            });
          }
          // Heavy vertical concrete piers
          for (let p = 0; p < 4; p++) {
            cCtx.fillStyle = '#6c747d';
            cCtx.fillRect(p * 256 - 10, fy, 20, floorH);
            bCtx.fillStyle = '#ffffff';
            bCtx.fillRect(p * 256 - 10, fy, 20, floorH);
          }
        }
        break;
      }

      case 'contemporary_balcony':
      case 'contemporary': {
        cCtx.fillStyle = '#e5e0d7';
        cCtx.fillRect(0, 0, w, h);
        for (let f = 0; f < floors; f++) {
          const fy = f * floorH;
          cCtx.fillStyle = '#d4cdc2';
          cCtx.fillRect(0, fy, w, 24);
          bCtx.fillStyle = '#f0f0f0';
          bCtx.fillRect(0, fy, w, 24);
          for (let c = 0; c < 4; c++) {
            const cx = c * 256;
            // Warm timber accent panel beside wide balcony glass door
            cCtx.fillStyle = '#a3754e';
            cCtx.fillRect(cx + 16, fy + 34, 48, floorH - 52);
            drawWindow(cx + 76, fy + 34, 156, floorH - 52, {
              litChance: 0.48,
              panesX: 3,
              panesY: 1,
              balcony: 'glass',
            });
          }
        }
        break;
      }

      case 'modern_timber': {
        cCtx.fillStyle = '#b88456';
        cCtx.fillRect(0, 0, w, h);
        // Vertical timber cladding planks
        for (let x = 0; x < w; x += 14) {
          cCtx.fillStyle = x % 28 === 0 ? 'rgba(65,38,16,0.2)' : 'rgba(255,235,205,0.12)';
          cCtx.fillRect(x, 0, 5, h);
          bCtx.fillStyle = x % 28 === 0 ? '#787878' : '#dcdcdc';
          bCtx.fillRect(x, 0, 5, h);
        }
        for (let f = 0; f < floors; f++) {
          const fy = f * floorH;
          cCtx.fillStyle = '#252a30';
          cCtx.fillRect(0, fy, w, 18);
          for (let c = 0; c < 6; c++) {
            drawWindow(c * (w / 6) + 22, fy + 34, w / 6 - 44, floorH - 56, {
              litChance: 0.5,
              frameCol: '#242930',
              panesX: 2,
              panesY: 2,
            });
          }
        }
        break;
      }

      case 'brick_loft': {
        cCtx.fillStyle = '#9a4c3b';
        cCtx.fillRect(0, 0, w, h);
        // Running-bond red/brown brickwork courses
        for (let y = 0; y < h; y += 16) {
          cCtx.fillStyle = 'rgba(220,210,198,0.28)';
          cCtx.fillRect(0, y, w, 2);
          bCtx.fillStyle = '#686868';
          bCtx.fillRect(0, y, w, 2);
          const off = (y / 16) % 2 === 0 ? 0 : 20;
          for (let x = off; x < w; x += 40) {
            const tint = (rng() - 0.5) * 32;
            cCtx.fillStyle = `rgb(${154 + tint},${76 + tint * 0.5},${59 + tint * 0.4})`;
            cCtx.fillRect(x + 2, y + 2, 36, 12);
            bCtx.fillStyle = '#707070';
            bCtx.fillRect(x, y, 2, 16);
          }
        }
        for (let f = 0; f < floors; f++) {
          const fy = f * floorH;
          for (let c = 0; c < 5; c++) {
            const wx = c * (w / 5) + 34;
            // Concrete lintel & sill
            cCtx.fillStyle = '#c8c3b8';
            cCtx.fillRect(wx - 10, fy + 26, w / 5 - 48, 16);
            cCtx.fillRect(wx - 10, fy + floorH - 36, w / 5 - 48, 12);
            drawWindow(wx, fy + 44, w / 5 - 68, floorH - 82, {
              litChance: 0.52,
              frameCol: '#1f2328',
              panesX: 3,
              panesY: 3,
            });
          }
        }
        break;
      }

      case 'historic_haussmann':
      case 'historic': {
        cCtx.fillStyle = '#dfd3be';
        cCtx.fillRect(0, 0, w, h);
        // Cut limestone ashlar stone blocks
        for (let y = 0; y < h; y += 32) {
          cCtx.fillStyle = 'rgba(80,70,58,0.14)';
          cCtx.fillRect(0, y, w, 3);
          bCtx.fillStyle = '#727272';
          bCtx.fillRect(0, y, w, 3);
          const off = (y / 32) % 2 === 0 ? 0 : 32;
          for (let x = off; x < w; x += 64) {
            cCtx.fillRect(x, y, 2, 32);
          }
        }
        for (let f = 0; f < floors; f++) {
          const fy = f * floorH;
          // Ornate cornice molding
          cCtx.fillStyle = '#efe7d8';
          cCtx.fillRect(0, fy, w, 24);
          bCtx.fillStyle = '#ffffff';
          bCtx.fillRect(0, fy, w, 24);
          for (let c = 0; c < 6; c++) {
            drawWindow(c * (w / 6) + 32, fy + 42, w / 6 - 64, floorH - 64, {
              litChance: 0.45,
              arched: true,
              frameCol: '#f2eadc',
              panesX: 2,
              panesY: 3,
              balcony: 'iron',
            });
          }
        }
        break;
      }

      case 'mediterranean_stucco': {
        cCtx.fillStyle = '#e0b78a';
        cCtx.fillRect(0, 0, w, h);
        // Warm stucco grain
        for (let i = 0; i < 6000; i++) {
          cCtx.fillStyle = rng() > 0.5 ? 'rgba(255,245,230,0.06)' : 'rgba(120,75,40,0.05)';
          cCtx.fillRect(rng() * w, rng() * h, 5, 5);
        }
        const shutterPalette = ['#2f5e4e', '#34587a', '#6b422d'];
        const shutterCol = shutterPalette[Math.floor(rng() * shutterPalette.length)];
        for (let f = 0; f < floors; f++) {
          const fy = f * floorH;
          cCtx.fillStyle = 'rgba(255,248,236,0.5)';
          cCtx.fillRect(0, fy, w, 14);
          for (let c = 0; c < 5; c++) {
            drawWindow(c * (w / 5) + 52, fy + 44, w / 5 - 104, floorH - 76, {
              litChance: 0.44,
              frameCol: '#f5efe6',
              shutterCol,
              panesX: 2,
              panesY: 2,
              balcony: f > 0 ? 'iron' : 'none',
            });
          }
        }
        break;
      }

      case 'art_deco': {
        cCtx.fillStyle = '#d3c1a5';
        cCtx.fillRect(0, 0, w, h);
        // Strong vertical fluted piers & decorative bronze spandrels
        for (let c = 0; c < 8; c++) {
          const cx = c * 128;
          cCtx.fillStyle = '#e5d8c2';
          cCtx.fillRect(cx, 0, 26, h);
          bCtx.fillStyle = '#ffffff';
          bCtx.fillRect(cx, 0, 26, h);
        }
        for (let f = 0; f < floors; f++) {
          const fy = f * floorH;
          for (let c = 0; c < 8; c++) {
            const cx = c * 128;
            // Bronze Art Deco geometric spandrel
            cCtx.fillStyle = '#5c4b37';
            cCtx.fillRect(cx + 28, fy + 6, 98, 42);
            cCtx.fillStyle = '#9e845c';
            cCtx.fillRect(cx + 42, fy + 18, 70, 14);
            drawWindow(cx + 32, fy + 52, 90, floorH - 64, {
              litChance: 0.55,
              frameCol: '#4a3d2d',
              panesX: 2,
              panesY: 2,
            });
          }
        }
        break;
      }

      case 'commercial_retail':
      case 'commercial': {
        cCtx.fillStyle = '#c8bfb3';
        cCtx.fillRect(0, 0, w, h);
        for (let f = 0; f < floors; f++) {
          const fy = f * floorH;
          const isGround = f === floors - 1;
          cCtx.fillStyle = isGround ? '#2b323b' : '#b2a99c';
          cCtx.fillRect(0, fy, w, isGround ? 38 : 18);
          const cols = isGround ? 4 : 6;
          for (let c = 0; c < cols; c++) {
            const cw = w / cols;
            drawWindow(c * cw + (isGround ? 14 : 20), fy + (isGround ? 44 : 36), cw - (isGround ? 28 : 40), floorH - (isGround ? 54 : 64), {
              litChance: isGround ? 0.85 : 0.45,
              glassHue: isGround ? 42 : 208,
              glassSat: isGround ? 35 : 22,
              glassLight: isGround ? 26 : 18,
              frameCol: isGround ? '#1f262e' : '#e5e0d8',
              panesX: isGround ? 2 : 2,
              panesY: isGround ? 1 : 2,
            });
          }
        }
        break;
      }

      case 'suburban_villa':
      case 'residential_house': {
        cCtx.fillStyle = '#efe8dc';
        cCtx.fillRect(0, 0, w, h);
        for (let f = 0; f < floors; f++) {
          const fy = f * floorH;
          cCtx.fillStyle = 'rgba(160,145,125,0.22)';
          cCtx.fillRect(0, fy, w, 12);
          for (let c = 0; c < 4; c++) {
            drawWindow(c * 256 + 68, fy + 50, 120, floorH - 96, {
              litChance: 0.46,
              frameCol: '#ffffff',
              shutterCol: '#476b56',
              panesX: 2,
              panesY: 2,
            });
          }
        }
        break;
      }

      case 'wood_chalet': {
        cCtx.fillStyle = '#996a43';
        cCtx.fillRect(0, 0, w, h);
        // Horizontal timber clapboard planks
        for (let y = 0; y < h; y += 22) {
          cCtx.fillStyle = 'rgba(42,24,10,0.28)';
          cCtx.fillRect(0, y, w, 4);
          bCtx.fillStyle = '#5a5a5a';
          bCtx.fillRect(0, y, w, 4);
        }
        for (let f = 0; f < floors; f++) {
          const fy = f * floorH;
          for (let c = 0; c < 4; c++) {
            drawWindow(c * 256 + 62, fy + 48, 132, floorH - 94, {
              litChance: 0.52,
              frameCol: '#e8dcc8',
              panesX: 3,
              panesY: 2,
            });
          }
        }
        break;
      }

      case 'industrial_metal':
      case 'industrial': {
        cCtx.fillStyle = '#7e868f';
        cCtx.fillRect(0, 0, w, h);
        rCtx.fillStyle = '#828282';
        rCtx.fillRect(0, 0, w, h);
        // Corrugated vertical steel ribbing
        for (let x = 0; x < w; x += 16) {
          cCtx.fillStyle = x % 32 === 0 ? 'rgba(0,0,0,0.18)' : 'rgba(255,255,255,0.08)';
          cCtx.fillRect(x, 0, 6, h);
          bCtx.fillStyle = x % 32 === 0 ? '#686868' : '#e0e0e0';
          bCtx.fillRect(x, 0, 6, h);
        }
        for (let f = 0; f < floors; f++) {
          const fy = f * floorH;
          // High clerestory strip windows
          for (let c = 0; c < 4; c++) {
            drawWindow(c * 256 + 24, fy + 28, 208, 66, {
              litChance: 0.25,
              frameCol: '#383f47',
              panesX: 4,
              panesY: 1,
            });
          }
        }
        break;
      }

      case 'civic_classical':
      case 'civic': {
        cCtx.fillStyle = '#e0d6c6';
        cCtx.fillRect(0, 0, w, h);
        // Grand stone courses & fluted columns
        for (let y = 0; y < h; y += 40) {
          cCtx.fillStyle = 'rgba(0,0,0,0.08)';
          cCtx.fillRect(0, y, w, 3);
        }
        for (let c = 0; c < 5; c++) {
          const cx = c * (w / 5);
          cCtx.fillStyle = '#ece3d5';
          cCtx.fillRect(cx, 0, 38, h);
          bCtx.fillStyle = '#ffffff';
          bCtx.fillRect(cx, 0, 38, h);
        }
        for (let f = 0; f < floors; f++) {
          const fy = f * floorH;
          cCtx.fillStyle = '#f0e8da';
          cCtx.fillRect(0, fy, w, 28);
          for (let c = 0; c < 5; c++) {
            drawWindow(c * (w / 5) + 58, fy + 44, w / 5 - 88, floorH - 64, {
              litChance: 0.42,
              arched: true,
              frameCol: '#f5efe4',
              panesX: 2,
              panesY: 3,
            });
          }
        }
        break;
      }

      case 'brutalist_concrete': {
        cCtx.fillStyle = '#9aa0a6';
        cCtx.fillRect(0, 0, w, h);
        // Raw concrete panel seams
        for (let y = 0; y < h; y += 64) {
          cCtx.fillStyle = 'rgba(0,0,0,0.14)';
          cCtx.fillRect(0, y, w, 4);
          bCtx.fillStyle = '#606060';
          bCtx.fillRect(0, y, w, 4);
        }
        for (let f = 0; f < floors; f++) {
          const fy = f * floorH;
          cCtx.fillStyle = '#7c8288';
          cCtx.fillRect(0, fy, w, 34);
          bCtx.fillStyle = '#ffffff';
          bCtx.fillRect(0, fy, w, 34);
          for (let c = 0; c < 6; c++) {
            drawWindow(c * (w / 6) + 28, fy + 58, w / 6 - 56, floorH - 92, {
              litChance: 0.44,
              frameCol: '#697077',
              panesX: 2,
              panesY: 1,
            });
          }
        }
        break;
      }
    }

    const map = new THREE.CanvasTexture(colCanvas);
    map.wrapS = THREE.RepeatWrapping;
    map.wrapT = THREE.RepeatWrapping;
    map.colorSpace = THREE.SRGBColorSpace;
    map.anisotropy = 8;

    const emissiveMap = new THREE.CanvasTexture(emCanvas);
    emissiveMap.wrapS = THREE.RepeatWrapping;
    emissiveMap.wrapT = THREE.RepeatWrapping;
    emissiveMap.colorSpace = THREE.SRGBColorSpace;

    const roughnessMap = new THREE.CanvasTexture(rghCanvas);
    roughnessMap.wrapS = THREE.RepeatWrapping;
    roughnessMap.wrapT = THREE.RepeatWrapping;

    const bumpMap = new THREE.CanvasTexture(bmpCanvas);
    bumpMap.wrapS = THREE.RepeatWrapping;
    bumpMap.wrapT = THREE.RepeatWrapping;

    return { map, emissiveMap, roughnessMap, bumpMap };
  }

  dispose(): void {
    this.asphaltMap.dispose();
    this.asphaltRoughness.dispose();
    this.asphaltBump.dispose();
    this.sidewalkMap.dispose();
    this.sidewalkBump.dispose();
    this.roofTileMap.dispose();
    this.roofTileBump.dispose();
    this.barkMap.dispose();
    this.barkBump.dispose();
    this.foliageMap.dispose();
    this.foliageBump.dispose();
    this.terrainNoiseMap.dispose();
    this.terrainBumpMap.dispose();
    for (const set of this.facadeCache.values()) {
      set.map.dispose();
      set.emissiveMap.dispose();
      set.roughnessMap.dispose();
      set.bumpMap.dispose();
    }
    this.facadeCache.clear();
  }
}
