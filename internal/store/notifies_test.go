package store

import (
	"context"
	"testing"
)

// seedNotifyZone inserts a primary zone and returns its id.
func seedNotifyZone(t *testing.T, s Store, name string) int64 {
	t.Helper()
	name = testGroupName(name)
	id, err := s.Zones().AddZone(context.Background(), Zone{
		Name: name, Type: "primary", Enabled: true,
		SOANS: "ns1." + name, SOAMbox: "hostmaster." + name,
		SOASerial: 1, SOARefresh: 3600, SOARetry: 600,
		SOAExpire: 604800, SOAMinimum: 300, SOATTL: 900,
	})
	if err != nil {
		t.Fatalf("AddZone: %v", err)
	}
	return id
}

func TestNotifyReconcileCreatesAndRemoves(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		zoneID := seedNotifyZone(t, s, "example.com")
		ns := s.Notifies()

		// Creating: two targets, neither with a row yet.
		if err := ns.Reconcile(ctx, zoneID, []string{"10.0.0.2:53", "10.0.0.3:53"}, 1000); err != nil {
			t.Fatalf("Reconcile: %v", err)
		}
		rows, err := ns.ByZone(ctx, zoneID)
		if err != nil {
			t.Fatalf("ByZone: %v", err)
		}
		if len(rows) != 2 {
			t.Fatalf("got %d rows, want 2", len(rows))
		}
		for _, r := range rows {
			if r.CreatedAt != 1000 {
				t.Errorf("target %s: created_at = %d, want 1000", r.Target, r.CreatedAt)
			}
			if r.NotifiedAt != 0 {
				t.Errorf("target %s: notified_at = %d, want 0 (never)", r.Target, r.NotifiedAt)
			}
		}

		if err := ns.Reconcile(ctx, zoneID, []string{"10.0.0.2:53", "10.0.0.3:53"}, 2000); err != nil {
			t.Fatalf("second Reconcile: %v", err)
		}
		rows, _ = ns.ByZone(ctx, zoneID)
		if len(rows) != 2 {
			t.Fatalf("after re-reconcile got %d rows, want 2", len(rows))
		}
		for _, r := range rows {
			if r.CreatedAt != 1000 {
				t.Errorf("target %s: created_at moved to %d", r.Target, r.CreatedAt)
			}
		}

		// Removing: a target that left notify_to loses its row, and a new
		// one gains one, in the same call.
		if err := ns.Reconcile(ctx, zoneID, []string{"10.0.0.3:53", "ns4.example.com:5353"}, 3000); err != nil {
			t.Fatalf("third Reconcile: %v", err)
		}
		rows, _ = ns.ByZone(ctx, zoneID)
		got := map[string]int64{}
		for _, r := range rows {
			got[r.Target] = r.CreatedAt
		}
		if len(got) != 2 {
			t.Fatalf("got %v, want two targets", got)
		}
		if _, ok := got["10.0.0.2:53"]; ok {
			t.Error("10.0.0.2:53 left notify_to but kept its row")
		}
		if got["10.0.0.3:53"] != 1000 {
			t.Errorf("10.0.0.3:53 created_at = %d, want the original 1000", got["10.0.0.3:53"])
		}
		if got["ns4.example.com:5353"] != 3000 {
			t.Errorf("new target created_at = %d, want 3000", got["ns4.example.com:5353"])
		}

		// An empty list clears every row: a zone whose notify_to was emptied
		// notifies nobody and should carry no delivery state either.
		if err := ns.Reconcile(ctx, zoneID, nil, 4000); err != nil {
			t.Fatalf("clearing Reconcile: %v", err)
		}
		rows, _ = ns.ByZone(ctx, zoneID)
		if len(rows) != 0 {
			t.Fatalf("got %d rows after clearing, want 0", len(rows))
		}
	})
}

// ParseNotifyTo does not dedupe, and ValidateNotifyTo is only ParseNotifyTo, so
// notify_to = "10.0.0.2, 10.0.0.2" is an accepted write.
func TestNotifyReconcileDedupesTargets(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		zoneID := seedNotifyZone(t, s, "example.com")
		ns := s.Notifies()
		if err := ns.Reconcile(ctx, zoneID, []string{"10.0.0.2:53", "10.0.0.2:53"}, 1000); err != nil {
			t.Fatalf("Reconcile: %v", err)
		}
		rows, err := ns.ByZone(ctx, zoneID)
		if err != nil {
			t.Fatalf("ByZone: %v", err)
		}
		if len(rows) != 1 {
			t.Fatalf("got %d rows, want 1", len(rows))
		}
	})
}

