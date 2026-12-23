package store

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type sqlStore struct {
	db           *sql.DB
	dialect      string
	hub          notifyHub
	revocationMu sync.Mutex
	revoked      chan struct{}
}

func (s *sqlStore) Close() error                   { return s.db.Close() }
func (s *sqlStore) Ping(ctx context.Context) error { return s.db.PingContext(ctx) }
func (s *sqlStore) Clients() ClientStore           { return &clientStore{s} }
func (s *sqlStore) Filters() FilterStore           { return &filterStore{s} }
func (s *sqlStore) Settings() SettingsStore        { return &settingsStore{s: s} }
func (s *sqlStore) QueryLog() QueryLogStore        { return &queryLogStore{s} }
func (s *sqlStore) Stats() StatsStore              { return &statsStore{s: s} }
func (s *sqlStore) Users() UserStore               { return &userStore{s} }
func (s *sqlStore) Tokens() TokenStore             { return &tokenStore{s} }
func (s *sqlStore) Zones() ZoneStore               { return &zoneStore{s} }
func (s *sqlStore) TSIGKeys() TSIGKeyStore         { return &tsigKeyStore{s} }
func (s *sqlStore) Notifies() NotifyStore          { return &notifyStore{s: s} }
func (s *sqlStore) DHCP() DHCPStore                { return &dhcpStore{s} }

// Backup takes sqlite's own consistent copy — VACUUM INTO, which reads the database
// through a transaction, so it includes whatever is still in the WAL and needs no
// quiescing.
func (s *sqlStore) Backup(ctx context.Context, dir string) (string, int64, error) {
	if s.dialect != "sqlite" {
		return "", 0, ErrNoBackup
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", 0, err
	}
	path := filepath.Join(dir, "dnsaur-"+time.Now().UTC().Format("20060102T150405Z")+".db")
	// VACUUM INTO refuses to write over an existing file, so a leftover from
	// an interrupted run has to go before this one can start.
	tmp := path + ".part"
	if err := os.Remove(tmp); err != nil && !os.IsNotExist(err) {
		return "", 0, err
	}
	if _, err := s.db.ExecContext(ctx, "VACUUM INTO ?", tmp); err != nil {
		_ = os.Remove(tmp)
		return "", 0, err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return "", 0, err
	}
	fi, err := os.Stat(path)
	if err != nil {
		return "", 0, err
	}
	return path, fi.Size(), nil
}

func (s *sqlStore) q(q string) string { return rebind(s.dialect, q) }

// insert runs an INSERT and returns the new row id, handling the
// sqlite (LastInsertId) vs postgres (RETURNING) difference in one place.
func (s *sqlStore) insert(ctx context.Context, q string, args ...any) (int64, error) {
	if s.dialect == "postgres" {
		var id int64
		err := s.db.QueryRowContext(ctx, s.q(q+" RETURNING id"), args...).Scan(&id)
		return id, wrapDBErr(err)
	}
	res, err := s.db.ExecContext(ctx, s.q(q), args...)
	if err != nil {
		return 0, wrapDBErr(err)
	}
	return res.LastInsertId()
}

type clientStore struct{ s *sqlStore }

func (c *clientStore) AddGroup(ctx context.Context, name string) (int64, error) {
	return c.s.configInsert(ctx, `INSERT INTO groups (name) VALUES (?)`, name)
}

func (c *clientStore) AddClient(ctx context.Context, cl Client) (int64, error) {
	return c.s.configInsert(ctx, `INSERT INTO clients (name, matcher, group_id) VALUES (?, ?, ?)`, cl.Name, cl.Matcher, cl.GroupID)
}

