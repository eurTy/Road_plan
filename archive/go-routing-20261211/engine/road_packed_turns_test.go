package main

import "testing"

func TestPackedTurnsMatchMapAutomaton(t *testing.T) {
	cases := []struct {
		name  string
		rules []roadTurn
	}{
		{"no restrictions", nil},
		{"overlapping restrictions", []roadTurn{
			{Arcs: []uint32{2, 6}},
			{Arcs: []uint32{6, 7}, Only: true},
			{Arcs: []uint32{8}, Only: true},
			{Arcs: []uint32{12, 2, 6, 9}},
			{Arcs: []uint32{2, 4, 5}, Only: true},
			{Arcs: []uint32{0, 12, 7}, Only: true},
			{Arcs: []uint32{31, 30}},
		}},
		{"forbidden root", []roadTurn{{}, {Arcs: []uint32{8, 9}}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reference := compileTurns(tc.rules)
			nodes, edges, allowed, starts := encodePackedTurns(tc.rules, 32)
			network := &roadNetwork{turnNodes: nodes, turnEdges: edges, turnAllowed: allowed, turnStarts: starts}
			for i := range reference {
				for arc := uint32(0); arc < 32; arc++ {
					wantState, wantOK := advanceTurn(reference, uint32(i), arc)
					gotState, gotOK := network.advanceTurn(uint32(i), arc)
					if gotState != wantState || gotOK != wantOK {
						t.Fatalf("state %d, arc %d: got (%d, %t), want (%d, %t)", i, arc, gotState, gotOK, wantState, wantOK)
					}
				}
			}
		})
	}
}
