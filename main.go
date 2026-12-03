package main

import (
	"embed"
	"encoding/json"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const appVersion = "1.0.0"

//go:embed web
var webFS embed.FS

var (
	reg      = NewRegistry()
	lst      = &Listener{reg: reg}
	uiConns  atomic.Int64
	lastSeen atomic.Int64
)

func sseHeaders(w http.ResponseWriter) (http.Flusher, bool) {
	fl, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming not supported", 500)
		return nil, false
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	return fl, true
}

func handleSources(w http.ResponseWriter, r *http.Request) {
	fl, ok := sseHeaders(w)
	if !ok {
		return
	}
	uiConns.Add(1)
	defer func() { uiConns.Add(-1); lastSeen.Store(time.Now().UnixMilli()) }()
	t := time.NewTicker(250 * time.Millisecond)
	defer t.Stop()
	for {
		now := time.Now()
		b, _ := json.Marshal(map[string]any{
			"sources": reg.Summaries(now), "listener": lst.Status(), "version": appVersion,
		})
		if _, err := fmt.Fprintf(w, "data: %s\n\n", b); err != nil {
			return
		}
		fl.Flush()
		select {
		case <-r.Context().Done():
			return
		case <-t.C:
		}
	}
}

func handleStream(w http.ResponseWriter, r *http.Request) {
	key := r.URL.Query().Get("key")
	ch, hist, ok := reg.Subscribe(key)
	if !ok {
		http.Error(w, "unknown source", 404)
		return
	}
	defer reg.Unsubscribe(key, ch)
	fl, ok := sseHeaders(w)
	if !ok {
		return
	}
	fmt.Fprintf(w, "event: history\ndata: %s\n\n", hist)
	fl.Flush()
	ka := time.NewTicker(5 * time.Second)
	defer ka.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case m := <-ch:
			if _, err := fmt.Fprintf(w, "data: %s\n\n", m); err != nil {
				return
			}
			// batch whatever is already queued before flushing
			for n := len(ch); n > 0; n-- {
				fmt.Fprintf(w, "data: %s\n\n", <-ch)
			}
			fl.Flush()
		case <-ka.C:
			fmt.Fprint(w, ": ka\n\n")
			fl.Flush()
		}
	}
}

func handleConfig(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST", 405)
		return
	}
	var c struct {
		Port   int    `json:"port"`
		Groups string `json:"groups"`
	}
	if err := json.NewDecoder(r.Body).Decode(&c); err != nil || c.Port < 1 || c.Port > 65535 {
		http.Error(w, "invalid configuration", 400)
		return
	}
	reg.Clear()
	if err := lst.Start(c.Port, c.Groups); err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	w.WriteHeader(204)
}

func main() {
	port := flag.Int("port", defaultUDPPort, "OpenTrackIO UDP port")
	groups := flag.String("groups", "1-200", "multicast source numbers to join (e.g. 1-200, 14)")
	httpPort := flag.Int("http", 47555, "local web UI port")
	noBrowser := flag.Bool("nobrowser", false, "do not open the window")
	noExit := flag.Bool("noexit", false, "keep running when the window is closed")
	flag.Parse()

	// Single instance: if a monitor is already running, just reopen its window.
	cl := http.Client{Timeout: 400 * time.Millisecond}
	for p := *httpPort; p < *httpPort+20; p++ {
		u := "http://127.0.0.1:" + strconv.Itoa(p) + "/"
		if r, err := cl.Get(u + "api/ping"); err == nil {
			b := make([]byte, 32)
			n, _ := r.Body.Read(b)
			r.Body.Close()
			if string(b[:n]) == "otio-monitor" {
				if !*noBrowser {
					openAppWindow(u)
				}
				return
			}
		}
	}

	if err := lst.Start(*port, *groups); err != nil {
		log.Printf("listener : %v", err)
	}
	go lst.Watch()

	go func() {
		t := time.NewTicker(500 * time.Millisecond)
		for now := range t.C {
			reg.tick(now)
		}
	}()

	sub, _ := fs.Sub(webFS, "web")
	mux := http.NewServeMux()
	mux.Handle("/", http.FileServer(http.FS(sub)))
	mux.HandleFunc("/api/sources", handleSources)
	mux.HandleFunc("/api/stream", handleStream)
	mux.HandleFunc("/api/config", handleConfig)
	mux.HandleFunc("/api/ping", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("otio-monitor")) })
	mux.HandleFunc("/api/reset", func(w http.ResponseWriter, r *http.Request) {
		reg.ResetCounters(r.URL.Query().Get("key"))
		w.WriteHeader(204)
	})
	mux.HandleFunc("/api/clear", func(w http.ResponseWriter, r *http.Request) { reg.Clear(); w.WriteHeader(204) })
	mux.HandleFunc("/api/forget", func(w http.ResponseWriter, r *http.Request) {
		reg.Forget(r.URL.Query().Get("key"))
		w.WriteHeader(204)
	})

	var ln net.Listener
	var err error
	for p := *httpPort; p < *httpPort+20; p++ {
		if ln, err = net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(p)); err == nil {
			break
		}
	}
	if err != nil {
		fatalBox("OpenTrackIO Monitor", "Cannot open the local UI: "+err.Error())
		os.Exit(1)
	}
	url := "http://" + ln.Addr().String() + "/"
	log.Printf("OpenTrackIO Monitor %s — %s", appVersion, url)

	if !*noBrowser {
		openAppWindow(url)
	}
	if !*noExit && !*noBrowser {
		go func() {
			start := time.Now()
			for range time.Tick(time.Second) {
				if uiConns.Load() > 0 {
					continue
				}
				ls := lastSeen.Load()
				if ls == 0 {
					if time.Since(start) > 2*time.Minute {
						os.Exit(0)
					}
					continue
				}
				if time.Since(time.UnixMilli(ls)) > 8*time.Second {
					os.Exit(0)
				}
			}
		}()
	}
	if err := http.Serve(ln, localOnly(ln.Addr().(*net.TCPAddr).Port, mux)); err != nil {
		fatalBox("OpenTrackIO Monitor", err.Error())
	}
}

// localOnly rejects requests that do not come from the app's own window:
// a wrong Host header (DNS rebinding) or a state-changing request from another site's page.
func localOnly(port int, next http.Handler) http.Handler {
	p := strconv.Itoa(port)
	hosts := map[string]bool{"127.0.0.1:" + p: true, "localhost:" + p: true}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !hosts[r.Host] {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if o := r.Header.Get("Origin"); o != "" && !hosts[strings.TrimPrefix(o, "http://")] {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Header.Get("Origin") == "" &&
			r.Header.Get("Sec-Fetch-Site") != "" && r.Header.Get("Sec-Fetch-Site") != "same-origin" {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}
