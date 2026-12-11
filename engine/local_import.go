package main

import (
	"bufio"
	"compress/gzip"
	"encoding/gob"
	"encoding/xml"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"

	"github.com/qedus/osmpbf"
)

const (
	roadForward uint8 = 1 << iota
	roadBackward
)

const (
	roadOrdinary uint8 = iota
	roadPrimary
	roadSecondary
	roadFerry
)

const missingHeight = int16(-32768)
const roadFileMagic = "RoadPlan/1\n"

// Road vertices are shared only by OSM node identity. Crossing lines do not
// create an intersection unless the source map joins them at the same node.
type roadVertex struct {
	Lon, Lat int32 // WGS84, in units of 1e-7 degrees.
	Height   int16
}

type roadSegment struct {
	From, To, Way uint32
}

type roadWay struct {
	Tags      string
	Direction uint8
	Class     uint8
	SideCost  float32
}

type roadFile struct {
	Sources   []string
	Elevation string
	Vertices  []roadVertex
	Segments  []roadSegment
	Ways      []roadWay
	Turns     []roadTurn
	// Evidence cells include mapped roads that access rules excluded. They
	// describe where the input has road data and cannot become routing edges.
	RoadEvidence []uint32
}

type importedWay struct {
	nodes []int64
	tags  map[string]string
}

func importRoadFiles(output, terrainDirectory string, inputs []string) (err error) {
	if len(inputs) == 0 {
		return fmt.Errorf("provide one or more .osm.pbf or .osm files")
	}
	elevation, err := findElevationFiles(terrainDirectory, inputs)
	if err != nil {
		return err
	}
	ways := make(map[int64]importedWay)
	var relations []*osmpbf.Relation
	for _, input := range inputs {
		err := scanOSM(input, func(entity any) {
			switch item := entity.(type) {
			case *osmpbf.Way:
				if len(item.NodeIDs) > 1 && (item.Tags["highway"] != "" || item.Tags["route"] == "ferry") {
					ways[item.ID] = importedWay{item.NodeIDs, item.Tags}
				}
			case *osmpbf.Relation:
				if strings.HasPrefix(item.Tags["type"], "restriction") || item.Tags["route"] == "ferry" ||
					(item.Tags["type"] == "route" && item.Tags["route"] == "road" && item.Tags["ref"] != "") {
					relations = append(relations, item)
				}
			}
		})
		if err != nil {
			return err
		}
	}
	addRouteRelationTags(ways, relations)
	type pointIndex struct {
		index uint32
		found bool
	}
	const evidenceOnly = ^uint32(0)
	nodes := make(map[int64]pointIndex)
	roadIDs := make([]int64, 0, len(ways))
	for id, way := range ways {
		if wayDirections(way.tags) == 0 {
			for _, node := range way.nodes {
				nodes[node] = pointIndex{index: evidenceOnly}
			}
			delete(ways, id)
			continue
		}
		roadIDs = append(roadIDs, id)
	}
	slices.Sort(roadIDs)
	data := roadFile{}
	for _, id := range roadIDs {
		for _, node := range ways[id].nodes {
			if index, exists := nodes[node]; exists && index.index != evidenceOnly {
				continue
			}
			nodes[node] = pointIndex{index: uint32(len(data.Vertices))}
			data.Vertices = append(data.Vertices, roadVertex{Height: missingHeight})
		}
	}
	var elevationSamples int
	var needsElevation []uint32
	evidence := make(map[uint32]struct{})
	for _, input := range inputs {
		data.Sources = append(data.Sources, filepath.Base(input))
		err := scanOSM(input, func(entity any) {
			node, isNode := entity.(*osmpbf.Node)
			if !isNode {
				return
			}
			index, wanted := nodes[node.ID]
			if !wanted || !validLonLat(node.Lon, node.Lat) {
				return
			}
			if index.index == evidenceOnly || blocksAtNode(node.Tags) {
				evidence[roadEvidenceKey(roadCellOf(node.Lon, node.Lat))] = struct{}{}
				return
			}
			if index.found {
				return
			}
			height := missingHeight
			if explicit, err := strconv.ParseFloat(strings.TrimSpace(strings.TrimSuffix(node.Tags["ele"], "m")), 64); err == nil &&
				explicit >= -11000 && explicit <= 10000 {
				height = int16(math.Round(explicit))
			}
			if height != missingHeight {
				elevationSamples++
			} else if len(elevation.files) > 0 {
				needsElevation = append(needsElevation, index.index)
			}
			data.Vertices[index.index] = roadVertex{int32(math.Round(node.Lon * 1e7)), int32(math.Round(node.Lat * 1e7)), height}
			index.found = true
			nodes[node.ID] = index
		})
		if err != nil {
			return err
		}
	}
	data.RoadEvidence = make([]uint32, 0, len(evidence))
	for cell := range evidence {
		data.RoadEvidence = append(data.RoadEvidence, cell)
	}
	slices.Sort(data.RoadEvidence)
	filled, err := elevation.fill(data.Vertices, needsElevation)
	if err != nil {
		return err
	}
	switch {
	case filled > 0 && elevationSamples > 0:
		data.Elevation = "OSM / HGT"
	case filled > 0:
		data.Elevation = "HGT"
	case elevationSamples > 0:
		data.Elevation = "OSM"
	}
	wayIndices := make(map[int64]uint32, len(roadIDs))
	var wayEnds []uint32
	for _, id := range roadIDs {
		way := ways[id]
		before := len(data.Segments)
		wayIndex := uint32(len(data.Ways))
		for i := 1; i < len(way.nodes); i++ {
			a, b := nodes[way.nodes[i-1]], nodes[way.nodes[i]]
			if a.found && b.found && a.index != b.index {
				data.Segments = append(data.Segments, roadSegment{a.index, b.index, wayIndex})
			}
		}
		if len(data.Segments) > before {
			wayIndices[id] = wayIndex
			data.Ways = append(data.Ways, classifyWay(way.tags))
			wayEnds = append(wayEnds, uint32(len(data.Segments)))
		}
	}
	if len(data.Segments) == 0 {
		return fmt.Errorf("the extract contains no connected bicycle roads")
	}
	build := turnImporter{file: &data, wayIndices: wayIndices, wayEnds: wayEnds}
	for _, relation := range relations {
		build.add(relation, func(id int64) (uint32, bool) {
			index := nodes[id]
			return index.index, index.found
		})
	}
	if err := os.MkdirAll(filepath.Dir(output), 0755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(output), ".road-network-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	if _, err = tmp.WriteString(roadFileMagic); err != nil {
		return err
	}
	compressed := gzip.NewWriter(tmp)
	if err = gob.NewEncoder(compressed).Encode(data); err != nil {
		return err
	}
	if err = compressed.Close(); err != nil {
		return err
	}
	if err = tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), output)
}

