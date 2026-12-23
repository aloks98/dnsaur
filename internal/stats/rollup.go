package stats

import (
	"context"
	"log/slog"
	"strconv"
	"time"

	"github.com/aloks98/dnsaur/internal/store"
)

type Runner struct {
	ss       store.StatsStore
	settings store.SettingsStore
	every    time.Duration
}

func NewRunner(ss store.StatsStore, settings store.SettingsStore, every time.Duration) *Runner {
	return &Runner{ss: ss, settings: settings, every: every}
}

// once rolls up whatever query_log holds beyond the stored watermark.
func (r *Runner) once(ctx context.Context) {
	var after int64
	v, ok, err := r.settings.Get(ctx, store.StatsWatermarkKey)
	if err != nil {
		slog.Warn("stats watermark unreadable, skipping rollup tick", "err", err)
		return
	}
	if ok {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil {
			slog.Warn("stats watermark corrupt, skipping rollup tick", "value", v, "err", err)
			return
		}
		after = n
	}
	if _, err := r.ss.Rollup(ctx, after); err != nil {
		slog.Warn("stats rollup failed", "err", err)
	}
}

func (r *Runner) Run(ctx context.Context) {
	t := time.NewTicker(r.every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			r.once(ctx)
		}
	}
}
