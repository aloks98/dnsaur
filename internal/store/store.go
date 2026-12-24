package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	_ "github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

// Sentinels for store operations
var (
	ErrInUse    = errors.New("resource in use")
	ErrNotFound = errors.New("not found")
	// ErrDuplicate is a uniqueness violation — a group name, client matcher or list
	// URL that already exists.
	ErrDuplicate = errors.New("already exists")
	// ErrReference is a foreign-key violation — a write naming a parent row that
	// does not exist (rules.group_id, clients.group_id, either half of group_lists).
	ErrReference = errors.New("referenced row does not exist")
	// ErrStale is a conditional write that lost a race: the row it was computed from
	// has been modified since it was read, so applying it would revert whatever the
	// other writer changed.
	ErrStale = errors.New("modified since read")
	// ErrNoBackup is Backup on a driver that has no in-process way to take one.
	ErrNoBackup = errors.New("backups are a sqlite feature; use pg_dump for postgres")
)

// MissingRef names the row a write referenced that does not exist, for the callers
// that have to say *which* id was wrong rather than only that one was.
type MissingRef struct {
	// Table is the referenced table, in the spelling the API uses when it
	// names the field to the caller ("list", "group").
	Table string
	ID    int64
}

func (e *MissingRef) Error() string { return fmt.Sprintf("%s %d does not exist", e.Table, e.ID) }

func (e *MissingRef) Unwrap() error { return ErrReference }

// User represents an authenticated user.
type User struct {
	OIDCIssuer   string `json:"-"`
	OIDCSubject  string `json:"-"`
	OIDCRole     string `json:"-"`
	ID           int64  `json:"id"`
	Username     string `json:"username"`
	PasswordHash string `json:"-"`
	TOTPSecret   string `json:"-"`
	// TOTPLastStep is the last 30-second TOTP time step this account authenticated
	// with, so a code cannot be used twice (RFC 6238 §5.2).
	TOTPLastStep int64 `json:"-"`
	CreatedAt    int64 `json:"created_at"`
}

// AuthToken represents an API or session token.
type AuthToken struct {
	ID          int64  `json:"id"`
	UserID      int64  `json:"user_id"`
	Kind        string `json:"kind"` // "session" or "api"
	Name        string `json:"name"`
	PasskeyID   int64  `json:"-"`
	DisplayName string `json:"-"`
	TokenHash   string `json:"-"`
	Scope       string `json:"scope"` // read, write, mcp:read or mcp:write
	CreatedAt   int64  `json:"created_at"`
	ExpiresAt   int64  `json:"expires_at"`
	LastUsed    int64  `json:"last_used"`
}

// Store is the top-level persistence handle providing access to all data stores.
type Store interface {
	// Ping reports whether the database is reachable right now.
	Ping(ctx context.Context) error
	// Backup writes a copy of the database into dir and reports the file it
	// wrote and how big it is. sqlite only — ErrNoBackup comes back on
	// postgres, which has pg_dump and needs no help from this process.
	Backup(ctx context.Context, dir string) (path string, size int64, err error)
	// ExportBundle reads all shared configuration for replication.
	ExportBundle(ctx context.Context) (Bundle, error)
	// ImportBundle replaces every synced table with the bundle's rows, keeping the
	// bundle's ids, in one transaction, and bumps config_version once.
	ImportBundle(ctx context.Context, b Bundle) error
	ApplyOIDC(ctx context.Context, settings, policy string) error
	ApplyPasskeys(ctx context.Context, settings string, enabled bool) error
	Revocations() <-chan struct{}
	Clients() ClientStore
	Filters() FilterStore
	Settings() SettingsStore
	QueryLog() QueryLogStore
	Stats() StatsStore
	Users() UserStore
	Passkeys() PasskeyStore
	Tokens() TokenStore
	Zones() ZoneStore
	TSIGKeys() TSIGKeyStore
	Notifies() NotifyStore
	DHCP() DHCPStore
	Close() error
}

// Group is a client group: a named bucket of clients sharing filter lists
// and rules.
type Group struct {
	ID      int64  `json:"id"`
	Name    string `json:"name"`
	Enabled bool   `json:"enabled"`
}

// Client identifies a requester by IP or CIDR (Matcher) and assigns it to a
// Group.
type Client struct {
	ID      int64  `json:"id"`
	Name    string `json:"name"`
	Matcher string `json:"matcher"` // IP or CIDR string
	GroupID int64  `json:"group_id"`
}

