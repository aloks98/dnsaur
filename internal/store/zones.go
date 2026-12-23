package store

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// Zone is a suffix this server is authoritative for.
type Zone struct {
	ID      int64  `json:"id"`
	Name    string `json:"name"` // apex, lowercase, no trailing dot
	Type    string `json:"type"` // primary | secondary | stub | forwarder | internal
	Enabled bool   `json:"enabled"`

	SOANS      string `json:"soa_ns"`
	SOAMbox    string `json:"soa_mbox"`
	SOASerial  uint32 `json:"soa_serial"`
	SOARefresh uint32 `json:"soa_refresh"`
	SOARetry   uint32 `json:"soa_retry"`
	SOAExpire  uint32 `json:"soa_expire"`
	// SOAMinimum is the negative-cache TTL for NXDOMAINs this zone hands
	// out (RFC 2308), not a floor on positive answers.
	SOAMinimum uint32 `json:"soa_minimum"`
	// SOATTL is the header TTL of the SOA record itself, which is a
	// different thing from SOAMinimum: RFC 2308 §5 makes a negative
	// answer's TTL min(SOAMinimum, SOATTL), so the two have to be
	// separately settable for that minimum to mean anything.
	SOATTL uint32 `json:"soa_ttl"`

	Primaries string `json:"primaries"`
	TSIGKeyID int64  `json:"tsig_key_id"`
	ExpiresAt int64  `json:"expires_at"`
	// RefreshedAt is the last transfer that *succeeded*, unix ms; 0 = never.
	RefreshedAt int64 `json:"refreshed_at"`

	// LastError and LastAttempt are how the most recent transfer attempt went, as
	// opposed to the most recent one that worked.
	LastError   string `json:"last_error"`
	LastAttempt int64  `json:"last_attempt"`

	// AllowTransfer is who may pull this zone: a comma-separated list of address,
	// CIDR, or key:<tsig name>, in zones.FormatACL's canonical spelling.
	AllowTransfer string `json:"allow_transfer"`
	// The outbound twin of LastAttempt/LastError: when a peer last asked for this
	// zone, which peer, and why it was refused if it was.
	LastXfrAt    int64  `json:"last_xfr_at"`
	LastXfrPeer  string `json:"last_xfr_peer"`
	LastXfrError string `json:"last_xfr_error"`

	// NotifyTo is who this zone tells when it changes: a comma-separated list of
	// host[:port] [key:<tsig name>], in zones.FormatNotifyTo's canonical spelling.
	NotifyTo string `json:"notify_to"`

	// ForwardTo is where a `forwarder` zone sends the queries it claims: a
	// comma-separated list of host[:port] in zones.FormatForwardTo's canonical
	// spelling.
	ForwardTo string `json:"forward_to"`

	CreatedAt  int64 `json:"created_at"`
	ModifiedAt int64 `json:"modified_at"`
}

// ZoneRecord is one RR, named relative to its zone's apex.
type ZoneRecord struct {
	ID     int64  `json:"id"`
	ZoneID int64  `json:"zone_id"`
	Name   string `json:"name"` // '@', 'bifrost', '*', '*.nexus'
	Type   string `json:"type"`
	TTL    uint32 `json:"ttl"`
	// RData is presentation format, rdata portion only.
	RData   string `json:"rdata"`
	Enabled bool   `json:"enabled"`
	Comment string `json:"comment"`
}

