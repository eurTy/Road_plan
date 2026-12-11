package main

import "math"

const (
	roadSnapRadius   = 250.0
	roadGridSize     = 0.01
	degreeMetres     = math.Pi * graphEarthRadius / 180
	roadGridColumns  = 36000
	roadGridLatitude = 9000
)

type roadPoint struct{ lon, lat, height float64 }
type roadCell struct{ x, y int }

type localMapStatus struct {
	Sources   []string `json:"sources"`
	Nodes     int      `json:"nodes"`
	Segments  int      `json:"segments"`
	Elevation string   `json:"elevation,omitempty"`
}

func validLonLat(lon, lat float64) bool {
	return lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90
}

func pointForVertex(vertex roadVertex) roadPoint {
	return roadPoint{float64(vertex.Lon) / 1e7, float64(vertex.Lat) / 1e7, float64(vertex.Height)}
}

func (p roadPoint) distance(other roadPoint) float64 {
	return graphDistance(p.lon, p.lat, other.lon, other.lat)
}

func (p roadPoint) coord() []float64 {
	if p.height == float64(missingHeight) {
		return []float64{p.lon, p.lat}
	}
	return []float64{p.lon, p.lat, p.height}
}

func wrappedLongitude(lon float64) float64 {
	if lon > 180 {
		return lon - 360
	}
	if lon < -180 {
		return lon + 360
	}
	return lon
}

func projectRoadPoint(point, a, b roadPoint) (roadPoint, float64, float64) {
	cosLat := math.Cos(point.lat * math.Pi / 180)
	dx, dy := wrappedLongitude(b.lon-a.lon)*cosLat, b.lat-a.lat
	x, y := wrappedLongitude(point.lon-a.lon)*cosLat, point.lat-a.lat
	fraction := 0.0
	if squared := dx*dx + dy*dy; squared > 0 {
		fraction = max(0, min(1, (x*dx+y*dy)/squared))
	}
	projected := a
	switch fraction {
	case 0:
	case 1:
		projected = b
	default:
		projected = roadPoint{wrappedLongitude(a.lon + fraction*wrappedLongitude(b.lon-a.lon)),
			a.lat + fraction*(b.lat-a.lat), float64(missingHeight)}
		if a.height != float64(missingHeight) && b.height != float64(missingHeight) {
			projected.height = a.height + fraction*(b.height-a.height)
		}
	}
	return projected, fraction, point.distance(projected)
}

func roadCellOf(lon, lat float64) roadCell {
	return roadCell{int(math.Floor(lon / roadGridSize)), int(math.Floor(lat / roadGridSize))}
}

func wrappedRoadCellX(x int) int {
	const half = roadGridColumns / 2
	return ((x+half)%roadGridColumns+roadGridColumns)%roadGridColumns - half
}

func roadEvidenceKey(cell roadCell) uint32 {
	return uint32((cell.y+roadGridLatitude)*roadGridColumns + wrappedRoadCellX(cell.x) + roadGridColumns/2)
}

type stopMatch struct {
	point    roadPoint
	distance float64
	fraction float64
	segment  uint32
}

// The evidence flag describes nearby imported data even when no legal snap is available.
func (g *roadNetwork) matchStop(point roadPoint, avoid []avoidCircle) (map[uint32][]stopMatch, bool) {
	matches := make(map[uint32][]stopMatch)
	seen := make(map[uint32]bool)
	evidence := false
	inspect := func(index uint32) {
		if seen[index] {
			return
		}
		seen[index] = true
		segment := g.segment(index)
		a, b := g.vertexPoint(segment.From), g.vertexPoint(segment.To)
		projected, fraction, distance := projectRoadPoint(point, a, b)
		if distance > roadSnapRadius {
			return
		}
		evidence = true
		if crossesAvoidance(projected, projected, avoid) {
			return
		}
		component := packedU32(g.components, segment.From)
		choices := matches[component]
		insert := len(choices)
		for i, old := range choices {
			if distance < old.distance-0.001 || math.Abs(distance-old.distance) <= 0.001 && index < old.segment {
				insert = min(insert, i)
			}
			if g.segment(old.segment).Way == segment.Way && old.point.distance(projected) < 35 {
				if insert > i {
					return
				}
				choices = append(choices[:i], choices[i+1:]...)
				break
			}
		}
		const maxCandidates = 12
		if insert < maxCandidates {
			choices = append(choices, stopMatch{})
			copy(choices[insert+1:], choices[insert:])
			choices[insert] = stopMatch{projected, distance, fraction, index}
			matches[component] = choices[:min(len(choices), maxCandidates)]
		}
	}
	latRange := roadSnapRadius / degreeMetres
	lonRange := min(180, latRange/max(0.000001, math.Cos(math.Min(90, math.Abs(point.lat)+latRange)*math.Pi/180)))
	lower := roadCellOf(point.lon-lonRange, point.lat-latRange)
	upper := roadCellOf(point.lon+lonRange, point.lat+latRange)
	for x := lower.x; x <= min(upper.x, lower.x+roadGridColumns-1); x++ {
		col := wrappedRoadCellX(x)
		for y := max(lower.y, -roadGridLatitude); y <= min(upper.y, roadGridLatitude); y++ {
			key := roadEvidenceKey(roadCell{col, y})
			edges := g.cellSegments(key)
			if !evidence {
				_, restrictedEvidence := searchPackedKey(g.evidence, key)
				evidence = len(edges) > 0 || restrictedEvidence
			}
			for i := 0; i < len(edges)/4; i++ {
				inspect(packedU32(edges, uint32(i)))
			}
		}
	}
	for i := 0; i < len(g.longEdges)/4; i++ {
		inspect(packedU32(g.longEdges, uint32(i)))
	}
	return matches, evidence
}
