package dnssrv

import (
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"time"

	"github.com/aloks98/dnsaur/internal/store"
	"github.com/miekg/dns"
)

// TSIGKeys is the one lookup a signed message needs: the key whose owner name
// the message arrived under. store.TSIGKeyStore satisfies it; the interface is
// narrowed to a single method so the provider cannot reach the write side.
type TSIGKeys interface {
	ByName(ctx context.Context, name string) (store.TSIGKey, bool, error)
}

// tsigLookupTimeout bounds the store read a signed message triggers.
const tsigLookupTimeout = 2 * time.Second

var (
	// ErrTSIGUnsigned means the message carried no TSIG at all.
	ErrTSIGUnsigned = errors.New("dnssrv: message carries no TSIG")

	// ErrTSIGUnavailable means nothing verified this message: either the server was
	// built without a key store, or the Request was not produced by Server.serve.
	ErrTSIGUnavailable = errors.New("dnssrv: no TSIG provider attached, nothing was verified")
)

// tsigProvider implements dns.TsigProvider against the key store.
type tsigProvider struct{ keys TSIGKeys }

// NewTSIGProvider returns the store-backed dns.TsigProvider this package verifies
// incoming messages with, for a caller that has to sign outgoing ones.
func NewTSIGProvider(keys TSIGKeys) dns.TsigProvider {
	if keys == nil {
		return nil
	}
	return &tsigProvider{keys: keys}
}

// key resolves the TSIG RR's owner name to a stored key.
func (p *tsigProvider) key(name string) (store.TSIGKey, error) {
	ctx, cancel := context.WithTimeout(context.Background(), tsigLookupTimeout)
	defer cancel()
	// Names are stored canonical (lowercase, trailing dot); what arrives on
	// the wire need not be, and RFC 8945 §4.2 makes key names case-insensitive.
	k, ok, err := p.keys.ByName(ctx, dns.CanonicalName(name))
	if err != nil {
		return store.TSIGKey{}, fmt.Errorf("tsig: looking up key %q: %w", name, err)
	}
	if !ok {
		return store.TSIGKey{}, dns.ErrSecret
	}
	return k, nil
}

// tsigHMAC maps a canonical algorithm name onto its keyed hash.
func tsigHMAC(alg string, secret []byte) (hash.Hash, error) {
	switch alg {
	case dns.HmacSHA1:
		return hmac.New(sha1.New, secret), nil
	case dns.HmacSHA224:
		return hmac.New(sha256.New224, secret), nil
	case dns.HmacSHA256:
		return hmac.New(sha256.New, secret), nil
	case dns.HmacSHA384:
		return hmac.New(sha512.New384, secret), nil
	case dns.HmacSHA512:
		return hmac.New(sha512.New, secret), nil
	}
	return nil, dns.ErrKeyAlg
}

// Generate computes the TSIG MAC for msg using the key named by t.
func (p *tsigProvider) Generate(msg []byte, t *dns.TSIG) ([]byte, error) {
	k, err := p.key(t.Hdr.Name)
	if err != nil {
		return nil, err
	}
	alg := dns.CanonicalName(t.Algorithm)
	// Verify the algorithm as well as the owner name when matching a TSIG key.
	if alg != dns.CanonicalName(k.Algorithm) {
		return nil, dns.ErrKeyAlg
	}
	rawsecret, err := base64.StdEncoding.DecodeString(k.Secret)
	if err != nil {
		return nil, err
	}
	h, err := tsigHMAC(alg, rawsecret)
	if err != nil {
		return nil, err
	}
	_, _ = h.Write(msg) // hash.Hash.Write never errors
	return h.Sum(nil), nil
}

// Verify checks the MAC on t against one computed over msg, mirroring
// tsigHMACProvider.Verify (tsig.go:62-76).
func (p *tsigProvider) Verify(msg []byte, t *dns.TSIG) error {
	b, err := p.Generate(msg, t)
	if err != nil {
		return err
	}
	mac, err := hex.DecodeString(t.MAC)
	if err != nil {
		return err
	}
	// hmac.Equal, never == and never bytes.Equal.
	if !hmac.Equal(b, mac) {
		return dns.ErrSig
	}
	return nil
}

// RequireTSIG reports the key name a message was signed with, or an error saying why
// the message cannot be treated as authenticated.
func (s *Server) RequireTSIG(w dns.ResponseWriter, m *dns.Msg) (string, error) {
	if s.tsig == nil {
		return "", ErrTSIGUnavailable
	}
	t := m.IsTsig()
	if t == nil {
		return "", ErrTSIGUnsigned
	}
	if err := w.TsigStatus(); err != nil {
		return "", err
	}
	return dns.CanonicalName(t.Hdr.Name), nil
}

// tsigState is the answer Server.serve got from RequireTSIG for a request,
// carried on the Request so pipeline handlers can ask the same question
// without a dns.ResponseWriter. A nil *tsigState means nobody asked.
type tsigState struct {
	key string
	err error
}

// RequireTSIG is the pipeline-side form of (*Server).RequireTSIG and returns exactly
// what the server computed for this message.
func (r *Request) RequireTSIG() (string, error) {
	if r.tsig == nil {
		return "", ErrTSIGUnavailable
	}
	return r.tsig.key, r.tsig.err
}

// ReplyTSIG builds the stub TSIG that makes miekg sign a reply.
func ReplyTSIG(reply *dns.Msg, keyName string, req *dns.TSIG) *dns.TSIG {
	fudge := req.Fudge
	if fudge == 0 {
		fudge = 300 // RFC 8945 §5.2.3's usual default, and miekg's.
	}
	return &dns.TSIG{
		Hdr:        dns.RR_Header{Name: keyName, Rrtype: dns.TypeTSIG, Class: dns.ClassANY, Ttl: 0},
		Algorithm:  dns.CanonicalName(req.Algorithm),
		TimeSigned: uint64(time.Now().Unix()),
		Fudge:      fudge,
		OrigId:     reply.Id,
	}
}

// maxTSIGMACLen is the largest MAC any algorithm above produces (SHA-512, 64 bytes).
const maxTSIGMACLen = 64