func scanOSM(filename string, visit func(any)) error {
	file, err := os.Open(filename)
	if err != nil {
		return err
	}
	defer file.Close()
	input := bufio.NewReaderSize(file, 256<<10)
	if strings.HasSuffix(strings.ToLower(filename), ".pbf") {
		decoder := osmpbf.NewDecoder(input)
		if err := decoder.Start(min(4, runtime.GOMAXPROCS(0))); err != nil {
			return fmt.Errorf("%s: %w", filepath.Base(filename), err)
		}
		for {
			entity, err := decoder.Decode()
			if err == io.EOF {
				return nil
			}
			if err != nil {
				return fmt.Errorf("%s: %w", filepath.Base(filename), err)
			}
			visit(entity)
		}
	}
	if !strings.HasSuffix(strings.ToLower(filename), ".osm") {
		return fmt.Errorf("unsupported OSM input %s", filepath.Base(filename))
	}
	return scanOSMXML(input, visit)
}

func scanOSMXML(input io.Reader, visit func(any)) error {
	type element struct {
		ID   int64   `xml:"id,attr"`
		Lon  float64 `xml:"lon,attr"`
		Lat  float64 `xml:"lat,attr"`
		Tags []struct {
			Key   string `xml:"k,attr"`
			Value string `xml:"v,attr"`
		} `xml:"tag"`
		Refs []struct {
			Ref int64 `xml:"ref,attr"`
		} `xml:"nd"`
		Members []struct {
			Ref  int64  `xml:"ref,attr"`
			Type string `xml:"type,attr"`
			Role string `xml:"role,attr"`
		} `xml:"member"`
	}
	decoder := xml.NewDecoder(input)
	for {
		token, err := decoder.Token()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		start, ok := token.(xml.StartElement)
		if !ok || (start.Name.Local != "node" && start.Name.Local != "way" && start.Name.Local != "relation") {
			continue
		}
		var item element
		if err := decoder.DecodeElement(&item, &start); err != nil {
			return err
		}
		tags := make(map[string]string, len(item.Tags))
		for _, tag := range item.Tags {
			tags[tag.Key] = tag.Value
		}
		switch start.Name.Local {
		case "node":
			visit(&osmpbf.Node{ID: item.ID, Lon: item.Lon, Lat: item.Lat, Tags: tags})
		case "way":
			ids := make([]int64, 0, len(item.Refs))
			for _, ref := range item.Refs {
				ids = append(ids, ref.Ref)
			}
			visit(&osmpbf.Way{ID: item.ID, NodeIDs: ids, Tags: tags})
		case "relation":
			members := make([]osmpbf.Member, 0, len(item.Members))
			for _, member := range item.Members {
				typ, ok := map[string]osmpbf.MemberType{"node": osmpbf.NodeType, "way": osmpbf.WayType, "relation": osmpbf.RelationType}[member.Type]
				if ok {
					members = append(members, osmpbf.Member{ID: member.Ref, Type: typ, Role: member.Role})
				}
			}
			visit(&osmpbf.Relation{ID: item.ID, Tags: tags, Members: members})
		}
	}
}

