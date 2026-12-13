import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { _electron as electron } from 'playwright-core'

const [batch = 'sample', size = '18', seed = '20261214', source = 'local'] = process.argv.slice(2)
assert.match(batch, /^[a-zA-Z0-9-]+$/)
assert(['local', 'online'].includes(source))
assert(Number.isSafeInteger(Number(size)) && Number(size) > 0 && Number.isSafeInteger(Number(seed)))
const output = path.resolve('dist/local-review/ui-random', batch)
fs.mkdirSync(output, { recursive: true })
const inland = process.argv.includes('--inland')
const tiles = inland ? ['E100_N30','E105_N30','E105_N35','E110_N30','E110_N35','E115_N30','E115_N35','E120_N25','E120_N30'].map(t=>t+'.rd5') : ['E110_N20.rd5']
if (process.argv.includes('--extended')) tiles.push('E110_N25.rd5')
const tileDir = process.env.MERIDIAN_SEGMENTS || 'dist/brouter-stage3-data'
for (const tile of tiles) assert(fs.existsSync(path.join(tileDir, tile)), 'Set MERIDIAN_SEGMENTS to a directory containing '+tile)
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-visible-'))
const segments = path.join(profile, 'brouter', 'segments4')
fs.mkdirSync(segments, { recursive: true })
for (const tile of tiles) fs.copyFileSync(path.join(tileDir, tile), path.join(segments, tile))
let state = Number(seed) >>> 0
const rand = () => (state = (Math.imul(1664525, state) + 1013904223) >>> 0) / 4294967296
const areas = inland ? [
  ['成都—都江堰',104.067,30.658,103.645,30.992], ['成都—青城山',104.045,30.672,103.58,30.893],
  ['绵阳—江油',104.715,31.467,104.747,31.778], ['广元—剑阁',105.846,32.437,105.524,32.288],
  ['南充—阆中',106.11,30.8,105.974,31.566], ['西安—临潼',108.945,34.265,109.215,34.373],
  ['洛阳—登封',112.456,34.664,113.045,34.453], ['武汉跨江',114.266,30.562,114.346,30.532],
  ['宜昌—当阳',111.286,30.697,111.788,30.822], ['太原—晋中',112.55,37.868,112.745,37.687],
  ['济南—泰安',117.021,36.665,117.098,36.2], ['临沂—沂南',118.338,35.062,118.462,35.55],
  ['曲阜—济宁',116.981,35.582,116.586,35.414], ['南京—句容',118.79,32.06,119.164,31.946],
  ['合肥—巢湖',117.28,31.86,117.878,31.604], ['杭州—绍兴',120.157,30.266,120.58,30.01],
  ['苏州—无锡',120.587,31.306,120.303,31.57], ['上海浦江两岸',121.463,31.222,121.564,31.245]
] : process.argv.includes('--extended') ? [
  ['封开—广州',111.50366,23.42376,113.27213,23.10872], ['梅州—大埔',116.12,24.29,116.695,24.35],
  ['厦门—漳州',118.083,24.467,117.647,24.518], ['阳西—程村',111.614,21.753,111.753,21.813],
  ['长沙—湘潭',112.977,28.195,112.94,27.832], ['桂林—阳朔',110.291,25.278,110.492,24.777],
  ['河源—惠州',114.70,23.74,114.41,23.11], ['广州越秀',113.267,23.121,113.294,23.134],
  ['永安—三明',117.362,25.96,117.637,26.266], ['南昌—抚州',115.86,28.672,116.36,27.95],
  ['建瓯—南平',118.305,27.02,118.17,26.641], ['东莞—虎门',113.75,23.02,113.675,22.82],
  ['景德镇—浮梁',117.205,29.29,117.215,29.351], ['广东佛山—肇庆',113.12,23.024,112.47,23.05]
] : [
  ['珠海—开平',113.5655,22.249,112.686,22.379], ['福州—闽清',119.30,26.08,118.863,26.221],
  ['庐山—九江',115.987,29.55,115.99,29.71], ['阳江—开平',111.965,21.85,112.686,22.379],
  ['厦门岛',118.096,24.47,118.171,24.50], ['广州—佛山',113.272,23.12,113.12,23.026],
  ['景德镇—婺源',117.213,29.294,117.861,29.25], ['南昌—九江',115.858,28.68,115.987,29.716],
  ['肇庆—德庆',112.466,23.055,111.786,23.144], ['泉州—晋江',118.59,24.91,118.57,24.81],
  ['深圳—东莞',114.05,22.545,113.753,23.03], ['黄山—歙县',118.331,29.71,118.417,29.861],
  ['南昌跨江',115.84,28.686,115.932,28.679], ['江门—中山',113.08,22.584,113.385,22.522],
  ['漳州—南靖',117.643,24.516,117.356,24.513], ['龙岩—永定',117.019,25.088,116.735,24.727],
  ['武夷山—建阳',118.03,27.75,118.12,27.33], ['新兴—罗定',112.23,22.696,111.566,22.765]
]
const modes = ['cycle-main','cycle-low-climb','cycle-shortest']
const orders = [[0,1,2],[1,2,0],[2,0,1],[0,2,1],[2,1,0],[1,0,2]]
function scenario(i) {
  const [place,x,y,u,v] = areas[i % areas.length]
  const jitter = n => n + (rand() - .5) * .022
  const points = [[jitter(x),jitter(y)],[jitter(u),jitter(v)]]
  if (Math.floor(i / areas.length) % 2) points.reverse()
  return { place, points, order: orders[(i + Math.floor(i / areas.length)) % 6].map(k => modes[k]) }
}
const env = { ...process.env, ROADPLAN_ALLOW_MULTI_INSTANCE: '1', AMAP_WEB_SERVICE_KEY: '',
  ELECTRON_RENDERER_URL: pathToFileURL(path.resolve('out/renderer/index.html')).href }
