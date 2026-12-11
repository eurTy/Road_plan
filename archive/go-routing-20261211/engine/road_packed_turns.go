package main

import (
	"encoding/binary"
	"slices"
)

const (
	packedTurnNodeSize = 16
	packedTurnEdgeSize = 8
	packedTurnDenied   = 1 << 0
	packedTurnOnly     = 1 << 1
)

// Each node stores its transition offset, allowed-arc offset, failure node
// and flags. The last record supplies end offsets for the preceding node.
func encodePackedTurns(rules []roadTurn, directedArcCount int) (nodes, edges, allowed, rootStarts []byte) {
	if len(rules) == 0 {
		return
	}
	states := compileTurns(rules)
	nodes = make([]byte, (len(states)+1)*packedTurnNodeSize)
	if len(states[0].next) > 0 && directedArcCount > 0 {
		rootStarts = make([]byte, (directedArcCount+7)/8)
		for arc := range states[0].next {
			if int(arc) < directedArcCount {
				rootStarts[arc/8] |= 1 << (arc % 8)
			}
		}
	}
	var arcs []uint32
	putOffsets := func(node []byte) {
		binary.LittleEndian.PutUint32(node[0:4], uint32(len(edges)/packedTurnEdgeSize))
		binary.LittleEndian.PutUint32(node[4:8], uint32(len(allowed)/4))
	}
	for i, state := range states {
		node := nodes[i*packedTurnNodeSize : (i+1)*packedTurnNodeSize]
		putOffsets(node)
		binary.LittleEndian.PutUint32(node[8:12], state.fail)
		if state.no {
			node[12] |= packedTurnDenied
		}
		arcs = arcs[:0]
		for arc := range state.next {
			arcs = append(arcs, arc)
		}
		slices.Sort(arcs)
		for _, arc := range arcs {
			edges = binary.LittleEndian.AppendUint32(edges, arc)
			edges = binary.LittleEndian.AppendUint32(edges, state.next[arc])
		}
		if state.allowed != nil {
			node[12] |= packedTurnOnly
			arcs = arcs[:0]
			for arc := range state.allowed {
				arcs = append(arcs, arc)
			}
			slices.Sort(arcs)
			for _, arc := range arcs {
				allowed = binary.LittleEndian.AppendUint32(allowed, arc)
			}
		}
	}
	putOffsets(nodes[len(states)*packedTurnNodeSize:])
	return
}

func (g *roadNetwork) packedTurnNode(index uint32) []byte {
	offset := int(index) * packedTurnNodeSize
	// Include the next record so the caller can read exclusive end offsets.
	return g.turnNodes[offset : offset+2*packedTurnNodeSize]
}

func (g *roadNetwork) packedTurnNext(node []byte, arc uint32) uint32 {
	start := binary.LittleEndian.Uint32(node[0:4])
	end := binary.LittleEndian.Uint32(node[packedTurnNodeSize : packedTurnNodeSize+4])
	for start < end {
		middle := start + (end-start)/2
		edge := g.turnEdges[int(middle)*packedTurnEdgeSize:]
		label := binary.LittleEndian.Uint32(edge[:4])
		switch {
		case label == arc:
			return binary.LittleEndian.Uint32(edge[4:8])
		case label < arc:
			start = middle + 1
		default:
			end = middle
		}
	}
	return 0
}

func (g *roadNetwork) packedTurnAllows(node []byte, arc uint32) bool {
	if node[12]&packedTurnOnly == 0 {
		return true
	}
	start := binary.LittleEndian.Uint32(node[4:8])
	end := binary.LittleEndian.Uint32(node[packedTurnNodeSize+4 : packedTurnNodeSize+8])
	for start < end {
		middle := start + (end-start)/2
		label := binary.LittleEndian.Uint32(g.turnAllowed[int(middle)*4:])
		switch {
		case label == arc:
			return true
		case label < arc:
			start = middle + 1
		default:
			end = middle
		}
	}
	return false
}

func (g *roadNetwork) advanceTurn(current, arc uint32) (uint32, bool) {
	if len(g.turnNodes) == 0 {
		return 0, true
	}
	if current == 0 && int(arc/8) < len(g.turnStarts) && g.turnStarts[arc/8]&(1<<(arc%8)) == 0 {
		return 0, g.turnNodes[12]&packedTurnDenied == 0
	}
	for at := current; at != 0; {
		node := g.packedTurnNode(at)
		if !g.packedTurnAllows(node, arc) {
			return 0, false
		}
		at = binary.LittleEndian.Uint32(node[8:12])
	}
	for {
		node := g.packedTurnNode(current)
		if next := g.packedTurnNext(node, arc); next != 0 {
			return next, g.packedTurnNode(next)[12]&packedTurnDenied == 0
		}
		if current == 0 {
			return 0, node[12]&packedTurnDenied == 0
		}
		current = binary.LittleEndian.Uint32(node[8:12])
	}
}
