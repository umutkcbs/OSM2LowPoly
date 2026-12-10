import { QualityLevel } from '../config/worldConfig';
import { CameraMode, TerrainLayerMode, VehicleSnapshot, WorldStats } from '../core/types';
import { parseCoordinates, PlaceSearchResult, searchPlaces } from '../map/Geocoder';
import { SatelliteQuality } from '../map/ImageryLoader';

export interface UiCallbacks {
  onSelectPlace: (placeName: string, lat: number, lon: number, isDemo?: boolean) => void;
  onTimeChange: (hour: number) => void;
  onAutoCycleChange: (enabled: boolean) => void;
  onPaintChange: (hex: string) => void;
  onCycleCamera: () => CameraMode;
  onToggleFirstPerson: () => CameraMode;
  onToggleCityBuilderCam: () => CameraMode;
  onCycleLights: () => 'auto' | 'on' | 'off';
  onResetCar: () => void;
  onToggleQuality: () => QualityLevel;
  onTerrainLayerChange: (mode: TerrainLayerMode) => void;
  onToggleMinimap: () => 'vector' | 'satellite';
  onProjectSatelliteAllChange: (enabled: boolean) => void;
  onProjectSatelliteRoadsChange: (enabled: boolean) => void;
  onSatelliteQualityChange: (q: SatelliteQuality) => void;
  onClearCache: () => void;
  onCycleTraffic: () => string;
  onCycleRenderScale: () => number;
  onToggleRetro: () => boolean;
  onToggleSound: () => boolean;
  /** Returns the new music state, or null when there is no song.mp3 to play. */
  onToggleMusic: () => boolean | null;
}

export class HudAndSearch {
  private searchInput = document.getElementById('place-search-input') as HTMLInputElement;
  private confirmBtn = document.getElementById('search-confirm-btn') as HTMLButtonElement;
  private suggestionsEl = document.getElementById('search-suggestions') as HTMLDivElement;
  private controlPanel = document.getElementById('control-panel') as HTMLElement;
  private togglePanelBtn = document.getElementById('toggle-panel-btn') as HTMLButtonElement;

  private timeSlider = document.getElementById('time-slider') as HTMLInputElement;
  private timeDisplay = document.getElementById('time-display') as HTMLSpanElement;
  private autoCycleChk = document.getElementById('auto-cycle-chk') as HTMLInputElement;

  private cameraBtn = document.getElementById('camera-mode-btn') as HTMLButtonElement;
  private fpBtn = document.getElementById('first-person-btn') as HTMLButtonElement;
  private cityCamBtn = document.getElementById('city-cam-btn') as HTMLButtonElement;
  private lightsBtn = document.getElementById('headlights-btn') as HTMLButtonElement;
  private resetBtn = document.getElementById('reset-car-btn') as HTMLButtonElement;
  private qualityBtn = document.getElementById('quality-btn') as HTMLButtonElement;
  private resBtn = document.getElementById('render-scale-btn') as HTMLButtonElement | null;
  private retroBtn = document.getElementById('retro-btn') as HTMLButtonElement | null;
  private soundBtn = document.getElementById('sound-btn') as HTMLButtonElement | null;
  private musicBtn = document.getElementById('music-btn') as HTMLButtonElement | null;
  private clearCacheBtn = document.getElementById('clear-cache-btn') as HTMLButtonElement;
  private trafficBtn = document.getElementById('traffic-btn') as HTMLButtonElement | null;
  private minimapModeBtn = document.getElementById('minimap-mode-btn') as HTMLButtonElement;
  private satAllChk = document.getElementById('sat-all-meshes-chk') as HTMLInputElement;
  private satRoadsChk = document.getElementById('sat-roads-chk') as HTMLInputElement;

