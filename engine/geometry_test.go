package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func reverseAlignmentLine(line [][]float64) [][]float64 {
	result := make([][]float64, len(line))
	for i, p := range line {
		result[len(line)-1-i] = p
	}
	return result
}

func shiftAlignmentLine(line [][]float64, latitude float64) [][]float64 {
	result := make([][]float64, 0, len(line))
	for _, p := range line {
		result = append(result, []float64{p[0], p[1] + latitude})
	}
	return result
}

func TestAlignmentSemantics(t *testing.T) {
	line := [][]float64{{118, 25}, {118.002, 25.001}, {118.004, 25}, {118.007, 25.001}}
	for _, tc := range []struct {
		name, want string
		query      AlignmentQuery
	}{
		{"same forward road", "matches", AlignmentQuery{line, line, 4, 2, 0}},
		{"same in reverse", "uncertain", AlignmentQuery{line, reverseAlignmentLine(line), 4, 2, 50}},
		{"near parallel street", "uncertain", AlignmentQuery{line, shiftAlignmentLine(line, 0.00019), 4, 2, 0}},
		{"different corridor", "away", AlignmentQuery{line, shiftAlignmentLine(line, 0.025), 25, 2, 50}},
		{"zero-length path", "uncertain", AlignmentQuery{line, [][]float64{line[0], line[0]}, 25, 2, 0}},
		{"short reference", "uncertain", AlignmentQuery{line[:2], line, 25, 5000, 0}},
		{"malformed point", "uncertain", AlignmentQuery{line, [][]float64{{118}, {119, 26}}, 25, 2, 0}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := alignRoutes(tc.query); got != tc.want {
				t.Errorf("alignment = %s, want %s", got, tc.want)
			}
		})
	}
}

func TestProjectionTieAcrossBlocks(t *testing.T) {
	points := [][]float64{{0, 0}, {1, 0}}
	for i := 0; i < 100; i++ {
		points = append(points, []float64{1 + float64(i)/100, 2})
	}
	points = append(points, []float64{1, 0}, []float64{0, 0})
	path := prepareAlignmentLine(points)
	hit := path.project(alignmentPoint{0.25, 0}, 1, len(path.edges)-1)
	if hit.edge != 0 || hit.squared != 0 || hit.metres != 27799 {
		t.Errorf("equal projections must use the first edge: %+v", hit)
	}
}

func TestProjectionPruningPreservesNearestEdge(t *testing.T) {
	rng := rand.New(rand.NewSource(34019))
	for _, origin := range []alignmentPoint{{118, 25}, {9, 89.5}, {179.999, -23}} {
		points := [][]float64{{origin.lon, origin.lat}}
		for i := 1; i < 260; i++ {
			lat := origin.lat + 0.001*math.Sin(float64(i)/8)
			lon := origin.lon + 0.008*math.Sin(float64(i)/31)
			if lon > 180 {
				lon -= 360
			}
			points = append(points, []float64{lon, lat})
		}
		line := prepareAlignmentLine(points)
		for i := 0; i < 120; i++ {
			vertex := points[rng.Intn(len(points))]
			p := alignmentPoint{vertex[0] + (rng.Float64()-0.5)*0.0001, vertex[1] + (rng.Float64()-0.5)*0.0001}
			scale := math.Max(0.1, math.Cos(p.lat*alignmentRadians))
			want := alignmentProjection{point: p, squared: math.Inf(1), edge: -1}
			for j := range line.edges {
				line.edges[j].project(p, scale, j, &want)
			}
			want.metres = math.Round(want.metres)
			if got := line.project(p, scale, rng.Intn(len(line.edges))); got != want {
				t.Fatalf("point %+v: indexed %+v, exhaustive %+v", p, got, want)
			}
		}
	}
}

func readAlignmentFixture(tb testing.TB, filename string) [][][]float64 {
	tb.Helper()
	body, err := os.ReadFile(filename)
	if err != nil {
		tb.Fatal(err)
	}
	var collection struct {
		Features []struct {
			Geometry struct {
				Type        string
				Coordinates json.RawMessage
			}
		}
	}
	if err := json.Unmarshal(body, &collection); err != nil {
		tb.Fatal(err)
	}
	var lines [][][]float64
	for _, f := range collection.Features {
		if f.Geometry.Type != "LineString" {
			continue
		}
		var points [][]float64
		if err := json.Unmarshal(f.Geometry.Coordinates, &points); err != nil {
			tb.Fatal(err)
		}
		if len(points) >= 2 {
			lines = append(lines, points)
		}
	}
	if len(lines) == 0 {
		tb.Fatalf("no route LineString in %s", filename)
	}
	return lines
}

type alignmentOracleQuery struct {
	Ref, Path          int
	Near, Minimum, Run float64
}

