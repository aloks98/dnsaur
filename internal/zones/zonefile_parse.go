package zones

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/miekg/dns"
)

// ParsedZone separates the master file's SOA from the other records for storage.
type ParsedZone struct {
	SOA     *dns.SOA
	Records []ParsedRecord
}

// ParsedRecord holds a non-SOA record with an apex-relative name and
// presentation-format data. Line identifies the source statement when known.
type ParsedRecord struct {
	Name, Type, RData string
	TTL               uint32
	Line              int
}

// atLineRE matches the position dns.ParseError appends to its own Error() string
// ("... at line: 12:5").
var atLineRE = regexp.MustCompile(`\s*at line: (\d+):\d+$`)

// errLine extracts the parser's one-based line number or returns zero if
// unavailable.
func errLine(err error) int {
	m := atLineRE.FindStringSubmatch(err.Error())
	if m == nil {
		return 0
	}
	n, convErr := strconv.Atoi(m[1])
	if convErr != nil {
		return 0
	}
	return n
}

// Drop statement-relative positions because Parse reports file-relative lines.
func withoutLine(err error) string {
	return atLineRE.ReplaceAllString(err.Error(), "")
}

// atLine prefixes msg with the line it is about, or returns it unchanged
// when there is no line to name (line == 0 — see ParsedRecord.Line).
func atLine(line int, msg string) string {
	if line == 0 {
		return msg
	}
	return fmt.Sprintf("line %d: %s", line, msg)
}

// Track $ORIGIN and $TTL while splitting statements for recovery.
const (
	dirOrigin   = "$ORIGIN"
	dirTTL      = "$TTL"
	dirInclude  = "$INCLUDE"
	dirGenerate = "$GENERATE"
)

var zoneDirectives = []string{dirOrigin, dirTTL, dirInclude, dirGenerate}

// directiveKind returns which directive trimmed (a line with surrounding whitespace
// already removed) opens with, or "" if it isn't one.
func directiveKind(trimmed string) string {
	upper := strings.ToUpper(trimmed)
	for _, d := range zoneDirectives {
		if upper == d || strings.HasPrefix(upper, d+" ") || strings.HasPrefix(upper, d+"\t") {
			return d
		}
	}
	return ""
}

// isBlankOrComment reports whether trimmed is nothing worth parsing on its
// own: an empty line, or one that is entirely a ';' comment.
func isBlankOrComment(trimmed string) bool {
	return trimmed == "" || strings.HasPrefix(trimmed, ";")
}

// parenDelta tracks parentheses and quote state across lines, ignoring escaped
// characters and comments.
func parenDelta(line string, inQuote bool) (int, bool) {
	delta := 0
	for i := 0; i < len(line); i++ {
		switch c := line[i]; {
		case c == '\\':
			i++ // skip the escaped character, whatever it is, quoted or not
		case c == '"':
			inQuote = !inQuote
		case !inQuote && c == ';':
			return delta, inQuote
		case !inQuote && c == '(':
			delta++
		case !inQuote && c == ')':
			delta--
		}
	}
	return delta, inQuote
}

// statement holds a logical record or directive and its source position.
type statement struct {
	// text is those lines joined with "\n", plus a final "\n": dns.
	lineNumbers []int
	text        string
	// directive is the directive token this statement consists of when it is one
	// ($ORIGIN, $TTL, $INCLUDE, $GENERATE), and "" when it is a record.
	directive  string
	recordLine int
}

