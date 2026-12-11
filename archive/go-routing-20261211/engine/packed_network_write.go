package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
)

func buildRoadNetwork(file roadFile) (*roadNetwork, error) {
	var data bytes.Buffer
	if err := encodeRoadPack(&data, file); err != nil {
		return nil, err
	}
	return decodeRoadPack(data.Bytes())
}

func writeRoadNetwork(output string, file roadFile) error {
	if err := os.MkdirAll(filepath.Dir(output), 0755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(output), ".road-network-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	if err = encodeRoadPack(tmp, file); err != nil {
		return err
	}
	if err = tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), output)
}

func encodeRoadPack(output io.Writer, file roadFile) error {
	indexes, err := buildRoadIndexes(file)
	if err != nil {
		return err
	}
	if len(file.Ways) == 0 || uint64(len(file.Ways)) > math.MaxUint32 {
		return fmt.Errorf("invalid road properties")
	}
	tags, err := deduplicateWayTags(file.Ways)
	if err != nil {
		return err
	}
	metadata, err := json.Marshal(localMapStatus{
		Sources: file.Sources, Nodes: len(file.Vertices), Segments: len(file.Segments), Elevation: file.Elevation,
	})
	if err != nil {
		return err
	}
	if len(metadata) > 1<<20 {
		return fmt.Errorf("road metadata is too large")
	}
	turnNodes, turnEdges, turnAllowed, turnStarts := encodePackedTurns(file.Turns, len(file.Segments)*2)
	lengths := [...]int{
		len(metadata), len(file.Vertices) * packVertexSize, len(file.Segments) * packSegmentSize, len(file.Ways) * packWaySize,
		len(tags.offsets) * 4, len(tags.text), len(indexes.offsets) * 4, len(indexes.arcs) * 4, len(indexes.components) * 4,
		len(indexes.keys) * 4, len(indexes.cellOffsets) * 4, len(indexes.cellEdges) * 4, len(indexes.long) * 4,
		len(file.RoadEvidence) * 4, len(turnNodes), len(turnEdges), len(turnAllowed), len(turnStarts),
	}
	var header [packHeaderSize]byte
	copy(header[:], packedRoadMagic)
	for i, length := range lengths {
		binary.LittleEndian.PutUint64(header[len(packedRoadMagic)+8*i:], uint64(length))
	}
	p := &roadPackWriter{buffer: bufio.NewWriterSize(output, 1<<20), scratch: make([]byte, 64<<10)}
	p.write(header[:])
	p.write(metadata)
	p.rows(len(file.Vertices), packVertexSize, func(row []byte, i int) {
		val := file.Vertices[i]
		binary.LittleEndian.PutUint32(row, uint32(val.Lon))
		binary.LittleEndian.PutUint32(row[4:], uint32(val.Lat))
		binary.LittleEndian.PutUint16(row[8:], uint16(val.Height))
	})
	p.rows(len(file.Segments), packSegmentSize, func(row []byte, i int) {
		val := file.Segments[i]
		binary.LittleEndian.PutUint32(row, val.From)
		binary.LittleEndian.PutUint32(row[4:], val.To)
		binary.LittleEndian.PutUint32(row[8:], val.Way)
	})
	p.rows(len(file.Ways), packWaySize, func(row []byte, i int) {
		way := file.Ways[i]
		row[0] = way.Direction | way.Class<<2
		binary.LittleEndian.PutUint32(row[1:], math.Float32bits(way.SideCost))
		binary.LittleEndian.PutUint32(row[5:], tags.ids[i])
	})
	p.list(tags.offsets)
	p.write(tags.text)
	p.list(indexes.offsets)
	p.list(indexes.arcs)
	p.list(indexes.components)
	p.list(indexes.keys)
	p.list(indexes.cellOffsets)
	p.list(indexes.cellEdges)
	p.list(indexes.long)
	p.list(file.RoadEvidence)
	p.write(turnNodes)
	p.write(turnEdges)
	p.write(turnAllowed)
	p.write(turnStarts)
	if p.err != nil {
		return p.err
	}
	return p.buffer.Flush()
}

type roadPackWriter struct {
	buffer  *bufio.Writer
	scratch []byte
	err     error
}

func (p *roadPackWriter) write(data []byte) {
	if p.err == nil {
		_, p.err = p.buffer.Write(data)
	}
}

func (p *roadPackWriter) rows(count, width int, encode func([]byte, int)) {
	perBatch := len(p.scratch) / width
	for first := 0; first < count && p.err == nil; first += perBatch {
		batch := min(perBatch, count-first)
		for i := 0; i < batch; i++ {
			encode(p.scratch[i*width:(i+1)*width], first+i)
		}
		p.write(p.scratch[:batch*width])
	}
}

func (p *roadPackWriter) list(values []uint32) {
	p.rows(len(values), 4, func(row []byte, i int) {
		binary.LittleEndian.PutUint32(row, values[i])
	})
}

type packedWayTags struct {
	ids, offsets []uint32
	text         []byte
}

func deduplicateWayTags(ways []roadWay) (packedWayTags, error) {
	tags := packedWayTags{ids: make([]uint32, len(ways)), offsets: []uint32{0}}
	known := make(map[string]uint32)
	for i, way := range ways {
		if way.Direction == 0 || way.Direction > 3 || way.Class > roadFerry || !(way.SideCost >= 1 && way.SideCost <= 4) {
			return packedWayTags{}, fmt.Errorf("invalid road properties")
		}
		id, exists := known[way.Tags]
		if !exists {
			if uint64(len(tags.text))+uint64(len(way.Tags)) > math.MaxUint32 {
				return packedWayTags{}, fmt.Errorf("road tag dictionary is too large")
			}
			id = uint32(len(tags.offsets) - 1)
			known[way.Tags] = id
			tags.text = append(tags.text, way.Tags...)
			tags.offsets = append(tags.offsets, uint32(len(tags.text)))
		}
		tags.ids[i] = id
	}
	return tags, nil
}
