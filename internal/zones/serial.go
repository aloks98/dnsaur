package zones

// SerialNewer compares 32-bit serials using RFC 1982 arithmetic. Equal serials never
// trigger another transfer or NOTIFY.
func SerialNewer(a, b uint32) bool {
	// Wraps by definition of uint32 subtraction: for a=0, b=4294967295 this
	// is 1, which is what makes 0 the successor of the maximum.
	d := a - b
	// d == 0 is equality, d == 1<<31 is §3.2's undefined pair, and everything
	// above it is a backward distance. Only the open interval is "newer".
	return d != 0 && d < 1<<31
}
