package store

import (
	"context"
	"errors"
	"sync"
	"testing"
)

func TestUserLifecycle(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		n, err := s.Users().Count(ctx)
		if err != nil || n != 0 {
			t.Fatalf("initial count %d err %v", n, err)
		}
		id, err := s.Users().Create(ctx, User{Username: "admin", PasswordHash: "$argon2id$x", CreatedAt: 1000})
		if err != nil {
			t.Fatal(err)
		}
		u, ok, err := s.Users().ByUsername(ctx, "admin")
		if err != nil || !ok || u.ID != id || u.PasswordHash != "$argon2id$x" {
			t.Fatalf("byusername: %+v %v %v", u, ok, err)
		}
		u2, ok, err := s.Users().ByID(ctx, id)
		if err != nil || !ok || u2.Username != "admin" {
			t.Fatalf("byid: %+v %v %v", u2, ok, err)
		}
		if _, ok, err := s.Users().ByID(ctx, 999999); ok || err != nil {
			t.Fatalf("byid absent: %v %v", ok, err)
		}
		if err := s.Users().EnrollTOTP(ctx, id, "SECRET", 1); err != nil {
			t.Fatal(err)
		}
		u, _, _ = s.Users().ByUsername(ctx, "admin")
		if u.TOTPSecret != "SECRET" {
			t.Fatalf("totp not set: %+v", u)
		}
		if _, _, err := s.Users().ByUsername(ctx, "absent"); err != nil {
			t.Fatal(err)
		}
	})
}

func TestClaimTOTPStepRefusesReuse(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		id, err := s.Users().Create(ctx, User{Username: "totp-step", TOTPSecret: "SECRET", PasswordHash: "h", CreatedAt: 1})
		if err != nil {
			t.Fatal(err)
		}
		if ok, err := s.Users().ClaimTOTPStep(ctx, id, "SECRET", 100, false); err != nil || !ok {
			t.Fatalf("first claim: ok=%v err=%v", ok, err)
		}
		if ok, err := s.Users().ClaimTOTPStep(ctx, id, "SECRET", 100, false); err != nil || ok {
			t.Fatalf("replay of step 100 granted: ok=%v err=%v", ok, err)
		}
		if ok, err := s.Users().ClaimTOTPStep(ctx, id, "SECRET", 99, false); err != nil || ok {
			t.Fatalf("older step 99 granted: ok=%v err=%v", ok, err)
		}
		if ok, err := s.Users().ClaimTOTPStep(ctx, id, "SECRET", 101, false); err != nil || !ok {
			t.Fatalf("next step 101 refused: ok=%v err=%v", ok, err)
		}
		u, _, err := s.Users().ByID(ctx, id)
		if err != nil || u.TOTPLastStep != 101 {
			t.Fatalf("stored step = %d, err = %v", u.TOTPLastStep, err)
		}

		if err := s.Users().EnrollTOTP(ctx, id, "NEWSECRET", 102); err == nil {
			t.Fatal("replaced active TOTP")
		}
		if ok, err := s.Users().ClaimTOTPStep(ctx, id, "SECRET", 101, true); err != nil || ok {
			t.Fatal("disabled with used code")
		}
		if ok, err := s.Users().ClaimTOTPStep(ctx, id, "SECRET", 102, true); err != nil || !ok {
			t.Fatal("fresh disable failed")
		}
		if err := s.Users().EnrollTOTP(ctx, id, "NEWSECRET", 103); err != nil {
			t.Fatal(err)
		}
		if ok, err := s.Users().ClaimTOTPStep(ctx, id, "SECRET", 104, false); err != nil || ok {
			t.Fatal("previous factor accepted")
		}
		if ok, err := s.Users().ClaimTOTPStep(ctx, id, "NEWSECRET", 103, false); err != nil || ok {
			t.Fatal("enrollment code reused")
		}

		// One winner only, however many callers race for the same step.
		const n = 20
		granted := make([]bool, n)
		errs := make([]error, n)
		var wg sync.WaitGroup
		for i := range n {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				granted[i], errs[i] = s.Users().ClaimTOTPStep(ctx, id, "NEWSECRET", 500, false)
			}(i)
		}
		wg.Wait()
		wins := 0
		for i := range n {
			if errs[i] != nil {
				t.Fatalf("ClaimTOTPStep[%d]: %v", i, errs[i])
			}
			if granted[i] {
				wins++
			}
		}
		if wins != 1 {
			t.Fatalf("%d concurrent claims of step 500 were granted, want exactly 1", wins)
		}
	})
}

func TestDeleteSessionsKeepsCallerAndAPITokens(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		uid, err := s.Users().Create(ctx, User{Username: "sessions", PasswordHash: "h", CreatedAt: 1})
		if err != nil {
			t.Fatal(err)
		}
		mine, err := s.Tokens().Create(ctx, AuthToken{UserID: uid, Kind: "session", TokenHash: "sess-mine", Scope: "write", CreatedAt: 1})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.Tokens().Create(ctx, AuthToken{UserID: uid, Kind: "session", TokenHash: "sess-other", Scope: "write", CreatedAt: 1}); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Tokens().Create(ctx, AuthToken{UserID: uid, Kind: "api", Name: "ha", TokenHash: "api-keep", Scope: "read", CreatedAt: 1}); err != nil {
			t.Fatal(err)
		}
		other, err := s.Users().Create(ctx, User{Username: "sessions-other", PasswordHash: "h", CreatedAt: 1})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.Tokens().Create(ctx, AuthToken{UserID: other, Kind: "session", TokenHash: "sess-stranger", Scope: "write", CreatedAt: 1}); err != nil {
			t.Fatal(err)
		}

		if err := s.Tokens().DeleteSessions(ctx, uid, mine); err != nil {
			t.Fatal(err)
		}
		for _, tc := range []struct {
			hash string
			want bool
		}{
			{"sess-mine", true},
			{"sess-other", false},
			{"api-keep", true},
			{"sess-stranger", true},
		} {
			_, ok, err := s.Tokens().ByHash(ctx, tc.hash)
			if err != nil {
				t.Fatal(err)
			}
			if ok != tc.want {
				t.Fatalf("%s present = %v, want %v", tc.hash, ok, tc.want)
			}
		}
	})
}

