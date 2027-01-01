//go:build bundled_unbound

package bundle

import "embed"

//go:embed assets/linux_amd64/unbound.gz assets/linux_amd64/unbound-checkconf.gz assets/linux_amd64/unbound-control.gz
//go:embed assets/linux_amd64/SHA256SUMS assets/linux_amd64/SIZES assets/linux_amd64/root.key
//go:embed assets/linux_amd64/sources.lock assets/linux_amd64/NOTICE
var files embed.FS
