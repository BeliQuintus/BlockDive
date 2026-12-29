import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Designed to run standalone locally (`npm run dev` / `npm run preview`)
 * and embed cleanly into a VS Code Webview (`npm run build`).
 *
 * Relative base (`./`) and deterministic asset filenames allow the VS Code
 * extension host to resolve `dist/assets/index.js` and `dist/assets/index.css`
 * via `webview.asWebviewUri(...)` without parsing hashed filenames.
 */
export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        entryFileNames: 'assets/[name].js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name].[ext]',
      },
    },
  },
});
