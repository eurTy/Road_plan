import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(import.meta.url)
const root = fileURLToPath(new URL('../', import.meta.url))

async function fixture() {
  const { app, BrowserWindow } = await import('electron')
  await app.whenReady()
  const win = new BrowserWindow({
    show: false, focusable: false, skipTaskbar: true, width: 1440, height: 900,
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false }
  })
  await win.loadURL('data:text/html,<html><body><main class="atlas"><section class="ui-glass elevation-island"><div class="h-9"></div><div class="elevation-body"></div></section></main></body></html>')
}

function measure(baseline) {
  const current = window.getChart()
  const chart = baseline ? window.originalAxes(current) : current
  const { ctx, scales, height, width } = chart
  const boxes = scale => scale.getLabelItems().map(({ label, font, textOffset, options }) => {
    ctx.save()
    ctx.font = font.string
    ctx.textAlign = options.textAlign
    ctx.textBaseline = options.textBaseline
    const [x, y] = options.translation
    const m = ctx.measureText(label)
    ctx.restore()
    return {
      label, left: x - m.actualBoundingBoxLeft, right: x + m.actualBoundingBoxRight,
      top: y + textOffset - m.actualBoundingBoxAscent, bottom: y + textOffset + m.actualBoundingBoxDescent
    }
  })
  const xs = boxes(scales.x), ys = boxes(scales.y)
  const overlaps = xs.filter(x => ys.some(y => x.left < y.right && x.right > y.left && x.top < y.bottom && x.bottom > y.top))
  const clipped = [...xs.filter(b => b.top < scales.x.top || b.bottom > scales.x.bottom || b.left < 0 || b.right > width),
    ...ys.filter(b => b.left < scales.y.left || b.right > scales.y.right || b.top < 0 || b.bottom > height)]
  const metrics = {
    dpr: devicePixelRatio, height, yTicks: scales.y.ticks.map(t => t.value), overlaps, clipped,
    bottomPx: height - Math.max(...xs.map(b => b.bottom)),
    cornerGapPx: xs[0].left - ys[0].right,
    inside: xs[0].left >= scales.x.left - 1 && xs.at(-1).right <= scales.x.right + 1
  }
  if (baseline) chart.destroy()
  return metrics
}

async function loadStyle() {
  if (process.argv.includes('--source-css')) {
    const { build } = await import('vite')
    const { default: tailwind } = await import('@tailwindcss/vite')
    const result = await build({ configFile: false, root, plugins: [tailwind()], build: {
      write: false, rollupOptions: { input: join(root, 'src/renderer/src/index.css') }
    } })
    return result.output.find(file => file.fileName.endsWith('.css')).source
  }
  const assets = join(root, 'out/renderer/assets')
  return readdirSync(assets).filter(name => name.endsWith('.css')).map(name => readFileSync(join(assets, name), 'utf8')).join('\n')
}

async function test() {
  const { _electron: electron } = await import('playwright-core')
  const { build } = await import('esbuild')
  const css = await loadStyle()
  const bundle = await build({
    absWorkingDir: root, write: false, bundle: true, jsx: 'automatic', alias: { '@shared': './src/shared' },
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: root, loader: 'tsx', contents: `
      import { Chart } from 'chart.js'
      import { createRoot } from 'react-dom/client'
      import { ElevationChart } from './src/renderer/src/components/ElevationChart'
      import { useAppStore } from './src/renderer/src/store/useAppStore'
      const root = createRoot(document.querySelector('.elevation-body'))
      window.plot = (theme, min, max) => {
        document.documentElement.dataset.theme = theme
        const coordinates = [[116, 35, min], [116.1, 35, max]]
        useAppStore.setState({theme, legs: [{ id:'profile', mode:'cycle-main', coordinates, distanceM:9120, risks:[] }]})
        root.render(<ElevationChart />)
      }
      window.getChart = () => Chart.getChart(document.querySelector('canvas'))
      window.originalAxes = current => {
        const canvas = document.createElement('canvas')
        canvas.width = current.width
        canvas.height = 95
        const ticks = { maxTicksLimit: 5, font: { size: 10 } }
        const grid = { drawTicks: false }
        return new Chart(canvas, {
          type: 'line', data: { datasets: [{ data: current.data.datasets[0].data, pointRadius: 0, borderWidth: 2 }] },
          options: { responsive: false, maintainAspectRatio: false, animation: false, scales: {
            x: { type: 'linear', min: 0, max: current.scales.x.max, grid,
              ticks: { ...ticks, maxRotation: 0, callback: v => Number(v).toFixed(1) + ' km' } },
            y: { grid, ticks: { ...ticks, callback: v => v + 'm' } }
          } }
        })
      }
    ` }
  })
  for (const scale of [1, 1.25, 1.5]) {
    const dir = mkdtempSync(join(tmpdir(), 'meridian-elevation-'))
    let app
    try {
      app = await electron.launch({ args: [here, '--user-data-dir=' + dir, '--force-device-scale-factor=' + scale] })
      const page = await app.firstWindow()
      page.on('pageerror', error => console.error(error))
      await page.waitForSelector('.elevation-body', { state: 'attached' })
      await page.evaluate(() => Object.defineProperty(window, 'localStorage', { value: undefined }))
      await page.addStyleTag({ content: css })
      await page.addScriptTag({ content: bundle.outputFiles[0].text })
      for (const theme of ['light', 'dark']) {
        for (const [low, high] of [[-1, 350], [-6, 1320], [-90, -40], [0, 0]]) {
          await page.evaluate(args => window.plot(...args), [theme, low, high])
          await page.waitForFunction(high => window.getChart()?.data.datasets[0].data.at(-1).y === high, high,
            { timeout: 5000, polling: 25 })
          const state = await page.evaluate(measure, false)
          const before = low === -1 || low === -6 ? await page.evaluate(measure, true) : undefined
          console.log(JSON.stringify({ theme, low, high, before, ...state }))
          assert.equal(state.dpr, scale)
          assert.equal(state.height, 104, 'Rebuild out/renderer to use the latest CSS')
          assert.deepEqual(state.overlaps, [])
          assert.deepEqual(state.clipped, [])
          assert(state.bottomPx >= 5 && state.inside)
          if (before) {
            assert.equal(before.yTicks[0], low === -1 ? -200 : -500)
            assert.equal(state.yTicks[0], 0)
            assert(state.bottomPx > before.bottomPx && state.cornerGapPx > before.cornerGapPx)
          }
        }
        await page.evaluate(theme => window.plot(theme, undefined, undefined), theme)
        await page.getByTestId('elevation-empty').getByText('暂无可用海拔').waitFor({ timeout: 5000 })
      }
    } finally {
      await app?.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    }
  }
}

if (process.versions.electron) fixture().catch(error => { console.error(error); process.exit(1) })
else await test()
