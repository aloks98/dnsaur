package auth

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aloks98/dnsaur/internal/store"
)

type memUsers struct {
	store.UserStore
	users []store.User
}

func (m *memUsers) LocalAdmin(ctx context.Context) (store.User, bool, error) {
	if len(m.users) == 0 {
		return store.User{}, false, nil
	}
	return m.users[0], true, nil
}

func (m *memUsers) Create(ctx context.Context, u store.User) (int64, error) {
	u.ID = int64(len(m.users) + 1)
	m.users = append(m.users, u)
	return u.ID, nil
}
func (m *memUsers) CreateIfNone(ctx context.Context, u store.User) (bool, error) {
	if len(m.users) > 0 {
		return false, nil
	}
	u.ID = int64(len(m.users) + 1)
	m.users = append(m.users, u)
	return true, nil
}
func (m *memUsers) ByUsername(ctx context.Context, name string) (store.User, bool, error) {
	for _, u := range m.users {
		if u.Username == name {
			return u, true, nil
		}
	}
	return store.User{}, false, nil
}
func (m *memUsers) ByID(ctx context.Context, id int64) (store.User, bool, error) {
	for _, u := range m.users {
		if u.ID == id {
			return u, true, nil
		}
	}
	return store.User{}, false, nil
}
func (m *memUsers) Count(ctx context.Context) (int64, error) { return int64(len(m.users)), nil }
func (m *memUsers) EnrollTOTP(ctx context.Context, id int64, secret string, step int64) error {
	for i := range m.users {
		if m.users[i].ID == id {
			if m.users[i].TOTPSecret != "" {
				return store.ErrNotFound
			}
			m.users[i].TOTPSecret = secret
			m.users[i].TOTPLastStep = step
		}
	}
	return nil
}
func (m *memUsers) SetPassword(ctx context.Context, id int64, hash string) error {
	for i := range m.users {
		if m.users[i].ID == id {
			m.users[i].PasswordHash = hash
		}
	}
	return nil
}
func (m *memUsers) ClaimTOTPStep(ctx context.Context, id int64, secret string, step int64, disable bool) (bool, error) {
	for i := range m.users {
		if m.users[i].ID == id {
			if secret == "" || secret != m.users[i].TOTPSecret || step <= m.users[i].TOTPLastStep {
				return false, nil
			}
			m.users[i].TOTPLastStep = step
			if disable {
				m.users[i].TOTPSecret = ""
				m.users[i].TOTPLastStep = 0
			}
			return true, nil
		}
	}
	return false, nil
}

type memTokens struct {
	toks map[string]store.AuthToken
	next int64
}

func newMemTokens() *memTokens { return &memTokens{toks: map[string]store.AuthToken{}} }
func (m *memTokens) Create(ctx context.Context, t store.AuthToken) (int64, error) {
	m.next++
	t.ID = m.next
	m.toks[t.TokenHash] = t
	return t.ID, nil
}
func (m *memTokens) ByHash(ctx context.Context, h string) (store.AuthToken, bool, error) {
	t, ok := m.toks[h]
	return t, ok, nil
}
func (m *memTokens) Delete(ctx context.Context, id int64) error {
	for h, t := range m.toks {
		if t.ID == id {
			delete(m.toks, h)
		}
	}
	return nil
}
func (m *memTokens) ListAPI(ctx context.Context, uid int64) ([]store.AuthToken, error) {
	var out []store.AuthToken
	for _, t := range m.toks {
		if t.UserID == uid && t.Kind == "api" {
			out = append(out, t)
		}
	}
	return out, nil
}
func (m *memTokens) Touch(ctx context.Context, id, ts int64) error {
	for h, t := range m.toks {
		if t.ID == id {
			t.LastUsed = ts
			m.toks[h] = t
		}
	}
	return nil
}
func (m *memTokens) DeleteExpired(ctx context.Context, now int64) error { return nil }
func (m *memTokens) DeleteSessions(ctx context.Context, userID, exceptID int64) error {
	for h, t := range m.toks {
		if t.UserID == userID && t.Kind == "session" && t.ID != exceptID {
			delete(m.toks, h)
		}
	}
	return nil
}
func (m *memTokens) SetExpiry(ctx context.Context, id, ts int64) error {
	for h, t := range m.toks {
		if t.ID == id {
			t.ExpiresAt = ts
			m.toks[h] = t
		}
	}
	return nil
}

