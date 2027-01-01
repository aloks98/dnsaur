# Static Unbound helpers

Run from the repository root with Docker Buildx on Linux.

```sh
docker buildx build --platform linux/amd64,linux/arm64 \
  --output type=local,dest=dist/unbound scripts/unbound
```

Each target directory contains the gzipped daemon, configuration checker and
control client, uncompressed sizes and SHA-256 digests, notices, source pins
and an initial root trust file. The build host compiles both targets with
GCC and musl. Only the smoke test uses QEMU for a foreign architecture.
It checks the ELF machine and static linkage, validates the configuration,
starts Unbound without network access as an unprivileged user, then checks
status and stops the daemon over a Unix socket.

## Updating inputs

- Compare each new source archive to the publisher's release checksums and
  signatures. Update `sources.lock` and review the bundled notices. Expat
  headers satisfy a configure check for the unused anchor utility.
- Update the Debian image digest and dated, signed package snapshots together.
  For a security rebuild, refresh the affected pins and repeat the build
  with `--no-cache`. Compare the uncompressed digests from two fresh builds
  per target and run the routing fixtures with the resulting daemon.
- To update `root.key`, follow [IANA's trust anchor publication](https://www.iana.org/dnssec/files).
  Verify the XML signature against the ICANN certificate bundle before
  copying the active DNSKEY records and recording the XML SHA-256 digest.
  Check the validity windows and key tags. This file seeds new state only.
  Preserve existing RFC 5011 state when upgrading.
