import fs from 'fs'
import os from 'os'
import path from 'path'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { GeoPackageStore } from '../main/db/geopackage'
import { ingestTracksIntoStore, parseTrackFileEntries, parseXmlTrackBuffer } from '../main/io/track-importer'

const tmpDirs: string[] = []
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadplan-imp-'))
  tmpDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

const SAMPLE_GPX = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="TestDevice">
  <trk>
    <name>Morning Ride</name>
    <trkseg>
      <trkpt lat="39.9000" lon="116.3900"><ele>45</ele><time>2026-05-01T08:00:00Z</time></trkpt>
      <trkpt lat="39.9020" lon="116.3920"><ele>46</ele><time>2026-05-01T08:01:00Z</time></trkpt>
    </trkseg>
    <trkseg>
      <trkpt lat="39.9200" lon="116.4100"><ele>50</ele><time>2026-05-01T08:20:00Z</time></trkpt>
      <trkpt lat="39.9220" lon="116.4120"><ele>51</ele><time>2026-05-01T08:21:00Z</time></trkpt>
    </trkseg>
  </trk>
</gpx>`

describe('Track Importer (GPX / ZIP / Pause Gaps / Deduplication)', () => {
  it('preserves multi-trkseg timer pauses as separate subTracks and flags pause anomaly', () => {
    const parsed = parseXmlTrackBuffer(SAMPLE_GPX, 'gpx', 'ride.gpx', 'sha_1')
    expect(parsed.subTracks.length).toBe(2)
    expect(parsed.hasTimerEvents).toBe(true)
    expect(parsed.anomalies.some((a) => a.type === 'timer_pause')).toBe(true)
  })

  it('stream-reads GPX inside ZIP without unpacking and deduplicates identical imports', async () => {
    const dir = makeTmpDir()
    const zip = new JSZip()
    zip.file('nested/morning.gpx', SAMPLE_GPX)
    const zipPath = path.join(dir, 'archive.zip')
    fs.writeFileSync(zipPath, await zip.generateAsync({ type: 'nodebuffer' }))

    const { parsedTracks, errors } = await parseTrackFileEntries([zipPath])
    expect(errors.length).toBe(0)
    expect(parsedTracks.length).toBe(1)

    const store = new GeoPackageStore()
    await store.openOrCreate(path.join(dir, 'footprints.gpkg'))

    const rep1 = ingestTracksIntoStore(store, parsedTracks, [zipPath])
    expect(rep1.importedRecords.length).toBe(1)
    expect(rep1.duplicateFiles.length).toBe(0)

    // Re-importing same file must be deduplicated
    const rep2 = ingestTracksIntoStore(store, parsedTracks, [zipPath])
    expect(rep2.importedRecords.length).toBe(0)
    expect(rep2.duplicateFiles.length).toBe(1)
  })

  it('surfaces errors for empty/corrupt/unsupported files without aborting valid batch entries and preserves per-file localRef', async () => {
    const dir = makeTmpDir()
    const validPath = path.join(dir, 'valid.gpx')
    const emptyGpxPath = path.join(dir, 'empty.gpx')
    const txtPath = path.join(dir, 'readme.txt')
    fs.writeFileSync(validPath, SAMPLE_GPX, 'utf8')
    fs.writeFileSync(emptyGpxPath, '<?xml version="1.0"?><gpx version="1.1"></gpx>', 'utf8')
    fs.writeFileSync(txtPath, 'not a track', 'utf8')

    const { parsedTracks, errors } = await parseTrackFileEntries([txtPath, emptyGpxPath, validPath])
    expect(parsedTracks.length).toBe(1)
    expect(parsedTracks[0].sourcePath).toBe(validPath)
    expect(errors.length).toBe(2)

    const store = new GeoPackageStore()
    await store.openOrCreate(path.join(dir, 'footprints.gpkg'))
    const rep = ingestTracksIntoStore(store, parsedTracks, [txtPath, emptyGpxPath, validPath], errors)
    expect(rep.importedRecords.length).toBe(1)
    expect(rep.errors?.length).toBe(2)
    expect(store.getStatePayload().records[0].fileName).toBe('valid.gpx')
  })
})