// splitStatements tracks multiline spans for diagnostics. Only the full parser
// resolves inherited owners across origin changes.
func splitStatements(text, origin string) []statement {
	lines := strings.Split(text, "\n")
	// Parse guarantees text ends in "\n", so strings.Split always leaves a final
	// empty element behind it.
	if n := len(lines); n > 0 && lines[n-1] == "" {
		lines = lines[:n-1]
	}

	var out []statement
	// Remember the effective origin for each statement.
	var originLine string
	var originLineNo int

	linesFor := func(idx []int) (string, []int) {
		stmtLines := make([]string, 0, len(idx)+1)
		lineNumbers := make([]int, 0, len(idx)+1)
		if originLine != "" {
			stmtLines = append(stmtLines, originLine)
			lineNumbers = append(lineNumbers, originLineNo)
		}
		for _, li := range idx {
			stmtLines = append(stmtLines, lines[li])
			lineNumbers = append(lineNumbers, li+1)
		}
		return strings.Join(stmtLines, "\n") + "\n", lineNumbers
	}

	// validated checks an isolated statement under its active origin.
	validated := func(idx []int) bool {
		text, _ := linesFor(idx)
		zp := dns.NewZoneParser(strings.NewReader(text), origin, "")
		for _, ok := zp.Next(); ok; _, ok = zp.Next() {
		}
		return zp.Err() == nil
	}

	// directiveStatement builds the standalone statement emitted for a
	// directive line: the origin in effect, then the line itself.
	directiveStatement := func(kind string, idx []int, at int) statement {
		text, lineNumbers := linesFor(idx)
		return statement{text: text, lineNumbers: lineNumbers, directive: kind, recordLine: at + 1}
	}

	for i := 0; i < len(lines); {
		trimmed := strings.TrimSpace(lines[i])
		if isBlankOrComment(trimmed) {
			i++
			continue
		}

		switch kind := directiveKind(trimmed); kind {
		case dirOrigin:
			if eff, ok := effectiveOrigin(originLine, lines[i], origin); ok {
				originLine, originLineNo = dirOrigin+" "+eff, i+1
			} else {
				out = append(out, directiveStatement(kind, []int{i}, i))
			}
			i++
			continue
		case dirTTL:
			// Validate $TTL separately without applying it to recovered records.
			if probe := []int{i}; !validated(probe) {
				out = append(out, directiveStatement(kind, probe, i))
			}
			i++
			continue
		case dirInclude, dirGenerate:
			out = append(out, directiveStatement(kind, []int{i}, i))
			i++
			continue
		}

		// Quotes can span physical lines within a statement.
		start := i
		depth, inQuote := parenDelta(lines[i], false)
		span := 1
		for depth > 0 && start+span < len(lines) {
			var d int
			d, inQuote = parenDelta(lines[start+span], inQuote)
			depth += d
			span++
		}

		idx := make([]int, 0, span)
		for k := range span {
			idx = append(idx, start+k)
		}
		text, lineNumbers := linesFor(idx)
		out = append(out, statement{text: text, lineNumbers: lineNumbers, recordLine: start + 1})
		i = start + span
	}
	return out
}

// originProbe is the record effectiveOrigin appends to a $ORIGIN line to read the
// origin back out of dns.ZoneParser.
const originProbe = "@ 0 IN A 0.0.0.0\n"

// effectiveOrigin resolves a valid $ORIGIN directive against the current and base
// origins.
func effectiveOrigin(originLine, line, base string) (string, bool) {
	text := line + "\n" + originProbe
	if originLine != "" {
		text = originLine + "\n" + text
	}
	zp := dns.NewZoneParser(strings.NewReader(text), base, "")
	rr, ok := zp.Next()
	for _, more := zp.Next(); more; _, more = zp.Next() {
	}
	if !ok || rr == nil || zp.Err() != nil {
		return "", false
	}
	return rr.Header().Name, true
}

// recordStatementLines maps record order to one-based source lines for
// ParsedRecord.Line.
func recordStatementLines(text, origin string) []int {
	var out []int
	for _, stmt := range splitStatements(text, origin) {
		if stmt.directive == "" {
			out = append(out, stmt.recordLine)
		}
	}
	return out
}

// recordProblem returns a message naming why rr is not this zone's data to store, or
// "" if it is.
func recordProblem(rr dns.RR, apex string) string {
	name := rr.Header().Name
	if name == "" {
		return "record has no owner name, and no earlier record to inherit one from (RFC 1035 §5.1)"
	}
	rel := RelName(name, apex)
	if rel != apexName && rel == normalizeName(name) {
		return fmt.Sprintf("%s is outside zone %s", name, apex)
	}
	if _, isSOA := rr.(*dns.SOA); isSOA && rel != apexName {
		return fmt.Sprintf("SOA at %s is not the zone apex (%s)", name, apex)
	}
	return ""
}

// Both passes must count exactly one apex SOA (RFC 1034 §4.1.1).
func isApexSOA(rr dns.RR, apex string) bool {
	_, isSOA := rr.(*dns.SOA)
	return isSOA && RelName(rr.Header().Name, apex) == apexName
}

func classify(rr dns.RR, apex string, line int) (*ParsedRecord, *dns.SOA) {
	if s, isSOA := rr.(*dns.SOA); isSOA {
		// Use the same normalization as ParsedRecord.Name.
		s.Hdr.Name = dns.Fqdn(normalizeName(s.Hdr.Name))
		return nil, s
	}
	return &ParsedRecord{
		Name:  RelName(rr.Header().Name, apex),
		Type:  dns.Type(rr.Header().Rrtype).String(),
		RData: RDataOf(rr),
		TTL:   rr.Header().Ttl,
		Line:  line,
	}, nil
}

