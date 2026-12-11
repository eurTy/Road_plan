package main

import (
	"context"
	"testing"
)

func TestWorkerAcceptsOnlyLocalOperations(t *testing.T) {
	results := make(chan reply, 1)
	worker := newEngine(context.Background(), func(result reply) { results <- result })
	for i, op := range []string{"graph", "bicycle", "begin", "stats"} {
		id := uint64(i + 1)
		worker.submit(request{ID: id, Op: op})
		if result := <-results; result.ID != id || result.Error == nil || result.Error.Code != "protocol" {
			t.Fatalf("%s should be unavailable: %+v", op, result)
		}
	}
}

func TestCancellingQueuedSearchReleasesRequest(t *testing.T) {
	ctx := t.Context()
	worker := newEngine(ctx, func(result reply) { t.Errorf("unexpected reply: %+v", result) })
	line := worker.queues["local-route"]
	line.running = line.limit
	worker.submit(request{ID: 1, Op: "local-route", Background: true})
	work := worker.requests[1]
	if work == nil || len(line.waiting) != 1 {
		t.Fatal("expected a queued request")
	}
	worker.submit(request{ID: 1, Op: "cancel"})
	if work.ctx.Err() == nil || len(line.waiting) != 0 || len(worker.requests) != 0 {
		t.Fatal("queued request was not cancelled and released")
	}
}
