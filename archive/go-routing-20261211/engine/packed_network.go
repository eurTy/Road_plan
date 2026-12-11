package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"slices"
)

const packedRoadMagic = "RoadPlan/2\n"

const (
	packMetadata = iota
	packVertices
	packSegments
	packWays
	packTagOffsets
	packTags
	packOffsets
	packArcs
	packComponents
	packCellKeys
	packCellOffsets
	packCellEdges
	packLongEdges
	packEvidence
	packTurnNodes
	packTurnEdges
	packTurnAllowed
	packTurnStarts
	packSectionCount
	packVertexSize  = 10
	packSegmentSize = 12
	packWaySize     = 9
	packHeaderSize  = len(packedRoadMagic) + 8*packSectionCount
)

// The running graph owns only this view and the small metadata record. The
// immutable arrays live in the mapped file and are paged in by actual lookups.
type roadNetwork struct {
	localMapStatus
	mapping                                       *roadMapping
	users                                         int // guarded by the engine's localMu
	vertices, segments, ways, tagOffsets, tags    []byte
	offsets, arcs, components                     []byte
	cellKeys, cellOffsets, cellEdges              []byte
	longEdges, evidence                           []byte
	turnNodes, turnEdges, turnAllowed, turnStarts []byte
}

type roadCost struct {
	Class    uint8
	SideCost float32
}

func packedU32(data []byte, index uint32) uint32 {
	return binary.LittleEndian.Uint32(data[int(index)*4:])
}

func decodeRoadPack(data []byte) (*roadNetwork, error) {
	if len(data) < packHeaderSize || !bytes.HasPrefix(data, []byte(packedRoadMagic)) {
		return nil, fmt.Errorf("invalid compact road network header")
	}
	var sections [packSectionCount][]byte
	pos := packHeaderSize
	for i := range sections {
		start := len(packedRoadMagic) + 8*i
		size := binary.LittleEndian.Uint64(data[start:])
		if size > uint64(len(data)-pos) {
			return nil, fmt.Errorf("invalid compact road network section %d", i)
		}
		sections[i] = data[pos : pos+int(size)]
		pos += int(size)
	}
	if pos != len(data) {
		return nil, fmt.Errorf("unexpected compact road network data")
	}
	g := &roadNetwork{
		vertices: sections[packVertices], segments: sections[packSegments], ways: sections[packWays],
		tagOffsets: sections[packTagOffsets], tags: sections[packTags],
		offsets: sections[packOffsets], arcs: sections[packArcs], components: sections[packComponents],
		cellKeys: sections[packCellKeys], cellOffsets: sections[packCellOffsets], cellEdges: sections[packCellEdges],
		longEdges: sections[packLongEdges], evidence: sections[packEvidence],
		turnNodes: sections[packTurnNodes], turnEdges: sections[packTurnEdges],
		turnAllowed: sections[packTurnAllowed], turnStarts: sections[packTurnStarts],
	}
	if len(sections[packMetadata]) > 1<<20 ||
		json.Unmarshal(sections[packMetadata], &g.localMapStatus) != nil ||
		g.Nodes <= 0 || g.Segments <= 0 ||
		uint64(g.Nodes) > math.MaxUint32 || uint64(g.Segments)*2 > math.MaxUint32 ||
		len(g.vertices)%packVertexSize != 0 || len(g.vertices)/packVertexSize != g.Nodes ||
		len(g.segments)%packSegmentSize != 0 || len(g.segments)/packSegmentSize != g.Segments ||
		len(g.ways) == 0 || len(g.ways)%packWaySize != 0 ||
		len(g.components) != g.Nodes*4 || len(g.cellKeys)%4 != 0 ||
		len(g.evidence)%4 != 0 || len(g.longEdges)%4 != 0 ||
		len(g.offsets)/4-1 != g.Nodes ||
		!validPackedOffsets(g.offsets, len(g.arcs), 4) ||
		len(g.cellOffsets) != len(g.cellKeys)+4 || !validPackedOffsets(g.cellOffsets, len(g.cellEdges), 4) ||
		!validPackedOffsets(g.tagOffsets, len(g.tags), 1) ||
		!g.validTurnLayout() {
		return nil, fmt.Errorf("invalid compact road network indexes")
	}
	return g, nil
}

