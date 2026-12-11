package main

import (
	"context"
	"errors"
	"os"
	"sync"
	"time"
)

type job struct {
	request
	ctx    context.Context
	cancel context.CancelFunc
}

type queue struct {
	limit, running int
	waiting        []*job
}

type engine struct {
	ctx      context.Context
	write    func(reply)
	mu       sync.Mutex
	queues   map[string]*queue
	requests map[uint64]*job

	localMu      sync.Mutex
	localInfo    os.FileInfo
	localNetwork *roadNetwork
}

func newEngine(ctx context.Context, write func(reply)) *engine {
	return &engine{
		ctx: ctx, write: write,
		queues: map[string]*queue{
			"align": {limit: 2}, "local-route": {limit: 2}, "local-map": {limit: 1},
		},
		requests: make(map[uint64]*job),
	}
}

func (e *engine) submit(req request) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if req.Op == "cancel" {
		if work := e.requests[req.ID]; work != nil {
			delete(e.requests, req.ID)
			work.cancel()
			e.startLocked(e.queues[work.Op])
		}
		return
	}
	line := e.queues[req.Op]
	if line == nil || req.ID == 0 || e.requests[req.ID] != nil {
		e.write(reply{ID: req.ID, Error: &workError{"protocol", "Invalid routing request"}})
		return
	}
	if len(e.requests) >= 512 {
		e.write(reply{ID: req.ID, Error: &workError{"busy", "Routing worker queue is full"}})
		return
	}
	ctx, cancel := context.WithCancel(e.ctx)
	work := &job{request: req, ctx: ctx, cancel: cancel}
	e.requests[req.ID] = work
	line.waiting = append(line.waiting, work)
	e.startLocked(line)
}

func (e *engine) startLocked(line *queue) {
	waiting := line.waiting[:0]
	for _, work := range line.waiting {
		if work.ctx.Err() == nil {
			waiting = append(waiting, work)
		}
	}
	clear(line.waiting[len(waiting):])
	line.waiting = waiting
	for line.running < line.limit && len(line.waiting) > 0 && e.ctx.Err() == nil {
		index := 0
		for i, candidate := range line.waiting {
			if !candidate.Background {
				index = i
				break
			}
		}
		work := line.waiting[index]
		copy(line.waiting[index:], line.waiting[index+1:])
		line.waiting[len(line.waiting)-1] = nil
		line.waiting = line.waiting[:len(line.waiting)-1]
		line.running++
		go e.execute(work, line)
	}
}

func (e *engine) execute(work *job, line *queue) {
	var value any
	var failure *workError
	if work.Op == "align" {
		value, failure = e.align(work.ctx, work.Lines, work.Alignments)
	} else {
		value, failure = e.solveLocal(work.ctx, work.request)
	}
	work.cancel()
	e.mu.Lock()
	active := e.requests[work.ID] == work
	if active {
		delete(e.requests, work.ID)
	}
	line.running--
	e.startLocked(line)
	e.mu.Unlock()
	if active {
		e.write(reply{ID: work.ID, Result: value, Error: failure})
	}
}

func (e *engine) solveLocal(ctx context.Context, req request) (any, *workError) {
	network, release, err := e.acquireRoadNetwork(ctx, req.MapPath)
	if err != nil {
		return nil, &workError{"local-map", err.Error()}
	}
	defer release()
	if req.Op == "local-map" {
		return network.status(), nil
	}
	if req.LocalRoute == nil {
		return nil, &workError{"protocol", "missing local route request"}
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(max(1000, min(req.TimeoutMS, 120000)))*time.Millisecond)
	defer cancel()
	result, err := network.route(ctx, *req.LocalRoute)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, &workError{"timeout", "local route search timed out"}
		}
		return nil, &workError{"local-route", err.Error()}
	}
	return result, nil
}

func (e *engine) acquireRoadNetwork(ctx context.Context, filename string) (*roadNetwork, func(), error) {
	e.localMu.Lock()
	defer e.localMu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	info, err := os.Stat(filename)
	if err != nil {
		return nil, nil, err
	}
	if e.localNetwork == nil || !os.SameFile(e.localInfo, info) ||
		e.localInfo.ModTime() != info.ModTime() || e.localInfo.Size() != info.Size() {
		graph, err := readRoadNetworkContext(ctx, filename)
		if err != nil {
			return nil, nil, err
		}
		retired := e.localNetwork
		e.localNetwork, e.localInfo = graph, info
		if retired != nil && retired.users == 0 {
			retired.close()
		}
	}
	graph := e.localNetwork
	graph.users++
	return graph, func() {
		e.localMu.Lock()
		defer e.localMu.Unlock()
		graph.users--
		if graph != e.localNetwork && graph.users == 0 {
			graph.close()
		}
	}, nil
}

func (e *engine) align(ctx context.Context, lines [][][]float64, pairs []alignmentPair) ([]string, *workError) {
	if len(pairs) > 512 || len(lines) > 512 {
		return nil, &workError{"protocol", "Alignment batch is too large"}
	}
	prepared := make([]*alignmentLine, len(lines))
	results := make([]string, 0, len(pairs))
	for _, pair := range pairs {
		if ctx.Err() != nil {
			return nil, &workError{"cancelled", "Alignment cancelled"}
		}
		if pair.Reference < 0 || pair.Path < 0 || pair.Reference >= len(lines) || pair.Path >= len(lines) {
			return nil, &workError{"protocol", "Invalid alignment line index"}
		}
		for _, index := range [2]int{pair.Reference, pair.Path} {
			if prepared[index] == nil {
				prepared[index] = prepareAlignmentLine(lines[index])
			}
		}
		results = append(results, alignPrepared(prepared[pair.Reference], prepared[pair.Path], pair.NearM, pair.MinimumLengthM, pair.SharedRunM))
	}
	return results, nil
}