// ZoneStore manages authoritative zones and their records.
type ZoneStore interface {
	Zones(ctx context.Context) ([]Zone, error)
	Zone(ctx context.Context, id int64) (Zone, error)
	AddZone(ctx context.Context, z Zone) (int64, error)
	UpdateZone(ctx context.Context, z Zone) error
	// UpdateZoneIfUnchanged commits only if modified_at still matches
	// prevModifiedAt, protecting concurrent edits.
	UpdateZoneIfUnchanged(ctx context.Context, z Zone, prevModifiedAt int64) error
	DeleteZone(ctx context.Context, id int64) error
	// BumpSerial increments soa_serial in SQL rather than read-modify-write, so two
	// concurrent record edits on the same zone can't land on the same serial.
	BumpSerial(ctx context.Context, zoneID int64) error
	Records(ctx context.Context, zoneID int64) ([]ZoneRecord, error)
	// AllRecords returns every record for every zone, grouped by zone ID, in one
	// query.
	AllRecords(ctx context.Context) (map[int64][]ZoneRecord, error)
	AddRecord(ctx context.Context, r ZoneRecord) (int64, error)
	UpdateRecord(ctx context.Context, r ZoneRecord) error
	DeleteRecord(ctx context.Context, id int64) error
	// ReplaceRecords applies record changes in one transaction. The caller owns
	// serial arithmetic and logs transfer attempts separately.
	ReplaceRecords(ctx context.Context, z Zone, deleteIDs []int64, updates, adds []ZoneRecord) error
	// NoteTransferAttempt records how one transfer attempt went: at is when it
	// finished (unix ms) and errText is the transfer's own error, or "" when it
	// succeeded.
	NoteTransferAttempt(ctx context.Context, zoneID int64, at int64, errText string) error
	// NoteTransferRequest records an outbound transfer request. An empty errText
	// indicates success.
	NoteTransferRequest(ctx context.Context, zoneID, at int64, peer, errText string) error
	// NoteRefreshed extends a current secondary's freshness without replacing
	// records or advancing the config version.
	NoteRefreshed(ctx context.Context, zoneID, refreshedAt, expiresAt int64) error
}

type zoneStore struct{ s *sqlStore }

const zoneColumns = `id, name, type, enabled, soa_ns, soa_mbox, soa_serial, soa_refresh, soa_retry, soa_expire, soa_minimum, soa_ttl, primaries, tsig_key_id, expires_at, refreshed_at, last_error, last_attempt, allow_transfer, last_xfr_at, last_xfr_peer, last_xfr_error, notify_to, forward_to, created_at, modified_at`

func scanZone(row interface{ Scan(...any) error }, z *Zone) error {
	return row.Scan(&z.ID, &z.Name, &z.Type, &z.Enabled, &z.SOANS, &z.SOAMbox, &z.SOASerial, &z.SOARefresh, &z.SOARetry, &z.SOAExpire, &z.SOAMinimum, &z.SOATTL, &z.Primaries, &z.TSIGKeyID, &z.ExpiresAt, &z.RefreshedAt, &z.LastError, &z.LastAttempt, &z.AllowTransfer, &z.LastXfrAt, &z.LastXfrPeer, &z.LastXfrError, &z.NotifyTo, &z.ForwardTo, &z.CreatedAt, &z.ModifiedAt)
}

