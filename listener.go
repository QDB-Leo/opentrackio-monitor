package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	headerLen      = 16
	historyMax     = 4000
	historyWindow  = 90 * time.Second
	sourceTimeout  = 3 * time.Second
	defaultUDPPort = 55555
)

// ---------- packet parsing ----------

type packetInfo struct {
	hasHeader  bool
	encoding   byte
	seq        uint16
	segOffset  uint32
	lastSeg    bool
	payloadLen int
	checksumOK bool
	payload    []byte
}

func fletcher16(b []byte) uint16 {
	var s1, s2 uint8
	for _, x := range b {
		s1 += x
		s2 += s1
	}
	return uint16(s2)<<8 | uint16(s1)
}

func parsePacket(d []byte) (packetInfo, error) {
	var p packetInfo
	if len(d) >= headerLen && bytes.Equal(d[:4], []byte("OTrk")) {
		p.hasHeader = true
		p.encoding = d[5]
		p.seq = binary.BigEndian.Uint16(d[6:8])
		p.segOffset = binary.BigEndian.Uint32(d[8:12])
		lf := binary.BigEndian.Uint16(d[12:14])
		p.lastSeg = lf&0x8000 != 0
		p.payloadLen = int(lf & 0x7fff)
		ck := binary.BigEndian.Uint16(d[14:16])
		body := d[headerLen:]
		if p.payloadLen > 0 && p.payloadLen <= len(body) {
			body = body[:p.payloadLen]
		}
		p.payload = body
		buf := make([]byte, 0, 14+len(body))
		buf = append(buf, d[:14]...)
		buf = append(buf, body...)
		p.checksumOK = fletcher16(buf) == ck
		return p, nil
	}
	t := bytes.TrimSpace(d)
	if len(t) > 0 && t[0] == '{' {
		p.encoding = 1
		p.lastSeg = true
		p.checksumOK = true
		p.payload = t
		p.payloadLen = len(t)
		return p, nil
	}
	return p, fmt.Errorf("not an OpenTrackIO packet (%d bytes)", len(d))
}

func encodingName(e byte) string {
	switch e {
	case 1:
		return "JSON"
	case 2:
		return "CBOR"
	}
	if e >= 0x80 {
		return fmt.Sprintf("vendor 0x%02X", e)
	}
	return fmt.Sprintf("0x%02X", e)
}

// ---------- sources ----------

type histEntry struct {
	T    int64           `json:"t"`
	Meta json.RawMessage `json:"m"`
	S    json.RawMessage `json:"s"`
}

type Source struct {
	Key          string
	SenderIP     string
	SenderPort   int
	SourceNumber int
	SourceID     string
	Name         string
	Encoding     string
	HasHeader    bool
	ProtoVersion string

	FirstSeen, LastSeen time.Time
	Packets             uint64
	Bytes               uint64
	ChecksumErrors      uint64
	ParseErrors         uint64
	SeqGaps             uint64
	Duplicates          uint64
	lastSeq             int
	recentSeq           map[uint32]struct{}
	recentSeqOrder      []uint32

	rateCount int
	rateT0    time.Time
	Rate      float64
	Declared  float64
	lastArr   time.Time
	dtEMA     float64
	jitterEMA float64

	LastStatic json.RawMessage
	LastError  string
	history    []histEntry
	subs       map[chan []byte]struct{}
	segBuf     map[uint16]*segAsm
}

type segAsm struct {
	parts map[uint32][]byte
	total int
	t     time.Time
}

type SourceSummary struct {
	Key            string  `json:"key"`
	IP             string  `json:"ip"`
	Port           int     `json:"port"`
	SourceNumber   int     `json:"sourceNumber"`
	SourceID       string  `json:"sourceId"`
	Name           string  `json:"name"`
	Encoding       string  `json:"encoding"`
	HasHeader      bool    `json:"hasHeader"`
	Proto          string  `json:"proto"`
	Packets        uint64  `json:"packets"`
	Rate           float64 `json:"rate"`
	DeclaredRate   float64 `json:"declaredRate"`
	UptimeMs       int64   `json:"uptimeMs"`
	DtMs           float64 `json:"dtMs"`
	JitterMs       float64 `json:"jitterMs"`
	ChecksumErrors uint64  `json:"checksumErrors"`
	ParseErrors    uint64  `json:"parseErrors"`
	SeqGaps        uint64  `json:"seqGaps"`
	Duplicates     uint64  `json:"duplicates"`
	AgeMs          int64   `json:"ageMs"`
	Alive          bool    `json:"alive"`
	LastError      string  `json:"lastError"`
}

