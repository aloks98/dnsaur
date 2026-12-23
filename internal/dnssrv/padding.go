package dnssrv

import "github.com/miekg/dns"

// PaddingBlockQuery is RFC 8467 §4.1's recommended client block size: every
// query is rounded up to a multiple of this, so its length says nothing
// about the name inside it.
const PaddingBlockQuery = 128

// PaddingBlockResponse is RFC 8467 §4.2's server profile.
const PaddingBlockResponse = 468

// Pad pads m to a multiple of block octets using the EDNS(0) Padding option (RFC
// 7830, code 12).
func Pad(m *dns.Msg, block int) error {
	opt := m.IsEdns0()
	if opt == nil {
		// Padding has nowhere to live without an OPT record.
		m.SetEdns0(1232, false)
		opt = m.IsEdns0()
	}
	var pad *dns.EDNS0_PADDING
	for _, o := range opt.Option {
		if p, ok := o.(*dns.EDNS0_PADDING); ok {
			pad = p
			break
		}
	}
	if pad == nil {
		pad = &dns.EDNS0_PADDING{}
		opt.Option = append(opt.Option, pad)
	}
	// Measured with the option present but empty, so the four bytes of
	// option header are already counted and the padding added below is the
	// only thing that still has to fit.
	pad.Padding = nil
	wire, err := m.Pack()
	if err != nil {
		return err
	}
	if n := (block - len(wire)%block) % block; n > 0 {
		pad.Padding = make([]byte, n)
	}
	return nil
}

// hasPadding reports whether m's OPT record carries an EDNS0_PADDING option (RFC
// 8467 §4.2).
func hasPadding(m *dns.Msg) bool {
	opt := m.IsEdns0()
	if opt == nil {
		return false
	}
	for _, o := range opt.Option {
		if _, ok := o.(*dns.EDNS0_PADDING); ok {
			return true
		}
	}
	return false
}

// StripPadding removes the Padding option from m's OPT record.
func StripPadding(m *dns.Msg) {
	opt := m.IsEdns0()
	if opt == nil {
		return
	}
	kept := opt.Option[:0]
	for _, o := range opt.Option {
		if _, isPad := o.(*dns.EDNS0_PADDING); isPad {
			continue
		}
		kept = append(kept, o)
	}
	opt.Option = kept
}
