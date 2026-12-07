import type { RoadPlanAPI } from '../shared/ipc'

declare global {
  interface Window {
    roadplan: RoadPlanAPI
  }
}

export {}
