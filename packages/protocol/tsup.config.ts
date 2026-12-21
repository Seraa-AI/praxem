import { defineConfig } from 'tsup'

export default defineConfig((options) => ({
  entry: ['src/index.ts', 'src/testing.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  // Cleaning in watch mode deletes `dist` and rebuilds it, and `pnpm dev`
  // starts every watcher alongside the app. Anything importing this package
  // during that window fails to resolve — which reads as a broken install
  // rather than as a race, because by the time the error is read the file is
  // back. Watch overwrites in place instead.
  clean: !options.watch,
}))