type Registry struct {
	mu        sync.Mutex
	sources   map[string]*Source
	stray     uint64
	lastStray string
}

func NewRegistry() *Registry { return &Registry{sources: map[string]*Source{}} }

// minimal view of the sample used for identity
type idView struct {
	SourceID     string `json:"sourceId"`
	SourceNumber *int   `json:"sourceNumber"`
	Timing       *struct {
		SampleRate *struct {
			Num   float64 `json:"num"`
			Denom float64 `json:"denom"`
		} `json:"sampleRate"`
	} `json:"timing"`
	Protocol struct {
		Name    string `json:"name"`
		Version []int  `json:"version"`
	} `json:"protocol"`
	Static *struct {
		Camera  map[string]any `json:"camera"`
		Tracker map[string]any `json:"tracker"`
		Lens    map[string]any `json:"lens"`
	} `json:"static"`
}

func strOf(m map[string]any, k string) string {
	if m == nil {
		return ""
	}
	if v, ok := m[k].(string); ok {
		return v
	}
	return ""
}

func deriveName(v *idView) string {
	if v.Static == nil {
		return ""
	}
	if l := strOf(v.Static.Camera, "label"); l != "" {
		return l
	}
	parts := []string{}
	for _, m := range []map[string]any{v.Static.Tracker, v.Static.Camera} {
		mk, md := strOf(m, "make"), strOf(m, "model")
		if mk != "" || md != "" {
			parts = append(parts, strings.TrimSpace(mk+" "+md))
			break
		}
	}
	return strings.Join(parts, " ")
}