func (c *clientStore) Groups(ctx context.Context) ([]Group, error) {
	rows, err := c.s.db.QueryContext(ctx, `SELECT id, name, enabled FROM groups ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	// Initialized non-nil (not `var out []Group`) so a zero-row result
	// marshals to JSON `[]`, not `null` — the API's list endpoints are
	// documented (and consumed by the dashboard) as always returning an
	// array. A brand-new instance with no groups yet is the exact case
	// this matters for.
	out := []Group{}
	for rows.Next() {
		var g Group
		if err := rows.Scan(&g.ID, &g.Name, &g.Enabled); err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

func (c *clientStore) Clients(ctx context.Context) ([]Client, error) {
	rows, err := c.s.db.QueryContext(ctx, `SELECT id, name, matcher, group_id FROM clients ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	// Non-nil so zero clients marshals to `[]`, not `null` — see Groups above.
	out := []Client{}
	for rows.Next() {
		var cl Client
		if err := rows.Scan(&cl.ID, &cl.Name, &cl.Matcher, &cl.GroupID); err != nil {
			return nil, err
		}
		out = append(out, cl)
	}
	return out, rows.Err()
}

type filterStore struct{ s *sqlStore }

// AddList stores a list.
func (f *filterStore) AddList(ctx context.Context, l List) (int64, error) {
	return f.s.configInsert(ctx, `INSERT INTO lists (url, name, kind, enabled) VALUES (?, ?, ?, ?)`,
		l.URL, strings.TrimSpace(l.Name), l.Kind, l.Enabled)
}

// RenameList sets the display name. Blank means "go back to the derived
// default", which is what storing blank already means — see AddList.
func (f *filterStore) RenameList(ctx context.Context, id int64, name string) error {
	return f.s.configExecOne(ctx, `UPDATE lists SET name = ? WHERE id = ?`, strings.TrimSpace(name), id)
}

// AssignList adds one list to one group.
func (f *filterStore) AssignList(ctx context.Context, groupID, listID int64) error {
	return f.s.configWrite(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, f.s.q(`INSERT INTO group_lists (group_id, list_id) VALUES (?, ?)`), groupID, listID)
		return wrapDBErr(err)
	})
}

// ReplaceGroupLists sets a group's filter lists to exactly listIDs, in one
// transaction.
func (f *filterStore) ReplaceGroupLists(ctx context.Context, groupID int64, listIDs []int64) error {
	// configWrite owns the transaction, its rollback and the version bump —
	// same shape as clientStore.DeleteGroup (crud.go).
	return f.s.configWrite(ctx, func(tx *sql.Tx) error {
		return f.replaceGroupLists(ctx, tx, groupID, listIDs)
	})
}

func (f *filterStore) replaceGroupLists(ctx context.Context, tx *sql.Tx, groupID int64, listIDs []int64) error {
	// The group is checked here rather than left to the foreign key: a
	// missing group and a missing list are different answers, and the
	// driver's violation says only that some reference failed.
	var exists int64
	if err := tx.QueryRowContext(ctx, f.s.q(`SELECT COUNT(*) FROM groups WHERE id = ?`), groupID).Scan(&exists); err != nil {
		return err
	}
	if exists == 0 {
		return ErrNotFound
	}
	if _, err := tx.ExecContext(ctx, f.s.q(`DELETE FROM group_lists WHERE group_id = ?`), groupID); err != nil {
		return wrapDBErr(err)
	}
	seen := make(map[int64]bool, len(listIDs))
	for _, id := range listIDs {
		if seen[id] {
			continue
		}
		seen[id] = true
		if err := tx.QueryRowContext(ctx, f.s.q(`SELECT COUNT(*) FROM lists WHERE id = ?`), id).Scan(&exists); err != nil {
			return err
		}
		if exists == 0 {
			return &MissingRef{Table: "list", ID: id}
		}
		if _, err := tx.ExecContext(ctx, f.s.q(`INSERT INTO group_lists (group_id, list_id) VALUES (?, ?)`), groupID, id); err != nil {
			return wrapDBErr(err)
		}
	}
	return nil
}

func (f *filterStore) AddRule(ctx context.Context, r Rule) (int64, error) {
	return f.s.configInsert(ctx, `INSERT INTO rules (group_id, action, pattern, is_regex) VALUES (?, ?, ?, ?)`, r.GroupID, r.Action, r.Pattern, r.IsRegex)
}

