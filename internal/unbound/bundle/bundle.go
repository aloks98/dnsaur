// Package bundle exposes the Unbound tools included in a dnsaur build.
package bundle

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"fmt"
	"io"
	"io/fs"
	"runtime"
)

const directory = "assets/linux_" + runtime.GOARCH

// WriteInfo checks the embedded executables and prints their inventory and notices
// without starting a resolver or writing files to disk.
func WriteInfo(w io.Writer) error {
	if _, err := fs.Stat(files, directory); err != nil {
		return fmt.Errorf("this build does not include Unbound")
	}
	data, err := fs.Sub(files, directory)
	if err != nil {
		return err
	}
	if err := verify(data); err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, "Unbound bundle for %s/%s\n", runtime.GOOS, runtime.GOARCH); err != nil {
		return err
	}
	for _, name := range []string{"SHA256SUMS", "sources.lock", "NOTICE"} {
		b, err := fs.ReadFile(data, name)
		if err != nil {
			return err
		}
		if _, err := w.Write(b); err != nil {
			return err
		}
	}
	return nil
}

func verify(data fs.FS) error {
	sums, err := fs.ReadFile(data, "SHA256SUMS")
	if err != nil {
		return err
	}
	sizes, err := fs.ReadFile(data, "SIZES")
	if err != nil {
		return err
	}
	hashes, lengths := bytes.NewReader(sums), bytes.NewReader(sizes)
	for _, tool := range []string{"unbound", "unbound-checkconf", "unbound-control"} {
		var digest, hashName, sizeName string
		var size int64
		if _, err := fmt.Fscanln(hashes, &digest, &hashName); err != nil || hashName != tool {
			return fmt.Errorf("invalid checksum entry for %s", tool)
		}
		if _, err := fmt.Fscanln(lengths, &size, &sizeName); err != nil || sizeName != tool || size < 1 || size > 64<<20 {
			return fmt.Errorf("invalid size entry for %s", tool)
		}
		if err := verifyTool(data, tool, size, digest); err != nil {
			return fmt.Errorf("%s: %w", tool, err)
		}
	}
	if hashes.Len() != 0 || lengths.Len() != 0 {
		return fmt.Errorf("unexpected entries in Unbound inventory")
	}
	return nil
}

func verifyTool(data fs.FS, tool string, size int64, digest string) error {
	f, err := data.Open(tool + ".gz")
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	z, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer func() { _ = z.Close() }()
	hash := sha256.New()
	n, err := io.Copy(hash, io.LimitReader(z, size+1))
	if err != nil {
		return err
	}
	if n != size || fmt.Sprintf("%x", hash.Sum(nil)) != digest {
		return fmt.Errorf("size or SHA-256 mismatch")
	}
	return nil
}