// Parse reads a BIND master file into an SOA and relative records. Zero SOA TTL is
// invalid. Recovery only adds diagnostics.
func Parse(text, apex string) (ParsedZone, []string) {
	// At EOF the parser can silently zero a missing final SOA field. A newline
	// makes it report the same error as a malformed record earlier in the file.
	if !strings.HasSuffix(text, "\n") {
		text += "\n"
	}

	origin := dns.Fqdn(apex)

	pz, soaLine, cleanErrs := parseClean(text, apex, origin)
	if len(cleanErrs) == 0 {
		if problem := soaTTLProblem(pz.SOA); problem != "" {
			return pz, []string{atLine(soaLine, problem)}
		}
		return pz, nil
	}
	if errs := parseWithRecovery(text, apex, origin); len(errs) > 0 {
		return pz, errs
	}
	// Keep the original parse error when recovery cannot identify a more specific
	// problem.
	return pz, cleanErrs
}

// soaTTLProblem returns a message naming why soa's own header TTL is not usable as
// this zone's soa_ttl, or "" if it is.
func soaTTLProblem(soa *dns.SOA) string {
	if soa == nil || soa.Hdr.Ttl != 0 {
		return ""
	}
	return "the zone's SOA has a TTL of 0: add a $TTL directive (RFC 2308 §4) or a TTL on the SOA record, or every negative answer this zone gives becomes uncacheable (RFC 2308 §5)"
}

// maxZoneFileRecords caps expanded records so a small $GENERATE input cannot exhaust
// memory.
const maxZoneFileRecords = DefaultMaxTransferRecords

// tooManyRecords is the message both passes report when the budget runs out.
var tooManyRecords = fmt.Sprintf("the file expands to more than %d records", maxZoneFileRecords)

// parseClean reads the whole file with one dns.ZoneParser — see Parse's doc comment.
func parseClean(text, apex, origin string) (ParsedZone, int, []string) {
	zp := dns.NewZoneParser(strings.NewReader(text), origin, "")
	var rrs []dns.RR
	for rr, ok := zp.Next(); ok; rr, ok = zp.Next() {
		if len(rrs) >= maxZoneFileRecords {
			return ParsedZone{}, 0, []string{tooManyRecords}
		}
		rrs = append(rrs, rr)
	}
	parseErr := zp.Err()

	// Ordinal line attribution, and its self-check — Parse's "Line numbers on an
	// accepted file".
	var starts []int
	if parseErr == nil {
		starts = recordStatementLines(text, origin)
	}
	attributed := parseErr == nil && len(starts) == len(rrs)

	var pz ParsedZone
	var soaLine int
	for i, rr := range rrs {
		line := 0
		if attributed {
			line = starts[i]
		}
		if problem := recordProblem(rr, apex); problem != "" {
			return pz, soaLine, []string{atLine(line, problem)}
		}
		if isApexSOA(rr, apex) && pz.SOA != nil {
			return pz, soaLine, []string{atLine(line, fmt.Sprintf("more than one SOA record at the zone apex %s", apex))}
		}
		rec, soa := classify(rr, apex, line)
		if soa != nil {
			pz.SOA = soa
			soaLine = line
			continue
		}
		pz.Records = append(pz.Records, *rec)
	}

	if parseErr != nil {
		if line := errLine(parseErr); line > 0 {
			return pz, soaLine, []string{fmt.Sprintf("line %d: %s", line, withoutLine(parseErr))}
		}
		return pz, soaLine, []string{withoutLine(parseErr)}
	}
	if pz.SOA == nil {
		return pz, soaLine, []string{fmt.Sprintf("no SOA record found for zone apex %s", apex)}
	}
	return pz, soaLine, nil
}

// parseWithRecovery collects diagnostics after whole-file parsing fails.
func parseWithRecovery(text, apex, origin string) []string {
	var errs []string
	var seenSOA bool
	// Apply the same expansion budget during recovery because it runs $GENERATE
	// again.
	budget := maxZoneFileRecords

	for _, stmt := range splitStatements(text, origin) {
		zp := dns.NewZoneParser(strings.NewReader(stmt.text), origin, "")

		for rr, ok := zp.Next(); ok; rr, ok = zp.Next() {
			if budget--; budget < 0 {
				return append(errs, fmt.Sprintf("line %d: %s", stmt.recordLine, tooManyRecords))
			}
			if rr.Header().Name == "" {
				// Splitting statements can isolate a continuation from its
				// inherited owner (RFC 1035 §5.1).
				continue
			}
			if problem := recordProblem(rr, apex); problem != "" {
				errs = append(errs, fmt.Sprintf("line %d: %s", stmt.recordLine, problem))
				continue
			}
			if isApexSOA(rr, apex) {
				if seenSOA {
					errs = append(errs, fmt.Sprintf("line %d: more than one SOA record at the zone apex %s", stmt.recordLine, apex))
				}
				seenSOA = true
			}
		}

		if err := zp.Err(); err != nil {
			line := stmt.recordLine
			if rel := errLine(err); rel >= 1 && rel <= len(stmt.lineNumbers) {
				line = stmt.lineNumbers[rel-1]
			}
			errs = append(errs, fmt.Sprintf("line %d: %s", line, withoutLine(err)))
		}
	}

	return errs
}
