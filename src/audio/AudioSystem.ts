import * as THREE from 'three';

/**
 * All game audio. Everything except the music is synthesised live with the Web Audio API
 * (no sample files): scooter engine, nearby traffic engines + tyre roar, wind at speed,
 * sea surf near the shore, birds in green areas by day, crowd murmur near pedestrians,
 * and crash / bump impacts. Music is song.mp3 from the project root on loop, if the file exists
 * (the game runs fine without it; music is simply unavailable).
 */

export interface AudioCar {
  x: number;
  z: number;
  speed: number; // m/s
  accel: number; // m/s^2 (positive = pulling away)
}

export interface AudioFrame {
  dt: number;
  camera: THREE.Camera;
  bike: {
    x: number;
    y: number;
    z: number;
    rpm: number;
    throttle: number; // 0..1
    speedKmh: number;
    running: boolean; // ridden and upright
    boosting: boolean;
  };
  /** Distance (m) from the listener to the nearest sea/water, Infinity if none nearby. */
  seaDistance: number;
  /** 0..1 how green the surroundings are (parks, forest, trees). */
  greenery: number;
  /** 0 (day) .. 1 (night). */
  night: number;
  /** Pedestrians within ~40 m of the listener. */
  pedestrians: number;
  /** 0..1 closeness to busy cafe / restaurant terraces (1 = sitting among the tables). */
  cafe: number;
  cars: AudioCar[];
}

const LS_SFX = 'wd3d.sound';
const LS_MUSIC = 'wd3d.music';
const MUSIC_VOLUME = 0.32;
const CAR_VOICES = 4;

function makeNoiseBuffer(ctx: AudioContext, seconds: number, kind: 'white' | 'brown' | 'pink'): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  let last = 0;
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < len; i++) {
    const w = Math.random() * 2 - 1;
    if (kind === 'white') d[i] = w;
    else if (kind === 'brown') {
      last = (last + 0.02 * w) / 1.02;
      d[i] = last * 3.5;
    } else {
      b0 = 0.99765 * b0 + w * 0.099046;
      b1 = 0.963 * b1 + w * 0.2965164;
      b2 = 0.57 * b2 + w * 1.0526913;
      d[i] = (b0 + b1 + b2 + w * 0.1848) * 0.2;
    }
  }
  return buf;
}

interface EngineVoice {
  osc1: OscillatorNode;
  osc2: OscillatorNode;
  filter: BiquadFilterNode;
  gain: GainNode;
  pan: StereoPannerNode;
  roarFilter: BiquadFilterNode;
  roarGain: GainNode;
}

export class AudioSystem {
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private sfx!: GainNode;
  private musicGain!: GainNode;
  private music: HTMLAudioElement;
  private musicSource: MediaElementAudioSourceNode | null = null;
  private white!: AudioBuffer;
  private sfxOn = true;
  private musicOn = true;
  private musicMissing = false;
  /** Called once if song.mp3 can't be loaded (so the UI can say there is no music). */
  onMusicMissing: (() => void) | null = null;
  private paused = false;

  // Scooter engine
  private bikeOsc1!: OscillatorNode;
  private bikeOsc2!: OscillatorNode;
  private bikeLfo!: OscillatorNode;
  private bikeLfoDepth!: GainNode;
  private bikeTrem!: GainNode;
  private bikeFilter!: BiquadFilterNode;
  private bikeGain!: GainNode;
  private bikePan!: StereoPannerNode;
  // Wind / sea / crowd beds
  private windFilter!: BiquadFilterNode;
  private windGain!: GainNode;
  private seaGain!: GainNode;
  private seaSwell!: GainNode;
  private crowdGain!: GainNode;
  private crowdAm!: GainNode;
  private cars: EngineVoice[] = [];

  private birdTimer = 1;
  private clinkTimer = 1;
  private crowdTimer = 0;
  private tmpV = new THREE.Vector3();
  private tmpR = new THREE.Vector3();