func TestNotifyWritersOwnDisjointColumns(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		zoneID := seedNotifyZone(t, s, "example.com")
		ns := s.Notifies()
		if err := ns.Reconcile(ctx, zoneID, []string{"10.0.0.2:53"}, 1000); err != nil {
			t.Fatalf("Reconcile: %v", err)
		}
		rows, _ := ns.ByZone(ctx, zoneID)
		id := rows[0].ID

		if err := ns.NoteAttempt(ctx, id, 47, 2, 5000, "i/o timeout"); err != nil {
			t.Fatalf("NoteAttempt: %v", err)
		}
		rows, _ = ns.ByZone(ctx, zoneID)
		r := rows[0]
		if r.PendingSerial != 47 || r.Attempts != 2 || r.NextAttemptAt != 5000 || r.LastError != "i/o timeout" {
			t.Fatalf("NoteAttempt wrote %+v", r)
		}
		if r.NotifiedSerial != 0 || r.NotifiedAt != 0 {
			t.Errorf("NoteAttempt touched the delivered columns: %+v", r)
		}
		if r.CreatedAt != 1000 {
			t.Errorf("NoteAttempt moved created_at to %d", r.CreatedAt)
		}

		if err := ns.NoteDelivered(ctx, id, 47, 6000); err != nil {
			t.Fatalf("NoteDelivered: %v", err)
		}
		rows, _ = ns.ByZone(ctx, zoneID)
		r = rows[0]
		if r.NotifiedSerial != 47 || r.NotifiedAt != 6000 {
			t.Fatalf("NoteDelivered wrote %+v", r)
		}
		if r.Attempts != 0 || r.LastError != "" || r.NextAttemptAt != 0 {
			t.Errorf("NoteDelivered left retry state behind: %+v", r)
		}
		if r.CreatedAt != 1000 {
			t.Errorf("NoteDelivered moved created_at to %d", r.CreatedAt)
		}

		const bigSerial = 0xFFFFFFFF
		if err := ns.NoteAttempt(ctx, id, bigSerial, 3, 9000, "timeout"); err != nil {
			t.Fatalf("NoteAttempt(big serial): %v", err)
		}
		rows, _ = ns.ByZone(ctx, zoneID)
		if rows[0].PendingSerial != bigSerial {
			t.Errorf("PendingSerial round-tripped as %d, want %d", rows[0].PendingSerial, bigSerial)
		}
		if err := ns.NoteDelivered(ctx, id, bigSerial, 10000); err != nil {
			t.Fatalf("NoteDelivered(big serial): %v", err)
		}
		rows, _ = ns.ByZone(ctx, zoneID)
		if rows[0].NotifiedSerial != bigSerial {
			t.Errorf("NotifiedSerial round-tripped as %d, want %d", rows[0].NotifiedSerial, bigSerial)
		}
	})
}

// zone_id is a real foreign key with ON DELETE CASCADE, so deleting a zone
// takes its queue rows with it and no application code has to remember.
func TestNotifyRowsCascadeOnZoneDelete(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		zoneID := seedNotifyZone(t, s, "example.com")
		other := seedNotifyZone(t, s, "other.example")
		ns := s.Notifies()
		if err := ns.Reconcile(ctx, zoneID, []string{"10.0.0.2:53"}, 1000); err != nil {
			t.Fatalf("Reconcile: %v", err)
		}
		if err := ns.Reconcile(ctx, other, []string{"10.0.0.9:53"}, 1000); err != nil {
			t.Fatalf("Reconcile other: %v", err)
		}

		if err := s.Zones().DeleteZone(ctx, zoneID); err != nil {
			t.Fatalf("DeleteZone: %v", err)
		}
		all, err := ns.All(ctx)
		if err != nil {
			t.Fatalf("All: %v", err)
		}
		var otherCount int
		for _, r := range all {
			if r.ZoneID == zoneID {
				t.Fatalf("row for the deleted zone survived: %+v", r)
			}
			if r.ZoneID == other {
				otherCount++
			}
		}
		if otherCount != 1 {
			t.Fatalf("got %d rows for the untouched zone, want 1", otherCount)
		}
	})
}
