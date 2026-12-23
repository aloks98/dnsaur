package store

import (
	"context"
	"crypto/rand"
)

type Passkey struct {
	ID         int64  `json:"id"`
	RPID       string `json:"rp_id"`
	Name       string `json:"name"`
	CreatedAt  int64  `json:"created_at"`
	LastUsed   int64  `json:"last_used"`
	Credential string `json:"-"`
}

type PasskeyStore interface {
	Exists(ctx context.Context, userID int64, rp string) (bool, error)
	Find(ctx context.Context, userID int64, rp, handle, credentialID string) (Passkey, error)
	Used(ctx context.Context, userID int64, k Passkey) error
	Rename(ctx context.Context, userID, id int64, name string) error
	Revoke(ctx context.Context, userID, id int64) error
	Handle(ctx context.Context, userID int64) (string, error)
	List(ctx context.Context, userID int64) ([]Passkey, error)
	Create(ctx context.Context, userID int64, credentialID string, k Passkey) error
}

type passkeyStore struct{ s *sqlStore }

func (s *sqlStore) Passkeys() PasskeyStore { return &passkeyStore{s} }

func (p *passkeyStore) Handle(ctx context.Context, userID int64) (string, error) {
	var handle string
	err := p.s.db.QueryRowContext(ctx, p.s.q(`UPDATE users SET passkey_handle=COALESCE(passkey_handle,?)
 WHERE id=? AND oidc_issuer IS NULL RETURNING passkey_handle`), rand.Text(), userID).Scan(&handle)
	return handle, err
}

func (p *passkeyStore) List(ctx context.Context, userID int64) ([]Passkey, error) {
	rows, err := p.s.db.QueryContext(ctx, p.s.q(`SELECT id,rp_id,name,created_at,last_used,credential FROM passkeys WHERE user_id=? ORDER BY id`), userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Passkey{}
	for rows.Next() {
		var k Passkey
		if err := rows.Scan(&k.ID, &k.RPID, &k.Name, &k.CreatedAt, &k.LastUsed, &k.Credential); err != nil {
			return nil, err
		}
		out = append(out, k)
	}
	return out, rows.Err()
}

func (p *passkeyStore) Create(ctx context.Context, userID int64, credentialID string, k Passkey) error {
	_, err := p.s.insert(ctx, `INSERT INTO passkeys(user_id,rp_id,name,created_at,credential_id,credential) VALUES(?,?,?,?,?,?)`, userID, k.RPID, k.Name, k.CreatedAt, credentialID, k.Credential)
	return err
}

func (p *passkeyStore) Exists(ctx context.Context, userID int64, rp string) (bool, error) {
	var found bool
	err := p.s.db.QueryRowContext(ctx, p.s.q(`SELECT EXISTS(SELECT 1 FROM passkeys WHERE user_id=? AND rp_id=?)`), userID, rp).Scan(&found)
	return found, err
}

func (p *passkeyStore) Find(ctx context.Context, userID int64, rp, handle, credentialID string) (Passkey, error) {
	var k Passkey
	err := p.s.db.QueryRowContext(ctx, p.s.q(`SELECT p.id,p.credential FROM passkeys p JOIN users u ON p.user_id=u.id
 WHERE u.id=? AND u.oidc_issuer IS NULL AND p.rp_id=? AND u.passkey_handle=? AND p.credential_id=?`), userID, rp, handle, credentialID).Scan(&k.ID, &k.Credential)
	return k, err
}

func (p *passkeyStore) Used(ctx context.Context, userID int64, k Passkey) error {
	return p.s.execOne(ctx, `UPDATE passkeys SET last_used=?,credential=? WHERE user_id=? AND id=?`, k.LastUsed, k.Credential, userID, k.ID)
}

func (p *passkeyStore) Rename(ctx context.Context, userID, id int64, name string) error {
	return p.s.execOne(ctx, `UPDATE passkeys SET name=? WHERE user_id=? AND id=?`, name, userID, id)
}

func (p *passkeyStore) Revoke(ctx context.Context, userID, id int64) error {
	// The foreign key also removes sessions created by this passkey.
	result, err := p.s.db.ExecContext(ctx, p.s.q(`DELETE FROM passkeys WHERE user_id=? AND id=?`), userID, id)
	if err != nil {
		return err
	}
	if n, err := result.RowsAffected(); err != nil {
		return err
	} else if n == 0 {
		return ErrNotFound
	}
	p.s.notifyRevocation(result)
	return nil
}
