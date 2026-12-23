package app

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/aloks98/dnsaur/internal/api"
	"github.com/aloks98/dnsaur/internal/dnssrv"
)

// certExpiryWarningWindow is how close to a certificate's NotAfter counts as
// "expiring soon" for CertExpiry below.
const certExpiryWarningWindow = 14 * 24 * time.Hour

// servingState is what the reconciler achieved on its most recent pass — intent from
// settings, alongside the reality a bind attempt produced.
type servingState struct {
	DoT protocolState
	DoH protocolState
}

// protocolState is one encrypted protocol's reconciled state.
type protocolState struct {
	Enabled   bool
	Listening bool
	Addr      string
	Err       string // the bind error, when Enabled && !Listening
}

// listener is the surface dnssrv.Server and dnssrv.DoHServer both expose.
type listener interface {
	Start() error
	Addr() string
	Shutdown(ctx context.Context) error
}

// running tracks the listener and configuration active for one protocol.
type running struct {
	l                 listener
	addr              string
	certPath, keyPath string
}

// servingReconciler owns the two encrypted listeners' lifecycle: which are up, the
// servingState the last reconcile pass computed, and the one CertProvider both of
// them are built from.
type servingReconciler struct {
	// passMu serialises whole reconcile passes against each other, and against
	// shutdownAll.
	passMu sync.Mutex

	// closed is written by shutdownAll and read by reconcileServing, both under
	// passMu, and is one-way: there is no reopen.
	closed bool

	mu    sync.Mutex
	dot   *running
	doh   *running
	state servingState

	// certPath/keyPath and cert are the CertProvider currently shared by DoT and
	// DoH, and the paths it was built for.
	certPath, keyPath string
	cert              *dnssrv.CertProvider
}

// snapshot returns what is currently running for each protocol.
func (r *servingReconciler) snapshot() (dot, doh *running) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.dot, r.doh
}

// certProviderFor returns the CertProvider DoT and DoH should both build their
// tls.Config from for certPath/keyPath, building a fresh one only when those paths
// differ from what is already cached.
func (r *servingReconciler) certProviderFor(certPath, keyPath string) *dnssrv.CertProvider {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.cert == nil || r.certPath != certPath || r.keyPath != keyPath {
		r.cert = dnssrv.NewCertProvider(certPath, keyPath)
		r.certPath, r.keyPath = certPath, keyPath
	}
	return r.cert
}

// certLeaf reads the certificate used by the shared TLS provider.
func (r *servingReconciler) certLeaf() *x509.Certificate {
	r.mu.Lock()
	cert := r.cert
	r.mu.Unlock()
	if cert == nil {
		return nil
	}
	if loaded, err := cert.GetCertificate(nil); err == nil && loaded != nil {
		return loaded.Leaf
	}
	return cert.Leaf()
}

// dropCertProvider forgets the shared CertProvider, so certLeaf reports "no
// certificate loaded" again.
func (r *servingReconciler) dropCertProvider() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.cert = nil
	r.certPath, r.keyPath = "", ""
}

// commit installs the outcome of a reconcile pass — the listeners now
// running (or nil) and the state describing them — after every Start and
// Shutdown that pass needed has already happened.
func (r *servingReconciler) commit(dot, doh *running, state servingState) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.dot, r.doh = dot, doh
	r.state = state
}

// status returns a copy of the state the last reconcile pass computed.
func (r *servingReconciler) status() servingState {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.state
}

// shutdownAll stops every listener the reconciler is holding, and reports what would
// not close.
func (r *servingReconciler) shutdownAll(ctx context.Context) error {
	r.passMu.Lock()
	defer r.passMu.Unlock()
	r.closed = true

	r.mu.Lock()
	dot, doh := r.dot, r.doh
	r.dot, r.doh = nil, nil
	r.mu.Unlock()

	var errs []error
	for _, run := range []*running{dot, doh} {
		if run != nil {
			if err := run.l.Shutdown(ctx); err != nil {
				errs = append(errs, err)
			}
		}
	}
	return errors.Join(errs...)
}

