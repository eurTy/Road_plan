package main

import "math"

// AlignmentQuery compares ordinary WGS-84 lines in order of travel. Heights
// are accepted but do not affect horizontal carriageway matching. The caller
// supplies nearM and minimumLengthM; sharedRunM <= 0 requests a full match.
type AlignmentQuery struct {
	Reference      [][]float64 `json:"reference"`
	Path           [][]float64 `json:"path"`
	NearM          float64     `json:"nearM"`
	MinimumLengthM float64     `json:"minimumLengthM"`
	SharedRunM     float64     `json:"sharedRunM"`
}

const alignmentRadiusM = 6371008.8
const alignmentRadians = math.Pi / 180
const alignmentBlockSize = 32

type alignmentPoint struct {
	lon, lat float64
}

type alignmentEdge struct {
	a                alignmentPoint
	dLon, dLat       float64
	beforeM, lengthM float64
}

type alignmentBounds struct {
	west, south, east, north float64
}

type alignmentLine struct {
	edges    []alignmentEdge
	blocks   []alignmentBounds
	vertices int
	lengthM  float64
	valid    bool
}

func alignmentHaversine(a, b alignmentPoint, cosA, cosB float64) float64 {
	if a == b {
		return 0
	}
	sinLat := math.Sin((b.lat - a.lat) * alignmentRadians * 0.5)
	sinLon := math.Sin((b.lon - a.lon) * alignmentRadians * 0.5)
	h := float64(sinLat*sinLat) + float64(cosA*cosB*sinLon*sinLon)
	return alignmentRadiusM * (2 * math.Atan2(math.Sqrt(h), math.Sqrt(math.Max(0, 1-h))))
}

func prepareAlignmentLine(coords [][]float64) *alignmentLine {
	line := &alignmentLine{vertices: len(coords), valid: true}
	if len(coords) < 2 {
		return line
	}
	line.edges = make([]alignmentEdge, 0, len(coords)-1)
	line.blocks = make([]alignmentBounds, 0, (len(coords)-2)/alignmentBlockSize+1)
	var a alignmentPoint
	var cosA float64
	for i, c := range coords {
		if len(c) < 2 || math.IsNaN(c[0]) || math.IsNaN(c[1]) || math.IsInf(c[0], 0) || math.IsInf(c[1], 0) {
			line.valid = false
			return line
		}
		b := alignmentPoint{c[0], c[1]}
		if i > 0 && a == b {
			continue
		}
		cosB := math.Cos(b.lat * alignmentRadians)
		if i > 0 {
			edge := alignmentEdge{a: a, dLon: b.lon - a.lon, dLat: b.lat - a.lat,
				beforeM: line.lengthM, lengthM: alignmentHaversine(a, b, cosA, cosB)}
			if len(line.edges)%alignmentBlockSize == 0 {
				line.blocks = append(line.blocks, alignmentBounds{a.lon, a.lat, a.lon, a.lat})
			}
			box := &line.blocks[len(line.blocks)-1]
			// Bound the actual floating-point interpolation, including the
			// t=1 result of a + (b-a) on a date-line-spanning edge.
			endLon, endLat := a.lon+edge.dLon, a.lat+edge.dLat
			box.west = math.Min(box.west, math.Min(a.lon, endLon))
			box.east = math.Max(box.east, math.Max(a.lon, endLon))
			box.south = math.Min(box.south, math.Min(a.lat, endLat))
			box.north = math.Max(box.north, math.Max(a.lat, endLat))
			line.edges = append(line.edges, edge)
			line.lengthM += edge.lengthM
		}
		a, cosA = b, cosB
	}
	return line
}

type alignmentProjection struct {
	point           alignmentPoint
	squared, metres float64
	edge            int
}

func (e *alignmentEdge) project(p alignmentPoint, scale float64, index int, hit *alignmentProjection) {
	x := e.dLon * scale
	denom := float64(x*x) + float64(e.dLat*e.dLat)
	t := 0.0
	if denom > 0 {
		px := (p.lon - e.a.lon) * scale
		py := p.lat - e.a.lat
		t = math.Max(0, math.Min(1, (float64(px*x)+float64(py*e.dLat))/denom))
	}
	q := alignmentPoint{e.a.lon + float64(t*e.dLon), e.a.lat + float64(t*e.dLat)}
	dx, dy := (p.lon-q.lon)*scale, p.lat-q.lat
	squared := float64(dx*dx) + float64(dy*dy)
	if squared < hit.squared || (squared == hit.squared && index < hit.edge) {
		hit.point, hit.squared, hit.edge = q, squared, index
		hit.metres = e.beforeM + float64(e.lengthM*t)
	}
}

