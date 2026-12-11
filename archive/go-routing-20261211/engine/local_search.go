package main

import (
	"cmp"
	"container/heap"
	"context"
	"fmt"
	"math"
	"slices"
)

type roadNogo struct {
	Lon             float64 `json:"lon"`
	Lat             float64 `json:"lat"`
	RadiusM         float64 `json:"radiusM"`
	AllowNearbySnap bool    `json:"allowNearbySnap,omitempty"`
}

type avoidCircle struct {
	centre          roadPoint
	radius          float64
	latRange        float64
	lonRange        float64
	allowNearbySnap bool
}

func prepareAvoidance(places []roadNogo) ([]avoidCircle, error) {
	var result []avoidCircle
	for _, place := range places {
		if !validLonLat(place.Lon, place.Lat) || !(place.RadiusM > 0 && place.RadiusM < 1e7) {
			return nil, fmt.Errorf("invalid route avoidance circle")
		}
		latRange := place.RadiusM / degreeMetres
		lonRange := latRange / max(0.000001, math.Cos(math.Min(90, math.Abs(place.Lat)+latRange)*math.Pi/180))
		result = append(result, avoidCircle{roadPoint{place.Lon, place.Lat, 0}, place.RadiusM, latRange, lonRange, place.AllowNearbySnap})
	}
	return result, nil
}

func crossesAvoidance(a, b roadPoint, avoid []avoidCircle) bool {
	for _, area := range avoid {
		centre := area.centre
		if centre.lat+area.latRange <= min(a.lat, b.lat) || centre.lat-area.latRange >= max(a.lat, b.lat) {
			continue
		}
		aLon := wrappedLongitude(a.lon - centre.lon)
		bLon := aLon + wrappedLongitude(b.lon-a.lon)
		if math.Abs(aLon) < 160 && math.Abs(bLon) < 160 &&
			(min(aLon, bLon) > area.lonRange || max(aLon, bLon) < -area.lonRange) {
			continue
		}
		_, _, distance := projectRoadPoint(centre, a, b)
		if distance < area.radius {
			return true
		}
	}
	return false
}

type localRouteRequest struct {
	Points [][]float64 `json:"points"`
	Nogos  []roadNogo  `json:"nogos,omitempty"`
	Mode   string      `json:"mode"`
	Climb  string      `json:"climb,omitempty"`
}

type localRouteResult struct {
	Baseline      *GraphData  `json:"baseline,omitempty"`
	Candidate     *GraphData  `json:"candidate,omitempty"`
	SnapDistances []float64   `json:"snapDistances,omitempty"`
	SnapPoints    [][]float64 `json:"snapPoints,omitempty"`
	Issue         string      `json:"issue,omitempty"`
	Stop          int         `json:"stop,omitempty"`
	MissingStops  []int       `json:"missingStops,omitempty"`
}