// protoWant is one protocol's desired configuration, read fresh from
// settings on every reconcile.
type protoWant struct {
	enabled           bool
	addr              string
	certPath, keyPath string
}

// settingsSnapshot is everything reconcileServing needs from the settings
// store, read together so a single read failure can abort the whole pass
// rather than being absorbed key by key.
type settingsSnapshot struct {
	certPath, keyPath string
	dot, doh          protoWant
}

// readServingSettings reads every setting reconcileServing needs and reports the
// first read error, if any.
func (a *App) readServingSettings(ctx context.Context) (settingsSnapshot, error) {
	read := func(key string) (string, error) {
		v, _, err := a.st.Settings().Get(ctx, key)
		if err != nil {
			return "", fmt.Errorf("reading %s: %w", key, err)
		}
		return v, nil
	}

	certPath, err := read("serve.tls.cert")
	if err != nil {
		return settingsSnapshot{}, err
	}
	keyPath, err := read("serve.tls.key")
	if err != nil {
		return settingsSnapshot{}, err
	}
	dotEnabled, err := read("serve.dot.enabled")
	if err != nil {
		return settingsSnapshot{}, err
	}
	dotAddr, err := read("serve.dot.listen")
	if err != nil {
		return settingsSnapshot{}, err
	}
	dohEnabled, err := read("serve.doh.enabled")
	if err != nil {
		return settingsSnapshot{}, err
	}
	dohAddr, err := read("serve.doh.listen")
	if err != nil {
		return settingsSnapshot{}, err
	}

	return settingsSnapshot{
		certPath: certPath,
		keyPath:  keyPath,
		dot: protoWant{
			enabled: dotEnabled == "true", addr: dotAddr,
			certPath: certPath, keyPath: keyPath,
		},
		doh: protoWant{
			enabled: dohEnabled == "true", addr: dohAddr,
			certPath: certPath, keyPath: keyPath,
		},
	}, nil
}

// ServingStatus reports configured and actual listener state for DoT and DoH.
func (a *App) ServingStatus() servingState { return a.serving.status() }

// Serving satisfies api.ResolverStatus.
func (a *App) Serving() (dot, doh api.ProtocolStatus) {
	st := a.serving.status()
	return st.DoT.toAPI(), st.DoH.toAPI()
}

// toAPI converts one protocol's reconciled state to the shape the API exposes it in.
func (p protocolState) toAPI() api.ProtocolStatus {
	return api.ProtocolStatus{Enabled: p.Enabled, Listening: p.Listening, Addr: p.Addr, Err: p.Err}
}

// DNSListening reports whether a DNS listener is bound.
func (a *App) DNSListening() bool {
	if len(a.servers) > 0 {
		return true
	}
	st := a.serving.status()
	return st.DoT.Listening || st.DoH.Listening
}

// CertExpiry reports the expiry of the active serving certificate.
func (a *App) CertExpiry() (notAfter time.Time, expiringSoon, ok bool) {
	leaf := a.serving.certLeaf()
	if leaf == nil {
		return time.Time{}, false, false
	}
	return leaf.NotAfter, time.Until(leaf.NotAfter) < certExpiryWarningWindow, true
}

// reconcileServing reconciles DoT and DoH independently, preserving connections on
// unchanged listeners.
func (a *App) reconcileServing(ctx context.Context) {
	a.serving.passMu.Lock()
	defer a.serving.passMu.Unlock()

	// shutdownAll has already run, under this same lock.
	if a.serving.closed {
		return
	}

	snap, err := a.readServingSettings(ctx)
	if err != nil {
		slog.Error("reconcile serving: reading settings failed; DoT and DoH left exactly as they are", "err", err)
		return
	}

	curDot, curDoh := a.serving.snapshot()

	newDot, dotState := reconcileOne(curDot, snap.dot, func(addr string) (listener, error) {
		return a.startDoT(addr, snap.certPath, snap.keyPath)
	})
	newDoh, dohState := reconcileOne(curDoh, snap.doh, func(addr string) (listener, error) {
		return a.startDoH(addr, snap.certPath, snap.keyPath)
	})

	a.serving.commit(newDot, newDoh, servingState{DoT: dotState, DoH: dohState})

	// Nothing wants a certificate any more: neither protocol is enabled, or no
	// keypair is configured at all.
	if (!snap.dot.enabled && !snap.doh.enabled) || snap.certPath == "" || snap.keyPath == "" {
		a.serving.dropCertProvider()
	}
}

