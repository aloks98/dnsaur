package auth

import (
	"context"
	"fmt"
	"time"

	"github.com/pquerna/otp"
	"github.com/pquerna/otp/totp"
)

// totpPeriod and totpSkew are the defaults totp.Validate applies: 30-second
// time steps, and a code accepted one step either side of now so a clock a
// little out of true, or a code typed slowly, still works.
const (
	totpPeriod = 30
	totpSkew   = 1
)

// verifyTOTPStep is totp.Validate with the matched time step reported back.
func verifyTOTPStep(secret, code string, now time.Time) (int64, bool) {
	for delta := totpSkew; delta >= -totpSkew; delta-- {
		at := now.Add(time.Duration(delta*totpPeriod) * time.Second)
		ok, err := totp.ValidateCustom(code, secret, at, totp.ValidateOpts{
			Period: totpPeriod, Skew: 0, Digits: otp.DigitsSix, Algorithm: otp.AlgorithmSHA1,
		})
		if err == nil && ok {
			return at.Unix() / totpPeriod, true
		}
	}
	return 0, false
}

func (s *Service) EnableTOTPStart(ctx context.Context, userID int64, username string) (string, string, error) {
	key, err := totp.Generate(totp.GenerateOpts{Issuer: "dnsaur", AccountName: username})
	if err != nil {
		return "", "", err
	}
	return key.Secret(), key.URL(), nil
}

// EnableTOTPConfirm enables TOTP and revokes all sessions except keepSessionID.
func (s *Service) EnableTOTPConfirm(ctx context.Context, userID int64, secret, code string, keepSessionID int64) error {
	step, ok := s.verifyTOTP(secret, code, s.Now())
	if !ok {
		return fmt.Errorf("invalid totp code")
	}
	if err := s.users.EnrollTOTP(ctx, userID, secret, step); err != nil {
		return err
	}
	return s.tokens.DeleteSessions(ctx, userID, keepSessionID)
}

// DisableTOTP turns the second factor off, and revokes the other sessions
// for the same reason EnableTOTPConfirm does — more so, since this is the
// direction an attacker would want.
func (s *Service) DisableTOTP(ctx context.Context, userID int64, code string, keepSessionID int64) error {
	u, ok, err := s.users.ByID(ctx, userID)
	if err != nil || !ok {
		return ErrBadCredentials
	}
	if u.TOTPSecret == "" {
		return fmt.Errorf("invalid totp code")
	}
	step, ok := s.verifyTOTP(u.TOTPSecret, code, s.Now())
	if !ok {
		return fmt.Errorf("invalid totp code")
	}
	claimed, err := s.users.ClaimTOTPStep(ctx, userID, u.TOTPSecret, step, true)
	if err != nil {
		return err
	}
	if !claimed {
		return ErrBadCredentials
	}
	return s.tokens.DeleteSessions(ctx, userID, keepSessionID)
}
