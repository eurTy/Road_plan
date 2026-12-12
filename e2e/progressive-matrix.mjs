import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

// The matrix runs inside the same hidden Electron fixture as tunnel-live, with the
// public service, real RD5 validation and a controlled HTTP denial for one case.
export async function matrix({ win, cases, measure, report, output, calls, setLabel, environmentKey, version }) {
  const tests = [
    ...cases,
    { id: 'nanchang', points: [[115.8401,28.6805],[115.8983,28.685]] },
    { id: 'guangzhou', points: [[113.2511,23.1224],[113.2638,23.1021]] },
    { id: 'guangzhou-east', points: [[113.3082,23.1263],[113.3191,23.0939]], mode: 'cycle-low-climb' },
    { id: 'fayet', points: [[6.3636307,43.734857],[6.3673471,43.7355092]] },
    { id: 'paris', points: [[2.34112,48.86203],[2.34931,48.85914]], mode: 'cycle-shortest' },
    ...['taizhou-403','taizhou-warm'].map(id => ({ id, points: [[121.44103,28.65417],[121.03284,28.21950]], mode: 'cycle-shortest' }))
  ]
  assert(report.keyPresent)
  const summary = []
  const only = process.env.ROADPLAN_MATRIX_CASE
  for (const t of tests.filter(row => !only || row.id === only)) {
    await setLabel(t.id, t.id === 'taizhou-403')
    const { first, last, firstMs, finalMs, state } = await win.evaluate(async ({ t, environmentKey }) => {
      const api = window.roadplan, key = localStorage.getItem('roadplan_amap_key')?.trim() || environmentKey
      let resolve
      const update = new Promise(done => { resolve = done })
      const unsubscribe = api.onRouteReviewUpdate?.(packet => { if (packet.requestKey === t.id) resolve(packet) })
      const now = performance.now()
      try {
        const first = await api.computeRoute(t.points, t.mode ?? 'cycle-main', {
          requestKey: t.id, amapReviewKey: key,
          reviewContext: { projectRevision: 1, legId: t.id, legRevision: 1, inputHash: 'fixture-' + t.id }
        })
        const firstMs = Math.round(performance.now() - now)
        const packet = first.reviewPending ? await Promise.race([update, new Promise((_, reject) =>
          setTimeout(() => reject(Error('Review did not settle')), 24000))]) : undefined
        return { first, firstMs, finalMs: Math.round(performance.now() - now),
          state: packet?.status ?? 'direct', last: packet?.result ?? first }
      } finally { unsubscribe?.() }
    }, { t, environmentKey })
    const traffic = (await calls()).filter(c => c.label === t.id)
    const view = r => {
      const g = measure(r.coordinates, { tunnelSamples: [], ...t })
      return { metres: r.distanceM, ascent: r.ascentM, source: r.source, risk: r.risks?.map(k => k.access).filter(Boolean),
        ...g, review: r.review?.amapCheck?.status, choices: r.review?.alternatives?.map(a => [a.source, a.path.distanceM, !!a.reviewOnly]) }
    }
    const initial = view(first), final = view(last)
    const row = { id: t.id, mode: t.mode ?? 'cycle-main', firstMs, finalMs, state, initial, final, stable: initial.geometrySha256 === final.geometrySha256,
      amap: traffic.filter(n => n.name === 'amap-bicycling').length, gets: traffic.filter(n => n.name === 'brouter-get').length,
      downloads: traffic.filter(n => n.name === 'rd5').length, timings: last.diagnostics?.timings, dispatch: first.diagnostics,
      traffic: traffic.map(({ endsGcj02, graphError, ...rest }) => rest) }
    summary.push(row)
    fs.writeFileSync(path.join(output, version + (only ? '-' + t.id : '') + '.json'), JSON.stringify(summary,null,2))
    console.log(t.id, firstMs, finalMs, state, first.source, initial.metres, final.metres, row.stable, 'AMap', row.amap, 'GET', row.gets, 'rd5', row.downloads)
  }
  assert(summary.length > 0)
  for (const r of summary) {
    assert(r.initial.metres > 0 && r.initial.source !== 'direct' && r.gets <= 6, r.id)
    if (cases.some(t => t.id === r.id)) {
      assert(r.stable && r.amap > 0, r.id)
      assert(r.initial.samplesWithin25M === 0 && r.initial.vertexCount === r.initial.elevatedVertices, r.id)
    }
    if (['paris', 'fayet'].includes(r.id)) assert(r.state === 'direct' && !r.downloads && r.initial.source === 'online-brouter', r.id)
    if (r.id === 'taizhou-403') assert(r.traffic.some(n => n.simulated && n.http === 403) && r.downloads && r.initial.source === 'local-brouter')
    if (r.id === 'taizhou-warm') assert(!r.downloads && !r.gets && r.initial.source === 'local-brouter')
  }
}