// Outcome of the most recent refresh attempt for a filter list, persisted as
// lists.last_status.
const (
	// ListStatusPending — never attempted. This is what `0` entries and a
	// `never` last_refreshed are allowed to mean, and nothing else.
	ListStatusPending = "pending"
	// ListStatusOK — fetched (or 304'd) and parsed; entries are live.
	ListStatusOK = "ok"
	// ListStatusStale — this attempt failed, but a previously cached copy
	// is still compiled and enforcing. Entries are real but ageing;
	// LastRefreshed dates the copy being served.
	ListStatusStale = "stale"
	// ListStatusFailed — the attempt failed and there is no usable copy.
	// The list is blocking nothing.
	ListStatusFailed = "failed"
	// ListStatusEmpty — fetched and parsed fine, but produced no usable entries
	// (every line rejected, or the file holds no domains).
	ListStatusEmpty = "empty"
)

// List is a remote filter list (blocklist or allowlist).
type List struct {
	ID  int64  `json:"id"`
	URL string `json:"url"`
	// Name is the list's readable label, used wherever the UI would otherwise print
	// the raw URL (assignment menus, toasts, delete confirmations).
	Name          string `json:"name"`
	Kind          string `json:"kind"` // "block" | "allow"
	Enabled       bool   `json:"enabled"`
	LastRefreshed int64  `json:"last_refreshed"` // unix ms of the last successful fetch-and-parse; 0 = never
	EntryCount    int64  `json:"entry_count"`    // unique domains currently compiled and enforcing
	LastStatus    string `json:"last_status"`    // one of the ListStatus* constants
	LastError     string `json:"last_error"`     // short human reason; "" when LastStatus is pending or ok
	LastAttempt   int64  `json:"last_attempt"`   // unix ms of the last attempt, successful or not; 0 = never tried
}

// Rule is a per-group allow/block override, either literal or regex.
type Rule struct {
	ID      int64  `json:"id"`
	GroupID int64  `json:"group_id"`
	Action  string `json:"action"` // "allow" | "block"
	Pattern string `json:"pattern"`
	IsRegex bool   `json:"is_regex"`
}

// LocalRecord is a locally-defined DNS record served without upstream
// resolution.
type LocalRecord struct {
	ID    int64  `json:"id"`
	Name  string `json:"name"`
	Type  string `json:"type"`
	Value string `json:"value"`
	TTL   uint32 `json:"ttl"`
}

// QueryLogEntry records a single resolved DNS query for auditing and stats.
type QueryLogEntry struct {
	ID         int64  `json:"id"`
	At         int64  `json:"at"`
	InstanceID string `json:"instance_id"`
	ClientIP   string `json:"client_ip"`
	ClientID   int64  `json:"client_id"`
	QName      string `json:"q_name"`
	QType      string `json:"q_type"`
	Decision   string `json:"decision"`
	RuleID     int64  `json:"rule_id"`
	ListID     int64  `json:"list_id"`
	Upstream   string `json:"upstream"`
	RCode      string `json:"r_code"`
	DurationMs int64  `json:"duration_ms"`
	// Matched is the rule pattern or list entry that blocked the query, as the
	// filter computed it.
	Matched string `json:"matched"`
}

// QueryLogFilter specifies optional filters for query log search.
// Zero values mean no constraint. Limit 0 defaults to 100, capped at 1000.
type QueryLogFilter struct {
	Failed                                   bool
	MinDurationMs                            int64
	FromMs, ToMs                             int64
	ClientIP, QNameContains, Decision, QType string
	Limit, Offset                            int
}

// ClientStore manages client groups and clients.
type ClientStore interface {
	Groups(ctx context.Context) ([]Group, error)
	Clients(ctx context.Context) ([]Client, error)
	AddGroup(ctx context.Context, name string) (int64, error)
	AddClient(ctx context.Context, c Client) (int64, error)
	UpdateClient(ctx context.Context, c Client) error
	DeleteClient(ctx context.Context, id int64) error
	RenameGroup(ctx context.Context, id int64, name string) error
	SetGroupEnabled(ctx context.Context, id int64, enabled bool) error
	DeleteGroup(ctx context.Context, id int64) error
}

// FilterStore manages filter lists, their group assignments, and rules.
type FilterStore interface {
	Lists(ctx context.Context) ([]List, error)
	ListsForGroup(ctx context.Context, groupID int64) ([]List, error)
	Rules(ctx context.Context, groupID int64) ([]Rule, error)
	AddList(ctx context.Context, l List) (int64, error)
	AssignList(ctx context.Context, groupID, listID int64) error
	// ReplaceGroupLists replaces assignments atomically. An invalid list ID
	// leaves the old set intact.
	ReplaceGroupLists(ctx context.Context, groupID int64, listIDs []int64) error
	AddRule(ctx context.Context, r Rule) (int64, error)
	// TouchList records a successful refresh and clears the previous error.
	TouchList(ctx context.Context, id, refreshedAt, entryCount int64) error
	// MarkListFailed preserves the last successful refresh time and records how
	// many cached entries remain active.
	MarkListFailed(ctx context.Context, id, attemptedAt, entryCount int64, reason string) error
	// MarkListEmpty records a fetch that succeeded and a parse that produced nothing
	// usable (ListStatusEmpty).
	MarkListEmpty(ctx context.Context, id, refreshedAt int64, reason string) error
	// RenameList sets a list's display name.
	RenameList(ctx context.Context, id int64, name string) error
	SetListEnabled(ctx context.Context, id int64, enabled bool) error
	DeleteList(ctx context.Context, id int64) error
	UnassignList(ctx context.Context, groupID, listID int64) error
	DeleteRule(ctx context.Context, id int64) error
}

