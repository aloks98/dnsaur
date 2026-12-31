package api

import (
	"net/http"

	"github.com/aloks98/dnsaur/internal/store"
	"github.com/aloks98/dnsaur/internal/zones"
)

func (s *Server) notifiesRoutes() {
	s.route("GET /api/v1/zones/{id}/notifies", s.requireAuth(s.handleZoneNotifiesList))
}

// Include delivery state and the attempt count for this round.
type notifyRow struct {
	Target         string `json:"target"`
	State          string `json:"state"`
	NotifiedSerial uint32 `json:"notified_serial"`
	NotifiedAt     int64  `json:"notified_at"`
	Attempts       int    `json:"attempts"`
	MaxAttempts    int    `json:"max_attempts"`
	LastError      string `json:"last_error"`
	CreatedAt      int64  `json:"created_at"`
}

// notifyAttemptsIn counts attempts for the current delivery round.
func notifyAttemptsIn(zoneSerial uint32, n store.ZoneNotify) int {
	if n.PendingSerial != zoneSerial {
		return 0
	}
	return n.Attempts
}

// notifyStateOf reduces a target's row to the one word the dashboard shows.
func notifyStateOf(zoneSerial uint32, n store.ZoneNotify) string {
	behind := n.NotifiedAt == 0 || zones.SerialNewer(zoneSerial, n.NotifiedSerial)
	if !behind {
		return "current"
	}
	if notifyAttemptsIn(zoneSerial, n) >= zones.MaxNotifyAttempts {
		return "gave_up"
	}
	if n.NotifiedAt == 0 && n.Attempts == 0 {
		return "never"
	}
	return "retrying"
}

func (s *Server) handleZoneNotifiesList(w http.ResponseWriter, r *http.Request) {
	zid, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	zone, err := s.deps.Store.Zones().Zone(r.Context(), zid)
	if err != nil {
		storeErr(w, err)
		return
	}
	rows, err := s.deps.Store.Notifies().ByZone(r.Context(), zid)
	if err != nil {
		storeErr(w, err)
		return
	}
	// The dashboard expects an array even when there are no targets.
	out := []notifyRow{}
	for _, n := range rows {
		out = append(out, notifyRow{
			Target:         n.Target,
			State:          notifyStateOf(zone.SOASerial, n),
			NotifiedSerial: n.NotifiedSerial,
			NotifiedAt:     n.NotifiedAt,
			// Attempt counts belong to the current serial.
			Attempts:    notifyAttemptsIn(zone.SOASerial, n),
			MaxAttempts: zones.MaxNotifyAttempts,
			LastError:   n.LastError,
			CreatedAt:   n.CreatedAt,
		})
	}
	writeJSON(w, http.StatusOK, out)
}