  constructor() {
    // Loaded at runtime (not bundled), so the game still starts when song.mp3 is absent
    this.music = new Audio(`${import.meta.env.BASE_URL}song.mp3`);
    this.music.addEventListener('error', () => {
      if (this.musicMissing) return;
      this.musicMissing = true;
      this.music.pause();
      this.onMusicMissing?.();
    });
    this.music.loop = true;
    this.music.preload = 'auto';
    this.music.volume = 1;
    this.sfxOn = localStorage.getItem(LS_SFX) !== '0';
    this.musicOn = localStorage.getItem(LS_MUSIC) !== '0';

    // Browsers only allow audio after a user gesture: start on the first click / key
    const unlock = () => {
      this.ensureStarted();
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
    window.addEventListener('pointerdown', unlock);
    window.addEventListener('keydown', unlock);
  }

  isSfxOn(): boolean {
    return this.sfxOn;
  }

  /** False when song.mp3 is not present. */
  hasMusic(): boolean {
    return !this.musicMissing;
  }

  isMusicOn(): boolean {
    return this.musicOn;
  }

  toggleSfx(): boolean {
    this.sfxOn = !this.sfxOn;
    localStorage.setItem(LS_SFX, this.sfxOn ? '1' : '0');
    if (this.ctx) this.sfx.gain.setTargetAtTime(this.sfxOn ? 1 : 0, this.ctx.currentTime, 0.05);
    return this.sfxOn;
  }

  toggleMusic(): boolean {
    this.musicOn = !this.musicOn;
    localStorage.setItem(LS_MUSIC, this.musicOn ? '1' : '0');
    this.syncMusic();
    return this.musicOn;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (!this.ctx) return;
    if (paused) void this.ctx.suspend();
    else void this.ctx.resume();
    this.syncMusic();
  }

  private syncMusic(): void {
    if (!this.ctx) return;
    if (this.musicMissing) return;
    if (this.musicOn && !this.paused) void this.music.play().catch(() => {});
    else this.music.pause();
  }

  private ensureStarted(): void {
    if (this.ctx) {
      if (!this.paused) void this.ctx.resume();
      return;
    }
    const ctx = new AudioContext();
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.gain.value = 0.9;
    // Gentle limiter so crashes + engines never clip
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -12;
    comp.ratio.value = 6;
    this.master.connect(comp).connect(ctx.destination);

    this.sfx = ctx.createGain();
    this.sfx.gain.value = this.sfxOn ? 1 : 0;
    this.sfx.connect(this.master);

    this.musicGain = ctx.createGain();
    this.musicGain.gain.value = MUSIC_VOLUME;
    this.musicGain.connect(this.master);
    this.musicSource = ctx.createMediaElementSource(this.music);
    this.musicSource.connect(this.musicGain);

    this.white = makeNoiseBuffer(ctx, 2, 'white');
    const brown = makeNoiseBuffer(ctx, 4, 'brown');
    const pink = makeNoiseBuffer(ctx, 3, 'pink');

    this.buildBikeEngine(ctx);
    for (let i = 0; i < CAR_VOICES; i++) this.cars.push(this.buildCarVoice(ctx, pink));
    this.buildWind(ctx, pink);
    this.buildSea(ctx, brown, pink);
    this.buildCrowd(ctx, pink);
    this.syncMusic();
  }

  private loopNoise(ctx: AudioContext, buf: AudioBuffer): AudioBufferSourceNode {
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    src.loopStart = Math.random() * buf.duration * 0.5;
    src.start(0, Math.random() * buf.duration);
    return src;
  }

  /** Single-cylinder scooter: buzzy saw + square, "putt" tremolo at firing rate, throttle opens the filter. */
  private buildBikeEngine(ctx: AudioContext): void {
    this.bikeOsc1 = ctx.createOscillator();
    this.bikeOsc1.type = 'sawtooth';
    this.bikeOsc2 = ctx.createOscillator();
    this.bikeOsc2.type = 'square';
    this.bikeOsc2.detune.value = 7;
    const mix2 = ctx.createGain();
    mix2.gain.value = 0.35;
    const shaper = ctx.createWaveShaper();
    const curve = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      const x = (i / 255) * 2 - 1;
      curve[i] = Math.tanh(x * 2.4);
    }
    shaper.curve = curve;
    this.bikeFilter = ctx.createBiquadFilter();
    this.bikeFilter.type = 'lowpass';
    this.bikeFilter.Q.value = 2.5;
    this.bikeTrem = ctx.createGain();
    this.bikeTrem.gain.value = 0.7;
    this.bikeLfo = ctx.createOscillator();
    this.bikeLfo.type = 'triangle';
    this.bikeLfoDepth = ctx.createGain();
    this.bikeLfoDepth.gain.value = 0.3;
    this.bikeLfo.connect(this.bikeLfoDepth).connect(this.bikeTrem.gain);
    this.bikeGain = ctx.createGain();
    this.bikeGain.gain.value = 0;
    this.bikePan = ctx.createStereoPanner();

    this.bikeOsc1.connect(shaper);
    this.bikeOsc2.connect(mix2).connect(shaper);
    shaper.connect(this.bikeFilter).connect(this.bikeTrem).connect(this.bikeGain).connect(this.bikePan).connect(this.sfx);
    this.bikeOsc1.start();
    this.bikeOsc2.start();
    this.bikeLfo.start();
  }

