package filter

import (
	"bufio"
	"errors"
	"io"
	"strings"

	"golang.org/x/net/idna"
)

type ParseResult struct {
	Block   []string
	Allow   []string
	Skipped int
}

// maxLineBytes bounds one line of a list.
const maxLineBytes = 1 << 20

func ParseList(r io.Reader) (ParseResult, error) {
	var res ParseResult
	br := bufio.NewReaderSize(r, maxLineBytes)
	for {
		line, err := br.ReadSlice('\n')
		if errors.Is(err, bufio.ErrBufferFull) {
			// One absurd line must not cost the other million entries, which
			// is what aborting the read here used to do. Drop it and
			// resynchronise on the next newline.
			res.Skipped++
			for errors.Is(err, bufio.ErrBufferFull) {
				_, err = br.ReadSlice('\n')
			}
			line = nil
		}
		if len(line) > 0 {
			res.parseLine(string(line))
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				return res, nil
			}
			return res, err
		}
	}
}

// bom is the UTF-8 byte order mark.
const bom = "\uFEFF"

func (res *ParseResult) parseLine(raw string) {
	line := strings.TrimSpace(strings.TrimPrefix(raw, bom))
	if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "!") {
		return
	}
	if i := strings.Index(line, "#"); i >= 0 {
		line = strings.TrimSpace(line[:i])
	}
	switch {
	case strings.HasPrefix(line, "@@||"):
		if d, ok := abpDomain(line[4:]); ok {
			res.Allow = append(res.Allow, d)
		} else {
			res.Skipped++
		}
	case strings.HasPrefix(line, "||"):
		if d, ok := abpDomain(line[2:]); ok {
			res.Block = append(res.Block, d)
		} else {
			res.Skipped++
		}
	default:
		fields := strings.Fields(line)
		switch {
		case len(fields) == 2 && (fields[0] == "0.0.0.0" || fields[0] == "127.0.0.1" || fields[0] == "::" || fields[0] == "::1"):
			if d, ok := wildcardDomain(fields[1]); ok {
				res.Block = append(res.Block, d)
			} else {
				res.Skipped++
			}
		case len(fields) == 1:
			if d, ok := wildcardDomain(fields[0]); ok {
				res.Block = append(res.Block, d)
			} else {
				res.Skipped++
			}
		default:
			res.Skipped++
		}
	}
}

// wildcardDomain accepts an optional leading *. label on a list entry.
func wildcardDomain(s string) (string, bool) {
	return validDomain(strings.TrimPrefix(s, "*."))
}

func abpDomain(s string) (string, bool) {
	s = strings.TrimSuffix(s, "^")
	if strings.ContainsAny(s, "/^$*|") {
		return "", false // path/regex ABP rules unsupported
	}
	return validDomain(s)
}

// RulePattern normalises a manual (non-regex) rule pattern into the form the trie
// stores and a query is matched against, or reports that it is not one.
func RulePattern(s string) (string, bool) {
	return validName(strings.TrimPrefix(strings.TrimSpace(s), "*."))
}

func validDomain(s string) (string, bool) {
	s, ok := validName(s)
	if !ok || !strings.Contains(s, ".") {
		return "", false
	}
	return s, true
}

// validName holds the label rules shared by list entries and manual rules.
func validName(s string) (string, bool) {
	s = strings.ToLower(strings.TrimSuffix(s, "."))
	if a, err := idna.ToASCII(s); err == nil {
		s = a
	}
	if s == "" || len(s) > 253 {
		return "", false
	}
	for _, lbl := range strings.Split(s, ".") {
		if lbl == "" || len(lbl) > 63 {
			return "", false
		}
		for _, r := range lbl {
			if r != '-' && r != '_' && (r < 'a' || r > 'z') && (r < '0' || r > '9') {
				return "", false
			}
		}
	}
	return s, true
}