func (g *roadNetwork) validTurnLayout() bool {
	if len(g.turnNodes) == 0 {
		return len(g.turnEdges)+len(g.turnAllowed)+len(g.turnStarts) == 0
	}
	if len(g.turnNodes) < 2*packedTurnNodeSize || len(g.turnNodes)%packedTurnNodeSize != 0 ||
		len(g.turnEdges)%packedTurnEdgeSize != 0 || len(g.turnAllowed)%4 != 0 ||
		(len(g.turnStarts) != 0 && len(g.turnStarts) != (g.Segments*2+7)/8) {
		return false
	}
	last := g.turnNodes[len(g.turnNodes)-packedTurnNodeSize:]
	return packedU32(g.turnNodes, 0) == 0 && packedU32(g.turnNodes, 1) == 0 &&
		uint64(packedU32(last, 0))*packedTurnEdgeSize == uint64(len(g.turnEdges)) &&
		uint64(packedU32(last, 1))*4 == uint64(len(g.turnAllowed))
}

func validPackedOffsets(data []byte, values, width int) bool {
	if len(data) < 4 || len(data)%4 != 0 || values%width != 0 {
		return false
	}
	return packedU32(data, 0) == 0 && uint64(packedU32(data, uint32(len(data)/4-1))) == uint64(values/width)
}

func (g *roadNetwork) status() localMapStatus { return g.localMapStatus }
func (g *roadNetwork) vertexCount() int       { return g.Nodes }

func (g *roadNetwork) close() {
	if g.mapping != nil {
		_ = g.mapping.close()
		g.mapping = nil
	}
}

func (g *roadNetwork) vertexPoint(index uint32) roadPoint {
	row := g.vertices[int(index)*packVertexSize:]
	return roadPoint{
		float64(int32(binary.LittleEndian.Uint32(row))) / 1e7,
		float64(int32(binary.LittleEndian.Uint32(row[4:]))) / 1e7,
		float64(int16(binary.LittleEndian.Uint16(row[8:]))),
	}
}

func (g *roadNetwork) segment(index uint32) roadSegment {
	row := g.segments[int(index)*packSegmentSize:]
	return roadSegment{
		binary.LittleEndian.Uint32(row), binary.LittleEndian.Uint32(row[4:]), binary.LittleEndian.Uint32(row[8:]),
	}
}

func (g *roadNetwork) arcEndpoints(arc uint32) (uint32, uint32) {
	segment := g.segment(arc / 2)
	if arc%2 == 0 {
		return segment.From, segment.To
	}
	return segment.To, segment.From
}

func (g *roadNetwork) permitsArc(arc uint32) bool {
	flags := g.ways[int(g.segment(arc/2).Way)*packWaySize]
	return flags&(roadForward<<(arc%2)) != 0
}

func (g *roadNetwork) wayCost(index uint32) roadCost {
	row := g.ways[int(index)*packWaySize:]
	return roadCost{row[0] >> 2, math.Float32frombits(binary.LittleEndian.Uint32(row[1:]))}
}

func (g *roadNetwork) wayTags(index uint32) string {
	row := g.ways[int(index)*packWaySize:]
	tag := binary.LittleEndian.Uint32(row[5:])
	return string(g.tags[packedU32(g.tagOffsets, tag):packedU32(g.tagOffsets, tag+1)])
}

func (g *roadNetwork) arcRange(node uint32) (uint32, uint32) {
	return packedU32(g.offsets, node), packedU32(g.offsets, node+1)
}

func (g *roadNetwork) arcAt(index uint32) uint32 { return packedU32(g.arcs, index) }

func (g *roadNetwork) segmentLength(index uint32) float64 {
	segment := g.segment(index)
	return g.vertexPoint(segment.From).distance(g.vertexPoint(segment.To))
}

func (g *roadNetwork) cellSegments(key uint32) []byte {
	i, found := searchPackedKey(g.cellKeys, key)
	if !found {
		return nil
	}
	start, end := packedU32(g.cellOffsets, i), packedU32(g.cellOffsets, i+1)
	return g.cellEdges[int(start)*4 : int(end)*4]
}

