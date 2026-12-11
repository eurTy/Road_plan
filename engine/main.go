package main

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"sync"
)

const maxMessageBytes = 64 << 20

type request struct {
	ID         uint64             `json:"id"`
	Op         string             `json:"op"`
	TimeoutMS  int                `json:"timeoutMs"`
	Background bool               `json:"background"`
	Lines      [][][]float64      `json:"lines"`
	Alignments []alignmentPair    `json:"alignments"`
	MapPath    string             `json:"mapPath"`
	LocalRoute *localRouteRequest `json:"localRoute"`
}

type alignmentPair struct {
	Reference      int     `json:"reference"`
	Path           int     `json:"path"`
	NearM          float64 `json:"nearM"`
	MinimumLengthM float64 `json:"minimumLengthM"`
	SharedRunM     float64 `json:"sharedRunM"`
}

type reply struct {
	ID     uint64     `json:"id"`
	Result any        `json:"result,omitempty"`
	Error  *workError `json:"error,omitempty"`
}

type workError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func serve(input io.Reader, output io.Writer) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var outputLock sync.Mutex
	encoder := json.NewEncoder(output)
	writer := func(response reply) {
		outputLock.Lock()
		defer outputLock.Unlock()
		if encoder.Encode(response) != nil {
			cancel()
		}
	}
	engine := newEngine(ctx, writer)
	scanner := bufio.NewScanner(input)
	scanner.Buffer(make([]byte, 64<<10), maxMessageBytes)
	for scanner.Scan() && ctx.Err() == nil {
		var req request
		if json.Unmarshal(scanner.Bytes(), &req) != nil {
			continue
		}
		engine.submit(req)
	}
}

func main() {
	importPath := flag.String("import-osm", "", "build a local road network at this path from one or more OSM extracts")
	terrain := flag.String("elevation-dir", "", "optional directory of .hgt or .hgt.gz elevation tiles")
	flag.Parse()
	if *importPath != "" {
		if err := importRoadFiles(*importPath, *terrain, flag.Args()); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	serve(os.Stdin, os.Stdout)
}