func addRouteRelationTags(ways map[int64]importedWay, relations []*osmpbf.Relation) {
	for _, relation := range relations {
		for _, member := range relation.Members {
			if member.Type != osmpbf.WayType {
				continue
			}
			way, ok := ways[member.ID]
			if !ok {
				continue
			}
			switch relation.Tags["route"] {
			case "road":
				ref := relation.Tags["ref"]
				if way.tags["ref"] == "" {
					way.tags["ref"] = ref
				} else if !slices.Contains(strings.FieldsFunc(way.tags["ref"], func(r rune) bool { return r == ';' || r == ' ' }), ref) {
					way.tags["ref"] += ";" + ref
				}
			case "ferry":
				if way.tags["route"] == "ferry" {
					for _, key := range []string{"bicycle", "name", "name:zh", "access"} {
						if way.tags[key] == "" && relation.Tags[key] != "" {
							way.tags[key] = relation.Tags[key]
						}
					}
				}
			}
		}
	}
}

func accessValue(value string) (permitted, specified bool) {
	switch value {
	case "yes", "designated", "permissive", "official", "public", "discouraged":
		return true, true
	case "no", "private", "permit", "customers", "delivery", "use_sidepath", "use_cycleway", "dismount",
		"agricultural", "forestry", "military", "psv", "hov", "emergency", "destination":
		return false, true
	}
	return false, false
}

func accessInDirection(tags map[string]string, direction string, defaultAllowed bool) bool {
	for _, key := range []string{"bicycle", "vehicle", "access"} {
		for _, variant := range []string{key + ":" + direction, key} {
			if conditional := tags[variant+":conditional"]; conditional != "" {
				for _, clause := range strings.Split(conditional, ";") {
					value, _, found := strings.Cut(clause, "@")
					if allowed, known := accessValue(strings.TrimSpace(value)); !found || !known || !allowed {
						return false
					}
				}
			}
			if value := tags[variant]; value != "" {
				if value == "dismount" && strings.HasPrefix(key, "bicycle") && tags["route"] == "ferry" {
					return true
				}
				allowed, known := accessValue(value)
				return known && allowed
			}
		}
	}
	return defaultAllowed
}

func affirmative(value string) bool { return value == "yes" || value == "1" || value == "true" }

