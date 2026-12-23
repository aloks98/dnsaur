package store_test

import (
	"context"
	"os"
	"testing"

	"github.com/aloks98/dnsaur/internal/storetest"
)

func TestMain(m *testing.M) { os.Exit(run(m)) }

func run(m *testing.M) int {
	dsn, stop := storetest.Start(context.Background(), "store")
	defer stop()
	if dsn != "" {
		_ = os.Setenv("DNSAUR_TEST_POSTGRES_DSN", dsn)
	}
	return m.Run()
}
