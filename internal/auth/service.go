package auth

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/aloks98/dnsaur/internal/store"
)

var (
	ErrBadCredentials = errors.New("bad credentials")
	ErrTOTPRequired   = errors.New("totp code required")
	ErrSetupDone      = errors.New("setup already completed")
	// ErrInvalidInput wraps CreateAdmin validation failures so callers can
	// distinguish "bad request" from "storage unavailable" via errors.Is,
	// without the handler layer inspecting store-shaped errors.
	ErrInvalidInput = errors.New("invalid input")
)

const SessionTTL = 30 * 24 * time.Hour

// SessionMaxLifetime is how long a session may live counting from the login that
// created it, no matter how often it is used.
const SessionMaxLifetime = 90 * 24 * time.Hour

// dummyHash burns the same argon2 cost on unknown-user logins so response
// timing doesn't reveal whether a username exists.
var dummyHash = func() string {
	h, err := HashPassword("dnsaur-timing-equalization")
	if err != nil {
		panic(err)
	}
	return h
}()

type Service struct {
	users  store.UserStore
	tokens store.TokenStore
	Now    func() time.Time
	// verifyTOTP reports the 30-second time step a code matched, so the caller can
	// refuse a step that has already been used.
	verifyTOTP func(secret, code string, now time.Time) (step int64, ok bool)
	// hashPassword is HashPassword, indirected so a test can count how often a
	// request pays the argon2id cost.
	hashPassword func(pw string) (string, error)
}

func New(users store.UserStore, tokens store.TokenStore) *Service {
	return &Service{users: users, tokens: tokens, Now: time.Now,
		verifyTOTP:   verifyTOTPStep,
		hashPassword: HashPassword}
}

func (s *Service) SetupRequired(ctx context.Context) (bool, error) {
	n, err := s.users.Count(ctx)
	return n == 0, err
}

// CreateAdmin creates the single admin account during first-run setup.
func (s *Service) CreateAdmin(ctx context.Context, username, password string) error {
	if len(username) == 0 {
		return fmt.Errorf("%w: username required", ErrInvalidInput)
	}
	if err := validatePassword(password); err != nil {
		return err
	}
	_, exists, err := s.users.LocalAdmin(ctx)
	if err != nil {
		return err
	}
	if exists {
		return ErrSetupDone
	}
	hash, err := s.hashPassword(password)
	if err != nil {
		return err
	}
	created, err := s.users.CreateIfNone(ctx, store.User{Username: username, PasswordHash: hash, CreatedAt: s.Now().UnixMilli()})
	if err != nil {
		return err
	}
	if !created {
		return ErrSetupDone
	}
	return nil
}

// minPasswordLen is the floor on a password this service will store, at first-run
// setup and at every change since.
const minPasswordLen = 8

// validatePassword is the one place that rule lives, so setup and a later
// change cannot enforce different minimums — which is exactly the drift
// that lets an account end up with a password the install would refuse to
// create today.
func validatePassword(pw string) error {
	if len(pw) < minPasswordLen {
		return fmt.Errorf("%w: password must be at least %d characters", ErrInvalidInput, minPasswordLen)
	}
	return nil
}

// ChangePassword replaces the account's password, and logs every other session out.
func (s *Service) ChangePassword(ctx context.Context, userID int64, current, next string, keepSessionID int64) error {
	u, ok, err := s.users.ByID(ctx, userID)
	if err != nil {
		return err
	}
	if !ok {
		return ErrBadCredentials
	}
	match, err := VerifyPassword(u.PasswordHash, current)
	if err != nil || !match {
		return ErrBadCredentials
	}
	if err := validatePassword(next); err != nil {
		return err
	}
	hash, err := s.hashPassword(next)
	if err != nil {
		return err
	}
	if err := s.users.SetPassword(ctx, userID, hash); err != nil {
		return err
	}
	return s.tokens.DeleteSessions(ctx, userID, keepSessionID)
}