// servingRetryEvery is how often runServingRetry re-attempts a protocol that is
// enabled and not listening.
var servingRetryEvery = 30 * time.Second

// runServingRetry re-runs the reconciler while any enabled protocol is not
// listening, and does nothing at all otherwise.
func (a *App) runServingRetry(ctx context.Context) {
	t := time.NewTicker(servingRetryEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			st := a.serving.status()
			if needsRetry(st.DoT) || needsRetry(st.DoH) {
				a.reconcileServing(ctx)
			}
		}
	}
}

// needsRetry reports whether p is the "enabled but not listening" state a
// later bind could still fix.
func needsRetry(p protocolState) bool { return p.Enabled && !p.Listening }

// reconcileOne decides and performs one protocol's transition from cur to want, and
// reports what is true of it afterwards.
func reconcileOne(cur *running, want protoWant, start func(addr string) (listener, error)) (*running, protocolState) {
	if !want.enabled {
		if cur != nil {
			shutdownListener(cur.l)
		}
		return nil, protocolState{Enabled: false}
	}

	unchanged := cur != nil && cur.addr == want.addr &&
		cur.certPath == want.certPath && cur.keyPath == want.keyPath
	if unchanged {
		// Leave strictly alone: the desired configuration has not changed, so
		// nothing here may touch the socket — including the certificate it is
		// serving.
		return cur, protocolState{Enabled: true, Listening: true, Addr: cur.l.Addr()}
	}
	if cur != nil {
		// The configuration changed — address, certificate, or both:
		// stop-then-start, because the new listener cannot bind while the
		// old one still holds the address.
		shutdownListener(cur.l)
	}

	l, err := start(want.addr)
	if err != nil {
		return nil, protocolState{Enabled: true, Listening: false, Addr: want.addr, Err: err.Error()}
	}
	return &running{l: l, addr: want.addr, certPath: want.certPath, keyPath: want.keyPath},
		protocolState{Enabled: true, Listening: true, Addr: l.Addr()}
}

func shutdownListener(l listener) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := l.Shutdown(ctx); err != nil {
		slog.Error("stopping an encrypted listener failed; its address may still be bound", "err", err)
	}
}

func (a *App) startDoT(addr, certPath, keyPath string) (listener, error) {
	tlsCfg, err := buildTLSConfig(a.serving.certProviderFor(certPath, keyPath))
	if err != nil {
		return nil, err
	}
	s := dnssrv.NewServer(addr, a.handler,
		dnssrv.WithTLS(tlsCfg),
		dnssrv.WithTSIGKeys(a.st.TSIGKeys()),
		dnssrv.WithTransfers(a.xfrOut),
		dnssrv.WithNotifies(a.notifyIn))
	if err := s.Start(); err != nil {
		return nil, err
	}
	return s, nil
}

// startDoH builds and starts a DNS-over-HTTPS listener at addr.
func (a *App) startDoH(addr, certPath, keyPath string) (listener, error) {
	tlsCfg, err := buildTLSConfig(a.serving.certProviderFor(certPath, keyPath))
	if err != nil {
		return nil, err
	}
	s := dnssrv.NewDoHServer(addr, a.handler, tlsCfg)
	if err := s.Start(); err != nil {
		return nil, err
	}
	return s, nil
}

// buildTLSConfig builds a tls.Config backed by provider, having first confirmed the
// keypair it names actually loads.
func buildTLSConfig(provider *dnssrv.CertProvider) (*tls.Config, error) {
	if _, err := provider.GetCertificate(nil); err != nil {
		return nil, err
	}
	return &tls.Config{GetCertificate: provider.GetCertificate, MinVersion: tls.VersionTLS12}, nil
}
