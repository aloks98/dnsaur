package store

import (
	"errors"

	"github.com/jackc/pgx/v5/pgconn"
	sqlite3 "modernc.org/sqlite"
	sqlite3lib "modernc.org/sqlite/lib"
)

// wrapDBErr translates database constraint failures into store errors.
func wrapDBErr(err error) error {
	if err == nil {
		return nil
	}

	// modernc sqlite: SQLITE_CONSTRAINT_UNIQUE (2067), SQLITE_CONSTRAINT_PRIMARYKEY
	// (1555) and SQLITE_CONSTRAINT_FOREIGNKEY (787).
	var serr *sqlite3.Error
	if errors.As(err, &serr) {
		switch serr.Code() {
		case sqlite3lib.SQLITE_CONSTRAINT_UNIQUE, sqlite3lib.SQLITE_CONSTRAINT_PRIMARYKEY:
			return errors.Join(ErrDuplicate, err)
		case sqlite3lib.SQLITE_CONSTRAINT_FOREIGNKEY:
			return errors.Join(ErrReference, err)
		}
	}

	// postgres: 23505 unique_violation, 23503 foreign_key_violation.
	var perr *pgconn.PgError
	if errors.As(err, &perr) {
		switch perr.Code {
		case "23505":
			return errors.Join(ErrDuplicate, err)
		case "23503":
			return errors.Join(ErrReference, err)
		}
	}

	return err
}
