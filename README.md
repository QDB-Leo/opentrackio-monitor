# OpenTrackIO Monitor

A small Windows tool to inspect [OpenTrackIO](https://ris-pub.smpte.org/ris-osvp-metadata-camdkit/) camera-tracking streams on the network — in the spirit of an Art-Net monitor.

- **Sources** (left): every OpenTrackIO sender seen on the network (multicast 239.135.1.x and unicast, UDP 55555), with rate, encoding (JSON/CBOR), protocol version, checksum / decode errors, lost sequence numbers and rate warnings (packet rate vs `timing.sampleRate`).
- **Inspector** (centre): quick panel for the camera transform (position / rotation) and lens (focus / iris / zoom × physical / normalized / raw encoder), full field tree with filter, raw JSON view, UDP packet info. Fields that only refresh every 2nd (3rd…) packet are flagged.
- **3D view**: camera with its frustum and trail, composed from `transforms` (Z up, +Y forward, pan/tilt/roll intrinsic ZXY).
- **Graph**: plot any numeric value (lanes or overlay, 5–60 s), hover to read values.
- Capture the current frame as `.json`, record the stream as `.jsonl`.

Single self-contained executable (Go, no dependencies), the UI is embedded and opens in an Edge/Chrome app window.

## Build

```
GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "-H windowsgui -s -w" -o "OpenTrackIO Monitor.exe" .
```

Command line: `-port 55555 -groups 1-200 -http 47555 -nobrowser -noexit`

## Test without a tracker

```
python tools/sim.py
```

Sends 4 test sources (JSON, CBOR, a 50 Hz stream with lens data at 25 Hz, a unicast stream declaring 60 Hz but sending 30 Hz).