// Run the application's existing TypeScript implementation, rather than a
// second Go implementation that could repeat the same transcription error.
// The committed OSM fixture runs in CI. ROADPLAN_GEOMETRY_TRACK can additionally
// be a platform path-list of full real route and alternative GeoJSON files.
func TestAlignmentAgainstTypeScript(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node is needed for cross-language differential tests")
	}
	if _, err := os.Stat(filepath.Join("..", "node_modules", "typescript")); err != nil {
		t.Skip("the desktop project's TypeScript dependency is needed for the source oracle")
	}
	lines := readAlignmentFixture(t, filepath.Join("..", "docs", "test-plan", "fixtures", "crossing-facilities.geojson"))
	for _, filename := range filepath.SplitList(os.Getenv("ROADPLAN_GEOMETRY_TRACK")) {
		lines = append(lines, readAlignmentFixture(t, filename)...)
	}
	originals := len(lines)
	var checks []alignmentOracleQuery
	addChecks := func(a, b int) {
		checks = append(checks, alignmentOracleQuery{a, b, 25, 50, 0}, alignmentOracleQuery{a, b, 4, 2, 50}, alignmentOracleQuery{a, b, 10, 2, 0})
	}
	add := func(line [][]float64) int { lines = append(lines, line); return len(lines) - 1 }
	for i := 0; i < originals; i++ {
		line := lines[i]
		for j := 0; j < originals; j++ {
			addChecks(i, j)
		}
		for _, other := range [][][]float64{reverseAlignmentLine(line), shiftAlignmentLine(line, 0.00019), shiftAlignmentLine(line, 0.0011)} {
			addChecks(i, add(other))
		}
		if len(line) > 6 {
			window := line[len(line)/3 : len(line)/3+min(25, len(line)/3)]
			addChecks(add(window), i)
			addChecks(i, len(lines)-1)
		}
	}
	rng := rand.New(rand.NewSource(72531))
	for n := 0; n < 60; n++ {
		lon, lat := rng.Float64()*340-170, rng.Float64()*160-80
		line := [][]float64{{lon, lat}}
		for i := 0; i < 36; i++ {
			lon += (rng.Float64() - 0.3) * 0.00075
			lat += (rng.Float64() - 0.5) * 0.0008
			line = append(line, []float64{lon, lat})
			if i%7 == 0 {
				line = append(line, []float64{lon, lat, 75})
			}
		}
		ref := add(line)
		side := shiftAlignmentLine(line, (float64(n%9)-4)*0.00009)
		if n%4 == 0 {
			side = reverseAlignmentLine(side)
		}
		if n%3 == 0 {
			copy(side[8:22], line[8:22])
		}
		addChecks(ref, add(side))
	}
	pole := add([][]float64{{45, 89.5}, {45.3, 89.501}, {45.15, 89.504}})
	addChecks(pole, add(reverseAlignmentLine(lines[pole])))
	dateLine := add([][]float64{{179.999, 20}, {-179.999, 20}, {-179.998, 20.001}})
	addChecks(dateLine, dateLine)

	payload, err := json.Marshal(struct {
		Lines  [][][]float64
		Checks []alignmentOracleQuery
	}{lines, checks})
	if err != nil {
		t.Fatal(err)
	}
	const script = `const fs = require("node:fs"), ts = require("typescript");
require.extensions[".ts"] = (module, filename) => module._compile(ts.transpileModule(
  fs.readFileSync(filename, "utf8"), {compilerOptions:{target:ts.ScriptTarget.ES2022,
  module:ts.ModuleKind.CommonJS}}).outputText, filename);
const {alignment} = require("./src/shared/route-alignment.ts");
const {Lines, Checks} = JSON.parse(fs.readFileSync(0,"utf8"));
process.stdout.write(JSON.stringify(Checks.map(q => alignment(Lines[q.Ref], Lines[q.Path],
  q.Near, q.Minimum, q.Run > 0 ? q.Run : Infinity))));`
	cmd := exec.Command(node, "-e", script)
	cmd.Dir, cmd.Stdin = "..", bytes.NewReader(payload)
	answer, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("TypeScript oracle failed: %v: %s", err, answer)
	}
	var expected []string
	if err := json.Unmarshal(answer, &expected); err != nil {
		t.Fatal(err)
	}
	if len(expected) != len(checks) {
		t.Fatalf("oracle returned %d results for %d queries", len(expected), len(checks))
	}
	prepared := make([]*alignmentLine, len(lines))
	for i, coords := range lines {
		prepared[i] = prepareAlignmentLine(coords)
	}
	categories := map[string]int{}
	for i, q := range checks {
		got := alignPrepared(prepared[q.Ref], prepared[q.Path], q.Near, q.Minimum, q.Run)
		categories[got]++
		if got != expected[i] {
			t.Fatalf("query %d (%+v): Go %s, TypeScript %s", i, q, got, expected[i])
		}
	}
	t.Logf("TypeScript ↔ Go: %d comparisons incl. %d original road geometries; matches=%d, away=%d, uncertain=%d", len(checks), originals, categories["matches"], categories["away"], categories["uncertain"])
}

var benchmarkAlignmentResult string

func BenchmarkRouteAlignment(b *testing.B) {
	var line [][]float64
	tracks := filepath.SplitList(os.Getenv("ROADPLAN_GEOMETRY_TRACK"))
	if len(tracks) > 0 {
		line = readAlignmentFixture(b, tracks[0])[0]
	} else {
		for i := 0; i < 3000; i++ {
			d := float64(i)
			line = append(line, []float64{118 + d*0.00018, 25 + 0.006*math.Sin(d/37)})
		}
	}
	path := shiftAlignmentLine(line, 0.00001)
	q := AlignmentQuery{line, path, 10, 2, 0}
	b.Run(fmt.Sprintf("prepare-and-match-%d", len(line)), func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			benchmarkAlignmentResult = alignRoutes(q)
		}
	})
	ref, target := prepareAlignmentLine(line), prepareAlignmentLine(path)
	b.Run(fmt.Sprintf("reuse-paths-%d", len(line)), func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			benchmarkAlignmentResult = alignPrepared(ref, target, q.NearM, q.MinimumLengthM, 0)
		}
	})
}
