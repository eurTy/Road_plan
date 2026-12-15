export const EARTH_RADIUS_M = 6371008.8
export const DEG_TO_RAD = Math.PI / 180

/**
 * Zero-allocation Float64 Haversine distance in meters (never Web Mercator).
 */
export function fastHaversineMeters(lon1: number, lat1: number, lon2: number, lat2: number): number {
  if (lon1 === lon2 && lat1 === lat2) return 0
  const dLat = (lat2 - lat1) * DEG_TO_RAD
  const dLon = (lon2 - lon1) * DEG_TO_RAD
  const rLat1 = lat1 * DEG_TO_RAD
  const rLat2 = lat2 * DEG_TO_RAD
  const sinDLat = Math.sin(dLat * 0.5)
  const sinDLon = Math.sin(dLon * 0.5)
  const a = sinDLat * sinDLat + Math.cos(rLat1) * Math.cos(rLat2) * sinDLon * sinDLon
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)))
  return EARTH_RADIUS_M * c
}

export function wrapLongitude(value: number): number {
  return value >= -180 && value <= 180 ? value : value - 360 * Math.floor((value + 180) / 360)
}

export function longitudeAt(a: number, b: number, fraction: number): number {
  return wrapLongitude(a + wrapLongitude(b - a) * fraction)
}
