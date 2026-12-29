import { liveOrigin } from '../../packages/config/live-origin.js';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';
import capacityTarget from '../../config/hosted-capacity.json';
import { themeHtmlPlugin } from '../../packages/config/theme-html-plugin.js';
import { netlifyFunctionsPlugin } from './vite-plugin-netlify-functions';

const webRoot = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig(({ mode }) => {
  // Vite returns file-based env values but does not copy them into process.env.
  // Populate only missing keys so shell/CI values keep precedence and the local
  // function runtime can read server-only values without exposing them to the client.
  const fileEnv = loadEnv(mode, webRoot, '');
  for (const [key, value] of Object.entries(fileEnv)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }

  const isolatedCapacity =
    mode === 'hosted-capacity' &&
    typeof capacityTarget.projectRef === 'string' &&
    /^[a-z0-9]{20}$/.test(capacityTarget.projectRef) &&
    !['ckrkfylsyihwouvesypm', 'deladookciebwvqojhkv'].includes(capacityTarget.projectRef) &&
    process.env.VITE_SUPABASE_URL === `https://${capacityTarget.projectRef}.supabase.co`;
  return {
    define: {
      __SAFEBUS_LIVE_ORIGIN__: JSON.stringify(liveOrigin(mode, process.env.VITE_SUPABASE_URL, process.env.SAFEBUS_LIVE_DELIVERY)),
      __SAFEBUS_CAPACITY_FANOUT_ORIGINS__: JSON.stringify(
        isolatedCapacity ? capacityTarget.relayOrigins : [],
      ),
      __SAFEBUS_CENTRIFUGO_PILOT__: JSON.stringify(
        isolatedCapacity && process.env.SAFEBUS_FANOUT_CENTRIFUGO_PILOT === '1',
      ),
    },
    plugins: [react(), netlifyFunctionsPlugin(), themeHtmlPlugin()],
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    server: {
      port: 5173,
      strictPort: false,
    },
    build: {
      outDir: 'dist',
      // Public deploy artifacts must never contain source maps. If private
      // error-monitoring maps are introduced later, generate and upload them
      // in a protected release job and delete them before deployment.
      sourcemap: false,
    },
    test: {
      globals: true,
      environment: 'jsdom',
    },
  };
});

