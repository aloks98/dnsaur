//go:build !bundled_unbound

package bundle

import "embed"

// Development builds can run without preparing native tools.
var files embed.FS
