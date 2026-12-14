import { resolve } from 'path'
import { existsSync, readFileSync } from 'node:fs'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Local opt-in. Never expose the credential via VITE_*, preload or renderer globals.
const localConfig = resolve('.env.meridian.local')
const defaultAmapKey = process.env.MERIDIAN_PRIVATE_BUILD === '1' && existsSync(localConfig)
  ? readFileSync(localConfig, 'utf8').match(/^MERIDIAN_DEFAULT_AMAP_KEY=([a-f0-9]{32})$/im)?.[1]
  : undefined

export default defineConfig({
  main: {
    define: { __MERIDIAN_DEFAULT_AMAP_KEY__: JSON.stringify(defaultAmapKey ?? '') },
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@main': resolve('src/main')
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    }
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
        '@shared': resolve('src/shared')
      }
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('?raw')) return undefined
            const norm = id.replace(/\\/g, '/')
            if (norm.includes('/node_modules/maplibre-gl/') || norm.includes('/node_modules/maplibre-contour/')) {
              return 'vendor-maplibre'
            }
            if (norm.includes('/node_modules/chart.js/') || norm.includes('/node_modules/react-chartjs-2/')) {
              return 'vendor-chartjs'
            }
            if (norm.includes('/node_modules/terra-draw')) {
              return 'vendor-terradraw'
            }
            if (
              norm.includes('/node_modules/react/') ||
              norm.includes('/node_modules/react-dom/') ||
              norm.includes('/node_modules/zustand/') ||
              norm.includes('/node_modules/lucide-react/')
            ) {
              return 'vendor-react'
            }
            return undefined
          }
        }
      }
    },
    plugins: [react(), tailwindcss()]
  }
})