func (box alignmentBounds) lowerBound(p alignmentPoint, scale float64) float64 {
	dx := math.Max(0, math.Max(box.west-p.lon, p.lon-box.east)) * scale
	dy := math.Max(0, math.Max(box.south-p.lat, p.lat-box.north))
	return float64(dx*dx) + float64(dy*dy)
}

// The previous sample often projects on the same edge. Its distance is a
// search bound only. Every block that could contain an equal or closer edge is
// still considered, and ties use the earliest edge in the original path.
func (line *alignmentLine) project(p alignmentPoint, scale float64, previous int) alignmentProjection {
	hit := alignmentProjection{point: p, squared: math.Inf(1), edge: -1}
	if previous >= 0 {
		line.edges[previous].project(p, scale, previous, &hit)
	}
	for b, box := range line.blocks {
		if box.lowerBound(p, scale) > hit.squared {
			continue
		}
		start, end := b*alignmentBlockSize, (b+1)*alignmentBlockSize
		if end > len(line.edges) {
			end = len(line.edges)
		}
		for i := start; i < end; i++ {
			if i != previous {
				line.edges[i].project(p, scale, i, &hit)
			}
		}
	}
	// The existing route cursor reports integer metres. Progress and shared-run
	// thresholds must be checked against that value, not the unrounded one.
	hit.metres = math.Round(hit.metres)
	return hit
}

func alignPrepared(ref, path *alignmentLine, nearM, minimumLengthM, sharedRunM float64) string {
	if !ref.valid || !path.valid || ref.lengthM < minimumLengthM || len(ref.edges) == 0 || path.vertices < 2 || len(path.edges) == 0 {
		return "uncertain"
	}
	count := int(math.Min(80, math.Max(8, math.Ceil(ref.lengthM/35))))
	sample, near, far, previousEdge := 0, 0, 0, -1
	first, last, runStart, runMatched := -1.0, -1.0, -1.0, 0.0
	previousMatch := math.Inf(-1)
	for _, e := range ref.edges {
		if e.lengthM == 0 {
			continue
		}
		for sample < count {
			along := (float64(sample) + 0.5) * ref.lengthM / float64(count)
			if along > e.beforeM+e.lengthM {
				break
			}
			sample++
			t := (along - e.beforeM) / e.lengthM
			point := alignmentPoint{e.a.lon + float64(t*e.dLon), e.a.lat + float64(t*e.dLat)}
			cosLat := math.Cos(point.lat * alignmentRadians)
			match := path.project(point, math.Max(0.1, cosLat), previousEdge)
			previousEdge = match.edge
			offset := alignmentHaversine(point, match.point, cosLat, math.Cos(match.point.lat*alignmentRadians))
			if offset > 70 {
				far++
			}
			if sharedRunM > 0 && !math.IsInf(sharedRunM, 0) {
				if offset > nearM || match.metres < previousMatch-2 {
					runStart = -1
				}
				if offset <= nearM {
					if runStart < 0 {
						runStart, runMatched = along, match.metres
					}
					run, progress := along-runStart, match.metres-runMatched
					if run >= sharedRunM && progress >= run*0.8 && progress <= run*1.25 {
						return "matches"
					}
				}
				previousMatch = match.metres
			}
			if offset > nearM || (last >= 0 && match.metres < last-8) {
				continue
			}
			if first < 0 {
				first = match.metres
			}
			last = math.Max(last, match.metres)
			near++
		}
		if sample == count {
			break
		}
	}
	if float64(near)/float64(count) >= 0.85 && first >= 0 && last-first >= ref.lengthM*0.70 {
		return "matches"
	}
	if float64(far)/float64(count) >= 0.80 {
		return "away"
	}
	return "uncertain"
}

func alignRoutes(q AlignmentQuery) string {
	return alignPrepared(prepareAlignmentLine(q.Reference), prepareAlignmentLine(q.Path), q.NearM, q.MinimumLengthM, q.SharedRunM)
}