func (r *Registry) Handle(data []byte, from *net.UDPAddr, now time.Time) {
	p, err := parsePacket(data)
	if err != nil {
		r.mu.Lock()
		r.stray++
		r.lastStray = fmt.Sprintf("%s : %v", from.String(), err)
		r.mu.Unlock()
		return
	}
	// segmentation
	payload := p.payload
	if p.hasHeader && !(p.segOffset == 0 && p.lastSeg) {
		payload = r.reassemble(from, p, now)
		if payload == nil {
			return
		}
	}

	var js []byte
	var perr error
	switch p.encoding {
	case 1:
		if json.Valid(payload) {
			js = payload
		} else {
			perr = fmt.Errorf("invalid JSON")
		}
	case 2:
		js, perr = cborToJSON(payload)
	default:
		perr = fmt.Errorf("unsupported encoding %s", encodingName(p.encoding))
	}

	var idv idView
	if perr == nil {
		if e := json.Unmarshal(js, &idv); e != nil {
			perr = fmt.Errorf("JSON: %v", e)
		}
	}

	key := from.IP.String()
	if idv.SourceID != "" {
		key += "|" + idv.SourceID
	} else if idv.SourceNumber != nil {
		key += "|#" + strconv.Itoa(*idv.SourceNumber)
	} else {
		key += "|:" + strconv.Itoa(from.Port)
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	s := r.sources[key]
	if s == nil {
		s = &Source{Key: key, SenderIP: from.IP.String(), SenderPort: from.Port, FirstSeen: now,
			lastSeq: -1, subs: map[chan []byte]struct{}{}, recentSeq: map[uint32]struct{}{}, rateT0: now}
		r.sources[key] = s
	}
	// duplicate detection (same packet received on several interfaces)
	if p.hasHeader {
		sig := uint32(p.seq)<<16 | uint32(fletcher16(payload))
		if _, dup := s.recentSeq[sig]; dup {
			s.Duplicates++
			return
		}
		s.recentSeq[sig] = struct{}{}
		s.recentSeqOrder = append(s.recentSeqOrder, sig)
		if len(s.recentSeqOrder) > 64 {
			delete(s.recentSeq, s.recentSeqOrder[0])
			s.recentSeqOrder = s.recentSeqOrder[1:]
		}
		if s.lastSeq >= 0 {
			exp := uint16(s.lastSeq + 1)
			if p.seq != exp {
				s.SeqGaps++
			}
		}
		s.lastSeq = int(p.seq)
	}

	s.SenderPort = from.Port
	s.HasHeader = p.hasHeader
	s.Encoding = encodingName(p.encoding)
	s.Packets++
	s.Bytes += uint64(len(data))
	s.rateCount++
	var dt float64
	if !s.lastArr.IsZero() {
		dt = float64(now.Sub(s.lastArr).Microseconds()) / 1000
		if s.dtEMA == 0 {
			s.dtEMA = dt
		}
		s.dtEMA += (dt - s.dtEMA) * 0.05
		dev := dt - s.dtEMA
		if dev < 0 {
			dev = -dev
		}
		s.jitterEMA += (dev - s.jitterEMA) * 0.05
	}
	s.lastArr = now
	s.LastSeen = now
	if !p.checksumOK {
		s.ChecksumErrors++
	}
	if perr != nil {
		s.ParseErrors++
		s.LastError = perr.Error()
		return
	}
	if idv.SourceNumber != nil {
		s.SourceNumber = *idv.SourceNumber
	}
	if idv.Timing != nil && idv.Timing.SampleRate != nil && idv.Timing.SampleRate.Num > 0 {
		d := idv.Timing.SampleRate.Denom
		if d <= 0 {
			d = 1
		}
		s.Declared = idv.Timing.SampleRate.Num / d
	}
	s.SourceID = idv.SourceID
	if len(idv.Protocol.Version) > 0 {
		vs := make([]string, len(idv.Protocol.Version))
		for i, v := range idv.Protocol.Version {
			vs[i] = strconv.Itoa(v)
		}
		s.ProtoVersion = strings.Join(vs, ".")
	}
	if idv.Static != nil {
		var whole map[string]json.RawMessage
		if json.Unmarshal(js, &whole) == nil {
			s.LastStatic = whole["static"]
		}
		if n := deriveName(&idv); n != "" {
			s.Name = n
		}
	}

	meta, _ := json.Marshal(map[string]any{
		"seq": p.seq, "hdr": p.hasHeader, "enc": s.Encoding, "size": len(data),
		"ck": p.checksumOK, "dt": round3(dt), "seg": p.segOffset != 0 || !p.lastSeg,
	})
	he := histEntry{T: now.UnixMilli(), Meta: meta, S: json.RawMessage(js)}
	s.history = append(s.history, he)
	cut := 0
	for cut < len(s.history) && (len(s.history)-cut > historyMax || now.Sub(time.UnixMilli(s.history[cut].T)) > historyWindow) {
		cut++
	}
	if cut > 0 {
		s.history = append([]histEntry(nil), s.history[cut:]...)
	}
	if len(s.subs) > 0 {
		msg, _ := json.Marshal(he)
		for ch := range s.subs {
			select {
			case ch <- msg:
			default:
			}
		}
	}
}

func round3(f float64) float64 { return float64(int64(f*1000)) / 1000 }

func (r *Registry) reassemble(from *net.UDPAddr, p packetInfo, now time.Time) []byte {
	r.mu.Lock()
	defer r.mu.Unlock()
	key := from.String()
	s := r.sources["seg|"+key]
	if s == nil {
		s = &Source{segBuf: map[uint16]*segAsm{}}
		r.sources["seg|"+key] = s
	}
	a := s.segBuf[p.seq]
	if a == nil {
		a = &segAsm{parts: map[uint32][]byte{}, total: -1, t: now}
		s.segBuf[p.seq] = a
	}
	a.parts[p.segOffset] = append([]byte(nil), p.payload...)
	if p.lastSeg {
		a.total = int(p.segOffset) + len(p.payload)
	}
	for k, v := range s.segBuf {
		if now.Sub(v.t) > time.Second {
			delete(s.segBuf, k)
		}
	}
	if a.total < 0 {
		return nil
	}
	out := make([]byte, a.total)
	got := 0
	for off, b := range a.parts {
		if int(off)+len(b) <= a.total {
			copy(out[off:], b)
			got += len(b)
		}
	}
	if got < a.total {
		return nil
	}
	delete(s.segBuf, p.seq)
	return out
}

func (r *Registry) tick(now time.Time) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, s := range r.sources {
		el := now.Sub(s.rateT0).Seconds()
		if el >= 1 {
			s.Rate = float64(s.rateCount) / el
			s.rateCount = 0
			s.rateT0 = now
		}
		if now.Sub(s.LastSeen) > sourceTimeout {
			s.Rate = 0
		}
	}
}

