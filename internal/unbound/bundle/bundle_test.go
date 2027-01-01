package bundle

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"fmt"
	"testing"
	"testing/fstest"
)

func testFiles(t *testing.T) fstest.MapFS {
	t.Helper()
	data := fstest.MapFS{"SHA256SUMS": {}, "SIZES": {}}
	for _, name := range []string{"unbound", "unbound-checkconf", "unbound-control"} {
		var buf bytes.Buffer
		w := gzip.NewWriter(&buf)
		if _, err := w.Write([]byte(name)); err != nil {
			t.Fatal(err)
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
		data[name+".gz"] = &fstest.MapFile{Data: buf.Bytes()}
		sums, sizes := data["SHA256SUMS"], data["SIZES"]
		sums.Data = fmt.Appendf(sums.Data, "%x  %s\n", sha256.Sum256([]byte(name)), name)
		sizes.Data = fmt.Appendf(sizes.Data, "%d %s\n", len(name), name)
	}
	return data
}

func TestVerify(t *testing.T) {
	if err := verify(testFiles(t)); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		change func(fstest.MapFS)
	}{
		{"missing tool", func(data fstest.MapFS) { delete(data, "unbound-checkconf.gz") }},
		{"bad gzip", func(data fstest.MapFS) { data["unbound.gz"].Data = []byte("bad") }},
		{"truncated stream", func(data fstest.MapFS) { b := data["unbound-control.gz"]; b.Data = b.Data[:len(b.Data)-1] }},
		{"body too large", func(data fstest.MapFS) { data["SIZES"].Data[0] = '6' }},
		{"wrong checksum", func(data fstest.MapFS) { data["SHA256SUMS"].Data[0] = 'x' }},
		{"extra tool", func(data fstest.MapFS) { data["SIZES"].Data = append(data["SIZES"].Data, "1 extra\n"...) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			data := testFiles(t)
			tc.change(data)
			if err := verify(data); err == nil {
				t.Fatal("invalid bundle accepted")
			}
		})
	}
}