func TestPasswordHashRoundTrip(t *testing.T) {
	h, err := HashPassword("hunter2!")
	if err != nil || !strings.HasPrefix(h, "$argon2id$v=19$") {
		t.Fatalf("hash: %q %v", h, err)
	}
	if ok, _ := VerifyPassword(h, "hunter2!"); !ok {
		t.Fatal("correct password rejected")
	}
	if ok, _ := VerifyPassword(h, "wrong"); ok {
		t.Fatal("wrong password accepted")
	}
	h2, _ := HashPassword("hunter2!")
	if h == h2 {
		t.Fatal("salt not random")
	}
}

func TestSetupLoginAuthenticate(t *testing.T) {
	ctx := context.Background()
	svc := New(&memUsers{}, newMemTokens())
	now := time.Unix(1_700_000_000, 0)
	svc.Now = func() time.Time { return now }

	if req, _ := svc.SetupRequired(ctx); !req {
		t.Fatal("fresh install should require setup")
	}
	if err := svc.CreateAdmin(ctx, "admin", "correct-horse"); err != nil {
		t.Fatal(err)
	}
	if err := svc.CreateAdmin(ctx, "again", "another-valid-pw"); !errors.Is(err, ErrSetupDone) {
		t.Fatalf("second admin: %v", err)
	}
	if _, err := svc.Login(ctx, "admin", "wrong", ""); !errors.Is(err, ErrBadCredentials) {
		t.Fatalf("bad pw: %v", err)
	}
	tok, err := svc.Login(ctx, "admin", "correct-horse", "")
	if err != nil || len(tok) < 40 {
		t.Fatalf("login: %q %v", tok, err)
	}
	u, at, err := svc.Authenticate(ctx, tok)
	if err != nil || u.Username != "admin" || at.Kind != "session" {
		t.Fatalf("auth: %+v %+v %v", u, at, err)
	}
	if _, _, err := svc.Authenticate(ctx, "bogus"); !errors.Is(err, ErrBadCredentials) {
		t.Fatalf("bogus token: %v", err)
	}
	now = now.Add(31 * 24 * time.Hour)
	if _, _, err := svc.Authenticate(ctx, tok); !errors.Is(err, ErrBadCredentials) {
		t.Fatalf("expired session accepted: %v", err)
	}
}

