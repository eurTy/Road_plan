package main

import (
	"compress/gzip"
	"encoding/gob"
	"os"
	"path/filepath"
	"testing"
)

func tinyRoadFile(source string) roadFile {
	return roadFile{
		Sources: []string{source}, Elevation: "OSM",
		Vertices: []roadVertex{{0, 0, missingHeight}, {10000, 0, 12}, {20000, 0, 21}},
		Segments: []roadSegment{{0, 1, 0}, {1, 2, 1}},
		Ways: []roadWay{
			{Tags: "highway=cycleway bicycle=yes", Direction: roadForward | roadBackward, SideCost: 1},
			{Tags: "highway=cycleway bicycle=yes", Direction: roadForward, Class: roadPrimary, SideCost: 1.25},
		},
	}
}

func TestCompactReaderPreservesLegacyData(t *testing.T) {
	dir := t.TempDir()
	legacy := filepath.Join(dir, "legacy.rpg")
	output := filepath.Join(dir, "packed.rpg")
	raw, err := os.Create(legacy)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := raw.WriteString(roadFileMagic); err != nil {
		t.Fatal(err)
	}
	gzipBody := gzip.NewWriter(raw)
	source := tinyRoadFile("legacy.osm")
	if err := gob.NewEncoder(gzipBody).Encode(source); err != nil {
		t.Fatal(err)
	}
	if err := gzipBody.Close(); err != nil {
		t.Fatal(err)
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := convertRoadNetwork(legacy, output, "mismatched legacy data"); err == nil {
		t.Fatal("incorrect input was accepted for a content-addressed cache")
	}
	if _, err := os.Stat(output); !os.IsNotExist(err) {
		t.Fatalf("failed conversion published an output: %v", err)
	}
	if err := convertRoadNetwork(legacy, output, ""); err != nil {
		t.Fatal(err)
	}
	graph, err := openRoadPack(output)
	if err != nil {
		t.Fatal(err)
	}
	defer graph.close()
	if graph.Nodes != 3 || graph.Segments != 2 || graph.vertexPoint(0).height != float64(missingHeight) ||
		graph.vertexPoint(2).height != 21 || graph.permitsArc(3) || !graph.permitsArc(2) ||
		graph.wayTags(0) != source.Ways[0].Tags || graph.wayTags(1) != source.Ways[1].Tags ||
		graph.wayCost(1) != (roadCost{Class: roadPrimary, SideCost: 1.25}) {
		t.Fatal("compact view altered source fields")
	}
	if len(graph.tagOffsets) != 8 {
		t.Fatal("equal tag strings were not deduplicated")
	}
}

func TestMappedGraphLeaseSurvivesSwitch(t *testing.T) {
	dir := t.TempDir()
	first := filepath.Join(dir, "first.rpg")
	second := filepath.Join(dir, "second.rpg")
	if err := writeRoadNetwork(first, tinyRoadFile("first.osm")); err != nil {
		t.Fatal(err)
	}
	if err := writeRoadNetwork(second, tinyRoadFile("second.osm")); err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	worker := newEngine(ctx, func(reply) {})
	old, releaseOld, err := worker.acquireRoadNetwork(ctx, first)
	if err != nil {
		t.Fatal(err)
	}
	newMap, releaseNew, err := worker.acquireRoadNetwork(ctx, second)
	if err != nil {
		releaseOld()
		t.Fatal(err)
	}
	defer newMap.close()
	defer releaseNew()
	if old.mapping == nil || old.vertexPoint(2).height != 21 || newMap.Sources[0] != "second.osm" {
		t.Fatal("an active request lost its graph while another loaded")
	}
	// The main app checks a staged import before moving it to the active path,
	// which can coincide with an in-flight search on the original graph.
	publicationErr := os.Rename(second, first)
	oldHeight := old.vertexPoint(2).height
	releaseOld()
	if old.mapping != nil {
		t.Fatal("retired mapping survived its last lease")
	}
	if publicationErr != nil || oldHeight != 21 {
		t.Fatalf("publishing a validated map disturbed an active search: %v (height %.0f)", publicationErr, oldHeight)
	}
}

func TestPackedReaderRejectsTruncatedMap(t *testing.T) {
	path := filepath.Join(t.TempDir(), "truncated.rpg")
	if err := writeRoadNetwork(path, tinyRoadFile("roads.osm")); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(path, info.Size()-1); err != nil {
		t.Fatal(err)
	}
	if graph, err := openRoadPack(path); err == nil {
		graph.close()
		t.Fatal("accepted a truncated compact file")
	}
}
