package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestRoadMapping(t *testing.T) {
	filename := filepath.Join(t.TempDir(), "roads.bin")
	want := bytes.Repeat([]byte("roads!"), 2<<10)
	if err := os.WriteFile(filename, want, 0600); err != nil {
		t.Fatal(err)
	}

	mapping, err := mapRoadFile(filename)
	if err != nil {
		t.Fatal(err)
	}
	defer mapping.close()
	if !bytes.Equal(mapping.data, want) {
		t.Fatal("unexpected view after the original file handle closed")
	}
	if err := mapping.close(); err != nil {
		t.Fatal(err)
	}
	if mapping.data != nil {
		t.Fatal("closed mapping still exposes data")
	}
	if err := mapping.close(); err != nil {
		t.Fatalf("closing the mapping again: %v", err)
	}
	if err := os.Remove(filename); err != nil {
		t.Fatalf("releasing the backing file: %v", err)
	}
}

func TestRoadMappingRejectsEmptyFile(t *testing.T) {
	filename := filepath.Join(t.TempDir(), "roads.bin")
	if err := os.WriteFile(filename, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if mapping, err := mapRoadFile(filename); err == nil {
		mapping.close()
		t.Fatal("an empty file was mapped")
	}
}
