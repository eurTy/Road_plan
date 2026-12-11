package main

import (
	"fmt"
	"math"
	"os"
)

// roadMapping owns a read-only view of an immutable file. Its callers must
// finish using the data and every derived slice before closing the mapping.
type roadMapping struct {
	data  []byte
	unmap func() error
}

func mapRoadFile(filename string) (*roadMapping, error) {
	file, err := os.Open(filename)
	if err != nil {
		return nil, err
	}
	defer file.Close()

	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > math.MaxInt {
		return nil, fmt.Errorf("invalid road map size: %d bytes", info.Size())
	}
	return mapRoadView(file, int(info.Size()))
}

func (m *roadMapping) close() error {
	if m == nil || m.unmap == nil {
		return nil
	}
	if err := m.unmap(); err != nil {
		return err
	}
	m.data = nil
	m.unmap = nil
	return nil
}