  private loadingOverlay = document.getElementById('loading-overlay') as HTMLDivElement;
  private loadingTitle = document.getElementById('loading-title') as HTMLHeadingElement;
  private loadingDetail = document.getElementById('loading-detail') as HTMLParagraphElement;
  private loadingProgress = document.getElementById('loading-progress') as HTMLDivElement;

  private speedVal = document.getElementById('speed-value') as HTMLSpanElement;
  private speedFill = document.getElementById('speed-bar-fill') as HTMLDivElement;
  private boostFill = document.getElementById('boost-bar-fill') as HTMLDivElement | null;
  private gearDisplay = document.getElementById('gear-display') as HTMLSpanElement;
  private headingDisplay = document.getElementById('heading-display') as HTMLSpanElement;
  private fpsDisplay = document.getElementById('fps-display') as HTMLSpanElement;
  private coordsEl = document.getElementById('minimap-coords') as HTMLDivElement;

  private statBuildings = document.getElementById('stat-buildings') as HTMLElement;
  private statRoads = document.getElementById('stat-roads') as HTMLElement;
  private statTrees = document.getElementById('stat-trees') as HTMLElement;
  private statProps = document.getElementById('stat-props') as HTMLElement;
  private statElev = document.getElementById('stat-elev') as HTMLElement;
  private statSurface = document.getElementById('stat-surface') as HTMLElement;
  private locationBadge = document.getElementById('location-badge') as HTMLSpanElement;
  private toastContainer = document.getElementById('toast-container') as HTMLDivElement;
  private interactPrompt = document.getElementById('interact-prompt') as HTMLDivElement;

  private searchDebounce: number | null = null;
  private searchAbort: AbortController | null = null;
  private currentSuggestions: PlaceSearchResult[] = [];
  private callbacks: UiCallbacks;

  constructor(callbacks: UiCallbacks) {
    this.callbacks = callbacks;
    this.bindEvents();
  }

