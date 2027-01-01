//go:build bundled_unbound

package bundle

import (
	"bytes"
	"compress/gzip"
	"debug/elf"
	"io"
	"runtime"
	"strings"
	"testing"
)

func TestEmbeddedTools(t *testing.T) {
	var info strings.Builder
	if err := WriteInfo(&info); err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{"linux/" + runtime.GOARCH, "unbound-control", "NLnet Labs", "openssl-", "libevent", "musl"} {
		if !strings.Contains(info.String(), s) {
			t.Errorf("missing %q in bundle info", s)
		}
	}
	want := map[string]elf.Machine{"amd64": elf.EM_X86_64, "arm64": elf.EM_AARCH64}[runtime.GOARCH]
	for _, name := range []string{"unbound", "unbound-control", "unbound-checkconf"} {
		t.Run(name, func(t *testing.T) {
			zipped, err := files.ReadFile(directory + "/" + name + ".gz")
			if err != nil {
				t.Fatal(err)
			}
			z, err := gzip.NewReader(bytes.NewReader(zipped))
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = z.Close() }()
			body, err := io.ReadAll(io.LimitReader(z, 64<<20))
			if err != nil {
				t.Fatal(err)
			}
			f, err := elf.NewFile(bytes.NewReader(body))
			if err != nil {
				t.Fatal(err)
			}
			if f.Machine != want {
				t.Fatalf("got %v, want %v", f.Machine, want)
			}
			for _, p := range f.Progs {
				if p.Type == elf.PT_INTERP {
					t.Fatal("unexpected dynamic loader")
				}
			}
		})
	}
}