func TestCreateIfNoneAtomic(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		ss, ok := s.(*sqlStore)
		if !ok {
			t.Fatal("not a *sqlStore")
		}
		clearUsers := func() {
			_, _ = ss.db.ExecContext(ctx, `DELETE FROM auth_tokens`)
			_, _ = ss.db.ExecContext(ctx, `DELETE FROM users`)
		}
		clearUsers()
		t.Cleanup(clearUsers)

		const n = 20
		results := make([]bool, n)
		errs := make([]error, n)
		var wg sync.WaitGroup
		for i := 0; i < n; i++ {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				results[i], errs[i] = s.Users().CreateIfNone(ctx, User{
					Username: "admin", PasswordHash: "$argon2id$x", CreatedAt: int64(i),
				})
			}(i)
		}
		wg.Wait()

		var created int
		for i := 0; i < n; i++ {
			if errs[i] != nil {
				t.Fatalf("CreateIfNone[%d]: %v", i, errs[i])
			}
			if results[i] {
				created++
			}
		}
		if created != 1 {
			t.Fatalf("expected exactly 1 winner, got %d", created)
		}
		n2, err := s.Users().Count(ctx)
		if err != nil || n2 != 1 {
			t.Fatalf("final user count = %d, err = %v", n2, err)
		}

		// A subsequent call against the now-populated table must also
		// report created=false without error.
		created2, err := s.Users().CreateIfNone(ctx, User{Username: "another", PasswordHash: "h", CreatedAt: 999})
		if err != nil || created2 {
			t.Fatalf("post-race CreateIfNone: created=%v err=%v", created2, err)
		}
	})
}

func TestTokenLifecycle(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		uid, _ := s.Users().Create(ctx, User{Username: "u2", PasswordHash: "h", CreatedAt: 1})
		noTokens, err := s.Tokens().ListAPI(ctx, uid)
		if err != nil {
			t.Fatal(err)
		}
		mustMarshalArray(t, noTokens)

		id, err := s.Tokens().Create(ctx, AuthToken{UserID: uid, Kind: "session", DisplayName: "Alice Smith", TokenHash: "hash1", Scope: "write", CreatedAt: 1000, ExpiresAt: 5000})
		if err != nil {
			t.Fatal(err)
		}
		tok, ok, err := s.Tokens().ByHash(ctx, "hash1")
		if err != nil || !ok || tok.ID != id || tok.Kind != "session" || tok.Scope != "write" || tok.DisplayName != "Alice Smith" {
			t.Fatalf("byhash: %+v %v %v", tok, ok, err)
		}
		if err := s.Tokens().Touch(ctx, id, 2000); err != nil {
			t.Fatal(err)
		}
		tok, _, _ = s.Tokens().ByHash(ctx, "hash1")
		if tok.LastUsed != 2000 {
			t.Fatalf("touch: %+v", tok)
		}
		if err := s.Tokens().SetExpiry(ctx, id, 9000); err != nil {
			t.Fatal(err)
		}
		tok, _, _ = s.Tokens().ByHash(ctx, "hash1")
		if tok.ExpiresAt != 9000 {
			t.Fatalf("setexpiry: %+v", tok)
		}
		if err := s.Tokens().SetExpiry(ctx, id, 5000); err != nil {
			t.Fatal(err)
		}
		if err := s.Tokens().SetExpiry(ctx, 999999, 1000); !errors.Is(err, ErrNotFound) {
			t.Fatalf("setexpiry missing row: %v", err)
		}
		if _, err := s.Tokens().Create(ctx, AuthToken{UserID: uid, Kind: "api", Name: "ha", TokenHash: "hash2", Scope: "read", CreatedAt: 1000}); err != nil {
			t.Fatal(err)
		}
		api, err := s.Tokens().ListAPI(ctx, uid)
		if err != nil || len(api) != 1 || api[0].Name != "ha" || api[0].Scope != "read" {
			t.Fatalf("listapi: %v %v", api, err)
		}
		if err := s.Tokens().DeleteExpired(ctx, 6000); err != nil {
			t.Fatal(err)
		}
		if _, ok, _ := s.Tokens().ByHash(ctx, "hash1"); ok {
			t.Fatal("expired session not deleted")
		}
		if _, ok, _ := s.Tokens().ByHash(ctx, "hash2"); !ok {
			t.Fatal("never-expiring api token wrongly deleted")
		}
		if err := s.Tokens().Delete(ctx, api[0].ID); err != nil {
			t.Fatal(err)
		}
		if _, ok, _ := s.Tokens().ByHash(ctx, "hash2"); ok {
			t.Fatal("deleted token still present")
		}
	})
}