  /** Car: low saw engine note + pink-noise tyre roar, panned and distance-attenuated. */
  private buildCarVoice(ctx: AudioContext, pink: AudioBuffer): EngineVoice {
    const osc1 = ctx.createOscillator();
    osc1.type = 'sawtooth';
    const osc2 = ctx.createOscillator();
    osc2.type = 'triangle';
    osc2.detune.value = -1200; // sub octave
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 400;
    filter.Q.value = 1.2;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    const pan = ctx.createStereoPanner();
    const roarFilter = ctx.createBiquadFilter();
    roarFilter.type = 'bandpass';
    roarFilter.frequency.value = 700;
    roarFilter.Q.value = 0.6;
    const roarGain = ctx.createGain();
    roarGain.gain.value = 0;
    osc1.connect(filter);
    osc2.connect(filter);
    filter.connect(gain).connect(pan);
    this.loopNoise(ctx, pink).connect(roarFilter).connect(roarGain).connect(pan);
    pan.connect(this.sfx);
    osc1.start();
    osc2.start();
    return { osc1, osc2, filter, gain, pan, roarFilter, roarGain };
  }

  private buildWind(ctx: AudioContext, pink: AudioBuffer): void {
    this.windFilter = ctx.createBiquadFilter();
    this.windFilter.type = 'bandpass';
    this.windFilter.frequency.value = 500;
    this.windFilter.Q.value = 0.5;
    this.windGain = ctx.createGain();
    this.windGain.gain.value = 0;
    this.loopNoise(ctx, pink).connect(this.windFilter).connect(this.windGain).connect(this.sfx);
  }

  /** Surf: brown-noise rumble + hissy wash, both swelling with a slow wave LFO. */
  private buildSea(ctx: AudioContext, brown: AudioBuffer, pink: AudioBuffer): void {
    this.seaGain = ctx.createGain();
    this.seaGain.gain.value = 0;
    this.seaSwell = ctx.createGain();
    this.seaSwell.gain.value = 0.55;
    const swellLfo = ctx.createOscillator();
    swellLfo.frequency.value = 0.11;
    const swellDepth = ctx.createGain();
    swellDepth.gain.value = 0.45;
    swellLfo.connect(swellDepth).connect(this.seaSwell.gain);
    swellLfo.start();

    const rumble = ctx.createBiquadFilter();
    rumble.type = 'lowpass';
    rumble.frequency.value = 420;
    const wash = ctx.createBiquadFilter();
    wash.type = 'bandpass';
    wash.frequency.value = 2200;
    wash.Q.value = 0.4;
    const washGain = ctx.createGain();
    washGain.gain.value = 0.35;
    this.loopNoise(ctx, brown).connect(rumble).connect(this.seaSwell);
    this.loopNoise(ctx, pink).connect(wash).connect(washGain).connect(this.seaSwell);
    this.seaSwell.connect(this.seaGain).connect(this.sfx);
  }

  /** Crowd murmur: several voice-band filters over pink noise with a jittery "babble" envelope. */
  private buildCrowd(ctx: AudioContext, pink: AudioBuffer): void {
    this.crowdGain = ctx.createGain();
    this.crowdGain.gain.value = 0;
    this.crowdAm = ctx.createGain();
    this.crowdAm.gain.value = 0.6;
    const src = this.loopNoise(ctx, pink);
    for (const [f, q, g] of [
      [320, 3, 0.9],
      [720, 4, 0.7],
      [1250, 5, 0.45],
      [2400, 6, 0.2],
    ]) {
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = f;
      bp.Q.value = q;
      const gg = ctx.createGain();
      gg.gain.value = g;
      src.connect(bp).connect(gg).connect(this.crowdAm);
    }
    this.crowdAm.connect(this.crowdGain).connect(this.sfx);
  }

