package store

import (
	"context"
	"strings"
	"time"
)

type queryLogStore struct{ s *sqlStore }

// pruneChunk is how many rows one retention DELETE removes, and pruneYield how long
// the loop waits before the next one.
var pruneChunk int64 = 10000

const pruneYield = 10 * time.Millisecond

// deleteInChunks calls deleteOne — one bounded DELETE — until a pass comes back
// short, which means there was nothing left for it to find.
func deleteInChunks(ctx context.Context, chunk int64, deleteOne func(context.Context, int64) (int64, error)) (int64, error) {
	var total int64
	for {
		n, err := deleteOne(ctx, chunk)
		total += n
		if err != nil {
			return total, err
		}
		if n < chunk {
			return total, nil
		}
		select {
		case <-ctx.Done():
			return total, ctx.Err()
		case <-time.After(pruneYield):
		}
	}
}

func (q *queryLogStore) InsertBatch(ctx context.Context, batch []QueryLogEntry) error {
	if len(batch) == 0 {
		return nil
	}
	var sb strings.Builder
	sb.WriteString(`INSERT INTO query_log (at, instance_id, client_ip, client_id, qname, qtype, decision, rule_id, list_id, upstream, rcode, duration_ms, matched) VALUES `)
	args := make([]any, 0, len(batch)*13)
	for i, e := range batch {
		if i > 0 {
			sb.WriteString(",")
		}
		sb.WriteString("(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
		args = append(args, e.At, e.InstanceID, e.ClientIP, e.ClientID, e.QName, e.QType, e.Decision, e.RuleID, e.ListID, e.Upstream, e.RCode, e.DurationMs, e.Matched)
	}
	_, err := q.s.db.ExecContext(ctx, q.s.q(sb.String()), args...)
	return err
}

func (q *queryLogStore) DeleteBefore(ctx context.Context, cutoffMs int64) (int64, error) {
	return deleteInChunks(ctx, pruneChunk, func(ctx context.Context, limit int64) (int64, error) {
		res, err := q.s.db.ExecContext(ctx,
			q.s.q(`DELETE FROM query_log WHERE id IN (SELECT id FROM query_log WHERE at < ? LIMIT ?)`),
			cutoffMs, limit)
		if err != nil {
			return 0, err
		}
		return res.RowsAffected()
	})
}