func (r *Registry) Summaries(now time.Time) []SourceSummary {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := []SourceSummary{}
	for k, s := range r.sources {
		if strings.HasPrefix(k, "seg|") {
			continue
		}
		out = append(out, SourceSummary{
			Key: s.Key, IP: s.SenderIP, Port: s.SenderPort, SourceNumber: s.SourceNumber, SourceID: s.SourceID,
			Name: s.Name, Encoding: s.Encoding, HasHeader: s.HasHeader, Proto: s.ProtoVersion,
			Packets: s.Packets, Rate: round3(s.Rate), DeclaredRate: round3(s.Declared), UptimeMs: now.Sub(s.FirstSeen).Milliseconds(), DtMs: round3(s.dtEMA), JitterMs: round3(s.jitterEMA),
			ChecksumErrors: s.ChecksumErrors, ParseErrors: s.ParseErrors, SeqGaps: s.SeqGaps, Duplicates: s.Duplicates,
			AgeMs: now.Sub(s.LastSeen).Milliseconds(), Alive: now.Sub(s.LastSeen) < sourceTimeout, LastError: s.LastError,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].SourceNumber != out[j].SourceNumber {
			return out[i].SourceNumber < out[j].SourceNumber
		}
		return out[i].Key < out[j].Key
	})
	return out
}

func (r *Registry) Subscribe(key string) (chan []byte, []byte, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	s := r.sources[key]
	if s == nil {
		return nil, nil, false
	}
	ch := make(chan []byte, 512)
	s.subs[ch] = struct{}{}
	hist, _ := json.Marshal(map[string]any{"static": s.LastStatic, "samples": s.history})
	return ch, hist, true
}

func (r *Registry) Unsubscribe(key string, ch chan []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if s := r.sources[key]; s != nil {
		delete(s.subs, ch)
	}
}

func (r *Registry) Forget(key string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if s := r.sources[key]; s != nil && len(s.subs) == 0 {
		delete(r.sources, key)
	}
}

// ResetCounters zeroes the error/statistics counters of one source ("" = all).
func (r *Registry) ResetCounters(key string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for k, s := range r.sources {
		if key != "" && k != key {
			continue
		}
		s.Packets, s.Bytes = 0, 0
		s.ChecksumErrors, s.ParseErrors, s.SeqGaps, s.Duplicates = 0, 0, 0, 0
		s.LastError = ""
		s.jitterEMA = 0
	}
	if key == "" {
		r.stray, r.lastStray = 0, ""
	}
}

func (r *Registry) Clear() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for k, s := range r.sources {
		if len(s.subs) == 0 {
			delete(r.sources, k)
		}
	}
	r.stray = 0
	r.lastStray = ""
}

// ---------- UDP listener ----------

type ListenerStatus struct {
	Port       int      `json:"port"`
	Groups     string   `json:"groups"`
	Joined     int      `json:"joined"`
	JoinErrors int      `json:"joinErrors"`
	Interfaces []string `json:"interfaces"`
	Error      string   `json:"error"`
	Stray      uint64   `json:"stray"`
	LastStray  string   `json:"lastStray"`
}

