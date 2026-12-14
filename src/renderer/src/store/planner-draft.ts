import { canResolvePlace } from '@shared/geo'
import { plannerMode, type ProjectStatePayload, type RouteLeg } from '@shared/types'
import { mergedStopIndices, restoreMergedStops, selectMeasuredLegs, useAppStore } from './useAppStore'

type State = ReturnType<typeof useAppStore.getState>
type Draft = Pick<State, 'routeName' | 'waypoints' | 'cuePoints'> & {
  legs: (RouteLeg & { mergedStops?: number[] })[]
}

let database: Promise<IDBDatabase> | undefined

function open() {
  return database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('meridian-planner', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('drafts')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
  })
}

function withoutPrivateNames(waypoints: State['waypoints'], project: ProjectStatePayload) {
  return waypoints.map(w => w.place && !canResolvePlace([w.lon, w.lat], project.privacyZones)
    ? { ...w, place: undefined } : w)
}

async function save(s: State) {
  if (!s.project || s.legs.some(l => l.isPending)) return
  const db = await open()
  const tx = db.transaction('drafts', 'readwrite')
  const store = tx.objectStore('drafts')
  if (!s.waypoints.length) store.delete(s.project.filePath)
  else {
    const draft: Draft = {
      routeName: s.routeName,
      waypoints: withoutPrivateNames(s.waypoints, s.project),
      legs: s.legs.map(({ diagnostics, reviewPending, ...leg }) => ({ ...leg, mergedStops: mergedStopIndices(leg) })),
      cuePoints: s.cuePoints
    }
    store.put(draft, s.project.filePath)
  }
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error)
  })
}

async function read(path: string): Promise<Draft | undefined> {
  const db = await open()
  return new Promise((resolve, reject) => {
    const request = db.transaction('drafts').objectStore('drafts').get(path)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

let pending: ReturnType<typeof setTimeout> | undefined
let warned = false
function failed() {
  if (!warned) useAppStore.getState().pushToast('本机路书副本不可用，请及时导出', 'warning')
  warned = true
}

export function watchPlannerDraft() {
  const unsubscribe = useAppStore.subscribe((s, previous) => {
    if (!s.project || previous.project?.filePath !== s.project.filePath ||
      (s.waypoints === previous.waypoints && s.legs === previous.legs &&
       s.cuePoints === previous.cuePoints && s.routeName === previous.routeName)) return
    clearTimeout(pending)
    pending = setTimeout(() => { void save(useAppStore.getState()).catch(failed) }, 120)
  })
  const flush = () => {
    clearTimeout(pending)
    void save(useAppStore.getState()).catch(failed)
  }
  window.addEventListener('pagehide', flush)
  return () => {
    clearTimeout(pending)
    window.removeEventListener('pagehide', flush)
    unsubscribe()
  }
}

export async function openPlannerProject(project: ProjectStatePayload, fresh = false) {
  const initial = useAppStore.getState()
  if (initial.project?.filePath === project.filePath && !fresh) return initial.setProject(project)
  clearTimeout(pending)
  try {
    if (initial.project) await save(initial)
    const draft = fresh ? undefined : await read(project.filePath)
    const current = useAppStore.getState()
    if (current.project !== initial.project) return
    if (current.waypoints !== initial.waypoints || (!initial.project && current.waypoints.length)) {
      current.setProject(project)
      return
    }
    const legs = draft?.legs.map(({ mergedStops, ...leg }) => {
      leg.mode = plannerMode(leg.mode)
      restoreMergedStops(leg, mergedStops)
      return leg
    }) ?? []
    const waypoints = (draft?.waypoints ?? []).map(w => w.nextMode ? { ...w, nextMode: plannerMode(w.nextMode) } : w)
    if (current.waypoints.length) current.clearRoute()
    current.setProject(project)
    useAppStore.setState({
      routeName: draft?.routeName ?? useAppStore.getInitialState().routeName,
      waypoints: withoutPrivateNames(waypoints, project),
      legs: selectMeasuredLegs({ legs, dismissedRiskKeys: current.dismissedRiskKeys }), cuePoints: draft?.cuePoints ?? [], undoStack: [], redoStack: [],
      activeBendLegId: undefined, focusedRisk: null, pendingInsertLegIndex: null
    })
  } catch {
    initial.setProject(project)
    failed()
  }
}
