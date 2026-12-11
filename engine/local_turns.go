package main

import (
	"slices"
	"strings"

	"github.com/qedus/osmpbf"
)

// Arc 2*i follows the OSM segment. Arc 2*i+1 follows it in reverse.
type roadTurn struct {
	Arcs []uint32
	Only bool
}

type turnImporter struct {
	file       *roadFile
	wayIndices map[int64]uint32
	wayEnds    []uint32
}

func (t turnImporter) endpoints(arc uint32) (uint32, uint32) {
	segment := t.file.Segments[arc/2]
	if arc%2 == 0 {
		return segment.From, segment.To
	}
	return segment.To, segment.From
}

func (t turnImporter) permits(arc uint32) bool {
	way := t.file.Segments[arc/2].Way
	return t.file.Ways[way].Direction&(roadForward<<(arc%2)) != 0
}

func (t turnImporter) arcs(way uint32, yield func(uint32)) {
	var start uint32
	if way > 0 {
		start = t.wayEnds[way-1]
	}
	for seg := start; seg < t.wayEnds[way]; seg++ {
		for _, arc := range []uint32{seg * 2, seg*2 + 1} {
			if t.permits(arc) {
				yield(arc)
			}
		}
	}
}

func (t turnImporter) add(relation *osmpbf.Relation, nodeIndex func(int64) (uint32, bool)) {
	tags := relation.Tags
	restriction := tags["restriction:bicycle"]
	if restriction == "" {
		if tags["type"] != "restriction" || slices.Contains(strings.FieldsFunc(tags["except"], func(r rune) bool {
			return r == ';' || r == ',' || r == ' '
		}), "bicycle") {
			return
		}
		restriction = tags["restriction"]
	}
	if restriction == "" {
		value, _, _ := strings.Cut(tags["restriction:bicycle:conditional"], "@")
		restriction = strings.TrimSpace(value)
	}
	only := strings.HasPrefix(restriction, "only_")
	if !only && !strings.HasPrefix(restriction, "no_") {
		return
	}
	var from, via, to []uint32
	var junction *uint32
	for _, member := range relation.Members {
		if member.Type == osmpbf.NodeType && member.Role == "via" {
			value, ok := nodeIndex(member.ID)
			if !ok || junction != nil {
				return
			}
			junction = &value
			continue
		}
		way, ok := t.wayIndices[member.ID]
		if member.Type != osmpbf.WayType || !ok {
			if member.Role == "via" {
				return
			}
			continue
		}
		switch member.Role {
		case "from":
			from = append(from, way)
		case "via":
			via = append(via, way)
		case "to":
			to = append(to, way)
		}
	}
	if junction != nil && len(via) == 0 {
		var exits []uint32
		for _, way := range to {
			t.arcs(way, func(arc uint32) {
				a, _ := t.endpoints(arc)
				if a == *junction {
					exits = append(exits, arc)
				}
			})
		}
		for _, way := range from {
			t.arcs(way, func(arc uint32) {
				_, b := t.endpoints(arc)
				if b != *junction {
					return
				}
				found := false
				for _, exit := range exits {
					sameWay := t.file.Segments[arc/2].Way == t.file.Segments[exit/2].Way
					reverse := arc^1 == exit
					if sameWay && strings.HasSuffix(restriction, "_u_turn") && !reverse ||
						sameWay && strings.HasSuffix(restriction, "_straight_on") && reverse {
						continue
					}
					found = true
					t.file.Turns = append(t.file.Turns, roadTurn{[]uint32{arc, exit}, only})
				}
				if only && !found {
					t.file.Turns = append(t.file.Turns, roadTurn{[]uint32{arc}, true})
				}
			})
		}
	}
	// A via-way restriction starts at the precise approach and follows the
	// ordered OSM members. Staying on a via way may cross several graph nodes.
	if junction != nil || len(via) == 0 || len(via) > 32 || len(to) == 0 {
		return
	}
	for _, way := range from {
		t.arcs(way, func(arc uint32) {
			_, b := t.endpoints(arc)
			t.followVia(b, via, to, []uint32{arc}, only)
		})
	}
}

func (t turnImporter) followVia(at uint32, via, to, path []uint32, only bool) {
	if len(via) == 0 {
		for _, way := range to {
			t.arcs(way, func(arc uint32) {
				a, _ := t.endpoints(arc)
				if a == at {
					t.file.Turns = append(t.file.Turns, roadTurn{append(slices.Clone(path), arc), only})
				}
			})
		}
		return
	}
	t.arcs(via[0], func(first uint32) {
		a, _ := t.endpoints(first)
		if a != at {
			return
		}
		run := slices.Clone(path)
		for arc := first; ; {
			_, next := t.endpoints(arc)
			run = append(run, arc)
			t.followVia(next, via[1:], to, run, only)
			follow := arc + 2
			if arc%2 == 1 {
				follow = arc - 2
			}
			if follow/2 >= uint32(len(t.file.Segments)) || t.file.Segments[follow/2].Way != via[0] {
				break
			}
			start, _ := t.endpoints(follow)
			if start != next || !t.permits(follow) {
				break
			}
			arc = follow
		}
	})
}

type turnState struct {
	next    map[uint32]uint32
	allowed map[uint32]bool
	fail    uint32
	no      bool
}

func compileTurns(rules []roadTurn) []turnState {
	states := []turnState{{next: make(map[uint32]uint32)}}
	for _, rule := range rules {
		var at uint32
		for i, arc := range rule.Arcs {
			if rule.Only && i > 0 {
				if states[at].allowed == nil {
					states[at].allowed = make(map[uint32]bool)
				}
				states[at].allowed[arc] = true
			}
			next := states[at].next[arc]
			if next == 0 {
				next = uint32(len(states))
				states[at].next[arc] = next
				states = append(states, turnState{next: make(map[uint32]uint32)})
			}
			at = next
		}
		if !rule.Only {
			states[at].no = true
		} else if len(rule.Arcs) == 1 && states[at].allowed == nil {
			states[at].allowed = make(map[uint32]bool)
		}
	}
	queue := make([]uint32, 0, len(states))
	for _, index := range states[0].next {
		queue = append(queue, index)
	}
	for i := 0; i < len(queue); i++ {
		at := queue[i]
		for arc, index := range states[at].next {
			fail := states[at].fail
			for fail != 0 && states[fail].next[arc] == 0 {
				fail = states[fail].fail
			}
			states[index].fail = states[fail].next[arc]
			states[index].no = states[index].no || states[states[index].fail].no
			queue = append(queue, index)
		}
	}
	return states
}

func advanceTurn(states []turnState, current, arc uint32) (uint32, bool) {
	for at := current; at != 0; at = states[at].fail {
		if allowed := states[at].allowed; allowed != nil && !allowed[arc] {
			return 0, false
		}
	}
	for current != 0 && states[current].next[arc] == 0 {
		current = states[current].fail
	}
	next := states[current].next[arc]
	return next, !states[next].no
}