type Listener struct {
	mu     sync.Mutex
	conn   *net.UDPConn
	status ListenerStatus
	reg    *Registry
	lo, hi int
	joined map[string]bool
}

func parseRange(s string) (int, int, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, -1, nil
	}
	a, b, found := strings.Cut(s, "-")
	lo, err := strconv.Atoi(strings.TrimSpace(a))
	if err != nil {
		return 0, 0, fmt.Errorf("invalid range")
	}
	hi := lo
	if found {
		if hi, err = strconv.Atoi(strings.TrimSpace(b)); err != nil {
			return 0, 0, fmt.Errorf("invalid range")
		}
	}
	if lo < 1 || hi > 255 || lo > hi {
		return 0, 0, fmt.Errorf("range out of bounds (1-255)")
	}
	return lo, hi, nil
}

func (l *Listener) Start(port int, groups string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.conn != nil {
		l.conn.Close()
		l.conn = nil
	}
	l.status = ListenerStatus{Port: port, Groups: groups}
	lo, hi, err := parseRange(groups)
	if err != nil {
		l.status.Error = err.Error()
		return err
	}
	conn, err := listenUDPReuse(port)
	if err != nil {
		l.status.Error = fmt.Sprintf("Cannot open UDP port %d: %v", port, err)
		return err
	}
	l.conn = conn
	l.lo, l.hi = lo, hi
	l.joined = map[string]bool{}
	l.syncLocked()
	go l.loop(conn)
	return nil
}

// syncLocked joins the multicast groups on every IPv4 interface that is up,
// including ones that appeared (cable plugged, DHCP finished) after startup.
func (l *Listener) syncLocked() {
	if l.conn == nil {
		return
	}
	present := map[string]string{}
	ifaces, _ := net.Interfaces()
	for _, ifc := range ifaces {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagMulticast == 0 {
			continue
		}
		addrs, _ := ifc.Addrs()
		for _, a := range addrs {
			ipn, ok := a.(*net.IPNet)
			if !ok || ipn.IP.To4() == nil {
				continue
			}
			present[ipn.IP.To4().String()] = ifc.Name
		}
	}
	// forget interfaces that vanished so they are re-joined if they come back
	for ip := range l.joined {
		if _, ok := present[ip]; !ok {
			delete(l.joined, ip)
		}
	}
	for ip := range present {
		if l.joined[ip] {
			continue
		}
		l.joined[ip] = true
		for n := l.lo; n <= l.hi; n++ {
			grp := net.IPv4(239, 135, 1, byte(n)).To4()
			if err := joinGroup(l.conn, grp, net.ParseIP(ip).To4()); err != nil {
				l.status.JoinErrors++
			} else {
				l.status.Joined++
			}
		}
	}
	l.status.Interfaces = nil
	for ip, name := range present {
		l.status.Interfaces = append(l.status.Interfaces, fmt.Sprintf("%s (%s)", ip, name))
	}
	sort.Strings(l.status.Interfaces)
}

func (l *Listener) Watch() {
	for range time.Tick(2 * time.Second) {
		l.mu.Lock()
		l.syncLocked()
		l.mu.Unlock()
	}
}

func (l *Listener) loop(conn *net.UDPConn) {
	buf := make([]byte, 65536)
	for {
		n, from, err := conn.ReadFromUDP(buf)
		if err != nil {
			if ne, ok := err.(net.Error); ok && ne.Timeout() {
				continue
			}
			// closed (restart) or fatal
			l.mu.Lock()
			if l.conn == conn {
				l.status.Error = err.Error()
			}
			l.mu.Unlock()
			return
		}
		pkt := make([]byte, n)
		copy(pkt, buf[:n])
		l.reg.Handle(pkt, from, time.Now())
	}
}

func (l *Listener) Status() ListenerStatus {
	l.mu.Lock()
	st := l.status
	l.mu.Unlock()
	l.reg.mu.Lock()
	st.Stray = l.reg.stray
	st.LastStray = l.reg.lastStray
	l.reg.mu.Unlock()
	return st
}
