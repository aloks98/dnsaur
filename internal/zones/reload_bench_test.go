package zones_test

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"

	"github.com/aloks98/dnsaur/internal/store"
	"github.com/aloks98/dnsaur/internal/zones"
)

// Measure the cost of rebuilding the whole index after each successful
// zone transfer. See Reload for the results.

func reloadFixture(b *testing.B, nZones, nRecords int) store.Store {
	b.Helper()
	st, err := store.Open(context.Background(), "sqlite", filepath.Join(b.TempDir(), "bench.db"))
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	for zi := range nZones {
		name := fmt.Sprintf("zone%d.bench.internal", zi)
		z := store.Zone{
			Name: name, Type: "primary", Enabled: true,
			SOANS: "ns1." + name, SOAMbox: "hostmaster." + name,
			SOASerial: 1, SOARefresh: 900, SOARetry: 300, SOAExpire: 604800,
			SOAMinimum: 900, SOATTL: 900,
		}
		id, err := st.Zones().AddZone(ctx, z)
		if err != nil {
			b.Fatal(err)
		}
		z.ID = id
		recs := make([]store.ZoneRecord, nRecords)
		for ri := range recs {
			recs[ri] = store.ZoneRecord{
				ZoneID: id, Name: fmt.Sprintf("host%d", ri), Type: "A", TTL: 300,
				RData: fmt.Sprintf("192.0.2.%d", ri%256), Enabled: true,
			}
		}
		if err := st.Zones().ReplaceRecords(ctx, z, nil, nil, recs); err != nil {
			b.Fatal(err)
		}
	}
	return st
}

var reloadSizes = []struct {
	name    string
	zones   int
	records int
}{
	{"zones=20,records=500", 20, 500},
	{"zones=1,records=10000", 1, 10000},
	{"zones=200,records=50", 200, 50},
	{"zones=50,records=1000", 50, 1000},
}

func BenchmarkReload(b *testing.B) {
	for _, sz := range reloadSizes {
		b.Run(sz.name, func(b *testing.B) {
			st := reloadFixture(b, sz.zones, sz.records)
			r := zones.NewResolver(st.Zones())
			ctx := context.Background()
			b.ReportAllocs()
			b.ResetTimer()
			for range b.N {
				if err := r.Reload(ctx); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func BenchmarkReloadStoreRead(b *testing.B) {
	for _, sz := range reloadSizes {
		b.Run(sz.name, func(b *testing.B) {
			st := reloadFixture(b, sz.zones, sz.records)
			zs := st.Zones()
			ctx := context.Background()
			b.ReportAllocs()
			b.ResetTimer()
			for range b.N {
				if _, err := zs.Zones(ctx); err != nil {
					b.Fatal(err)
				}
				if _, err := zs.AllRecords(ctx); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func BenchmarkReloadIndexBuild(b *testing.B) {
	for _, sz := range reloadSizes {
		b.Run(sz.name, func(b *testing.B) {
			st := reloadFixture(b, sz.zones, sz.records)
			ctx := context.Background()
			zs, err := st.Zones().Zones(ctx)
			if err != nil {
				b.Fatal(err)
			}
			all, err := st.Zones().AllRecords(ctx)
			if err != nil {
				b.Fatal(err)
			}
			b.ReportAllocs()
			b.ResetTimer()
			for range b.N {
				built := make([]zones.Zone, len(zs))
				for j, z := range zs {
					built[j] = zones.NewZone(z, all[z.ID])
				}
				_ = zones.NewIndex(built)
			}
		})
	}
}

func BenchmarkReloadConcurrent(b *testing.B) {
	st := reloadFixture(b, 20, 500)
	r := zones.NewResolver(st.Zones())
	ctx := context.Background()
	b.ReportAllocs()
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			if err := r.Reload(ctx); err != nil {
				b.Fatal(err)
			}
		}
	})
}
