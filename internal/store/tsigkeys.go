package store

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
)

// TSIGKey authenticates a zone transfer (RFC 8945).
type TSIGKey struct {
	ID        int64  `json:"id"`
	Name      string `json:"name"`      // owner name of the TSIG RR, canonical form (lowercase, trailing dot)
	Algorithm string `json:"algorithm"` // e.g. "hmac-sha256." — miekg's own constants, trailing dot included
	Secret    string `json:"secret"`    // base64
	CreatedAt int64  `json:"created_at"`
}

// TSIGKeyStore manages TSIG keys used to authenticate zone transfers.
type TSIGKeyStore interface {
	List(ctx context.Context) ([]TSIGKey, error)
	Get(ctx context.Context, id int64) (TSIGKey, bool, error)
	// ByName looks a key up by its TSIG RR owner name — the lookup a signed
	// message actually arrives with.
	ByName(ctx context.Context, name string) (TSIGKey, bool, error)
	Create(ctx context.Context, k TSIGKey) (int64, error)
	Update(ctx context.Context, k TSIGKey) error
	Delete(ctx context.Context, id int64) error
}

type tsigKeyStore struct{ s *sqlStore }

const tsigKeyColumns = `id, name, algorithm, secret, created_at`

func scanTSIGKey(row interface{ Scan(...any) error }, k *TSIGKey) error {
	return row.Scan(&k.ID, &k.Name, &k.Algorithm, &k.Secret, &k.CreatedAt)
}

func (t *tsigKeyStore) List(ctx context.Context) ([]TSIGKey, error) {
	rows, err := t.s.db.QueryContext(ctx, `SELECT `+tsigKeyColumns+` FROM tsig_keys ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []TSIGKey{}
	for rows.Next() {
		var k TSIGKey
		if err := scanTSIGKey(rows, &k); err != nil {
			return nil, err
		}
		out = append(out, k)
	}
	return out, rows.Err()
}

func (t *tsigKeyStore) Get(ctx context.Context, id int64) (TSIGKey, bool, error) {
	var k TSIGKey
	row := t.s.db.QueryRowContext(ctx, t.s.q(`SELECT `+tsigKeyColumns+` FROM tsig_keys WHERE id = ?`), id)
	err := scanTSIGKey(row, &k)
	if errors.Is(err, sql.ErrNoRows) {
		return TSIGKey{}, false, nil
	}
	return k, err == nil, err
}

func (t *tsigKeyStore) ByName(ctx context.Context, name string) (TSIGKey, bool, error) {
	var k TSIGKey
	row := t.s.db.QueryRowContext(ctx, t.s.q(`SELECT `+tsigKeyColumns+` FROM tsig_keys WHERE name = ?`), name)
	err := scanTSIGKey(row, &k)
	if errors.Is(err, sql.ErrNoRows) {
		return TSIGKey{}, false, nil
	}
	return k, err == nil, err
}

func (t *tsigKeyStore) Create(ctx context.Context, k TSIGKey) (int64, error) {
	return t.s.configInsert(ctx, `INSERT INTO tsig_keys (name, algorithm, secret, created_at) VALUES (?, ?, ?, ?)`,
		k.Name, k.Algorithm, k.Secret, k.CreatedAt)
}

// Update replaces a key's three fields, refusing a *rename* while a zone still names
// the key in allow_transfer or notify_to — ErrInUse, which the API answers 409.
func (t *tsigKeyStore) Update(ctx context.Context, k TSIGKey) error {
	n, err := t.s.configExecN(ctx,
		`UPDATE tsig_keys SET name = ?, algorithm = ?, secret = ? WHERE id = ?
		   AND (name = ?
		        OR (NOT EXISTS (`+aclKeyRef(t.s.dialect)+`)
		            AND NOT EXISTS (`+notifyKeyRef(t.s.dialect)+`)))`,
		k.Name, k.Algorithm, k.Secret, k.ID, k.Name)
	if err != nil {
		return err
	}
	if n > 0 {
		return nil
	}
	// Nothing was updated, and the two reasons for that are different
	// answers to the caller — the same split Delete makes: the key never
	// existed (404), or it is spoken for by name (409).
	if _, found, err := t.Get(ctx, k.ID); err != nil {
		return err
	} else if !found {
		return ErrNotFound
	}
	return ErrInUse
}

// aclKeyRef reports the SQL that finds a zone whose allow_transfer names
// tsig_keys.name.
func aclKeyRef(dialect string) string {
	fn := "instr"
	if dialect == "postgres" {
		fn = "strpos"
	}
	return `SELECT 1 FROM zones WHERE ` + fn +
		`(',' || replace(zones.allow_transfer, ' ', '') || ',', ',key:' || tsig_keys.name || ',') > 0`
}

// notifyKeyRef reports the SQL that finds a zone whose notify_to names
// tsig_keys.name.
func notifyKeyRef(dialect string) string {
	fn := "instr"
	if dialect == "postgres" {
		fn = "strpos"
	}
	return `SELECT 1 FROM zones WHERE ` + fn +
		`(zones.notify_to || ',', ' key:' || tsig_keys.name || ',') > 0`
}

// Delete returns ErrInUse for keys referenced by zones or sync. The guarded delete
// cannot prevent a concurrent write using a previously validated key.
func (t *tsigKeyStore) Delete(ctx context.Context, id int64) error {
	n, err := t.s.configExecN(ctx,
		`DELETE FROM tsig_keys WHERE id = ?
		   AND NOT EXISTS (SELECT 1 FROM zones WHERE zones.tsig_key_id = tsig_keys.id)
		   AND NOT EXISTS (`+aclKeyRef(t.s.dialect)+`)
		   AND NOT EXISTS (`+notifyKeyRef(t.s.dialect)+`)
		   AND NOT EXISTS (SELECT 1 FROM settings WHERE key = ? AND value = ?)`,
		id, syncKeySetting, strconv.FormatInt(id, 10))
	if err != nil {
		return err
	}
	if n > 0 {
		return nil
	}
	// Nothing was deleted, and the two reasons for that are different
	// answers to the caller: the key never existed (404), or it is spoken
	// for (409).
	if _, found, err := t.Get(ctx, id); err != nil {
		return err
	} else if !found {
		return ErrNotFound
	}
	return ErrInUse
}
