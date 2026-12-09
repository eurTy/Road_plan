import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  main: {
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