func (g *roadNetwork) route(ctx context.Context, req localRouteRequest) (localRouteResult, error) {
	if len(req.Points) < 2 || len(req.Points) > 512 || len(req.Nogos) > 1024 {
		return localRouteResult{}, fmt.Errorf("unsupported number of route points or avoidance circles")
	}
	switch req.Mode {
	case "distance", "major", "climb", "frontage":
	default:
		return localRouteResult{}, fmt.Errorf("unknown routing profile")
	}
	avoid, err := prepareAvoidance(req.Nogos)
	if err != nil {
		return localRouteResult{}, err
	}
	var blockedPins []avoidCircle
	for _, circle := range avoid {
		if !circle.allowNearbySnap {
			blockedPins = append(blockedPins, circle)
		}
	}
	perStop := make([]map[uint32][]stopMatch, 0, len(req.Points))
	pins := make([]roadPoint, 0, len(req.Points))
	var missingStops []int
	noSnap := 0
	for i, point := range req.Points {
		if len(point) != 2 || !validLonLat(point[0], point[1]) {
			return localRouteResult{}, fmt.Errorf("invalid route point")
		}
		if err := ctx.Err(); err != nil {
			return localRouteResult{}, err
		}
		pin := roadPoint{point[0], point[1], float64(missingHeight)}
		if crossesAvoidance(pin, pin, blockedPins) {
			return localRouteResult{Issue: "blocked-stop", Stop: i + 1}, nil
		}
		matches, evidence := g.matchStop(pin, avoid)
		if len(matches) == 0 {
			if !evidence {
				missingStops = append(missingStops, i+1)
			} else if noSnap == 0 {
				noSnap = i + 1
			}
		}
		perStop = append(perStop, matches)
		pins = append(pins, pin)
	}
	if len(missingStops) > 0 {
		return localRouteResult{Issue: "outside", Stop: missingStops[0], MissingStops: missingStops}, nil
	}
	if noSnap > 0 {
		return localRouteResult{Issue: "no-snap", Stop: noSnap}, nil
	}
	type componentMatch struct {
		id       uint32
		distance float64
	}
	var components []componentMatch
	for id := range perStop[0] {
		var sum float64
		for _, matches := range perStop {
			match, found := matches[id]
			if !found {
				sum = math.Inf(1)
				break
			}
			sum += match[0].distance
		}
		if !math.IsInf(sum, 1) {
			components = append(components, componentMatch{id, sum})
		}
	}
	if len(components) == 0 {
		return localRouteResult{Issue: "disconnected"}, nil
	}
	slices.SortFunc(components, func(a, b componentMatch) int {
		if a.distance == b.distance {
			return cmp.Compare(a.id, b.id)
		}
		return cmp.Compare(a.distance, b.distance)
	})
	mode := "distance"
	if req.Mode == "frontage" {
		mode = req.Mode
	}
	var baseline *GraphData
	var snapped []stopMatch
	matches := make([][]stopMatch, len(perStop))
	for _, component := range components {
		for i, stop := range perStop {
			matches[i] = stop[component.id]
		}
		baseline, snapped, err = newRoadSearch(g, matches, pins, avoid).find(ctx, mode, req.Climb)
		if err != nil {
			return localRouteResult{}, err
		}
		if baseline != nil {
			break
		}
	}
	if baseline == nil {
		return localRouteResult{Issue: "no-route"}, nil
	}
	result := localRouteResult{Baseline: baseline, SnapDistances: make([]float64, 0, len(snapped))}
	for _, match := range snapped {
		result.SnapDistances = append(result.SnapDistances, match.distance)
		result.SnapPoints = append(result.SnapPoints, []float64{match.point.lon, match.point.lat})
	}
	if req.Mode == "major" || req.Mode == "climb" && g.Elevation != "" {
		fixed := make([][]stopMatch, len(snapped))
		for i, match := range snapped {
			fixed[i] = []stopMatch{match}
		}
		candidate, _, err := newRoadSearch(g, fixed, pins, avoid).find(ctx, req.Mode, req.Climb)
		if err == nil {
			result.Candidate = candidate
		}
	}
	return result, nil
}

type roadStep struct {
	to, arc uint32
	length  float64
}

type snapVertex struct {
	stopMatch
	node     uint32
	outgoing []roadStep
}

type roadSearch struct {
	network  *roadNetwork
	stops    []map[uint32]stopMatch
	pins     []roadPoint
	snaps    []snapVertex
	split    map[uint32]roadStep
	avoid    []avoidCircle
	distance []float64
}

