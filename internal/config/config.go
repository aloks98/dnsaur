package config

import (
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/knadh/koanf/parsers/yaml"
	"github.com/knadh/koanf/providers/confmap"
	"github.com/knadh/koanf/providers/file"
	"github.com/knadh/koanf/v2"
)

// DefaultPath is the bootstrap file Load reads when -config names nothing else.
const DefaultPath = "dnsaur.yaml"

// OIDCFields can be set individually in the dashboard or pinned by the environment.
var OIDCFields = []string{"enabled", "issuer", "client_id", "client_secret", "dashboard_url", "auto_provision", "allowed_groups", "allowed_emails", "allowed_subjects",
	"admin_groups", "admin_emails", "admin_subjects", "groups_claim", "scopes", "session_hours"}

var mcpFields = []string{"enabled", "allow_writes", "allow_logs", "allow_oauth"}

type Config struct {
	MCPEnv             map[string]bool   `yaml:"-"`
	LocalAdminUsername string            `yaml:"-"`
	LocalAdminPassword string            `yaml:"-"`
	PasskeyEnv         map[string]string `yaml:"-"`
	OIDCEnv            map[string]string `yaml:"-"`
	DNSListen          []string          `yaml:"dns_listen"`
	HTTPListen         string            `yaml:"http_listen"`
	DataDir            string            `yaml:"data_dir"`
	LogLevel           string            `yaml:"log_level"`
	// LogFormat picks the slog handler: "json" (the default, and what every
	// install that predates this key was already emitting) or "text", which
	// is what a human reading `journalctl` actually wants.
	LogFormat string `yaml:"log_format"`
	// KeaSocket is the kea-dhcp4 Unix control socket. An empty path disables DHCP.
	KeaSocket string `yaml:"kea_socket"`
	// TrustedProxies are the networks a reverse proxy in front of dnsaur may connect
	// from.
	TrustedProxies []netip.Prefix `yaml:"-"`
	Storage        struct {
		Driver string `yaml:"driver"`
		DSN    string `yaml:"dsn"`
	} `yaml:"storage"`
	// Sources records where each key's value came from — "file" or "env", with a key
	// absent meaning it was never set and kept its default.
	Sources map[string]string `yaml:"-"`
}

// Entry is one bootstrap key as it ended up: the value in force, and where
// that value came from.
type Entry struct{ Key, Value, Source string }

// Effective is the whole bootstrap configuration, one entry per key, for the
// line-per-key startup log in cmd/dnsaur.
func (c *Config) Effective() []Entry {
	proxies := make([]string, 0, len(c.TrustedProxies))
	for _, p := range c.TrustedProxies {
		proxies = append(proxies, p.String())
	}
	out := []Entry{
		{Key: "dns_listen", Value: strings.Join(c.DNSListen, ",")},
		{Key: "http_listen", Value: c.HTTPListen},
		{Key: "data_dir", Value: c.DataDir},
		{Key: "log_level", Value: c.LogLevel},
		{Key: "log_format", Value: c.LogFormat},
		{Key: "kea_socket", Value: c.KeaSocket},
		{Key: "trusted_proxies", Value: strings.Join(proxies, ",")},
		{Key: "storage.driver", Value: c.Storage.Driver},
		{Key: "storage.dsn", Value: redactDSN(c.Storage.DSN)},
	}
	for _, field := range mcpFields {
		if v, ok := c.MCPEnv[field]; ok {
			out = append(out, Entry{Key: "mcp_" + field, Value: strconv.FormatBool(v)})
		}
	}
	for i := range out {
		if src := c.Sources[out[i].Key]; src != "" {
			out[i].Source = src
			continue
		}
		out[i].Source = "default"
	}
	return out
}

// dsnPassword matches the keyword/value DSN spelling pgx also accepts
// ("host=db password=hunter2"), which is not a URL and so is invisible to
// net/url.
var dsnPassword = regexp.MustCompile(`(?i)password=\S+`)

func redactDSN(dsn string) string {
	if u, err := url.Parse(dsn); err == nil && u.User != nil {
		if _, ok := u.User.Password(); ok {
			return u.Redacted() // net/url's own "xxxxx"
		}
	}
	return dsnPassword.ReplaceAllString(dsn, "password=xxxxx")
}

