"""OpenTrackIO simulator: several multicast/unicast sources to test the monitor."""
import json, math, socket, struct, sys, time, uuid
try:
    import cbor2
except ImportError:
    cbor2 = None

def fletcher16(b):
    s1 = s2 = 0
    for x in b:
        s1 = (s1 + x) % 256; s2 = (s2 + s1) % 256
    return (s2 << 8) | s1

def packet(payload, seq, enc=1, corrupt=False):
    hdr = b"OTrk" + bytes([0, enc]) + struct.pack("!HIH", seq & 0xFFFF, 0, 0x8000 | len(payload))
    ck = fletcher16(hdr + payload) ^ (0x1234 if corrupt else 0)
    return hdr + struct.pack("!H", ck) + payload

class Src:
    def __init__(self, num, name, fps, full, enc=1, dest=None, declared=None, lens_div=1):
        self.num, self.name, self.fps, self.full, self.enc = num, name, fps, full, enc
        self.declared, self.lens_div = declared or fps, lens_div
        self.id = "urn:uuid:" + str(uuid.uuid4()); self.seq = 0; self.frame = 0
        self.dest = dest or (f"239.135.1.{num}", 55555)
        self.next = time.time()
    def sample(self, t):
        f = self.frame
        s = {
            "protocol": {"name": "OpenTrackIO", "version": [1, 0, 1]},
            "sampleId": "urn:uuid:" + str(uuid.uuid4()), "sourceId": self.id, "sourceNumber": self.num,
            "tracker": {"status": "Optical Good", "recording": False, "slate": "A101_A_4"},
            "timing": {"mode": "internal", "sampleRate": {"num": self.declared, "denom": 1}, "sequenceNumber": f,
                       "timecode": {"hours": 10, "minutes": 2, "seconds": (f // self.fps) % 60, "frames": f % self.fps,
                                    "frameRate": {"num": self.fps, "denom": 1}}},
            "transforms": [{"id": "Camera",
                "translation": {"x": 1.2 + 0.4 * math.sin(t * 0.7), "y": -0.3 + 0.1 * math.cos(t * 0.5), "z": 1.6 + 0.02 * math.sin(t * 3)},
                "rotation": {"pan": 25 * math.sin(t * 0.4), "tilt": -4 + 2 * math.sin(t * 0.9), "roll": 0.2 * math.sin(t * 2.1)}}],
            "lens": {"focusDistance": 0.0, "pinholeFocalLength": 24.3, "fStop": 2.8},
        }
        if self.num == 2:
            s["transforms"] = [
                {"id": "Dolly", "translation": {"x": 3 * math.sin(t * 0.25), "y": -4 + 1.5 * math.cos(t * 0.25), "z": 0.0}, "rotation": {"pan": 15 * math.sin(t * 0.25), "tilt": 0, "roll": 0}},
                {"id": "Camera", "translation": {"x": 0.0, "y": 0.3, "z": 1.5 + 0.3 * math.sin(t * 0.6)}, "rotation": {"pan": 20 * math.sin(t * 0.5), "tilt": -6 + 4 * math.sin(t * 0.7), "roll": 3 * math.sin(t * 0.9)}}]
        if self.full and f % self.lens_div and getattr(self, "lens_cache", None):
            s["lens"] = self.lens_cache  # lens data only refreshed every lens_div frames
        elif self.full:
            tl = t
            fn = 0.5 + 0.45 * math.sin(tl * 0.8)
            s["lens"] = {"focusDistance": round(0.5 + 9.5 * fn ** 2, 4), "encoders": {"focus": round(fn, 5), "iris": 0.31, "zoom": round(0.5 + 0.3 * math.sin(t * 0.3), 5)},
                         "rawEncoders": {"focus": int(fn * 65535), "iris": 20316, "zoom": int((0.5 + 0.3 * math.sin(t * 0.3)) * 65535)},
                         "pinholeFocalLength": round(35 + 20 * math.sin(t * 0.3), 3), "fStop": 2.8, "tStop": 3.0,
                         "entrancePupilOffset": 0.112, "distortion": [{"radial": [-0.021, 0.004], "tangential": [0.0, 0.0], "overscan": 1.02}]}
            self.lens_cache = s["lens"]
        if f % self.fps == 0:
            s["static"] = {"camera": {"make": "Sony" if not self.full else "ARRI", "model": "VENICE 2" if not self.full else "ALEXA 35",
                                      "label": self.name, "activeSensorPhysicalDimensions": {"width": 36.0, "height": 24.0}},
                           "tracker": {"make": "Sony", "model": "OCELLUS" if not self.full else "Demo"},
                           "lens": {"make": "Fujinon", "model": "Premista 28-100"}}
        return s
    def send(self, sock, t, corrupt=False):
        s = self.sample(t)
        enc = self.enc if (self.enc != 2 or cbor2) else 1  # no cbor2 installed: send JSON, flagged as JSON
        payload = cbor2.dumps(s) if enc == 2 else json.dumps(s, separators=(",", ":")).encode()
        sock.sendto(packet(payload, self.seq, enc, corrupt), self.dest)
        self.seq += 1; self.frame += 1

def main():
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 1)
    sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_LOOP, 1)
    srcs = [Src(1, "OCELLUS A-cam", 25, False), Src(2, "Demo B-cam", 50, True, lens_div=2),
            Src(3, "CBOR B-cam", 24, True, enc=2), Src(14, "Unicast C-cam", 30, True, dest=("127.0.0.1", 55555), declared=60)]
    if cbor2 is None:
        print("cbor2 not installed (pip install cbor2): the CBOR test source will send JSON instead.")
    t0 = time.time(); n = 0
    dur = float(sys.argv[1]) if len(sys.argv) > 1 else 1e9
    while time.time() - t0 < dur:
        now = time.time()
        for s in srcs:
            if now >= s.next:
                n += 1
                s.send(sock, now - t0, corrupt=(s.num == 3 and n % 211 == 0))
                if s.num == 2 and s.frame % 300 == 0: s.seq += 2  # simulated loss
                s.next += 1 / s.fps
        time.sleep(0.001)

main()