delete env.ROADPLAN_HIDDEN_FIXTURE
delete env.ROADPLAN_BROUTER_URL
const results = []
let app
try {
  app = await electron.launch({ args: [path.resolve('out/main/index.js'), '--user-data-dir='+profile,
    ...(source === 'local' ? ['--offline-routing'] : [])], env })
  const win = await app.firstWindow()
  assert.equal(path.resolve(await app.evaluate(({ app }) => app.getPath('userData'))), profile)
  await win.bringToFront()
  await win.waitForFunction(() => window.__roadplanMap?.getSource('planner-route') && document.visibilityState === 'visible')
  await win.waitForTimeout(2500)
  await win.locator('[data-strategy-scope="all"]').click()
  const rendered = () => win.evaluate(() => ({
    visible: document.visibilityState === 'visible' && document.hasFocus(),
    stops: [...document.querySelectorAll('[data-stop-coordinates]')].map(el => el.dataset.stopCoordinates),
    mode: document.querySelector('[data-leg-mode]')?.dataset.legMode,
    status: document.querySelector('.stop-distance')?.textContent,
    km: parseFloat(document.querySelector('[data-testid=plan-distance]')?.textContent),
    ascent: parseFloat(document.querySelector('[data-testid=plan-ascent]')?.textContent),
    partial: document.querySelector('[data-testid=plan-ascent]')?.parentElement.textContent.includes('已知')
  }))
  const select = async mode => {
    const button = win.locator('[data-cycling-strategy="'+mode+'"]')
    if (await button.getAttribute('aria-pressed') !== 'true') await button.click()
  }
  for (let i=0; i<Number(size); i++) {
    const c = scenario(i)
    if (process.env.MERIDIAN_CASES && !process.env.MERIDIAN_CASES.split(',').includes(String(i+1))) continue
    const row = { ...c, place: Math.floor(i / areas.length) % 2 ? c.place.split('—').reverse().join('—') : c.place,
      index:i+1, readings:{} }
    const id = String(i+1).padStart(3,'0')
    await win.bringToFront()
    if ((await rendered()).stops.length) await win.getByRole('button',{name:'清空路线', exact:true}).click()
    await select(c.order[0])
    const clicks = await win.evaluate(points => {
      const map = window.__roadplanMap
      const xs = points.map(p=>p[0]), ys = points.map(p=>p[1])
      map.fitBounds([[Math.min(...xs),Math.min(...ys)],[Math.max(...xs),Math.max(...ys)]],
        { padding:{ left:398, top:136, bottom:236, right:108 }, maxZoom:14, duration:0 })
      const rect = map.getCanvas().getBoundingClientRect()
      return points.map(p => {
        const q=map.project(p)
        return [Math.round(q.x+rect.x), Math.round(q.y+rect.y)]
      })
    }, c.points)
    await win.waitForTimeout(240)
    await win.mouse.dblclick(...clicks[0],{ delay:50 })
    await win.waitForFunction(() => document.querySelectorAll('[data-stop-coordinates]').length===1, null, {timeout:4000})
    await win.waitForTimeout(320)
    await win.mouse.click(...clicks[1])
    await win.waitForFunction(() => document.querySelectorAll('[data-stop-coordinates]').length===2, null, {timeout:5000})
    for (const mode of c.order) {
      const start = Date.now()
      await select(mode)
      try {
        await win.waitForFunction(wanted => {
          const q = s=>document.querySelector(s)
          return q('[data-leg-mode]')?.dataset.legMode === wanted && !q('[aria-busy=true], [data-testid^="review-pending-"], [data-testid^="leg-progress-"], [data-testid^="leg-strategy-status-"]')
            && !!q('.stop-distance') && !q('.stop-distance').textContent.includes('算路中')
        }, mode, {timeout:source==='local'?25000:65000})
      } catch { row.error = '策略未收敛' }
      await win.waitForTimeout(370)
      const view = await rendered()
      const file = id+'-'+mode+'.jpg'
      await win.screenshot({path:path.join(output,file),quality:72})
      row.readings[mode] = {...view,ms:Date.now()-start,file}
      if (!view.visible) row.error ??= '窗口失焦'
      if (view.mode!==mode || view.stops.length!==2) row.error ??= '策略或点位不符'
      if (!Number.isFinite(view.km) || !Number.isFinite(view.ascent)) row.error ??= view.status || '无可比主线'
      if (row.error) break
      if (source==='online') await win.waitForTimeout(1600)
    }
    if (source === 'online' || process.env.MERIDIAN_CHECK_CACHE) {
      if (!row.error && process.env.MERIDIAN_CHECK_CACHE) {
        await select(c.order[0])
        await win.waitForFunction(mode => document.querySelector('[data-leg-mode]')?.dataset.legMode === mode &&
          !document.querySelector('[aria-busy=true], [data-testid^="review-pending-"], [data-testid^="leg-strategy-status-"]'),
          c.order[0], { timeout:60000 })
        const again = await rendered()
        const first = row.readings[c.order[0]]
        assert.deepEqual([again.km,again.ascent,again.stops],[first.km,first.ascent,first.stops])
      }
      await win.getByRole('button',{name:'算路与缓存',exact:true}).click()
      const entries = win.getByTestId('routing-log-entry').filter({hasText:'第 1 段'})
      await entries.first().waitFor({timeout:5000})
      row.logs = (await entries.allTextContents()).slice(0, process.env.MERIDIAN_CHECK_CACHE ? 4 : 3)
      await entries.first().locator('summary').click()
      await win.screenshot({ path:path.join(output,id+'-logs.jpg'), quality:75 })
      await win.keyboard.press('Escape')
      await win.getByTestId('routing-logs').waitFor({ state:'hidden', timeout:5000 })
    }
    if (!row.error) {
      const [main,low,short] = modes.map(mode=>row.readings[mode])
      assert.equal(new Set([main,low,short].map(q=>q.stops.join('|'))).size,1)
      row.distanceFail = short.km > Math.min(low.km, main.km)
      row.ascentFail = low.ascent > Math.min(short.ascent, main.ascent)
    }
    results.push(row)
    fs.writeFileSync(path.join(output,'results.json'), JSON.stringify({seed,source,inland,extended:process.argv.includes('--extended'),results},null,2))
    console.log(id,row.place,modes.map(k=>[row.readings[k]?.km,row.readings[k]?.ascent].join('/')).join(' '),
      row.error || (row.distanceFail?'里程倒挂 ':'')+(row.ascentFail?'爬升倒挂':'') || 'OK')
  }
  const failures = results.filter(r=>r.error||r.distanceFail||r.ascentFail)
  console.log('cases',results.length,'errors',results.filter(r=>r.error).length,'distance',results.filter(r=>r.distanceFail).length,'ascent',results.filter(r=>r.ascentFail).length)
  if (!results.length || failures.length) process.exitCode = 1
} finally {
  if (app) await app.close()
  fs.rmSync(profile, {recursive:true,force:true,maxRetries:4})
}