func searchPackedKey(data []byte, key uint32) (uint32, bool) {
	lo, hi := uint32(0), uint32(len(data)/4)
	for lo < hi {
		mid := lo + (hi-lo)/2
		if packedU32(data, mid) < key {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	return lo, int(lo) < len(data)/4 && packedU32(data, lo) == key
}

type roadIndexes struct {
	offsets, arcs, components          []uint32
	keys, cellOffsets, cellEdges, long []uint32
}

func buildRoadIndexes(file roadFile) (roadIndexes, error) {
	n := len(file.Vertices)
	if n == 0 || len(file.Segments) == 0 || uint64(n) > math.MaxUint32 || uint64(len(file.Segments))*2 > math.MaxUint32 {
		return roadIndexes{}, fmt.Errorf("invalid road network size")
	}
	if len(file.RoadEvidence) > 0 && (!slices.IsSorted(file.RoadEvidence) ||
		file.RoadEvidence[len(file.RoadEvidence)-1] >= roadGridColumns*(2*roadGridLatitude+1)) {
		return roadIndexes{}, fmt.Errorf("invalid road data coverage")
	}
	g := roadIndexes{offsets: make([]uint32, n+1), components: make([]uint32, n)}
	find := func(index uint32) uint32 {
		for g.components[index] != index {
			g.components[index] = g.components[g.components[index]]
			index = g.components[index]
		}
		return index
	}
	for i, vertex := range file.Vertices {
		p := pointForVertex(vertex)
		if !validLonLat(p.lon, p.lat) {
			return roadIndexes{}, fmt.Errorf("invalid road position")
		}
		g.components[i] = uint32(i)
	}
	// This table is indexed by spatial cell only and lives in the converter.
	counts := make(map[uint32]uint32)
	for i, segment := range file.Segments {
		if segment.From >= uint32(n) || segment.To >= uint32(n) || segment.Way >= uint32(len(file.Ways)) {
			return roadIndexes{}, fmt.Errorf("invalid road connection")
		}
		flags := file.Ways[segment.Way].Direction
		if flags == 0 || flags > 3 {
			return roadIndexes{}, fmt.Errorf("invalid road direction")
		}
		if flags&roadForward != 0 {
			g.offsets[segment.From+1]++
		}
		if flags&roadBackward != 0 {
			g.offsets[segment.To+1]++
		}
		rootA, rootB := find(segment.From), find(segment.To)
		if rootA != rootB {
			g.components[max(rootA, rootB)] = min(rootA, rootB)
		}
		if !visitRoadCells(file, segment, func(key uint32) { counts[key]++ }) {
			g.long = append(g.long, uint32(i))
		}
	}
	for i := 1; i <= n; i++ {
		g.offsets[i] += g.offsets[i-1]
	}
	for i := range g.components {
		g.components[i] = find(uint32(i))
	}
	g.keys = make([]uint32, 0, len(counts))
	for key := range counts {
		g.keys = append(g.keys, key)
	}
	slices.Sort(g.keys)
	g.cellOffsets = make([]uint32, len(g.keys)+1)
	var total uint64
	for i, key := range g.keys {
		count := counts[key]
		counts[key] = uint32(total)
		total += uint64(count)
		if total > math.MaxUint32 {
			return roadIndexes{}, fmt.Errorf("road spatial index is too large")
		}
		g.cellOffsets[i+1] = uint32(total)
	}
	cursor := slices.Clone(g.offsets[:n])
	g.arcs = make([]uint32, g.offsets[n])
	g.cellEdges = make([]uint32, int(total))
	for i, segment := range file.Segments {
		flags := file.Ways[segment.Way].Direction
		if flags&roadForward != 0 {
			g.arcs[cursor[segment.From]] = uint32(i) * 2
			cursor[segment.From]++
		}
		if flags&roadBackward != 0 {
			g.arcs[cursor[segment.To]] = uint32(i)*2 + 1
			cursor[segment.To]++
		}
		visitRoadCells(file, segment, func(key uint32) {
			g.cellEdges[counts[key]] = uint32(i)
			counts[key]++
		})
	}
	for _, turn := range file.Turns {
		for _, arc := range turn.Arcs {
			if arc/2 >= uint32(len(file.Segments)) {
				return roadIndexes{}, fmt.Errorf("invalid turn restriction")
			}
		}
	}
	return g, nil
}

func visitRoadCells(file roadFile, segment roadSegment, visit func(key uint32)) bool {
	a, b := pointForVertex(file.Vertices[segment.From]), pointForVertex(file.Vertices[segment.To])
	lower := roadCellOf(min(a.lon, b.lon), min(a.lat, b.lat))
	upper := roadCellOf(max(a.lon, b.lon), max(a.lat, b.lat))
	if (upper.x-lower.x+1)*(upper.y-lower.y+1) > 48 || math.Abs(b.lon-a.lon) > 180 {
		return false
	}
	for x := lower.x; x <= upper.x; x++ {
		for y := lower.y; y <= upper.y; y++ {
			visit(roadEvidenceKey(roadCell{x, y}))
		}
	}
	return true
}
