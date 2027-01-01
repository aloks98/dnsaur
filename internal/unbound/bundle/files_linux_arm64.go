//go:build bundled_unbound

package bundle

import "embed"

//go:embed assets/linux_arm64/unbound.gz assets/linux_arm64/unbound-checkconf.gz assets/linux_arm64/unbound-control.gz
//go:embed assets/linux_arm64/SHA256SUMS assets/linux_arm64/SIZES assets/linux_arm64/root.key
//go:embed assets/linux_arm64/sources.lock assets/linux_arm64/NOTICE
var files embed.FS