// RevokeOtherSessions ends every session on the account except the one making the
// request — "log out everywhere", for a cookie the admin thinks has been copied.
func (s *Service) RevokeOtherSessions(ctx context.Context, userID, keepSessionID int64) error {
	return s.tokens.DeleteSessions(ctx, userID, keepSessionID)
}

func (s *Service) Login(ctx context.Context, username, password, totpCode string) (string, error) {
	u, ok, err := s.users.ByUsername(ctx, username)
	if err != nil {
		return "", err
	}
	if !ok {
		// Burn the same argon2 cost as a real verification so response
		// timing doesn't leak whether the username exists.
		_, _ = VerifyPassword(dummyHash, password)
		return "", ErrBadCredentials
	}
	if err := s.VerifyLocal(ctx, u, password, totpCode); err != nil {
		return "", err
	}
	return s.newSession(ctx, u, store.AuthToken{}, SessionTTL)
}

// VerifyLocal checks all configured local factors without creating a session.
func (s *Service) VerifyLocal(ctx context.Context, u store.User, password, totpCode string) error {
	if u.OIDCIssuer != "" {
		return ErrBadCredentials
	}
	match, err := VerifyPassword(u.PasswordHash, password)
	if err != nil || !match {
		return ErrBadCredentials
	}
	if u.TOTPSecret != "" {
		if totpCode == "" {
			return ErrTOTPRequired
		}
		step, ok := s.verifyTOTP(u.TOTPSecret, totpCode, s.Now())
		if !ok {
			return ErrBadCredentials
		}
		// RFC 6238 §5.2: a code that has authenticated once must not authenticate
		// again.
		claimed, cerr := s.users.ClaimTOTPStep(ctx, u.ID, u.TOTPSecret, step, false)
		if cerr != nil {
			return cerr
		}
		if !claimed {
			return ErrBadCredentials
		}
	}
	return nil
}

func (s *Service) NewOIDCSession(ctx context.Context, u store.User, policy, displayName string, ttl time.Duration) (string, error) {
	return s.newSession(ctx, u, store.AuthToken{Name: policy, DisplayName: displayName}, ttl)
}

func (s *Service) NewPasskeySession(ctx context.Context, u store.User, keyID int64) (string, error) {
	if u.OIDCIssuer != "" || keyID <= 0 {
		return "", ErrBadCredentials
	}
	return s.newSession(ctx, u, store.AuthToken{PasskeyID: keyID}, SessionTTL)
}

func (s *Service) newSession(ctx context.Context, u store.User, tok store.AuthToken, ttl time.Duration) (string, error) {
	plain, hash, err := NewToken()
	if err != nil {
		return "", err
	}
	now := s.Now()
	tok.UserID, tok.Kind, tok.TokenHash = u.ID, "session", hash
	tok.CreatedAt, tok.ExpiresAt = now.UnixMilli(), now.Add(ttl).UnixMilli()
	tok.Scope = "write"
	if u.OIDCIssuer != "" && u.OIDCRole != "admin" {
		tok.Scope = "read"
	}
	_, err = s.tokens.Create(ctx, tok)
	return plain, err
}

func (s *Service) Authenticate(ctx context.Context, plain string) (store.User, store.AuthToken, error) {
	return s.authenticate(ctx, HashToken(plain), true)
}

// Revalidate checks existing access without extending the session.
func (s *Service) Revalidate(ctx context.Context, hash string) (store.User, store.AuthToken, error) {
	return s.authenticate(ctx, hash, false)
}

