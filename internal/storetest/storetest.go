// Package storetest starts the Postgres a package's postgres halves run against, and
// hands out a migrated database per test.
package storetest

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aloks98/dnsaur/internal/store"
	_ "github.com/jackc/pgx/v5/stdlib" // registers the "pgx" driver this package opens the maintenance database with
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/wait"
)

// Start uses DNSAUR_TEST_POSTGRES_DSN or starts a disposable PostgreSQL server. An
// empty DSN signals a skip unless PostgreSQL is required. Call the returned cleanup
// before exiting.
func Start(ctx context.Context, pkg string) (string, func()) {
	stop := func() {}
	dsn := os.Getenv("DNSAUR_TEST_POSTGRES_DSN")
	if dsn == "" {
		_ = os.Setenv("TESTCONTAINERS_RYUK_DISABLED", "true")
		req := testcontainers.ContainerRequest{
			Image:        "postgres:17-alpine",
			Env:          map[string]string{"POSTGRES_PASSWORD": "t", "POSTGRES_DB": "dnsaur"},
			ExposedPorts: []string{"5432/tcp"},
			WaitingFor:   wait.ForListeningPort("5432/tcp").WithStartupTimeout(60 * time.Second),
		}
		pg, err := testcontainers.GenericContainer(ctx, testcontainers.GenericContainerRequest{ContainerRequest: req, Started: true})
		if err != nil {
			noPostgres(pkg, "no postgres", err)
			return "", stop
		}
		host, _ := pg.Host(ctx)
		port, _ := pg.MappedPort(ctx, "5432")
		dsn = fmt.Sprintf("postgres://postgres:t@%s:%s/dnsaur?sslmode=disable", host, port.Port())
		stop = func() { _ = pg.Terminate(context.Background()) }
	}
	// Postgres can listen while initdb still rejects connections with 57P03.
	// Wait for a successful connection.
	if err := waitReady(ctx, dsn); err != nil {
		stop()
		noPostgres(pkg, "postgres never became ready", err)
		return "", func() {}
	}
	return dsn, stop
}

// noPostgres reports that the calling package's postgres halves will not run.
func noPostgres(pkg, what string, err error) {
	if os.Getenv("DNSAUR_TEST_REQUIRE_POSTGRES") == "1" {
		fmt.Fprintf(os.Stderr, "%s tests: %s, and DNSAUR_TEST_REQUIRE_POSTGRES=1 says that is a failure: %v\n", pkg, what, err)
		os.Exit(1)
	}
	fmt.Fprintf(os.Stderr, "%s tests: %s, its halves will skip: %v\n", pkg, what, err)
}

// BuildTemplate creates the database called name and runs the migrations into it
// once.
func BuildTemplate(ctx context.Context, dsn, name string) error {
	admin, err := maintenanceDB(dsn)
	if err != nil {
		return err
	}
	defer func() { _ = admin.Close() }()
	if _, err := admin.ExecContext(ctx, `DROP DATABASE IF EXISTS "`+name+`" WITH (FORCE)`); err != nil {
		return fmt.Errorf("dropping a stale template: %w", err)
	}
	if _, err := admin.ExecContext(ctx, `CREATE DATABASE "`+name+`"`); err != nil {
		return fmt.Errorf("creating the template: %w", err)
	}
	// store.Open is what runs the migrator, so the template is migrated by
	// exactly the code every test would otherwise run itself.
	s, err := store.Open(ctx, "postgres", WithDatabase(dsn, name))
	if err != nil {
		return fmt.Errorf("migrating the template: %w", err)
	}
	// Closed before any copy is taken: CREATE DATABASE ... TEMPLATE refuses
	// while another session is connected to the source.
	return s.Close()
}

// Database copies template into a database of this test's own and returns the DSN
// for it, dropping it on cleanup.
func Database(t *testing.T, dsn, template, prefix string) string {
	t.Helper()
	if dsn == "" {
		t.Skip("no postgres available: set DNSAUR_TEST_POSTGRES_DSN, or run with Docker so TestMain can start one")
	}
	ctx := context.Background()
	admin, err := maintenanceDB(dsn)
	if err != nil {
		t.Fatalf("maintenance connection: %v", err)
	}
	defer func() { _ = admin.Close() }()

	// Unique within the cluster for the whole run, not merely within one
	// test: the seq alone would collide with a second test binary's.
	name := fmt.Sprintf("%s_%d_%d", prefix, os.Getpid(), seq.Add(1))
	if _, err := admin.ExecContext(ctx, `CREATE DATABASE "`+name+`" TEMPLATE "`+template+`"`); err != nil {
		t.Fatalf("creating %s: %v", name, err)
	}
	t.Cleanup(func() {
		db, err := maintenanceDB(dsn)
		if err != nil {
			return
		}
		defer func() { _ = db.Close() }()
		_, _ = db.ExecContext(context.Background(), `DROP DATABASE IF EXISTS "`+name+`" WITH (FORCE)`)
	})
	return WithDatabase(dsn, name)
}

// WithDatabase points dsn at the database called name.
func WithDatabase(dsn, name string) string {
	u, err := url.Parse(dsn)
	if err != nil {
		return dsn
	}
	u.Path = "/" + name
	return u.String()
}

// seq numbers the per-test databases.
var seq atomic.Int64

// waitReady pings until the server answers or the deadline passes. See
// Start for why a listening port is not the same thing as a ready server.
func waitReady(ctx context.Context, dsn string) error {
	db, err := maintenanceDB(dsn)
	if err != nil {
		return err
	}
	defer func() { _ = db.Close() }()
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		if err = db.PingContext(ctx); err == nil {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return fmt.Errorf("postgres never became ready: %w", err)
}

// maintenanceDB opens the cluster's "postgres" database.
func maintenanceDB(dsn string) (*sql.DB, error) {
	db, err := sql.Open("pgx", WithDatabase(dsn, "postgres"))
	if err != nil {
		return nil, err
	}
	// One connection, closed with the handle: a lingering idle connection to
	// the maintenance database is harmless, but a pool of them is noise in
	// pg_stat_activity while a test is diagnosing something.
	db.SetMaxOpenConns(1)
	return db, nil
}