func TestAPITokens(t *testing.T) {
	ctx := context.Background()
	svc := New(&memUsers{}, newMemTokens())
	_ = svc.CreateAdmin(ctx, "admin", "password")
	u, _, _ := func() (store.User, bool, error) { return svc.users.ByUsername(ctx, "admin") }()
	_, plain, err := svc.CreateAPIToken(ctx, u.ID, "homeassistant", "write", 0)
	if err != nil {
		t.Fatal(err)
	}
	usr, at, err := svc.Authenticate(ctx, plain)
	if err != nil || usr.ID != u.ID || at.Kind != "api" || at.Name != "homeassistant" {
		t.Fatalf("api token auth: %+v %+v %v", usr, at, err)
	}
	list, _ := svc.ListAPITokens(ctx, u.ID)
	if len(list) != 1 {
		t.Fatalf("list: %v", list)
	}
	if err := svc.RevokeToken(ctx, u.ID+1, list[0].ID); err == nil {
		t.Fatal("revoking another user's token must fail")
	}
	if err := svc.RevokeToken(ctx, u.ID, list[0].ID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := svc.Authenticate(ctx, plain); !errors.Is(err, ErrBadCredentials) {
		t.Fatalf("revoked token accepted: %v", err)
	}
}

func TestCreateAdminValidation(t *testing.T) {
	ctx := context.Background()
	svc := New(&memUsers{}, newMemTokens())

	if err := svc.CreateAdmin(ctx, "", "longenough1"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty username: %v", err)
	}
	if err := svc.CreateAdmin(ctx, "admin", "short"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("short password: %v", err)
	}
	if len(svc.users.(*memUsers).users) != 0 {
		t.Fatal("validation failure must not touch the store")
	}
}

func TestLoginEqualizesTimingForUnknownUser(t *testing.T) {
	ctx := context.Background()
	svc := New(&memUsers{}, newMemTokens())
	if err := svc.CreateAdmin(ctx, "admin", "correct-horse"); err != nil {
		t.Fatal(err)
	}

	start := time.Now()
	if _, err := svc.Login(ctx, "no-such-user", "whatever", ""); !errors.Is(err, ErrBadCredentials) {
		t.Fatalf("unknown user: %v", err)
	}
	elapsed := time.Since(start)
	if elapsed < 500*time.Microsecond {
		t.Fatalf("unknown-user login returned in %v without running argon2; timing oracle reopened", elapsed)
	}
}

func TestSessionSlidesButNotForever(t *testing.T) {
	ctx := context.Background()
	svc := New(&memUsers{}, newMemTokens())
	created := time.Unix(1_700_000_000, 0)
	now := created
	svc.Now = func() time.Time { return now }
	if err := svc.CreateAdmin(ctx, "admin", "correct-horse"); err != nil {
		t.Fatal(err)
	}
	tok, err := svc.Login(ctx, "admin", "correct-horse", "")
	if err != nil {
		t.Fatal(err)
	}

	// Before the halfway mark: nothing moves.
	now = created.Add(10 * 24 * time.Hour)
	if _, _, err := svc.Authenticate(ctx, tok); err != nil {
		t.Fatal(err)
	}
	_, at, err := svc.Authenticate(ctx, tok)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := at.ExpiresAt, created.Add(SessionTTL).UnixMilli(); got != want {
		t.Fatalf("expiry moved before the halfway mark: %d, want %d", got, want)
	}

	// Past it: the expiry is pushed out a full TTL from now.
	now = created.Add(20 * 24 * time.Hour)
	if _, _, err := svc.Authenticate(ctx, tok); err != nil {
		t.Fatal(err)
	}
	_, at, err = svc.Authenticate(ctx, tok)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := at.ExpiresAt, now.Add(SessionTTL).UnixMilli(); got != want {
		t.Fatalf("session not renewed past the halfway mark: expiry %d, want %d", got, want)
	}

	// Used every twenty days it keeps sliding, which is exactly the problem: on
	// renewal alone this session never dies.
	for _, day := range []int{40, 60, 80, 85, 89} {
		now = created.Add(time.Duration(day) * 24 * time.Hour)
		if _, _, err := svc.Authenticate(ctx, tok); err != nil {
			t.Fatalf("session refused on day %d, before the ceiling: %v", day, err)
		}
		_, at, err = svc.Authenticate(ctx, tok)
		if err != nil {
			t.Fatal(err)
		}
		if want := created.Add(SessionMaxLifetime).UnixMilli(); at.ExpiresAt > want {
			t.Fatalf("renewal on day %d set expiry %d, past the %d ceiling", day, at.ExpiresAt, want)
		}
	}
	now = created.Add(SessionMaxLifetime)
	if _, _, err := svc.Authenticate(ctx, tok); !errors.Is(err, ErrBadCredentials) {
		t.Fatalf("session used every few days outlived the %v ceiling: %v", SessionMaxLifetime, err)
	}
}

func TestArgon2WorkIsBounded(t *testing.T) {
	const callers = 50
	var live, peak atomic.Int64
	var done atomic.Int64
	var wg sync.WaitGroup
	for range callers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			argon2Gate.do(func() {
				n := live.Add(1)
				for {
					old := peak.Load()
					if n <= old || peak.CompareAndSwap(old, n) {
						break
					}
				}
				time.Sleep(2 * time.Millisecond)
				live.Add(-1)
				done.Add(1)
			})
		}()
	}
	wg.Wait()
	if got := peak.Load(); got > argonSlots {
		t.Fatalf("%d argon2 computations ran at once, bound is %d", got, argonSlots)
	}
	if got := done.Load(); got != callers {
		t.Fatalf("%d of %d callers completed; the gate must queue work, not drop it", got, callers)
	}
	if peakMiB := argonSlots * argonMemory / 1024; peakMiB > 512 {
		t.Fatalf("argonSlots=%d lets %d MiB of argon2 scratch memory be in flight at once",
			argonSlots, peakMiB)
	}
}

func TestSetupAfterSetupDoesNoHashing(t *testing.T) {
	ctx := context.Background()
	svc := New(&memUsers{}, newMemTokens())
	hashes := 0
	realHash := svc.hashPassword
	svc.hashPassword = func(pw string) (string, error) { hashes++; return realHash(pw) }

	if err := svc.CreateAdmin(ctx, "admin", "correct-horse"); err != nil {
		t.Fatal(err)
	}
	if hashes != 1 {
		t.Fatalf("first setup hashed %d times, want exactly 1", hashes)
	}
	for i := range 5 {
		if err := svc.CreateAdmin(ctx, "again", "another-valid-pw"); !errors.Is(err, ErrSetupDone) {
			t.Fatalf("setup attempt %d: %v", i, err)
		}
	}
	if hashes != 1 {
		t.Fatalf("setup after setup hashed %d times in total, want 1: POST /setup stays an "+
			"unauthenticated argon2id burner for as long as it hashes before it checks", hashes)
	}
}
