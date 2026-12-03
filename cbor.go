package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
)

// Minimal CBOR (RFC 8949) decoder, enough for OpenTrackIO samples.

type cborDec struct {
	b []byte
	i int
}

var errShort = errors.New("truncated CBOR")

func cborToJSON(b []byte) ([]byte, error) {
	d := &cborDec{b: b}
	v, err := d.value(0)
	if err != nil {
		return nil, err
	}
	return json.Marshal(v)
}

func (d *cborDec) arg(info byte) (uint64, bool, error) {
	switch {
	case info < 24:
		return uint64(info), false, nil
	case info == 24:
		if d.i+1 > len(d.b) {
			return 0, false, errShort
		}
		v := uint64(d.b[d.i])
		d.i++
		return v, false, nil
	case info == 25:
		if d.i+2 > len(d.b) {
			return 0, false, errShort
		}
		v := uint64(binary.BigEndian.Uint16(d.b[d.i:]))
		d.i += 2
		return v, false, nil
	case info == 26:
		if d.i+4 > len(d.b) {
			return 0, false, errShort
		}
		v := uint64(binary.BigEndian.Uint32(d.b[d.i:]))
		d.i += 4
		return v, false, nil
	case info == 27:
		if d.i+8 > len(d.b) {
			return 0, false, errShort
		}
		v := binary.BigEndian.Uint64(d.b[d.i:])
		d.i += 8
		return v, false, nil
	case info == 31:
		return 0, true, nil
	}
	return 0, false, fmt.Errorf("CBOR: invalid info %d", info)
}

func (d *cborDec) isBreak() bool { return d.i < len(d.b) && d.b[d.i] == 0xff }

func (d *cborDec) value(depth int) (any, error) {
	if depth > 64 {
		return nil, errors.New("CBOR nested too deep")
	}
	if d.i >= len(d.b) {
		return nil, errShort
	}
	ib := d.b[d.i]
	d.i++
	major, info := ib>>5, ib&0x1f
	if major == 7 {
		switch info {
		case 20:
			return false, nil
		case 21:
			return true, nil
		case 22, 23:
			return nil, nil
		case 25:
			if d.i+2 > len(d.b) {
				return nil, errShort
			}
			h := binary.BigEndian.Uint16(d.b[d.i:])
			d.i += 2
			return half(h), nil
		case 26:
			if d.i+4 > len(d.b) {
				return nil, errShort
			}
			f := math.Float32frombits(binary.BigEndian.Uint32(d.b[d.i:]))
			d.i += 4
			return finite(float64(f)), nil
		case 27:
			if d.i+8 > len(d.b) {
				return nil, errShort
			}
			f := math.Float64frombits(binary.BigEndian.Uint64(d.b[d.i:]))
			d.i += 8
			return finite(f), nil
		}
		if info < 24 {
			return nil, nil
		}
		return nil, fmt.Errorf("CBOR: simple %d", info)
	}
	n, indef, err := d.arg(info)
	if err != nil {
		return nil, err
	}
	switch major {
	case 0:
		return n, nil
	case 1:
		return -1 - int64(n), nil
	case 2, 3:
		var out []byte
		if indef {
			for !d.isBreak() {
				v, err := d.value(depth + 1)
				if err != nil {
					return nil, err
				}
				switch t := v.(type) {
				case string:
					out = append(out, t...)
				case []byte:
					out = append(out, t...)
				}
			}
			d.i++
		} else {
			if uint64(len(d.b)-d.i) < n {
				return nil, errShort
			}
			out = d.b[d.i : d.i+int(n)]
			d.i += int(n)
		}
		if major == 3 {
			return string(out), nil
		}
		return fmt.Sprintf("h'%x'", out), nil
	case 4:
		arr := []any{}
		for k := uint64(0); indef || k < n; k++ {
			if indef && d.isBreak() {
				d.i++
				break
			}
			v, err := d.value(depth + 1)
			if err != nil {
				return nil, err
			}
			arr = append(arr, v)
		}
		return arr, nil
	case 5:
		m := map[string]any{}
		for k := uint64(0); indef || k < n; k++ {
			if indef && d.isBreak() {
				d.i++
				break
			}
			kv, err := d.value(depth + 1)
			if err != nil {
				return nil, err
			}
			vv, err := d.value(depth + 1)
			if err != nil {
				return nil, err
			}
			ks, ok := kv.(string)
			if !ok {
				ks = fmt.Sprint(kv)
			}
			m[ks] = vv
		}
		return m, nil
	case 6:
		return d.value(depth + 1) // ignore tag
	}
	return nil, errors.New("invalid CBOR")
}

func finite(f float64) any {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return fmt.Sprint(f)
	}
	return f
}

func half(h uint16) any {
	exp := (h >> 10) & 0x1f
	mant := float64(h & 0x3ff)
	var v float64
	switch exp {
	case 0:
		v = math.Ldexp(mant, -24)
	case 31:
		if mant == 0 {
			v = math.Inf(1)
		} else {
			v = math.NaN()
		}
	default:
		v = math.Ldexp(mant+1024, int(exp)-25)
	}
	if h&0x8000 != 0 {
		v = -v
	}
	return finite(v)
}
