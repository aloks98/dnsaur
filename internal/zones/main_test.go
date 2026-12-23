package zones_test

import (
	"context"
	"fmt"
	"os"
	"testing"

	"github.com/aloks98/dnsaur/internal/store"
	"github.com/aloks98/dnsaur/internal/storetest"
)

// pgDSN is the maintenance DSN every per-test database is created from.
var pgDSN string

// pgTemplate is a database with the migrations already applied.
const pgTemplate = "dnsaur_zones_tmpl"

func TestMain(m *testing.M) { os.Exit(run(m)) }

func run(m *testing.M) int {
	ctx := context.Background()
	dsn, stop := storetest.Start(ctx, "zones")
	defer stop()
	if dsn != "" {
		if err := storetest.BuildTemplate(ctx, dsn, pgTemplate); err != nil {
			fmt.Fprintf(os.Stderr, "zones tests: postgres unavailable, its halves will skip: %v\n", err)
		} else {
			pgDSN = dsn
		}
	}
	return m.Run()
}

// openPostgresStore returns a store over a database of this test's own, copied from
// the migrated template and dropped on cleanup.
func openPostgresStore(t *testing.T) store.Store {
	t.Helper()
	// Registered before the store is opened, so the drop runs *after* the
	// store's own Close (cleanups are LIFO) and is not fighting a live pool.
	dsn := storetest.Database(t, pgDSN, pgTemplate, "zt")
	st, err := store.Open(context.Background(), "postgres", dsn)
	if err != nil {
		t.Fatalf("store.Open(postgres): %v", err)
	}
	t.Cleanup(func() {
		if err := st.Close(); err != nil {
			t.Errorf("store.Close: %v", err)
		}
	})
	return st
}

// openTestStoreOn is openTestStore with the driver named. sqlite is a file
// under t.TempDir(); postgres is a database of this test's own.
func openTestStoreOn(t *testing.T, driver string) store.Store {
	t.Helper()
	switch driver {
	case "sqlite":
		return openTestStore(t)
	case "postgres":
		return openPostgresStore(t)
	default:
		t.Fatalf("unknown driver %q", driver)
		return nil
	}
}

// forEachDriver runs fn as a subtest per driver, mirroring internal/store's helper
// of the same name.
func forEachDriver(t *testing.T, fn func(t *testing.T, driver string)) {
	t.Run("sqlite", func(t *testing.T) { fn(t, "sqlite") })
	t.Run("postgres", func(t *testing.T) { fn(t, "postgres") })
}
