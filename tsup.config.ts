import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs', 'esm'],
  dts: true,
  outDir: 'lib',
  clean: true,
  treeshake: true,
  splitting: false,
  sourcemap: false,
  target: 'es2022',
  platform: 'node',
  external: ['axios'],
});