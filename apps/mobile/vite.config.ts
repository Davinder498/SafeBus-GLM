import { liveOrigin } from '../../packages/config/live-origin.js';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { themeHtmlPlugin } from '../../packages/config/theme-html-plugin.js';
import { fileURLToPath, URL } from 'node:url';

/**
 * Mobile app Vite configuration.
 *
 * The `@` alias points to `apps/web/src` so the mobile app reuses ALL
 * existing pages, services, hooks, contexts, components, and types
 * without duplication. The mobile app only provides its own router
 * (driver + guardian + auth routes) and Capacitor wrapper.
 */
export default defineConfig(({mode}) => ({
  define: {
    __SAFEBUS_LIVE_ORIGIN__: JSON.stringify(liveOrigin(mode, process.env.VITE_SUPABASE_URL ?? loadEnv(mode, fileURLToPath(new URL('.', import.meta.url))).VITE_SUPABASE_URL, process.env.SAFEBUS_LIVE_DELIVERY)),
  },
  plugins: [react(), themeHtmlPlugin()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('../web/src', import.meta.url)),
    },
  },
  server: {
    port: 5174,
    strictPort: false,
  },
  build: {
    outDir: 'dist',
    // Capacitor bundles ship to end-user devices, so source maps are excluded
    // from the packaged web assets.
    sourcemap: false,
  },
  test: {
    globals: true,
    environment: 'jsdom',
  },
}));