// QueryLogStore manages DNS query log entries.
type QueryLogStore interface {
	InsertBatch(ctx context.Context, entries []QueryLogEntry) error
	DeleteBefore(ctx context.Context, cutoffMs int64) (int64, error)
	Search(ctx context.Context, f QueryLogFilter) ([]QueryLogEntry, error)
}

// StatsStore manages query statistics and hourly aggregations.
type StatsStore interface {
	Rollup(ctx context.Context, afterID int64) (lastID int64, err error)
	PruneBefore(ctx context.Context, bucketBeforeSec int64) (int64, error)
	Counter(ctx context.Context, bucketFromSec int64, metric string) (map[string]int64, error)
	Timeline(ctx context.Context, fromSec int64) (map[int64]map[string]int64, error)
}

// SettingsStore manages persisted configuration key-value pairs with version
// tracking and change notifications.
type SettingsStore interface {
	Get(ctx context.Context, key string) (string, bool, error)
	Set(ctx context.Context, key, value string) error
	// SetMany writes all settings in one transaction and advances the version
	// once.
	SetMany(ctx context.Context, values map[string]string) error
	SetInternal(ctx context.Context, key, value string) error
	GetInt(ctx context.Context, key string) (int64, error)
	ConfigVersion(ctx context.Context) (int64, error)
	Changes() <-chan int64
	SeedDefaults(ctx context.Context, defaults map[string]string) error
	All(ctx context.Context) (map[string]string, error)
}

// UserStore manages user accounts.
type UserStore interface {
	Create(ctx context.Context, u User) (int64, error)
	LocalAdmin(ctx context.Context) (User, bool, error)
	OIDCUser(ctx context.Context, issuer, subject, role string, provision bool) (User, bool, error)
	// CreateIfNone atomically creates the first local administrator.
	CreateIfNone(ctx context.Context, u User) (created bool, err error)
	ByUsername(ctx context.Context, name string) (User, bool, error)
	ByID(ctx context.Context, id int64) (User, bool, error)
	Count(ctx context.Context) (int64, error)
	EnrollTOTP(ctx context.Context, id int64, secret string, step int64) error
	// SetPassword replaces one account's argon2id hash.
	SetPassword(ctx context.Context, id int64, hash string) error
	// ClaimTOTPStep consumes a fresh step and optionally removes the matching factor.
	ClaimTOTPStep(ctx context.Context, id int64, secret string, step int64, disable bool) (bool, error)
}

// TokenStore manages API and session tokens.
type TokenStore interface {
	Create(ctx context.Context, t AuthToken) (int64, error)
	ByHash(ctx context.Context, hash string) (AuthToken, bool, error)
	Delete(ctx context.Context, id int64) error
	ListAPI(ctx context.Context, userID int64) ([]AuthToken, error)
	Touch(ctx context.Context, id, ts int64) error
	DeleteExpired(ctx context.Context, nowMs int64) error
	SetExpiry(ctx context.Context, id, ts int64) error
	// DeleteSessions revokes the user's other sessions while preserving exceptID
	// and API tokens.
	DeleteSessions(ctx context.Context, userID, exceptID int64) error
}

// sqliteDSN adds connection-level pragmas to the SQLite data source.
func sqliteDSN(dsn string) string {
	sep := "?"
	if strings.Contains(dsn, "?") {
		sep = "&"
	}
	return dsn + sep + "_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)"
}

func Open(ctx context.Context, driver, dsn string) (Store, error) {
	var drvName string
	switch driver {
	case "sqlite":
		drvName = "sqlite"
		dsn = sqliteDSN(dsn)
	case "postgres":
		drvName = "pgx"
	default:
		return nil, fmt.Errorf("unknown driver %q", driver)
	}
	db, err := sql.Open(drvName, dsn)
	if err != nil {
		return nil, err
	}
	if driver == "sqlite" {
		db.SetMaxOpenConns(1)
	}
	if err := db.PingContext(ctx); err != nil {
		db.Close()
		return nil, err
	}
	if err := migrate(ctx, db, driver); err != nil {
		db.Close()
		return nil, err
	}
	return &sqlStore{db: db, dialect: driver, revoked: make(chan struct{})}, nil
}
