import './style.css';
import { WorldEngine } from './engine/WorldEngine';

const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
const engine = new WorldEngine(canvas);
engine.start();

// Dev-only handle for debugging from the console on localhost
if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
  (window as unknown as { __wd3dEngine?: WorldEngine }).__wd3dEngine = engine;
}