func newRoadSearch(g *roadNetwork, matches [][]stopMatch, pins []roadPoint, avoid []avoidCircle) *roadSearch {
	result := &roadSearch{network: g, split: make(map[uint32]roadStep), avoid: avoid, pins: pins}
	onSegment := make(map[uint32][]int)
	vertices := g.vertexCount()
	for _, choices := range matches {
		stops := make(map[uint32]stopMatch)
		for _, stop := range choices {
			segment := g.segment(stop.segment)
			var node uint32
			switch stop.fraction {
			case 0:
				node = segment.From
			case 1:
				node = segment.To
			default:
				position := -1
				for _, index := range onSegment[stop.segment] {
					if result.snaps[index].fraction == stop.fraction {
						position = index
						break
					}
				}
				if position == -1 {
					position = len(result.snaps)
					newNode := uint32(vertices + position)
					result.snaps = append(result.snaps, snapVertex{stopMatch: stop, node: newNode})
					onSegment[stop.segment] = append(onSegment[stop.segment], position)
				}
				node = result.snaps[position].node
			}
			if old, found := stops[node]; !found || stop.distance < old.distance {
				stops[node] = stop
			}
		}
		result.stops = append(result.stops, stops)
	}
	for segment, points := range onSegment {
		slices.SortFunc(points, func(a, b int) int {
			if result.snaps[a].fraction < result.snaps[b].fraction {
				return -1
			}
			return 1
		})
		forward := segment * 2
		from, end := g.arcEndpoints(forward)
		connect := func(from, to uint32) {
			length := result.point(from).distance(result.point(to))
			result.addStep(from, roadStep{to, forward, length})
			result.addStep(to, roadStep{from, forward + 1, length})
		}
		for _, index := range points {
			node := result.snaps[index].node
			connect(from, node)
			from = node
		}
		connect(from, end)
	}
	result.distance = make([]float64, len(result.stops))
	for i := len(result.stops) - 2; i >= 0; i-- {
		result.distance[i] = result.distance[i+1] + pins[i].distance(pins[i+1])
	}
	return result
}

func (s *roadSearch) addStep(from uint32, step roadStep) {
	if !s.network.permitsArc(step.arc) {
		return
	}
	if index := int(from) - s.network.vertexCount(); index >= 0 {
		s.snaps[index].outgoing = append(s.snaps[index].outgoing, step)
	} else {
		s.split[step.arc] = step
	}
}

func (s *roadSearch) point(node uint32) roadPoint {
	vertices := s.network.vertexCount()
	if int(node) < vertices {
		return s.network.vertexPoint(node)
	}
	return s.snaps[int(node)-vertices].point
}

type pathState struct {
	node, turn, arrival uint32
	next                int
}

const noArrival = ^uint32(0)

type pathStep struct {
	state  pathState
	cost   float64
	parent int
	arc    uint32
}

type pendingPath struct {
	index    int
	estimate float64
}

type roadQueue []pendingPath

func (q roadQueue) Len() int { return len(q) }
func (q roadQueue) Less(i, j int) bool {
	if q[i].estimate == q[j].estimate {
		return q[i].index < q[j].index
	}
	return q[i].estimate < q[j].estimate
}
func (q roadQueue) Swap(i, j int)   { q[i], q[j] = q[j], q[i] }
func (q *roadQueue) Push(value any) { *q = append(*q, value.(pendingPath)) }
func (q *roadQueue) Pop() any {
	entry := (*q)[len(*q)-1]
	*q = (*q)[:len(*q)-1]
	return entry
}