func (s *Service) authenticate(ctx context.Context, hash string, active bool) (store.User, store.AuthToken, error) {
	tok, ok, err := s.tokens.ByHash(ctx, hash)
	if err != nil {
		return store.User{}, store.AuthToken{}, err
	}
	now := s.Now()
	if !ok {
		return store.User{}, store.AuthToken{}, ErrBadCredentials
	}
	if tok.ExpiresAt > 0 && tok.ExpiresAt < now.UnixMilli() {
		_ = s.tokens.Delete(ctx, tok.ID)
		return store.User{}, store.AuthToken{}, ErrBadCredentials
	}
	ceiling, capped := sessionCeiling(tok)
	if capped && !now.Before(ceiling) {
		_ = s.tokens.Delete(ctx, tok.ID)
		return store.User{}, store.AuthToken{}, ErrBadCredentials
	}
	if active {
		_ = s.tokens.Touch(ctx, tok.ID, now.UnixMilli())
		// OIDC sessions carry a policy fingerprint and must recheck claims at expiry.
		if tok.Kind == "session" && tok.Name == "" && tok.ExpiresAt > 0 && time.UnixMilli(tok.ExpiresAt).Sub(now) < SessionTTL/2 {
			exp := now.Add(SessionTTL) // sliding renewal
			if capped && exp.After(ceiling) {
				exp = ceiling
			}
			if s.tokens.SetExpiry(ctx, tok.ID, exp.UnixMilli()) == nil {
				tok.ExpiresAt = exp.UnixMilli()
			}
		}
	}
	u, ok, err := s.users.ByID(ctx, tok.UserID)
	if err != nil || !ok {
		return store.User{}, store.AuthToken{}, ErrBadCredentials
	}
	return u, tok, nil
}

// sessionCeiling is when tok stops being valid however often it is used.
func sessionCeiling(tok store.AuthToken) (time.Time, bool) {
	if tok.Kind != "session" || tok.CreatedAt <= 0 {
		return time.Time{}, false
	}
	return time.UnixMilli(tok.CreatedAt).Add(SessionMaxLifetime), true
}

func (s *Service) Logout(ctx context.Context, plain string) error {
	tok, ok, err := s.tokens.ByHash(ctx, HashToken(plain))
	if err != nil || !ok {
		return err
	}
	return s.tokens.Delete(ctx, tok.ID)
}

const (
	MCPRead  = "mcp:read"
	MCPWrite = "mcp:write"
)

func IsMCPScope(scope string) bool {
	return scope == MCPRead || scope == MCPWrite
}

// Keep agent token lookups separate even if a node rolls back to an older build.
const mcpHashPrefix = "mcp:"

func (s *Service) AuthenticateMCP(ctx context.Context, plain string) (store.AuthToken, error) {
	u, tok, err := s.Revalidate(ctx, mcpHashPrefix+HashToken(plain))
	if err != nil || tok.Kind != "api" || u.OIDCIssuer != "" || !IsMCPScope(tok.Scope) {
		return store.AuthToken{}, ErrBadCredentials
	}
	_ = s.tokens.Touch(ctx, tok.ID, s.Now().UnixMilli())
	return tok, nil
}

// CreateAPIToken mints an API token and returns its row id alongside the plaintext.
func (s *Service) CreateAPIToken(ctx context.Context, userID int64, name, scope string, expiresAtMs int64) (int64, string, error) {
	if scope != "read" && scope != "write" && !IsMCPScope(scope) {
		return 0, "", fmt.Errorf("scope must be read, write, mcp:read or mcp:write")
	}
	plain, hash, err := NewToken()
	if err != nil {
		return 0, "", err
	}
	if IsMCPScope(scope) {
		hash = mcpHashPrefix + hash
	}
	id, err := s.tokens.Create(ctx, store.AuthToken{
		UserID: userID, Kind: "api", Name: name, TokenHash: hash, Scope: scope,
		CreatedAt: s.Now().UnixMilli(), ExpiresAt: expiresAtMs,
	})
	if err != nil {
		return 0, "", err
	}
	return id, plain, nil
}

// RevokeToken deletes one of this user's API tokens.
func (s *Service) RevokeToken(ctx context.Context, userID, tokenID int64) error {
	list, err := s.tokens.ListAPI(ctx, userID)
	if err != nil {
		return err
	}
	for _, t := range list {
		if t.ID == tokenID {
			return s.tokens.Delete(ctx, tokenID)
		}
	}
	return fmt.Errorf("token %d not owned by user %d: %w", tokenID, userID, store.ErrNotFound)
}

func (s *Service) ListAPITokens(ctx context.Context, userID int64) ([]store.AuthToken, error) {
	return s.tokens.ListAPI(ctx, userID)
}
