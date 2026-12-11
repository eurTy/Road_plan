package main

import (
	"bufio"
	"compress/gzip"
	"encoding/gob"
	"fmt"
	"math"
	"os"
	"slices"
)

const (
	roadSnapRadius   = 250.0
	roadGridSize     = 0.01
	degreeMetres     = math.Pi * graphEarthRadius / 180
	roadGridColumns  = 36000
	roadGridLatitude = 9000
)

type roadPoint struct{ lon, lat, height float64 }
type roadCell struct{ x, y int }

type roadNetwork struct {
	roadFile
	offsets    []uint32
	outgoing   []uint32
	lengths    []float64
	components []uint32
	grid       map[roadCell][]uint32
	long       []uint32
	turns      []turnState
}

type localMapStatus struct {
	Sources   []string `json:"sources"`
	Nodes     int      `json:"nodes"`
	Segments  int      `json:"segments"`
	Elevation string   `json:"elevation,omitempty"`
}

func (g *roadNetwork) status() localMapStatus {
	return localMapStatus{g.Sources, len(g.Vertices), len(g.Segments), g.Elevation}
}

func readRoadNetwork(filename string) (*roadNetwork, error) {
	file, err := os.Open(filename)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	input := bufio.NewReader(file)
	magic, err := input.Peek(len(roadFileMagic))
	if err != nil || string(magic) != roadFileMagic {
		return nil, fmt.Errorf("unrecognized RoadPlan road network format")
	}
	_, _ = input.Discard(len(roadFileMagic))
	unzip, err := gzip.NewReader(input)
	if err != nil {
		return nil, err
	}
	defer unzip.Close()
	var stored roadFile
	if err = gob.NewDecoder(unzip).Decode(&stored); err != nil {
		return nil, err
	}
	return buildRoadNetwork(stored)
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

func buildRoadNetwork(file roadFile) (*roadNetwork, error) {
	g := &roadNetwork{roadFile: file, offsets: make([]uint32, len(file.Vertices)+1),
		lengths: make([]float64, len(file.Segments)), components: make([]uint32, len(file.Vertices)),
		grid: make(map[roadCell][]uint32)}
	if len(file.Vertices) == 0 || len(file.Segments) == 0 {
		return nil, fmt.Errorf("empty road network")
	}
	if len(file.RoadEvidence) > 0 && (!slices.IsSorted(file.RoadEvidence) ||
		file.RoadEvidence[len(file.RoadEvidence)-1] >= roadGridColumns*(2*roadGridLatitude+1)) {
		return nil, fmt.Errorf("invalid road data coverage")
	}
	for i, vertex := range file.Vertices {
		p := pointForVertex(vertex)
		if !validLonLat(p.lon, p.lat) {
			return nil, fmt.Errorf("invalid road position")
		}
		g.components[i] = uint32(i)
	}
	for i, segment := range file.Segments {
		if segment.From >= uint32(len(file.Vertices)) || segment.To >= uint32(len(file.Vertices)) || segment.Way >= uint32(len(file.Ways)) {
			return nil, fmt.Errorf("invalid road connection")
		}
		way := file.Ways[segment.Way]
		if way.Direction == 0 || way.Direction > 3 || !(way.SideCost >= 1 && way.SideCost <= 4) {
			return nil, fmt.Errorf("invalid road properties")
		}
		a, b := pointForVertex(file.Vertices[segment.From]), pointForVertex(file.Vertices[segment.To])
		g.lengths[i] = a.distance(b)
		for _, arc := range []uint32{uint32(i) * 2, uint32(i)*2 + 1} {
			if g.permitsArc(arc) {
				from, _ := g.arcEndpoints(arc)
				g.offsets[from+1]++
			}
		}
		rootA, rootB := g.component(segment.From), g.component(segment.To)
		if rootA != rootB {
			g.components[max(rootA, rootB)] = min(rootA, rootB)
		}
		lower := roadCellOf(min(a.lon, b.lon), min(a.lat, b.lat))
		upper := roadCellOf(max(a.lon, b.lon), max(a.lat, b.lat))
		if (upper.x-lower.x+1)*(upper.y-lower.y+1) > 48 || math.Abs(b.lon-a.lon) > 180 {
			g.long = append(g.long, uint32(i))
		} else {
			for x := lower.x; x <= upper.x; x++ {
				for y := lower.y; y <= upper.y; y++ {
					cell := roadCell{wrappedRoadCellX(x), y}
					g.grid[cell] = append(g.grid[cell], uint32(i))
				}
			}
		}
	}
	for i := 1; i < len(g.offsets); i++ {
		g.offsets[i] += g.offsets[i-1]
	}
	for i := range g.components {
		g.components[i] = g.component(uint32(i))
	}
	insert := append([]uint32(nil), g.offsets[:len(file.Vertices)]...)
	g.outgoing = make([]uint32, g.offsets[len(file.Vertices)])
	for i := range g.Segments {
		for _, arc := range []uint32{uint32(i) * 2, uint32(i)*2 + 1} {
			if g.permitsArc(arc) {
				from, _ := g.arcEndpoints(arc)
				g.outgoing[insert[from]] = arc
				insert[from]++
			}
		}
	}
	for _, rule := range file.Turns {
		for _, arc := range rule.Arcs {
			if arc/2 >= uint32(len(file.Segments)) {
				return nil, fmt.Errorf("invalid turn restriction")
			}
		}
	}
	g.turns = compileTurns(file.Turns)
	return g, nil
}

func (g *roadNetwork) component(index uint32) uint32 {
	for g.components[index] != index {
		g.components[index] = g.components[g.components[index]]
		index = g.components[index]
	}
	return index
}

func (g *roadNetwork) arcEndpoints(arc uint32) (from, to uint32) {
	segment := g.Segments[arc/2]
	if arc%2 == 0 {
		return segment.From, segment.To
	}
	return segment.To, segment.From
}

func (g *roadNetwork) permitsArc(arc uint32) bool {
	return g.Ways[g.Segments[arc/2].Way].Direction&(roadForward<<(arc%2)) != 0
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
		segment := g.Segments[index]
		a, b := pointForVertex(g.Vertices[segment.From]), pointForVertex(g.Vertices[segment.To])
		projected, fraction, distance := projectRoadPoint(point, a, b)
		if distance > roadSnapRadius {
			return
		}
		evidence = true
		if crossesAvoidance(projected, projected, avoid) {
			return
		}
		component := g.components[segment.From]
		choices := matches[component]
		insert := len(choices)
		for i, old := range choices {
			if distance < old.distance-0.001 || math.Abs(distance-old.distance) <= 0.001 && index < old.segment {
				insert = min(insert, i)
			}
			if g.Segments[old.segment].Way == segment.Way && old.point.distance(projected) < 35 {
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
			cell := roadCell{col, y}
			edges := g.grid[cell]
			if !evidence {
				_, restrictedEvidence := slices.BinarySearch(g.RoadEvidence, roadEvidenceKey(cell))
				evidence = len(edges) > 0 || restrictedEvidence
			}
			for _, index := range edges {
				inspect(index)
			}
		}
	}
	for _, index := range g.long {
		inspect(index)
	}
	return matches, evidence
}
