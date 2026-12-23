package app

import (
	"context"
	"fmt"
	"os"
	"testing"

	"github.com/aloks98/dnsaur/internal/config"
	"github.com/aloks98/dnsaur/internal/storetest"
)

// internal/store has run every case on both drivers for a long time (store_test.go,
// forEachDriver) and internal/zones now does for the cases where a driver difference
// could bite (its own main_test.go).

// pgDSN is the maintenance DSN every per-test database is created from.
var pgDSN string

// pgTemplate is a database with the migrations already applied.
const pgTemplate = "dnsaur_app_tmpl"

func TestMain(m *testing.M) { os.Exit(run(m)) }

func run(m *testing.M) int {
	ctx := context.Background()
	dsn, stop := storetest.Start(ctx, "app")
	defer stop()
	if dsn != "" {
		if err := storetest.BuildTemplate(ctx, dsn, pgTemplate); err != nil {
			fmt.Fprintf(os.Stderr, "app tests: postgres unavailable, its halves will skip: %v\n", err)
		} else {
			pgDSN = dsn
		}
	}
	return m.Run()
}

// postgresConfig returns a config pointing at a database of this test's own,
// copied from the migrated template and dropped on cleanup.
func postgresConfig(t *testing.T) *config.Config {
	t.Helper()
	// Registered before the caller builds its App, so the drop runs after
	// the App's own Shutdown — see storetest.Database.
	dsn := storetest.Database(t, pgDSN, pgTemplate, "at")

	// DataDir still points at a temp directory: App.New makes it, and the
	// blocklist refresher caches downloads under it. Only the store moves.
	dir := t.TempDir()
	cfg := &config.Config{DNSListen: []string{"127.0.0.1:0"}, HTTPListen: ":0", DataDir: dir, LogLevel: "error"}
	cfg.Storage.Driver = "postgres"
	cfg.Storage.DSN = dsn
	return cfg
}

// testConfigOn is testConfig with the driver named: sqlite is a file under
// t.TempDir(), postgres is a database of this test's own.
func testConfigOn(t *testing.T, driver string) *config.Config {
	t.Helper()
	switch driver {
	case "sqlite":
		return testConfig(t.TempDir())
	case "postgres":
		return postgresConfig(t)
	default:
		t.Fatalf("unknown driver %q", driver)
		return nil
	}
}

// forEachDriver runs fn as a subtest per driver, mirroring internal/store's and
// internal/zones' helpers of the same name.
func forEachDriver(t *testing.T, fn func(t *testing.T, driver string)) {
	t.Run("sqlite", func(t *testing.T) { fn(t, "sqlite") })
	t.Run("postgres", func(t *testing.T) { fn(t, "postgres") })
}