func (z *zoneStore) Zones(ctx context.Context) ([]Zone, error) {
	rows, err := z.s.db.QueryContext(ctx, `SELECT `+zoneColumns+` FROM zones ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	// Non-nil so zero zones marshals to `[]`, not `null` — see
	// clientStore.Groups in sql.go. A brand-new instance starts with none.
	out := []Zone{}
	for rows.Next() {
		var zn Zone
		if err := scanZone(rows, &zn); err != nil {
			return nil, err
		}
		out = append(out, zn)
	}
	return out, rows.Err()
}

func (z *zoneStore) Zone(ctx context.Context, id int64) (Zone, error) {
	var zn Zone
	row := z.s.db.QueryRowContext(ctx, z.s.q(`SELECT `+zoneColumns+` FROM zones WHERE id = ?`), id)
	if err := scanZone(row, &zn); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Zone{}, ErrNotFound
		}
		return Zone{}, err
	}
	return zn, nil
}

func (z *zoneStore) AddZone(ctx context.Context, zn Zone) (int64, error) {
	// The three last_xfr_* columns are deliberately absent here — they
	// default, and are written only by NoteTransferRequest.
	return z.s.configInsert(ctx, `INSERT INTO zones (name, type, enabled, soa_ns, soa_mbox, soa_serial, soa_refresh, soa_retry, soa_expire, soa_minimum, soa_ttl, primaries, tsig_key_id, expires_at, refreshed_at, allow_transfer, notify_to, forward_to, created_at, modified_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		zn.Name, zn.Type, zn.Enabled, zn.SOANS, zn.SOAMbox, zn.SOASerial, zn.SOARefresh, zn.SOARetry, zn.SOAExpire, zn.SOAMinimum, zn.SOATTL, zn.Primaries, zn.TSIGKeyID, zn.ExpiresAt, zn.RefreshedAt, zn.AllowTransfer, zn.NotifyTo, zn.ForwardTo, zn.CreatedAt, zn.ModifiedAt)
}

// The four write statements below are each written once and used twice: on their
// own, through the sqlStore helpers that autocommit, and inside ReplaceRecords'
// transaction.
const (
	updateZoneSQL   = `UPDATE zones SET name = ?, type = ?, enabled = ?, soa_ns = ?, soa_mbox = ?, soa_serial = ?, soa_refresh = ?, soa_retry = ?, soa_expire = ?, soa_minimum = ?, soa_ttl = ?, primaries = ?, tsig_key_id = ?, expires_at = ?, refreshed_at = ?, allow_transfer = ?, notify_to = ?, forward_to = ?, modified_at = ? WHERE id = ?`
	insertRecordSQL = `INSERT INTO zone_records (zone_id, name, type, ttl, rdata, enabled, comment) VALUES (?, ?, ?, ?, ?, ?, ?)`
	// zone_id is deliberately not in the SET list: a record is deleted and
	// recreated to move between zones, not updated in place.
	updateRecordSQL = `UPDATE zone_records SET name = ?, type = ?, ttl = ?, rdata = ?, enabled = ?, comment = ? WHERE id = ?`
	deleteRecordSQL = `DELETE FROM zone_records WHERE id = ?`
)

func updateZoneArgs(zn Zone) []any {
	return []any{zn.Name, zn.Type, zn.Enabled, zn.SOANS, zn.SOAMbox, zn.SOASerial, zn.SOARefresh, zn.SOARetry, zn.SOAExpire, zn.SOAMinimum, zn.SOATTL, zn.Primaries, zn.TSIGKeyID, zn.ExpiresAt, zn.RefreshedAt, zn.AllowTransfer, zn.NotifyTo, zn.ForwardTo, zn.ModifiedAt, zn.ID}
}

func insertRecordArgs(r ZoneRecord) []any {
	return []any{r.ZoneID, r.Name, r.Type, r.TTL, r.RData, r.Enabled, r.Comment}
}

func updateRecordArgs(r ZoneRecord) []any {
	return []any{r.Name, r.Type, r.TTL, r.RData, r.Enabled, r.Comment, r.ID}
}

func (z *zoneStore) UpdateZone(ctx context.Context, zn Zone) error {
	return z.s.configExecOne(ctx, updateZoneSQL, updateZoneArgs(zn)...)
}

// updateZoneIfUnchangedSQL is updateZoneSQL with the optimistic predicate
// appended rather than a second statement of its own: the column list is the
// thing that must not drift between the two paths (see the const block
// above), and a copy would drift the first time a column is added.
const updateZoneIfUnchangedSQL = updateZoneSQL + ` AND modified_at = ?`

func (z *zoneStore) UpdateZoneIfUnchanged(ctx context.Context, zn Zone, prevModifiedAt int64) error {
	n, err := z.s.configExecN(ctx, updateZoneIfUnchangedSQL, append(updateZoneArgs(zn), prevModifiedAt)...)
	if err != nil {
		return err
	}
	if n > 0 {
		return nil
	}
	// Nothing was updated, and the two reasons for that are different
	// answers to the caller: the zone is gone (404), or it moved under the
	// read this write was computed from (409, after a retry).
	if _, err := z.Zone(ctx, zn.ID); err != nil {
		return err
	}
	return ErrStale
}

// noteTransferAttemptSQL names the only two columns any transfer outcome is allowed
// to write.
const noteTransferAttemptSQL = `UPDATE zones SET last_error = ?, last_attempt = ? WHERE id = ?`

func (z *zoneStore) NoteTransferAttempt(ctx context.Context, zoneID int64, at int64, errText string) error {
	return z.s.execOne(ctx, noteTransferAttemptSQL, errText, at, zoneID)
}

// noteTransferRequestSQL names the only three columns an outbound transfer outcome
// may write.
const noteTransferRequestSQL = `UPDATE zones SET last_xfr_at = ?, last_xfr_peer = ?, last_xfr_error = ? WHERE id = ?`

// noteRefreshedSQL names the only two columns a "checked, still current" outcome may
// write.
const noteRefreshedSQL = `UPDATE zones SET refreshed_at = ?, expires_at = ? WHERE id = ?`

func (z *zoneStore) NoteRefreshed(ctx context.Context, zoneID, refreshedAt, expiresAt int64) error {
	return z.s.execOne(ctx, noteRefreshedSQL, refreshedAt, expiresAt, zoneID)
}

func (z *zoneStore) NoteTransferRequest(ctx context.Context, zoneID, at int64, peer, errText string) error {
	return z.s.execOne(ctx, noteTransferRequestSQL, at, peer, errText, zoneID)
}

func (z *zoneStore) DeleteZone(ctx context.Context, id int64) error {
	// zone_records rows for this zone go with it — ON DELETE CASCADE in the
	// 0004 migration, not application logic here.
	return z.s.configExecOne(ctx, `DELETE FROM zones WHERE id = ?`, id)
}

// bumpSerialSQL advances a zone's serial by one *in the uint32 space*.
const bumpSerialSQL = `UPDATE zones SET soa_serial = (soa_serial + 1) % 4294967296, modified_at = ? WHERE id = ?`

func (z *zoneStore) BumpSerial(ctx context.Context, zoneID int64) error {
	return z.s.execOne(ctx, bumpSerialSQL, time.Now().UnixMilli(), zoneID)
}

func (z *zoneStore) Records(ctx context.Context, zoneID int64) ([]ZoneRecord, error) {
	rows, err := z.s.db.QueryContext(ctx, z.s.q(`SELECT id, zone_id, name, type, ttl, rdata, enabled, comment FROM zone_records WHERE zone_id = ? ORDER BY name, id`), zoneID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	// Non-nil so a zone with no records marshals to `[]`, not `null` — see
	// clientStore.Groups in sql.go.
	out := []ZoneRecord{}
	for rows.Next() {
		var r ZoneRecord
		if err := rows.Scan(&r.ID, &r.ZoneID, &r.Name, &r.Type, &r.TTL, &r.RData, &r.Enabled, &r.Comment); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (z *zoneStore) AllRecords(ctx context.Context) (map[int64][]ZoneRecord, error) {
	rows, err := z.s.db.QueryContext(ctx, `SELECT id, zone_id, name, type, ttl, rdata, enabled, comment FROM zone_records ORDER BY zone_id, name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64][]ZoneRecord{}
	for rows.Next() {
		var r ZoneRecord
		if err := rows.Scan(&r.ID, &r.ZoneID, &r.Name, &r.Type, &r.TTL, &r.RData, &r.Enabled, &r.Comment); err != nil {
			return nil, err
		}
		out[r.ZoneID] = append(out[r.ZoneID], r)
	}
	return out, rows.Err()
}

func (z *zoneStore) AddRecord(ctx context.Context, r ZoneRecord) (int64, error) {
	return z.s.insert(ctx, insertRecordSQL, insertRecordArgs(r)...)
}

func (z *zoneStore) UpdateRecord(ctx context.Context, r ZoneRecord) error {
	return z.s.execOne(ctx, updateRecordSQL, updateRecordArgs(r)...)
}

func (z *zoneStore) DeleteRecord(ctx context.Context, id int64) error {
	return z.s.execOne(ctx, deleteRecordSQL, id)
}

// ReplaceRecords runs the whole replace — records and the zone row — as one
// transaction.
func (z *zoneStore) ReplaceRecords(ctx context.Context, zn Zone, deleteIDs []int64, updates, adds []ZoneRecord) error {
	tx, err := z.s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	// Undoes every statement below unless Commit ran, in which case it is a
	// no-op. Same shape as clientStore.DeleteGroup (crud.go).
	defer tx.Rollback()

	for _, id := range deleteIDs {
		if err := execOneTx(ctx, tx, z.s.dialect, deleteRecordSQL, id); err != nil {
			return wrapDBErr(err)
		}
	}
	for _, r := range updates {
		if err := execOneTx(ctx, tx, z.s.dialect, updateRecordSQL, updateRecordArgs(r)...); err != nil {
			return wrapDBErr(err)
		}
	}
	for _, r := range adds {
		if _, err := tx.ExecContext(ctx, z.s.q(insertRecordSQL), insertRecordArgs(r)...); err != nil {
			return wrapDBErr(err)
		}
	}
	// Last, and inside the same transaction: this is the write that carries
	// the new SOA serial, and the failure this method exists to prevent is
	// exactly this statement failing after the records committed.
	if err := execOneTx(ctx, tx, z.s.dialect, updateZoneSQL, updateZoneArgs(zn)...); err != nil {
		return wrapDBErr(err)
	}
	return tx.Commit()
}