// TouchList records a successful refresh.
func (f *filterStore) TouchList(ctx context.Context, id, refreshedAt, entryCount int64) error {
	_, err := f.s.db.ExecContext(ctx, f.s.q(
		`UPDATE lists SET last_refreshed = ?, last_attempt = ?, entry_count = ?, last_status = ?, last_error = '' WHERE id = ?`),
		refreshedAt, refreshedAt, entryCount, ListStatusOK, id)
	return err
}

// MarkListFailed records a failed fetch. last_refreshed is deliberately left alone:
// it dates the copy still being served (if any), which is what the UI shows for a
// stale list.
func (f *filterStore) MarkListFailed(ctx context.Context, id, attemptedAt, entryCount int64, reason string) error {
	status := ListStatusFailed
	if entryCount > 0 {
		status = ListStatusStale
	}
	_, err := f.s.db.ExecContext(ctx, f.s.q(
		`UPDATE lists SET last_attempt = ?, entry_count = ?, last_status = ?, last_error = ? WHERE id = ?`),
		attemptedAt, entryCount, status, reason, id)
	return err
}

// MarkListEmpty records a download that worked and a parse that yielded
// nothing. last_refreshed advances because the fetch genuinely succeeded —
// the failure is on the parser's side, and last_error is what says so.
func (f *filterStore) MarkListEmpty(ctx context.Context, id, refreshedAt int64, reason string) error {
	_, err := f.s.db.ExecContext(ctx, f.s.q(
		`UPDATE lists SET last_refreshed = ?, last_attempt = ?, entry_count = 0, last_status = ?, last_error = ? WHERE id = ?`),
		refreshedAt, refreshedAt, ListStatusEmpty, reason, id)
	return err
}

func (f *filterStore) scanLists(rows *sql.Rows) ([]List, error) {
	defer rows.Close()
	// Non-nil so zero lists marshals to `[]`, not `null` — see Groups above.
	out := []List{}
	for rows.Next() {
		var l List
		if err := rows.Scan(&l.ID, &l.URL, &l.Name, &l.Kind, &l.Enabled, &l.LastRefreshed, &l.EntryCount, &l.LastStatus, &l.LastError, &l.LastAttempt); err != nil {
			return nil, err
		}
		// Rows written before the name column existed have ''.
		if l.Name == "" {
			l.Name = DeriveListName(l.URL)
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

func (f *filterStore) Lists(ctx context.Context) ([]List, error) {
	rows, err := f.s.db.QueryContext(ctx, `SELECT id, url, name, kind, enabled, last_refreshed, entry_count, last_status, last_error, last_attempt FROM lists ORDER BY id`)
	if err != nil {
		return nil, err
	}
	return f.scanLists(rows)
}

func (f *filterStore) ListsForGroup(ctx context.Context, groupID int64) ([]List, error) {
	rows, err := f.s.db.QueryContext(ctx, f.s.q(`SELECT l.id, l.url, l.name, l.kind, l.enabled, l.last_refreshed, l.entry_count, l.last_status, l.last_error, l.last_attempt
		FROM lists l JOIN group_lists gl ON gl.list_id = l.id WHERE gl.group_id = ? ORDER BY l.id`), groupID)
	if err != nil {
		return nil, err
	}
	return f.scanLists(rows)
}

func (f *filterStore) Rules(ctx context.Context, groupID int64) ([]Rule, error) {
	rows, err := f.s.db.QueryContext(ctx, f.s.q(`SELECT id, group_id, action, pattern, is_regex FROM rules WHERE group_id = ? ORDER BY id`), groupID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	// Non-nil so zero rules marshals to `[]`, not `null` — see Groups above.
	out := []Rule{}
	for rows.Next() {
		var r Rule
		if err := rows.Scan(&r.ID, &r.GroupID, &r.Action, &r.Pattern, &r.IsRegex); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}
