package zones

import (
	"context"
	"testing"
	"time"

	"github.com/miekg/dns"
)

type blockingCloser struct {
	dns.ResponseWriter
	entered chan struct{}
	release chan struct{}
}

func (b *blockingCloser) Close() error {
	close(b.entered)
	<-b.release
	return nil
}

// The stand-down must not return while the watchdog can still close the connection.
func TestStalledWriteStandDownJoinsTheClose(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	w := &blockingCloser{entered: make(chan struct{}), release: make(chan struct{})}
	standDown := watchStalledWrite(ctx, w)

	// Put the watchdog inside Close: the state the stand-down has to wait out.
	cancel()
	<-w.entered

	returned := make(chan struct{})
	go func() {
		standDown()
		close(returned)
	}()
	// A deliberate window, not a poll: the assertion is that nothing happens
	// in it. Anything shorter risks passing on scheduling luck.
	select {
	case <-returned:
		t.Fatal("the stand-down returned with a Close still running: serve is free to return, and miekg reads the writer the moment it does")
	case <-time.After(100 * time.Millisecond):
	}

	close(w.release)
	select {
	case <-returned:
	case <-time.After(2 * time.Second):
		t.Fatal("the stand-down never returned once the Close had finished")
	}
}

func TestStalledWriteStandDownLeavesALiveConnectionOpen(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	w := &recordingCloser{}

	done := make(chan struct{})
	go func() {
		watchStalledWrite(ctx, w)()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("standing down a watch that never fired blocked")
	}

	if w.closes != 0 {
		t.Fatalf("the watchdog closed a live connection %d time(s); the stream had ended, so the connection is the server's to keep", w.closes)
	}
}

// recordingCloser counts closes. No lock: the only writer is the watchdog,
// and the read happens after standDown has joined it.
type recordingCloser struct {
	dns.ResponseWriter
	closes int
}

func (r *recordingCloser) Close() error {
	r.closes++
	return nil
}