func (s *roadSearch) find(ctx context.Context, mode, climb string) (*GraphData, []stopMatch, error) {
	const snapCost = 15
	g := s.network
	vertices := g.vertexCount()
	best := make(map[pathState]int)
	var steps []pathStep
	queue := roadQueue{}
	minWeight := 1.0
	if mode == "major" {
		minWeight = 0.90
	}
	push := func(state pathState, cost float64, parent int, arc uint32) {
		if old, exists := best[state]; exists && steps[old].cost <= cost {
			return
		}
		var remainder float64
		if state.next < len(s.stops) {
			remainder = s.point(state.node).distance(s.pins[state.next]) + s.distance[state.next]
		}
		index := len(steps)
		best[state] = index
		steps = append(steps, pathStep{state, cost, parent, arc})
		heap.Push(&queue, pendingPath{index, cost + minWeight*remainder})
	}
	starts := make([]uint32, 0, len(s.stops[0]))
	for node := range s.stops[0] {
		starts = append(starts, node)
	}
	slices.Sort(starts)
	for _, node := range starts {
		push(pathState{node: node, arrival: noArrival, next: 1}, s.stops[0][node].distance*snapCost, -1, noArrival)
	}
	for i := 0; queue.Len() > 0; i++ {
		if i%512 == 0 && ctx.Err() != nil {
			return nil, nil, ctx.Err()
		}
		selected := heap.Pop(&queue).(pendingPath)
		current := steps[selected.index]
		state := current.state
		if best[state] != selected.index {
			continue
		}
		if state.next == len(s.stops) {
			result, chosen := s.trace(steps, selected.index)
			if len(result.Coordinates) >= 2 && result.DistanceM > 0 {
				return result, chosen, nil
			}
			continue
		}
		// A click may sit beside parallel roads or a one-way dead end. Consider
		// reachable snap points without ever connecting them by a straight line.
		if stop, found := s.stops[state.next][state.node]; found {
			next := state
			next.next++
			push(next, current.cost+snapCost*stop.distance, selected.index, noArrival)
		}
		a := s.point(state.node)
		move := func(move roadStep) {
			b := s.point(move.to)
			if crossesAvoidance(a, b, s.avoid) {
				return
			}
			turn := state.turn
			if state.arrival != move.arc {
				var allowed bool
				turn, allowed = g.advanceTurn(turn, move.arc)
				if !allowed {
					return
				}
			}
			arrival := noArrival
			if int(move.to) >= vertices {
				arrival = move.arc
			}
			next := pathState{node: move.to, turn: turn, arrival: arrival, next: state.next}
			way := g.wayCost(g.segment(move.arc / 2).Way)
			cost := current.cost + roadTravelCost(way, a, b, move.length, mode, climb)
			push(next, cost, selected.index, move.arc)
		}
		if int(state.node) >= vertices {
			for _, step := range s.snaps[int(state.node)-vertices].outgoing {
				move(step)
			}
			continue
		}
		start, end := g.arcRange(state.node)
		for i := start; i < end; i++ {
			arc := g.arcAt(i)
			if split, exists := s.split[arc]; exists {
				move(split)
			} else {
				_, to := g.arcEndpoints(arc)
				move(roadStep{to, arc, g.segmentLength(arc / 2)})
			}
		}
	}
	return nil, nil, nil
}

func roadTravelCost(way roadCost, a, b roadPoint, distance float64, mode, climb string) float64 {
	switch mode {
	case "major":
		switch way.Class {
		case roadPrimary:
			return distance * 0.90
		case roadSecondary:
			return distance * 0.96
		}
	case "climb", "frontage":
		factor := 20.0
		if mode == "frontage" {
			distance *= float64(way.SideCost)
			factor = 8
			switch climb {
			case "flat":
				factor = 17
			case "climber":
				factor = 3
			}
		}
		if way.Class != roadFerry {
			if a.height != float64(missingHeight) && b.height != float64(missingHeight) {
				if gain := b.height - a.height; gain > 1.5 {
					return distance + factor*gain
				}
			} else if mode == "climb" {
				return distance * 1.25
			}
		}
	}
	return distance
}

func (s *roadSearch) trace(steps []pathStep, selected int) (*GraphData, []stopMatch) {
	var reversed []pathStep
	for at := selected; at >= 0; at = steps[at].parent {
		reversed = append(reversed, steps[at])
	}
	slices.Reverse(reversed)
	result := &GraphData{
		Coordinates: make([][]float64, 0, len(reversed)), Rows: make([]*graphRow, 0),
		Complete: true,
	}
	var previous roadPoint
	var previousWay uint32
	var previousDirection uint32
	chosen := make([]stopMatch, 0, len(s.stops))
	for i, step := range reversed {
		if step.arc == noArrival {
			chosen = append(chosen, s.stops[len(chosen)][step.state.node])
			if i > 0 {
				continue
			}
		}
		point := s.point(step.state.node)
		index := len(result.Coordinates)
		result.Coordinates = append(result.Coordinates, point.coord())
		if index > 0 {
			length := previous.distance(point)
			result.DistanceM += length
			way := s.network.segment(step.arc / 2).Way
			direction := step.arc % 2
			if len(result.Rows) > 0 && previousWay == way && previousDirection == direction {
				row := result.Rows[len(result.Rows)-1]
				row.End, row.DistM = index, row.DistM+length
			} else {
				tags := s.network.wayTags(way)
				if direction == 1 {
					tags += " reversedirection=yes"
				}
				result.Rows = append(result.Rows, &graphRow{Start: index - 1, End: index, Tags: tags, DistM: length})
			}
			previousWay, previousDirection = way, direction
		}
		previous = point
	}
	return result, chosen
}
