package main

import (
	"context"
	"math"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestLocalOSMImportAndDirectionalSnapping(t *testing.T) {
	input := filepath.Join(t.TempDir(), "cape-fixture.osm")
	osm := `<osm version="0.6">
	<node id="1" lon="18.400" lat="-33.930"/>
	<node id="2" lon="18.402" lat="-33.930"/>
	<node id="3" lon="18.404" lat="-33.930"/>
	<node id="4" lon="18.400" lat="-33.929"/>
	<node id="5" lon="18.404" lat="-33.929"/>
	<node id="6" lon="18.402" lat="-33.930"/>
	<way id="10"><nd ref="1"/><nd ref="2"/><nd ref="3"/><tag k="highway" v="residential"/><tag k="oneway" v="yes"/></way>
	<way id="11"><nd ref="1"/><nd ref="4"/><nd ref="5"/><nd ref="3"/><tag k="highway" v="cycleway"/></way>
	<way id="12"><nd ref="3"/><nd ref="6"/><nd ref="1"/><tag k="highway" v="motorway"/></way>
	</osm>`
	if err := os.WriteFile(input, []byte(osm), 0600); err != nil {
		t.Fatal(err)
	}
	graphFile := filepath.Join(t.TempDir(), "roads.rpg")
	if err := importRoadFiles(graphFile, "", []string{input}); err != nil {
		t.Fatal(err)
	}
	graph, err := readRoadNetwork(graphFile)
	if err != nil {
		t.Fatal(err)
	}
	if len(graph.Segments) != 5 {
		t.Fatalf("motorway entered the bicycle graph: %d edges", len(graph.Segments))
	}
	route := func(points [][]float64, nogos ...roadNogo) localRouteResult {
		result, err := graph.route(context.Background(), localRouteRequest{Points: points, Mode: "distance", Nogos: nogos})
		if err != nil || result.Baseline == nil {
			t.Fatalf("route failed: %v %s", err, result.Issue)
		}
		return result
	}
	from := []float64{18.4005, -33.930}
	to := []float64{18.4015, -33.930}
	forward := route([][]float64{from, to})
	reverse := route([][]float64{to, from})
	if math.Abs(forward.Baseline.DistanceM-graphDistance(from[0], from[1], to[0], to[1])) > 0.01 ||
		reverse.Baseline.DistanceM < 4*forward.Baseline.DistanceM {
		t.Fatalf("incorrect snap or one-way traversal: %.1f, %.1f", forward.Baseline.DistanceM, reverse.Baseline.DistanceM)
	}
	avoided := route([][]float64{{18.400, -33.930}, {18.404, -33.930}}, roadNogo{Lon: 18.402, Lat: -33.930, RadiusM: 30})
	if len(avoided.Baseline.Rows) != 1 || avoided.Baseline.Rows[0].Tags != "highway=cycleway" {
		t.Fatal("the route entered the avoidance circle")
	}
	pinInside := [][]float64{{18.402, -33.930}, {18.404, -33.930}}
	closure := roadNogo{Lon: pinInside[0][0], Lat: pinInside[0][1], RadiusM: 100}
	if result, err := graph.route(t.Context(), localRouteRequest{Points: pinInside, Mode: "distance", Nogos: []roadNogo{closure}}); err != nil || result.Issue != "blocked-stop" {
		t.Fatalf("manual avoidance should protect the pin: %s %v", result.Issue, err)
	}
	closure.AllowNearbySnap = true
	resnapped := route(pinInside, closure)
	if resnapped.SnapPoints[0][1] != -33.929 || resnapped.SnapDistances[0] > roadSnapRadius {
		t.Fatalf("unexpected safe approach for the original pin: %v", resnapped.SnapPoints[0])
	}
}

func TestLocalMultiStopRouteKeepsTurnRestrictionState(t *testing.T) {
	points := []roadVertex{{0, 0, 10}, {10000, 0, 10}, {20000, 0, 70}, {30000, 0, 10}, {20000, 10000, 20}}
	way := roadWay{Tags: "highway=residential", Direction: roadForward, SideCost: 1}
	file := roadFile{Vertices: points, Ways: []roadWay{way}, Elevation: "OSM",
		Segments: []roadSegment{{0, 1, 0}, {1, 2, 0}, {2, 3, 0}, {2, 4, 0}, {4, 3, 0}},
		Turns:    []roadTurn{{[]uint32{0, 2, 4}, false}}}
	graph, err := buildRoadNetwork(file)
	if err != nil {
		t.Fatal(err)
	}
	result, err := graph.route(context.Background(), localRouteRequest{Mode: "distance",
		Points: [][]float64{{0, 0}, {0.0015, 0}, {0.003, 0}}})
	if err != nil || result.Baseline == nil {
		t.Fatalf("failed to detour around the turn restriction: %v", err)
	}
	want := []float64{0.002, 0.001, 20}
	for _, point := range result.Baseline.Coordinates {
		if point[0] == want[0] && point[1] == want[1] && point[2] == want[2] {
			return
		}
	}
	t.Fatalf("a snapped intermediate point cleared an in-progress turn restriction: %v", result.Baseline.Coordinates)
}

func TestLocalRoutingAcrossAntimeridian(t *testing.T) {
	way := roadWay{Tags: "highway=residential", Direction: roadForward | roadBackward, SideCost: 1}
	graph, err := buildRoadNetwork(roadFile{Vertices: []roadVertex{
		{1799998000, -350000000, missingHeight}, {-1799998000, -350000000, missingHeight}},
		Ways: []roadWay{way}, Segments: []roadSegment{{0, 1, 0}}})
	if err != nil {
		t.Fatal(err)
	}
	result, err := graph.route(context.Background(), localRouteRequest{Mode: "distance",
		Points: [][]float64{{179.9999, -35}, {-179.9999, -35}}})
	if err != nil || result.Baseline == nil || result.Baseline.DistanceM > 19 || result.Baseline.DistanceM < 17 {
		t.Fatalf("failed to follow the local road across the date line: %#v %v", result, err)
	}
}

func TestLocalRoutingDiagnosesCoverageAndAccessSeparately(t *testing.T) {
	dir := t.TempDir()
	input := filepath.Join(dir, "neighbourhood.osm")
	osm := `<osm version="0.6">
	<node id="1" lon="-52.200" lat="-31.100"/>
	<node id="2" lon="-52.194" lat="-31.100"/>
	<node id="3" lon="-51.200" lat="-31.100"/>
	<node id="4" lon="-51.194" lat="-31.100"/>
	<node id="5" lon="-50.200" lat="-31.100"/>
	<node id="6" lon="-50.194" lat="-31.100"/>
	<way id="20"><nd ref="1"/><nd ref="2"/><tag k="highway" v="cycleway"/></way>
	<way id="21"><nd ref="3"/><nd ref="4"/><tag k="highway" v="motorway"/></way>
	<way id="22"><nd ref="5"/><nd ref="6"/><tag k="highway" v="residential"/></way>
	</osm>`
	if err := os.WriteFile(input, []byte(osm), 0600); err != nil {
		t.Fatal(err)
	}
	graphFile := filepath.Join(dir, "roads.rpg")
	if err := importRoadFiles(graphFile, "", []string{input}); err != nil {
		t.Fatal(err)
	}
	graph, err := readRoadNetwork(graphFile)
	if err != nil {
		t.Fatal(err)
	}
	if len(graph.Segments) != 2 {
		t.Fatalf("restricted motorway got into the graph: %+v", graph.Segments)
	}
	known, restricted := []float64{-52.200, -31.100}, []float64{-51.200, -31.100}
	otherNetwork, missing := []float64{-50.200, -31.100}, []float64{-52.900, -31.100}
	cases := []struct {
		name    string
		points  [][]float64
		issue   string
		stop    int
		missing []int
	}{
		{"excluded way", [][]float64{restricted, known}, "no-snap", 1, nil},
		{"near mapped road beyond allowed snap", [][]float64{{-52.197, -31.095}, known}, "no-snap", 1, nil},
		{"disjoint coverage", [][]float64{known, otherNetwork}, "disconnected", 0, nil},
		{"uncovered rural gap", [][]float64{known, {-50.8, -31.100}}, "outside", 2, []int{2}},
		{"multiple missing stops", [][]float64{restricted, missing, known, {-50.8, -31.100}}, "outside", 2, []int{2, 4}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			result, err := graph.route(t.Context(), localRouteRequest{Points: tc.points, Mode: "distance"})
			if err != nil || result.Baseline != nil || result.Issue != tc.issue || result.Stop != tc.stop ||
				!slices.Equal(result.MissingStops, tc.missing) {
				t.Fatalf("unexpected routing diagnostic: %+v %v", result, err)
			}
		})
	}
}

func TestLegacyGraphCanSnapAlongDateLine(t *testing.T) {
	graph, err := buildRoadNetwork(roadFile{
		Vertices: []roadVertex{{1800000000, -310000000, missingHeight}, {1800000000, -310030000, missingHeight}},
		Ways:     []roadWay{{Tags: "highway=cycleway", Direction: roadForward | roadBackward, SideCost: 1}},
		Segments: []roadSegment{{0, 1, 0}},
	})
	if err != nil {
		t.Fatal(err)
	}
	result, err := graph.route(t.Context(), localRouteRequest{Mode: "distance",
		Points: [][]float64{{-180, -31}, {-180, -31.003}}})
	if err != nil || result.Baseline == nil {
		t.Fatalf("failed to snap onto cycleway along the date line: %+v %v", result, err)
	}
}