  private bindEvents(): void {
    this.togglePanelBtn.addEventListener('click', () => {
      this.controlPanel.classList.toggle('collapsed');
    });

    this.searchInput.addEventListener('input', () => {
      if (this.searchDebounce) window.clearTimeout(this.searchDebounce);
      this.searchDebounce = window.setTimeout(() => this.runAutocomplete(), 320);
    });

    this.searchInput.addEventListener('focus', () => {
      if (this.currentSuggestions.length > 0) {
        this.suggestionsEl.classList.remove('hidden');
      }
    });

    this.searchInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        this.confirmSearch();
      } else if (e.key === 'Escape') {
        this.suggestionsEl.classList.add('hidden');
      }
    });

    this.confirmBtn.addEventListener('click', () => this.confirmSearch());

    document.addEventListener('click', (e) => {
      if (!this.suggestionsEl.contains(e.target as Node) && e.target !== this.searchInput) {
        this.suggestionsEl.classList.add('hidden');
      }
    });

    document.querySelectorAll<HTMLButtonElement>('.chip-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const place = btn.dataset.place || 'Quick Spot';
        if (btn.dataset.demo === 'true') {
          this.searchInput.value = place;
          this.callbacks.onSelectPlace(place, 41.0256, 28.9741, true);
          return;
        }
        const lat = parseFloat(btn.dataset.lat || '0');
        const lon = parseFloat(btn.dataset.lon || '0');
        this.searchInput.value = place;
        this.suggestionsEl.classList.add('hidden');
        this.callbacks.onSelectPlace(place, lat, lon, false);
      });
    });

    // Day / Night presets (exclude .layer-btn and .satq-btn)
    document.querySelectorAll<HTMLButtonElement>('.preset-btn:not(.layer-btn):not(.satq-btn)').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.preset-btn:not(.layer-btn):not(.satq-btn)').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        const h = parseFloat(btn.dataset.hour || '14.5');
        this.timeSlider.value = String(h);
        this.updateTimeLabel(h);
        this.callbacks.onTimeChange(h);
      });
    });

    // Satellite resolution selector (1K / 2K / 4K)
    document.querySelectorAll<HTMLButtonElement>('.satq-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.satq-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        const q = (btn.dataset.satq || '2k') as SatelliteQuality;
        this.callbacks.onSatelliteQualityChange(q);
      });
    });

    // Terrain imagery & Canny layer buttons
    document.querySelectorAll<HTMLButtonElement>('.layer-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.layer-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        const mode = (btn.dataset.layer || 'hybrid') as TerrainLayerMode;
        this.callbacks.onTerrainLayerChange(mode);
      });
    });

    this.timeSlider.addEventListener('input', () => {
      const h = parseFloat(this.timeSlider.value);
      document.querySelectorAll('.preset-btn:not(.layer-btn):not(.satq-btn)').forEach((b) => b.classList.remove('active'));
      this.updateTimeLabel(h);
      this.callbacks.onTimeChange(h);
    });

    this.autoCycleChk.addEventListener('change', () => {
      this.callbacks.onAutoCycleChange(this.autoCycleChk.checked);
    });

    document.querySelectorAll<HTMLButtonElement>('.swatch').forEach((sw) => {
      sw.addEventListener('click', () => {
        document.querySelectorAll('.swatch').forEach((s) => s.classList.remove('active'));
        sw.classList.add('active');
        this.callbacks.onPaintChange(sw.dataset.color || '#c4cbd4');
      });
    });

    this.cameraBtn.addEventListener('click', () => {
      const mode = this.callbacks.onCycleCamera();
      this.setCameraButtonLabel(mode);
    });

    this.fpBtn.addEventListener('click', () => {
      const mode = this.callbacks.onToggleFirstPerson();
      this.setCameraButtonLabel(mode);
    });

    this.cityCamBtn.addEventListener('click', () => {
      const mode = this.callbacks.onToggleCityBuilderCam();
      this.setCameraButtonLabel(mode);
    });

    this.lightsBtn.addEventListener('click', () => {
      const mode = this.callbacks.onCycleLights();
      this.setLightsButtonLabel(mode);
    });

    this.resetBtn.addEventListener('click', () => this.callbacks.onResetCar());

    this.qualityBtn.addEventListener('click', () => {
      const q = this.callbacks.onToggleQuality();
      this.qualityBtn.textContent = `Detail: ${q === 'high' ? 'High' : 'Medium'}`;
    });

    this.clearCacheBtn.addEventListener('click', () => {
      this.callbacks.onClearCache();
    });

    this.resBtn?.addEventListener('click', () => {
      const scale = this.callbacks.onCycleRenderScale();
      if (this.resBtn) this.resBtn.textContent = `Res: ${Math.round(scale * 100)}%`;
    });
    this.soundBtn?.addEventListener('click', () => {
      const on = this.callbacks.onToggleSound();
      if (this.soundBtn) this.soundBtn.textContent = `Sound: ${on ? 'On' : 'Off'}`;
    });
    this.musicBtn?.addEventListener('click', () => {
      const on = this.callbacks.onToggleMusic();
      if (this.musicBtn) this.musicBtn.textContent = `Music: ${on === null ? 'none' : on ? 'On' : 'Off'}`;
    });
    this.retroBtn?.addEventListener('click', () => {
      const on = this.callbacks.onToggleRetro();
      if (this.retroBtn) this.retroBtn.textContent = `Filter: ${on ? 'Retro' : 'Off'}`;
    });

    this.trafficBtn?.addEventListener('click', () => {
      this.setTrafficButtonLabel(this.callbacks.onCycleTraffic());
    });

    this.minimapModeBtn.addEventListener('click', () => {
      const m = this.callbacks.onToggleMinimap();
      this.minimapModeBtn.textContent = m === 'satellite' ? 'Map: Satellite' : 'Map: Vector';
    });

    this.satAllChk.addEventListener('change', () => {
      this.callbacks.onProjectSatelliteAllChange(this.satAllChk.checked);
    });

    this.satRoadsChk.addEventListener('change', () => {
      this.callbacks.onProjectSatelliteRoadsChange(this.satRoadsChk.checked);
    });
  }

  private async runAutocomplete(): Promise<void> {
    const q = this.searchInput.value.trim();
    if (q.length < 2) {
      this.suggestionsEl.classList.add('hidden');
      return;
    }
    if (this.searchAbort) this.searchAbort.abort();
    this.searchAbort = new AbortController();

    const results = await searchPlaces(q, this.searchAbort.signal);
    this.currentSuggestions = results;
    this.suggestionsEl.innerHTML = '';

    if (results.length === 0) {
      this.suggestionsEl.classList.add('hidden');
      return;
    }

    for (const r of results) {
      const item = document.createElement('div');
      item.className = 'suggestion-item';
      item.innerHTML = `<span>${escapeHtml(r.displayName)}</span><span class="suggestion-type">${escapeHtml(r.type)}</span>`;
      item.addEventListener('click', () => {
        this.searchInput.value = r.shortName;
        this.suggestionsEl.classList.add('hidden');
        this.callbacks.onSelectPlace(r.shortName, r.lat, r.lon, false);
      });
      this.suggestionsEl.appendChild(item);
    }
    this.suggestionsEl.classList.remove('hidden');
  }

  private async confirmSearch(): Promise<void> {
    const q = this.searchInput.value.trim();
    if (!q) return;
    this.suggestionsEl.classList.add('hidden');

    const directCoords = parseCoordinates(q);
    if (directCoords) {
      const label = `${directCoords.lat.toFixed(5)}, ${directCoords.lon.toFixed(5)}`;
      this.searchInput.value = label;
      this.callbacks.onSelectPlace(label, directCoords.lat, directCoords.lon, false);
      return;
    }

    const results = await searchPlaces(q);
    if (results.length > 0) {
      const best = results[0];
      this.searchInput.value = best.shortName;
      this.callbacks.onSelectPlace(best.shortName, best.lat, best.lon, false);
    } else {
      this.showToast('No matching place found — try another city or landmark.');
    }
  }

  setLoading(visible: boolean, title = '', detail = '', progressPct = 0): void {
    if (!visible) {
      this.loadingOverlay.classList.add('hidden');
      return;
    }
    this.loadingOverlay.classList.remove('hidden');
    this.loadingTitle.textContent = title;
    this.loadingDetail.textContent = detail;
    this.loadingProgress.style.width = `${progressPct}%`;
  }

  setWorldStats(stats: WorldStats, badgeText: string): void {
    this.statBuildings.textContent = stats.buildings.toLocaleString();
    this.statRoads.textContent = stats.roads.toLocaleString();
    this.statTrees.textContent = stats.trees.toLocaleString();
    this.statProps.textContent = stats.props.toLocaleString();
    this.locationBadge.textContent = badgeText;
  }

  setCameraButtonLabel(mode: CameraMode): void {
    const names: Record<CameraMode, string> = {
      chase: 'Chase',
      first_person: '1st Person',
      far: 'Far',
      hood: 'Hood',
      city_builder: 'City View',
      orbit: 'Orbit',
    };
    this.cameraBtn.textContent = `Cam: ${names[mode]} (C)`;
    this.fpBtn.style.borderColor = mode === 'first_person' ? 'var(--accent)' : '';
    this.cityCamBtn.style.borderColor = mode === 'city_builder' ? 'var(--accent)' : '';
  }

  setCacheCount(count: number): void {
    this.clearCacheBtn.textContent = count > 0 ? `Clear Cache (${count})` : 'Cache: Empty';
  }

  /** boost 0..100 */
  updateBikeGauges(boost: number, boosting: boolean): void {
    if (this.boostFill) {
      this.boostFill.style.width = `${Math.max(0, Math.min(100, boost))}%`;
      this.boostFill.classList.toggle('active', boosting);
    }
  }

  setAudioLabels(sound: boolean, music: boolean, hasMusic = true): void {
    if (this.soundBtn) this.soundBtn.textContent = `Sound: ${sound ? 'On' : 'Off'}`;
    if (this.musicBtn) this.musicBtn.textContent = `Music: ${!hasMusic ? 'none' : music ? 'On' : 'Off'}`;
  }

  setRenderLabels(scale: number, retro: boolean): void {
    if (this.resBtn) this.resBtn.textContent = `Res: ${Math.round(scale * 100)}%`;
    if (this.retroBtn) this.retroBtn.textContent = `Filter: ${retro ? 'Retro' : 'Off'}`;
  }

  setTrafficButtonLabel(label: string): void {
    if (this.trafficBtn) this.trafficBtn.textContent = `Traffic: ${label}`;
  }

  setLightsButtonLabel(mode: 'auto' | 'on' | 'off'): void {
    const label = mode === 'auto' ? 'Auto' : mode === 'on' ? 'On' : 'Off';
    this.lightsBtn.textContent = `Lights: ${label} (L)`;
  }

  updateTimeLabel(hour: number): void {
    const hh = Math.floor(hour) % 24;
    const mm = Math.floor((hour - Math.floor(hour)) * 60);
    this.timeDisplay.textContent = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    this.timeSlider.value = String(hour);
  }

  updateTelemetry(
    snap: VehicleSnapshot,
    lat: number,
    lon: number,
    elevationAbs: number,
    fps: number
  ): void {
    this.speedVal.textContent = String(snap.speedKmh);
    this.speedFill.style.width = `${Math.min(100, (snap.speedKmh / 175) * 100)}%`;

    // Scooter CVT: just Neutral / Drive, no gear numbers
    const gear = snap.speedKmh < 2 ? 'N' : 'D';
    this.gearDisplay.textContent = snap.drifting ? `${gear} · DRIFT` : gear;

    const deg = (((-snap.yaw * 180) / Math.PI) % 360 + 360) % 360;
    const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    const compass = dirs[Math.round(deg / 45) % 8];
    this.headingDisplay.textContent = `${String(Math.round(deg)).padStart(3, '0')}° ${compass}`;

    this.fpsDisplay.textContent = `${fps} FPS`;
    this.statElev.textContent = `${Math.round(elevationAbs)} m`;
    this.statSurface.textContent = snap.surface;
    this.coordsEl.textContent = `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
  }

  updateOnFootTelemetry(
    speedKmh: number,
    sprinting: boolean,
    yaw: number,
    surface: string,
    lat: number,
    lon: number,
    elevationAbs: number,
    fps: number
  ): void {
    this.speedVal.textContent = String(speedKmh);
    this.speedFill.style.width = `${Math.min(100, (speedKmh / 32) * 100)}%`;
    this.gearDisplay.textContent = sprinting ? 'SPRINT' : 'ON FOOT';

    const deg = (((-yaw * 180) / Math.PI) % 360 + 360) % 360;
    const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    const compass = dirs[Math.round(deg / 45) % 8];
    this.headingDisplay.textContent = `${String(Math.round(deg)).padStart(3, '0')}° ${compass}`;

    this.fpsDisplay.textContent = `${fps} FPS`;
    this.statElev.textContent = `${Math.round(elevationAbs)} m`;
    this.statSurface.textContent = surface;
    this.coordsEl.textContent = `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
  }

  setInteractPrompt(html: string | null): void {
    if (!html) {
      this.interactPrompt.classList.add('hidden');
      return;
    }
    this.interactPrompt.innerHTML = html;
    this.interactPrompt.classList.remove('hidden');
  }

  showToast(message: string): void {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = message;
    this.toastContainer.appendChild(el);
    setTimeout(() => el.remove(), 3600);
  }
}

function escapeHtml(str: string): string {
  return str.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
