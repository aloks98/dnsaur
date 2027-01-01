package dnstest

import (
	"net"
	"testing"
)

func TestListenPairRetriesPastAPortHeldOnTCP(t *testing.T) {
	for range 256 {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = ln.Close() })
	}
	stepped := 0
	for i := 0; stepped == 0 && i < 20000; i++ {
		pc, ln, retries, err := listenPair()
		if err != nil {
			t.Fatalf("listenPair gave up after %d collisions on try %d: %v", retries, i, err)
		}
		stepped += retries
		_ = pc.Close()
		_ = ln.Close()
	}
	if stepped == 0 {
		t.Fatal("no bind ever collided with a held TCP port: this proved nothing about the retry")
	}
}
