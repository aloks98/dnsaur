package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func noConfigFile(t *testing.T) string {
	t.Helper()
	t.Chdir(t.TempDir())
	return DefaultPath
}

func TestDefaultsWhenNoFile(t *testing.T) {
	c, err := Load(noConfigFile(t))
	if err != nil {
		t.Fatal(err)
	}
	if c.Storage.Driver != "sqlite" || c.HTTPListen != ":8080" || len(c.DNSListen) != 1 || c.DNSListen[0] != ":53" {
		t.Fatalf("bad defaults: %+v", c)
	}
	if c.Storage.DSN != filepath.Join("./data", "dnsaur.db") {
		t.Fatalf("bad default dsn: %s", c.Storage.DSN)
	}
}

func TestFileAndEnvPrecedence(t *testing.T) {
	p := filepath.Join(t.TempDir(), "c.yaml")
	if err := os.WriteFile(p, []byte("http_listen: \":9999\"\nstorage:\n  driver: postgres\n  dsn: postgres://x\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DNSAUR_HTTP_LISTEN", ":7777")
	c, err := Load(p)
	if err != nil {
		t.Fatal(err)
	}
	if c.HTTPListen != ":7777" {
		t.Fatalf("env should beat file, got %s", c.HTTPListen)
	}
	if c.Storage.Driver != "postgres" || c.Storage.DSN != "postgres://x" {
		t.Fatalf("file values lost: %+v", c.Storage)
	}
}

func TestTrustedProxies(t *testing.T) {
	if c, err := Load(noConfigFile(t)); err != nil || len(c.TrustedProxies) != 0 {
		t.Fatalf("default should trust nothing: %v %v", c.TrustedProxies, err)
	}

	p := filepath.Join(t.TempDir(), "c.yaml")
	if err := os.WriteFile(p, []byte("trusted_proxies:\n  - 10.0.0.0/8\n  - 192.168.1.5\n  - \"::1\"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	c, err := Load(p)
	if err != nil {
		t.Fatal(err)
	}
	got := make([]string, 0, len(c.TrustedProxies))
	for _, pfx := range c.TrustedProxies {
		got = append(got, pfx.String())
	}
	want := "10.0.0.0/8 192.168.1.5/32 ::1/128"
	if strings.Join(got, " ") != want {
		t.Fatalf("trusted_proxies = %v, want %s", got, want)
	}

	t.Setenv("DNSAUR_TRUSTED_PROXIES", "172.16.0.0/12, 10.1.2.3")
	c, err = Load(p)
	if err != nil {
		t.Fatal(err)
	}
	if len(c.TrustedProxies) != 2 || c.TrustedProxies[0].String() != "172.16.0.0/12" || c.TrustedProxies[1].String() != "10.1.2.3/32" {
		t.Fatalf("env should beat file: %v", c.TrustedProxies)
	}

	t.Setenv("DNSAUR_TRUSTED_PROXIES", "10.0.0.0/8, not-an-address")
	if _, err := Load(p); err == nil {
		t.Fatal("a trusted_proxies entry that is not an address or CIDR must be refused")
	}
}

func TestInvalidDriver(t *testing.T) {
	t.Setenv("DNSAUR_STORAGE_DRIVER", "mysql")
	if _, err := Load(noConfigFile(t)); err == nil {
		t.Fatal("expected error for unknown driver")
	}
}

func TestPostgresRequiresDSN(t *testing.T) {
	t.Setenv("DNSAUR_STORAGE_DRIVER", "postgres")
	if _, err := Load(noConfigFile(t)); err == nil {
		t.Fatal("expected error for postgres without dsn")
	}
}

func TestExplicitMissingFileRejected(t *testing.T) {
	p := filepath.Join(t.TempDir(), "dnsuar.yaml") // the classic transposition
	_, err := Load(p)
	if err == nil {
		t.Fatal("a config path that does not exist was accepted")
	}
	if !strings.Contains(err.Error(), p) {
		t.Errorf("error should name the path it could not find, got %v", err)
	}
}

func TestMalformedYAMLRejected(t *testing.T) {
	p := filepath.Join(t.TempDir(), "c.yaml")
	if err := os.WriteFile(p, []byte("dns_listen: [\":53\"\nhttp_listen\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(p); err == nil {
		t.Fatal("malformed YAML was accepted")
	}
}

// dns_listen written as a scalar is the natural thing to type for a single address,
// and koanf's Strings returns nothing for it.
func TestScalarDNSListen(t *testing.T) {
	p := filepath.Join(t.TempDir(), "c.yaml")
	if err := os.WriteFile(p, []byte("dns_listen: \":5353\"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	c, err := Load(p)
	if err != nil {
		t.Fatal(err)
	}
	if len(c.DNSListen) != 1 || c.DNSListen[0] != ":5353" {
		t.Fatalf("scalar dns_listen = %#v, want [\":5353\"]", c.DNSListen)
	}
}

func TestEmptyDNSListenRejected(t *testing.T) {
	t.Run("empty list in the file", func(t *testing.T) {
		p := filepath.Join(t.TempDir(), "c.yaml")
		if err := os.WriteFile(p, []byte("dns_listen: []\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := Load(p); err == nil {
			t.Fatal("an empty dns_listen was accepted; the server would bind no DNS listener")
		}
	})
	t.Run("empty string in the file", func(t *testing.T) {
		p := filepath.Join(t.TempDir(), "c.yaml")
		if err := os.WriteFile(p, []byte("dns_listen: \"\"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := Load(p); err == nil {
			t.Fatal("an empty scalar dns_listen was accepted")
		}
	})
	t.Run("env naming nothing", func(t *testing.T) {
		t.Setenv("DNSAUR_DNS_LISTEN", ",")
		if _, err := Load(noConfigFile(t)); err == nil {
			t.Fatal("DNSAUR_DNS_LISTEN=\",\" was accepted")
		}
	})
}

// The env list is hand-written, so it arrives with the spacing a human types.
func TestEnvDNSListenParsing(t *testing.T) {
	t.Setenv("DNSAUR_DNS_LISTEN", " :53, 127.0.0.1:5353 ,")
	c, err := Load(noConfigFile(t))
	if err != nil {
		t.Fatal(err)
	}
	want := []string{":53", "127.0.0.1:5353"}
	if len(c.DNSListen) != len(want) {
		t.Fatalf("DNSListen = %#v, want %#v", c.DNSListen, want)
	}
	for i := range want {
		if c.DNSListen[i] != want[i] {
			t.Fatalf("DNSListen = %#v, want %#v", c.DNSListen, want)
		}
	}
}

func TestFileAndEnvDNSListenAgree(t *testing.T) {
	p := filepath.Join(t.TempDir(), "c.yaml")
	if err := os.WriteFile(p, []byte("dns_listen:\n  - \" :53\"\n  - \"127.0.0.1:5353 \"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	fromFile, err := Load(p)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("DNSAUR_DNS_LISTEN", " :53, 127.0.0.1:5353")
	fromEnv, err := Load(noConfigFile(t))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(fromFile.DNSListen, "|") != strings.Join(fromEnv.DNSListen, "|") {
		t.Fatalf("file %#v and env %#v disagree", fromFile.DNSListen, fromEnv.DNSListen)
	}
}

// An unparseable log_level used to be silently INFO, so an operator asking
// for debug output got none and nothing pointing at why.
func TestInvalidLogLevelRejected(t *testing.T) {
	t.Setenv("DNSAUR_LOG_LEVEL", "verbose")
	_, err := Load(noConfigFile(t))
	if err == nil {
		t.Fatal("log_level \"verbose\" was accepted")
	}
	for _, want := range []string{"debug", "info", "warn", "error"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error should name the accepted levels, missing %q: %v", want, err)
		}
	}
}

func TestValidLogLevelsAccepted(t *testing.T) {
	for _, lvl := range []string{"debug", "info", "warn", "error", "DEBUG"} {
		t.Setenv("DNSAUR_LOG_LEVEL", lvl)
		if _, err := Load(noConfigFile(t)); err != nil {
			t.Errorf("log_level %q rejected: %v", lvl, err)
		}
	}
}

// log_format defaults to json, because every install that predates the key was
// logging json and an upgrade must not change what their log shipper is parsing.
func TestLogFormat(t *testing.T) {
	if c, err := Load(noConfigFile(t)); err != nil || c.LogFormat != "json" {
		t.Fatalf("default log_format = %q (%v), want json", c.LogFormat, err)
	}
	for _, f := range []string{"text", "json"} {
		t.Setenv("DNSAUR_LOG_FORMAT", f)
		c, err := Load(noConfigFile(t))
		if err != nil || c.LogFormat != f {
			t.Errorf("log_format %q: %v (got %q)", f, err, c.LogFormat)
		}
	}
	t.Setenv("DNSAUR_LOG_FORMAT", "logfmt")
	_, err := Load(noConfigFile(t))
	if err == nil {
		t.Fatal("log_format \"logfmt\" was accepted")
	}
	for _, want := range []string{"text", "json"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error should name the accepted formats, missing %q: %v", want, err)
		}
	}
}

func TestEffectiveReportsSourcePerKey(t *testing.T) {
	p := filepath.Join(t.TempDir(), "c.yaml")
	body := "http_listen: \":9999\"\ndata_dir: /var/lib/dnsaur\n" +
		"storage:\n  driver: postgres\n  dsn: postgres://dnsaur:hunter2@db/dnsaur\n"
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DNSAUR_HTTP_LISTEN", ":7777")
	c, err := Load(p)
	if err != nil {
		t.Fatal(err)
	}

	got := map[string]Entry{}
	for _, e := range c.Effective() {
		got[e.Key] = e
	}
	for key, want := range map[string]string{
		"http_listen":     "env",
		"data_dir":        "file",
		"storage.driver":  "file",
		"storage.dsn":     "file",
		"dns_listen":      "default",
		"log_level":       "default",
		"trusted_proxies": "default",
	} {
		if got[key].Source != want {
			t.Errorf("%s came from %q, want %q", key, got[key].Source, want)
		}
	}
	if got["http_listen"].Value != ":7777" {
		t.Errorf("http_listen value = %q, want the env's :7777", got["http_listen"].Value)
	}
	// The one bootstrap value that can carry a credential.
	if strings.Contains(got["storage.dsn"].Value, "hunter2") {
		t.Errorf("the DSN's password reached the startup log: %q", got["storage.dsn"].Value)
	}
}

func TestKeaSocketPathLength(t *testing.T) {
	t.Setenv("DNSAUR_KEA_SOCKET", "/"+strings.Repeat("d", 107)+"/kea.sock")
	if _, err := Load(noConfigFile(t)); err == nil || !strings.Contains(err.Error(), "kea_socket is") {
		t.Fatalf("Load = %v, want a kea_socket length error", err)
	}
}

func TestOIDCEnvironment(t *testing.T) {
	t.Setenv("DNSAUR_OIDC_ENABLED", "false")
	t.Setenv("DNSAUR_OIDC_CLIENT_SECRET", "secret-for-test")
	t.Setenv("DNSAUR_OIDC_ISSUER", "https://id.example.org")
	c, err := Load(noConfigFile(t))
	if err != nil {
		t.Fatal(err)
	}
	if c.OIDCEnv["enabled"] != "false" || c.OIDCEnv["client_secret"] != "secret-for-test" || c.OIDCEnv["issuer"] != "https://id.example.org" {
		t.Fatal("missing OIDC environment overrides")
	}
	for _, entry := range c.Effective() {
		if strings.Contains(entry.Value, "secret-for-test") {
			t.Fatal("startup log exposed client secret")
		}
	}
}

func TestLocalAdminEnvironment(t *testing.T) {
	t.Setenv("DNSAUR_LOCAL_ADMIN_USERNAME", "emergency")
	t.Setenv("DNSAUR_LOCAL_ADMIN_PASSWORD", "never-log-me")
	t.Setenv("DNSAUR_OIDC_ALLOWED_GROUPS", "operators,viewers")
	t.Setenv("DNSAUR_OIDC_AUTO_PROVISION", "true")
	cfg, err := Load(noConfigFile(t))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.LocalAdminUsername != "emergency" || cfg.LocalAdminPassword != "never-log-me" || cfg.OIDCEnv["allowed_groups"] != "operators,viewers" || cfg.OIDCEnv["auto_provision"] != "true" {
		t.Fatal("missing bootstrap overrides")
	}
	for _, v := range cfg.Effective() {
		if strings.Contains(v.Value, "never-log-me") {
			t.Fatal("logged local password")
		}
	}
}

func TestPasskeyEnvironment(t *testing.T) {
	t.Setenv("DNSAUR_PASSKEY_ENABLED", "false")
	t.Setenv("DNSAUR_PASSKEY_ORIGIN", "https://dns.example.org:8443")
	cfg, err := Load(noConfigFile(t))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.PasskeyEnv["enabled"] != "false" || cfg.PasskeyEnv["origin"] != "https://dns.example.org:8443" {
		t.Fatal("missing passkey overrides")
	}
}

func TestMCPOptIn(t *testing.T) {
	path := noConfigFile(t)
	t.Setenv("DNSAUR_MCP_ENABLED", "")
	if c, err := Load(path); err != nil || c.MCPEnv["enabled"] {
		t.Fatalf("expected disabled by default: %v", err)
	}
	if err := os.WriteFile(path, []byte("mcp_enabled: true\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if c, err := Load(path); err != nil || !c.MCPEnv["enabled"] {
		t.Fatalf("file did not enable MCP: %v", err)
	}
	t.Setenv("DNSAUR_MCP_ENABLED", "false")
	t.Setenv("DNSAUR_MCP_ALLOW_WRITES", "true")
	t.Setenv("DNSAUR_MCP_ALLOW_LOGS", "true")
	t.Setenv("DNSAUR_MCP_ALLOW_OAUTH", "true")
	if c, err := Load(path); err != nil || c.MCPEnv["enabled"] || !c.MCPEnv["allow_logs"] || !c.MCPEnv["allow_writes"] || !c.MCPEnv["allow_oauth"] || len(c.MCPEnv) != 4 {
		t.Fatalf("environment override failed: %v", err)
	}
	t.Setenv("DNSAUR_MCP_ENABLED", "invalid")
	if _, err := Load(path); err == nil {
		t.Error("invalid boolean accepted")
	}
}
