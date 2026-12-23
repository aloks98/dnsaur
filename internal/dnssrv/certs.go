package dnssrv

import (
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"os"
	"sync"
	"time"
)

// CertProvider reloads the TLS key pair when either file's modification time
// changes.
type CertProvider struct {
	certPath string
	keyPath  string

	mu        sync.Mutex
	cert      *tls.Certificate
	certModAt time.Time
	keyModAt  time.Time
}

// NewCertProvider builds a provider that reads certPath and keyPath. Nothing
// is read until the first call to GetCertificate.
func NewCertProvider(certPath, keyPath string) *CertProvider {
	return &CertProvider{certPath: certPath, keyPath: keyPath}
}

// GetCertificate satisfies tls.Config.GetCertificate.
func (p *CertProvider) GetCertificate(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	certInfo, err := os.Stat(p.certPath)
	if err != nil {
		return p.cached(fmt.Errorf("certificate: %w", err))
	}
	keyInfo, err := os.Stat(p.keyPath)
	if err != nil {
		return p.cached(fmt.Errorf("key: %w", err))
	}

	p.mu.Lock()
	unchanged := p.cert != nil && certInfo.ModTime().Equal(p.certModAt) && keyInfo.ModTime().Equal(p.keyModAt)
	cached := p.cert
	p.mu.Unlock()
	if unchanged {
		return cached, nil
	}

	cert, err := tls.LoadX509KeyPair(p.certPath, p.keyPath)
	if err != nil {
		// The files may be mid-write — certbot's replacement is not atomic on every
		// platform.
		return p.cached(fmt.Errorf("loading keypair: %w", err))
	}
	leaf, err := x509.ParseCertificate(cert.Certificate[0])
	if err != nil {
		return p.cached(fmt.Errorf("parsing certificate: %w", err))
	}
	cert.Leaf = leaf

	p.mu.Lock()
	p.cert = &cert
	p.certModAt = certInfo.ModTime()
	p.keyModAt = keyInfo.ModTime()
	p.mu.Unlock()

	return &cert, nil
}

// cached returns the last successfully loaded keypair, if there is one, and
// otherwise err.
func (p *CertProvider) cached(err error) (*tls.Certificate, error) {
	p.mu.Lock()
	cert := p.cert
	p.mu.Unlock()
	if cert != nil {
		return cert, nil
	}
	return nil, err
}

// Leaf returns the currently loaded certificate for inspection — the subject name
// and NotAfter the Settings screen shows, and the expiry warning checks.
func (p *CertProvider) Leaf() *x509.Certificate {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cert == nil {
		return nil
	}
	return p.cert.Leaf
}
