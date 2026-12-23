package filter

import "strings"

// DomainSet holds normalised domain names and matches on whole-label boundaries: an
// entry matches itself and every subdomain of it.
type DomainSet struct {
	m map[string]struct{}
}

func NewDomainSet() *DomainSet { return &DomainSet{m: map[string]struct{}{}} }

func (s *DomainSet) Add(domain string) { s.m[normalize(domain)] = struct{}{} }

// Match returns the most-specific entry that is qname or a parent
// domain of qname, matching only on whole-label boundaries.
func (s *DomainSet) Match(qname string) (string, bool) {
	// Walking outwards from the full name means the first hit is the most
	// specific one, so there is nothing to compare afterwards. Each step
	// reslices past a label separator: no allocation, and `notexample.com`
	// never reaches `example.com` because the walk only lands on boundaries.
	for q := normalize(qname); ; {
		if _, ok := s.m[q]; ok {
			return q, true
		}
		i := strings.IndexByte(q, '.')
		if i < 0 {
			return "", false
		}
		q = q[i+1:]
	}
}

func (s *DomainSet) Len() int { return len(s.m) }
