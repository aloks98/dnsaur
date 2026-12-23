package zones

import (
	"fmt"
	"strings"

	"github.com/aloks98/dnsaur/internal/store"
)

// Render writes z and recs out as a standard BIND master file: an $ORIGIN and $TTL
// directive, the SOA built from z's stored fields, then one line per enabled record.
func Render(z store.Zone, recs []store.ZoneRecord) string {
	var b strings.Builder

	fmt.Fprintf(&b, "$ORIGIN %s.\n", z.Name)
	fmt.Fprintf(&b, "$TTL %d\n", z.SOATTL)
	fmt.Fprintf(&b, "@ %d IN SOA %s. %s. (\n", z.SOATTL, z.SOANS, z.SOAMbox)
	fmt.Fprintf(&b, "\t%d ; serial\n", z.SOASerial)
	fmt.Fprintf(&b, "\t%d ; refresh\n", z.SOARefresh)
	fmt.Fprintf(&b, "\t%d ; retry\n", z.SOARetry)
	fmt.Fprintf(&b, "\t%d ; expire\n", z.SOAExpire)
	fmt.Fprintf(&b, "\t%d ) ; minimum\n", z.SOAMinimum)

	// Stub glue outside the zone must stay absolute under $ORIGIN.
	// See stubAbsoluteNames for how to distinguish it from relative names.
	absolute := stubAbsoluteNames(z, recs)

	for _, r := range recs {
		if !r.Enabled {
			continue
		}
		name := r.Name
		if absolute[normalizeName(name)] {
			// The trailing dot is the whole of the fix: it is what makes a
			// master file read the owner as the name it already is rather
			// than as a name under the origin.
			name = normalizeName(name) + "."
		}
		fmt.Fprintf(&b, "%s %d IN %s %s\n", name, r.TTL, r.Type, r.RData)
	}

	return b.String()
}