// listenAddrs reads dns_listen from every shape it can arrive in and normalises the
// lot.
func listenAddrs(k *koanf.Koanf) []string {
	raw := k.Strings("dns_listen")
	if s, ok := k.Get("dns_listen").(string); ok {
		raw = []string{s}
	}
	out := make([]string, 0, len(raw))
	for _, a := range raw {
		if a = strings.TrimSpace(a); a != "" {
			out = append(out, a)
		}
	}
	return out
}

// trustedProxies reads trusted_proxies from either shape it can arrive in — a YAML
// list or a comma-separated env value, both already flattened by koanf — and parses
// each entry.
func trustedProxies(k *koanf.Koanf) ([]netip.Prefix, error) {
	raw := k.Strings("trusted_proxies")
	if s, ok := k.Get("trusted_proxies").(string); ok {
		raw = strings.Split(s, ",")
	}
	out := make([]netip.Prefix, 0, len(raw))
	for _, e := range raw {
		e = strings.TrimSpace(e)
		if e == "" {
			continue
		}
		if pfx, err := netip.ParsePrefix(e); err == nil {
			out = append(out, pfx.Masked())
			continue
		}
		addr, err := netip.ParseAddr(e)
		if err != nil {
			return nil, fmt.Errorf("trusted_proxies %q is not an IP address or CIDR", e)
		}
		out = append(out, netip.PrefixFrom(addr, addr.BitLen()))
	}
	return out, nil
}

