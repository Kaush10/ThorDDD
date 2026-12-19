import { defineConfig } from 'vite';
import { createDefaultSettings } from './src/core/settings-store';

export default defineConfig({
  base: './',
  esbuild: { jsx: 'automatic' },
  define: { __DEMO_DEFAULTS__: JSON.stringify(createDefaultSettings()) },
  build: { outDir: 'dist-renderer', target: 'es2022' },
});
