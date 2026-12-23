package store

import (
	"net/url"
	"strings"
)

// maxDerivedNameLen keeps a derived name inside a table cell.
const maxDerivedNameLen = 60

// DeriveListName derives a display label from a filter list URL.
func DeriveListName(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Host == "" {
		return truncateName(strings.TrimSpace(rawURL))
	}
	host := strings.TrimPrefix(u.Host, "www.")
	segs := make([]string, 0, 8)
	for _, s := range strings.Split(u.Path, "/") {
		if s != "" {
			segs = append(segs, s)
		}
	}
	if len(segs) == 0 {
		return truncateName(host)
	}

	// GitHub's raw and blob paths are /<owner>/<repo>/<ref>/<path…>; "blob"
	// URLs carry an extra literal segment before the ref.
	if host == "raw.githubusercontent.com" || host == "github.com" {
		// skip owner/repo/ref, and github.com's extra blob|raw segment.
		skip := 3
		if host == "github.com" && len(segs) > 2 && (segs[2] == "blob" || segs[2] == "raw") {
			skip = 4
		}
		// Bounds-checked before slicing: a truncated GitHub URL
		// (/owner, /owner/repo/ref) is a real thing a user can paste, and
		// it must fall through to the generic rule, not panic.
		if len(segs) > skip {
			return truncateName(segs[0] + " " + strings.Join(segs[skip:], "/"))
		}
	}
	return truncateName(host + " " + segs[len(segs)-1])
}

// truncateName keeps a derived name inside its cell without producing a
// misleading fragment: an ellipsis marks that something was cut.
func truncateName(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if s == "" {
		return "unnamed list"
	}
	if len([]rune(s)) <= maxDerivedNameLen {
		return s
	}
	return string([]rune(s)[:maxDerivedNameLen-1]) + "…"
}