func Load(path string) (*Config, error) {
	k := koanf.New(".")

	// Load defaults via confmap provider
	defaults := map[string]interface{}{
		"dns_listen":  []string{":53"},
		"http_listen": ":8080",
		"data_dir":    "./data",
		"log_level":   "info",
		"log_format":  "json",
		"storage": map[string]interface{}{
			"driver": "sqlite",
		},
	}
	if err := k.Load(confmap.Provider(defaults, "."), nil); err != nil {
		return nil, fmt.Errorf("load defaults: %w", err)
	}

	// Load the YAML file.
	sources := map[string]string{}
	switch _, err := os.Stat(path); {
	case err == nil:
		fk := koanf.New(".")
		if err := fk.Load(file.Provider(path), yaml.Parser()); err != nil {
			return nil, fmt.Errorf("parse %s: %w", path, err)
		}
		for _, key := range fk.Keys() {
			sources[key] = "file"
		}
		if err := k.Merge(fk); err != nil {
			return nil, fmt.Errorf("merge %s: %w", path, err)
		}
	case errors.Is(err, os.ErrNotExist) && path == DefaultPath:
	default:
		return nil, err
	}

	// Apply environment variable overrides (env > file > defaults)
	// Using explicit map for precise control over env key → koanf path mapping
	envMap := map[string]string{
		"DNSAUR_HTTP_LISTEN":    "http_listen",
		"DNSAUR_DATA_DIR":       "data_dir",
		"DNSAUR_LOG_LEVEL":      "log_level",
		"DNSAUR_LOG_FORMAT":     "log_format",
		"DNSAUR_STORAGE_DRIVER": "storage.driver",
		"DNSAUR_STORAGE_DSN":    "storage.dsn",
		"DNSAUR_KEA_SOCKET":     "kea_socket",
	}
	for _, field := range mcpFields {
		envMap["DNSAUR_MCP_"+strings.ToUpper(field)] = "mcp_" + field
	}
	for envKey, koanfKey := range envMap {
		if v := os.Getenv(envKey); v != "" {
			if err := k.Set(koanfKey, v); err != nil {
				return nil, fmt.Errorf("set %s: %w", koanfKey, err)
			}
			sources[koanfKey] = "env"
		}
	}

	if v := os.Getenv("DNSAUR_TRUSTED_PROXIES"); v != "" {
		if err := k.Set("trusted_proxies", strings.Split(v, ",")); err != nil {
			return nil, fmt.Errorf("set trusted_proxies: %w", err)
		}
		sources["trusted_proxies"] = "env"
	}

	// Handle DNSAUR_DNS_LISTEN specially (comma-separated list). The entries
	// are trimmed by listenAddrs below, along with the file's, so the two
	// ways of writing the same list produce the same value.
	if v := os.Getenv("DNSAUR_DNS_LISTEN"); v != "" {
		if err := k.Set("dns_listen", strings.Split(v, ",")); err != nil {
			return nil, fmt.Errorf("set dns_listen: %w", err)
		}
		sources["dns_listen"] = "env"
	}

	// koanf fills the plain fields straight from their yaml tags.
	c := &Config{Sources: sources}
	if err := k.UnmarshalWithConf("", c, koanf.UnmarshalConf{Tag: "yaml"}); err != nil {
		return nil, fmt.Errorf("decode config: %w", err)
	}
	c.MCPEnv = make(map[string]bool)
	for _, field := range mcpFields {
		key := "mcp_" + field
		if !k.Exists(key) {
			continue
		}
		v, err := strconv.ParseBool(k.String(key))
		if err != nil {
			return nil, fmt.Errorf("%s must be true or false", key)
		}
		c.MCPEnv[field] = v
	}
	c.LocalAdminUsername = os.Getenv("DNSAUR_LOCAL_ADMIN_USERNAME")
	c.LocalAdminPassword = os.Getenv("DNSAUR_LOCAL_ADMIN_PASSWORD")
	if (c.LocalAdminUsername == "") != (c.LocalAdminPassword == "") {
		return nil, errors.New("set both DNSAUR_LOCAL_ADMIN_USERNAME and DNSAUR_LOCAL_ADMIN_PASSWORD")
	}
	c.PasskeyEnv = make(map[string]string)
	for _, key := range []string{"enabled", "origin"} {
		if v, ok := os.LookupEnv("DNSAUR_PASSKEY_" + strings.ToUpper(key)); ok {
			c.PasskeyEnv[key] = v
		}
	}
	c.OIDCEnv = make(map[string]string)
	for _, key := range OIDCFields {
		if v, ok := os.LookupEnv("DNSAUR_OIDC_" + strings.ToUpper(key)); ok {
			c.OIDCEnv[key] = v
		}
	}
	c.DNSListen = listenAddrs(k)
	proxies, err := trustedProxies(k)
	if err != nil {
		return nil, err
	}
	c.TrustedProxies = proxies

	// Validation
	if len(c.DNSListen) == 0 {
		return nil, fmt.Errorf("dns_listen must name at least one address")
	}
	// sun_path is 108 bytes with its terminator; connect() on a longer one
	// fails with EINVAL, which Go reports as "invalid argument" and which
	// says nothing about why.
	if len(c.KeaSocket) > 107 {
		return nil, fmt.Errorf("kea_socket is %d bytes; a unix socket path is capped at 107", len(c.KeaSocket))
	}
	// Parsed with the same call cmd/dnsaur uses to configure the handler, so a value
	// that loads here is a value that will set the level there.
	var lvl slog.Level
	if err := lvl.UnmarshalText([]byte(c.LogLevel)); err != nil {
		return nil, fmt.Errorf("unknown log_level %q: must be one of debug, info, warn, error", c.LogLevel)
	}
	// Checked here rather than where the handler is built, for the reason
	// log_level is: cmd/dnsaur picks a handler from this value and has no
	// way to refuse one, so an unreadable format would silently stay json
	// and an operator who asked for text logs would get none.
	if c.LogFormat != "json" && c.LogFormat != "text" {
		return nil, fmt.Errorf("unknown log_format %q: must be one of text, json", c.LogFormat)
	}
	if c.Storage.Driver != "sqlite" && c.Storage.Driver != "postgres" {
		return nil, fmt.Errorf("unknown storage driver %q", c.Storage.Driver)
	}
	if c.Storage.DSN == "" {
		if c.Storage.Driver == "postgres" {
			return nil, fmt.Errorf("storage.dsn required for postgres")
		}
		c.Storage.DSN = filepath.Join(c.DataDir, "dnsaur.db")
	}

	return c, nil
}