func blocksAtNode(tags map[string]string) bool {
	if allowed, known := accessValue(tags["bicycle"]); known {
		return !allowed
	}
	switch tags["barrier"] {
	case "stile", "turnstile", "kissing_gate", "wall", "fence", "jersey_barrier", "sally_port":
		return true
	}
	return !accessInDirection(tags, "forward", true) || !accessInDirection(tags, "backward", true)
}

func wayDirections(tags map[string]string) uint8 {
	highway := tags["highway"]
	ferry := tags["route"] == "ferry"
	if affirmative(tags["motorroad"]) || tags["foot"] == "only" ||
		highway == "motorway" || highway == "motorway_link" || highway == "steps" || affirmative(tags["area"]) {
		return 0
	}
	switch highway {
	case "trunk", "trunk_link", "primary", "primary_link", "secondary", "secondary_link",
		"tertiary", "tertiary_link", "unclassified", "residential", "living_street", "road",
		"service", "cycleway", "track", "path", "pedestrian", "footway":
	default:
		if !ferry {
			return 0
		}
	}
	forward, backward := true, true
	oneway := tags["oneway:bicycle"]
	if oneway == "" {
		oneway = tags["oneway"]
		if oneway == "" && (tags["junction"] == "roundabout" || tags["junction"] == "circular") {
			oneway = "yes"
		}
		for _, key := range []string{"cycleway", "cycleway:left", "cycleway:right"} {
			if strings.HasPrefix(tags[key], "opposite") {
				oneway = "no"
			}
		}
	}
	switch oneway {
	case "yes", "1", "true":
		backward = false
	case "-1", "reverse":
		forward = false
	case "reversible", "alternating":
		return 0
	}
	defaultAllowed := !ferry && highway != "footway" && highway != "pedestrian"
	var result uint8
	for _, entry := range []struct {
		name    string
		enabled bool
		flag    uint8
	}{{"forward", forward, roadForward}, {"backward", backward, roadBackward}} {
		if !entry.enabled || !accessInDirection(tags, entry.name, defaultAllowed) {
			continue
		}
		// General access alone doesn't establish that a bicycle can be boarded
		// or ridden on a pedestrian-only path.
		if !defaultAllowed {
			value := tags["bicycle:"+entry.name]
			if value == "" {
				value = tags["bicycle"]
			}
			if allowed, _ := accessValue(value); !allowed && !(ferry && value == "dismount") {
				continue
			}
		}
		result |= entry.flag
	}
	return result
}

var auditTagKeys = strings.Fields("highway surface smoothness ref name name:zh route cycleway cycleway:left cycleway:right cycleway:both lanes " +
	"oneway oneway:bicycle junction bridge tunnel layer foot footway motorroad " +
	"bicycle bicycle:forward bicycle:backward bicycle:conditional bicycle:forward:conditional bicycle:backward:conditional " +
	"vehicle vehicle:forward vehicle:backward vehicle:conditional vehicle:forward:conditional vehicle:backward:conditional " +
	"access access:forward access:backward access:conditional access:forward:conditional access:backward:conditional")

func classifyWay(tags map[string]string) roadWay {
	var fields []string
	for _, key := range auditTagKeys {
		if value := strings.Join(strings.Fields(strings.ReplaceAll(tags[key], "=", "＝")), " "); value != "" {
			fields = append(fields, key+"="+value)
		}
	}
	result := roadWay{Tags: strings.Join(fields, " "), Direction: wayDirections(tags), SideCost: 1.10}
	switch tags["highway"] {
	case "trunk", "primary":
		result.Class, result.SideCost = roadPrimary, 1.32
	case "secondary":
		result.Class, result.SideCost = roadSecondary, 1.18
	case "cycleway", "living_street", "residential":
		result.SideCost = 1
	case "track", "path":
		result.SideCost = 1.25
	}
	if tags["cycleway"] == "track" || tags["cycleway"] == "lane" {
		result.SideCost = max(1, result.SideCost-0.12)
	}
	switch tags["surface"] {
	case "gravel", "fine_gravel", "unpaved", "compacted", "ground", "dirt", "sand", "mud", "cobblestone":
		result.SideCost += 0.4
	}
	if tags["route"] == "ferry" {
		result.Class, result.SideCost = roadFerry, 1.10
	}
	return result
}