  /** A cup on a saucer, a fork on a plate or two glasses: short inharmonic metallic pings. */
  private playClink(ctx: AudioContext, volume: number): void {
    const t0 = ctx.currentTime + 0.01;
    const pan = ctx.createStereoPanner();
    pan.pan.value = Math.random() * 1.4 - 0.7;
    pan.connect(this.sfx);
    const hits = Math.random() < 0.3 ? 2 : 1;
    for (let h = 0; h < hits; h++) {
      const t = t0 + h * (0.08 + Math.random() * 0.1);
      const base = 1800 + Math.random() * 2600;
      for (const [ratio, amp, dec] of [
        [1, 1, 0.22],
        [2.76, 0.5, 0.12],
        [5.4, 0.25, 0.06],
      ]) {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = base * ratio;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(volume * amp, t + 0.003);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dec);
        osc.connect(g).connect(pan);
        osc.start(t);
        osc.stop(t + dec + 0.02);
      }
    }
  }

  /** One bird song phrase: a few quick sine chirps sweeping up/down. */
  private playBird(ctx: AudioContext, volume: number): void {
    const t0 = ctx.currentTime + 0.02;
    const pan = ctx.createStereoPanner();
    pan.pan.value = Math.random() * 1.6 - 0.8;
    pan.connect(this.sfx);
    const base = 2200 + Math.random() * 2200;
    const syllables = 1 + Math.floor(Math.random() * 5);
    const style = Math.random();
    let t = t0;
    for (let i = 0; i < syllables; i++) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      const g = ctx.createGain();
      const dur = 0.05 + Math.random() * 0.09;
      const f0 = base * (0.85 + Math.random() * 0.3);
      osc.frequency.setValueAtTime(f0, t);
      if (style < 0.5) osc.frequency.exponentialRampToValueAtTime(f0 * 1.6, t + dur * 0.6);
      else osc.frequency.exponentialRampToValueAtTime(f0 * 0.62, t + dur);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(volume, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(g).connect(pan);
      osc.start(t);
      osc.stop(t + dur + 0.02);
      t += dur + 0.03 + Math.random() * 0.08;
    }
  }

  /** Crash (strength 1) or bump (smaller): thump + noise burst + metal scrape for crashes. */
  playImpact(strength: number, crash: boolean): void {
    const ctx = this.ctx;
    if (!ctx || !this.sfxOn) return;
    const t = ctx.currentTime + 0.005;
    const s = Math.min(1, Math.max(0.15, strength));
    // Body thump
    const thump = ctx.createOscillator();
    thump.type = 'sine';
    thump.frequency.setValueAtTime(110, t);
    thump.frequency.exponentialRampToValueAtTime(38, t + 0.25);
    const tg = ctx.createGain();
    tg.gain.setValueAtTime(0.9 * s, t);
    tg.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
    thump.connect(tg).connect(this.sfx);
    thump.start(t);
    thump.stop(t + 0.4);
    // Crunch
    const n = ctx.createBufferSource();
    n.buffer = this.white;
    const nf = ctx.createBiquadFilter();
    nf.type = 'lowpass';
    nf.frequency.value = crash ? 2600 : 1400;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.7 * s, t);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + (crash ? 0.5 : 0.18));
    n.connect(nf).connect(ng).connect(this.sfx);
    n.start(t);
    n.stop(t + 0.6);
    if (crash) {
      // Plastic & metal scraping along the asphalt
      const sc = ctx.createBufferSource();
      sc.buffer = this.white;
      sc.loop = true;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(3200, t);
      bp.frequency.linearRampToValueAtTime(1800, t + 1.6);
      bp.Q.value = 3;
      const sg = ctx.createGain();
      sg.gain.setValueAtTime(0.0001, t);
      sg.gain.exponentialRampToValueAtTime(0.35, t + 0.08);
      sg.gain.exponentialRampToValueAtTime(0.0001, t + 1.7);
      sc.connect(bp).connect(sg).connect(this.sfx);
      sc.start(t);
      sc.stop(t + 1.8);
    }
  }

  update(f: AudioFrame): void {
    const ctx = this.ctx;
    if (!ctx || this.paused) return;
    const now = ctx.currentTime;
    const smooth = 0.06;
    const cam = f.camera;
    cam.updateMatrixWorld();
    const camPos = this.tmpV.setFromMatrixPosition(cam.matrixWorld);
    const right = this.tmpR.setFromMatrixColumn(cam.matrixWorld, 0).setY(0).normalize();
    const panFor = (x: number, z: number) => {
      const dx = x - camPos.x;
      const dz = z - camPos.z;
      const d = Math.hypot(dx, dz) || 1;
      return Math.max(-0.9, Math.min(0.9, (dx * right.x + dz * right.z) / d));
    };

    // ---- Scooter engine ----
    const b = f.bike;
    const bikeDist = Math.hypot(b.x - camPos.x, b.y - camPos.y, b.z - camPos.z);
    const near = 1 / (1 + Math.max(0, bikeDist - 6) / 7);
    // Higher-pitched small-engine buzz: ~95 Hz at idle up to ~280 Hz flat out (8500 rpm)
    const f0 = 55 + b.rpm / 38;
    this.bikeOsc1.frequency.setTargetAtTime(f0, now, 0.05);
    this.bikeOsc2.frequency.setTargetAtTime(f0 * 2, now, 0.05);
    this.bikeLfo.frequency.setTargetAtTime(f0 * 0.5, now, 0.05);
    this.bikeFilter.frequency.setTargetAtTime(380 + b.throttle * 1900 + (b.boosting ? 900 : 0), now, 0.05);
    const bikeVol = b.running ? (0.11 + b.throttle * 0.17 + Math.min(1, b.speedKmh / 120) * 0.06) * near : 0;
    this.bikeGain.gain.setTargetAtTime(bikeVol, now, 0.08);
    this.bikePan.pan.setTargetAtTime(bikeDist > 6 ? panFor(b.x, b.z) : 0, now, smooth);

    // ---- Wind rush with speed (only when riding) ----
    const wind = b.running && bikeDist < 8 ? Math.min(1, Math.max(0, (b.speedKmh - 25) / 140)) : 0;
    this.windGain.gain.setTargetAtTime(wind * wind * 0.5, now, 0.2);
    this.windFilter.frequency.setTargetAtTime(350 + wind * 900, now, 0.2);

    // ---- Traffic: nearest cars to the four voices ----
    for (let i = 0; i < this.cars.length; i++) {
      const v = this.cars[i];
      const c = f.cars[i];
      if (!c) {
        v.gain.gain.setTargetAtTime(0, now, 0.15);
        v.roarGain.gain.setTargetAtTime(0, now, 0.15);
        continue;
      }
      const d = Math.hypot(c.x - camPos.x, c.z - camPos.z);
      const att = 1 / (1 + (d / 9) * (d / 9));
      const pull = Math.max(0, Math.min(1, c.accel / 2.5));
      const ef = 38 + c.speed * 2.4 + pull * 18;
      v.osc1.frequency.setTargetAtTime(ef, now, 0.12);
      v.osc2.frequency.setTargetAtTime(ef, now, 0.12);
      v.filter.frequency.setTargetAtTime(260 + pull * 900 + c.speed * 12, now, 0.12);
      v.gain.gain.setTargetAtTime((0.05 + pull * 0.22) * att, now, 0.12);
      v.roarGain.gain.setTargetAtTime(Math.min(1, c.speed / 18) * 0.22 * att, now, 0.15);
      v.roarFilter.frequency.setTargetAtTime(450 + c.speed * 30, now, 0.2);
      v.pan.pan.setTargetAtTime(panFor(c.x, c.z), now, smooth);
    }

    // ---- Sea ----
    const sea = f.seaDistance === Infinity ? 0 : Math.max(0, 1 - Math.max(0, f.seaDistance - 12) / 130);
    this.seaGain.gain.setTargetAtTime(sea * sea * 0.55, now, 0.5);

    // ---- Crowd murmur, jittery babble ----
    // Terrace chatter adds to street crowd murmur
    const crowd = Math.min(1, Math.max(f.pedestrians / 14, f.cafe * 0.9));
    this.crowdGain.gain.setTargetAtTime(crowd * 0.2 + f.cafe * 0.06, now, 0.6);
    // Cups, cutlery and glasses clinking at the tables
    this.clinkTimer -= f.dt;
    if (this.clinkTimer <= 0) {
      this.clinkTimer = f.cafe > 0.05 ? (0.25 + Math.random() * 1.6) / (0.4 + f.cafe * 2.2) : 1;
      if (f.cafe > 0.05) this.playClink(ctx, 0.02 + f.cafe * 0.05);
    }
    this.crowdTimer -= f.dt;
    if (this.crowdTimer <= 0) {
      this.crowdTimer = 0.08 + Math.random() * 0.25;
      this.crowdAm.gain.setTargetAtTime(0.35 + Math.random() * 0.65, now, 0.06);
    }

    // ---- Birds: by day, more in green areas, quieter over traffic ----
    const day = Math.max(0, 1 - f.night * 1.6);
    const birdRate = day * (0.06 + f.greenery * 0.9); // phrases per second
    this.birdTimer -= f.dt;
    if (this.birdTimer <= 0) {
      this.birdTimer = birdRate > 0.01 ? (0.4 + Math.random() * 1.6) / birdRate : 3;
      if (birdRate > 0.01) this.playBird(ctx, 0.025 + f.greenery * 0.05);
    }
  }
}
