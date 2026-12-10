import { copyFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { defineConfig, Plugin } from 'vite';

/**
 * Background music is optional: song.mp3 in the project root is served as-is in dev and copied
 * into the build only when it exists. Without it the game runs normally with music unavailable.
 */
function optionalSong(): Plugin {
  let outDir = 'dist';
  return {
    name: 'optional-song',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    writeBundle() {
      const src = resolve(__dirname, 'song.mp3');
      if (existsSync(src)) copyFileSync(src, resolve(outDir, 'song.mp3'));
    },
  };
}

export default defineConfig({
  server: {
    port: 5173,
    open: false,
  },
  plugins: [optionalSong()],
  build: {
    target: 'es2022',
    sourcemap: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
      },
    },
  },
});
