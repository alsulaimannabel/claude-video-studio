#!/usr/bin/env python3
"""Video Studio Server. Aufruf: server.py <projektordner> [--port 4747]

Liefert die Oberflaeche (web/) und die Projektdateien (mit Range fuer Safari),
speichert Schnittliste, Marker und Chat als Dateien im Projektordner.
Claude liest edl.json, marker.json und chat.json direkt und schreibt Aenderungen zurueck.
"""
import argparse, json, os, subprocess, sys, threading, time
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from urllib.parse import urlparse

HIER = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(HIER, "web")
LOCK = threading.Lock()
TYPEN = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
         ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
         ".mp4": "video/mp4", ".wav": "audio/wav", ".md": "text/plain; charset=utf-8"}


def lies(pfad, standard):
    try:
        return json.load(open(pfad))
    except Exception:
        return standard


def schreib(pfad, daten):
    tmp = pfad + ".tmp"
    json.dump(daten, open(tmp, "w"), ensure_ascii=False, indent=1)
    os.replace(tmp, pfad)


class H(SimpleHTTPRequestHandler):
    projekt = None

    def log_message(self, *a):
        pass

    def p(self, name):
        return os.path.join(self.projekt, name)

    def json_out(self, daten, code=200):
        b = json.dumps(daten, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(b)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers(); self.wfile.write(b)

    def datei(self, pfad):
        if not os.path.isfile(pfad):
            self.send_error(404); return
        groesse = os.path.getsize(pfad)
        typ = TYPEN.get(os.path.splitext(pfad)[1], "application/octet-stream")
        rng = self.headers.get("Range")
        start, ende = 0, groesse - 1
        if rng and rng.startswith("bytes="):
            a, _, b = rng[6:].partition("-")
            if a:
                start = int(a); ende = int(b) if b else groesse - 1
            else:
                start = groesse - int(b)
            ende = min(ende, groesse - 1)
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{ende}/{groesse}")
        else:
            self.send_response(200)
        laenge = ende - start + 1
        self.send_header("Content-Type", typ)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(laenge))
        # nie zwischenspeichern: alle Projekte nutzen dieselben Dateinamen (voice.wav, proxy.mp4),
        # sonst spielt der Browser den Ton eines frueheren Projekts (Fehler vom 27.11.2026)
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        with open(pfad, "rb") as f:
            f.seek(start); rest = laenge
            try:
                while rest > 0:
                    chunk = f.read(min(1 << 20, rest))
                    if not chunk:
                        break
                    self.wfile.write(chunk); rest -= len(chunk)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def do_GET(self):
        pfad = urlparse(self.path).path
        if pfad == "/":
            return self.datei(os.path.join(WEB, "index.html"))
        if pfad.startswith("/web/"):
            return self.datei(os.path.join(WEB, os.path.basename(pfad)))
        if pfad.startswith("/p/"):
            return self.datei(self.p(os.path.basename(pfad)))
        if pfad == "/api/state":
            render = None
            if os.path.exists(self.p("render.log")):
                render = open(self.p("render.log")).read()[-600:]
            return self.json_out({
                "edl": lies(self.p("edl.json"), {}),
                "marker": lies(self.p("marker.json"), []),
                "chat": lies(self.p("chat.json"), []),
                "meta": lies(self.p("meta.json"), {}),
                "render": render,
                "projekt": os.path.basename(os.path.dirname(self.projekt.rstrip("/"))) or self.projekt})
        self.send_error(404)

    def do_POST(self):
        pfad = urlparse(self.path).path
        n = int(self.headers.get("Content-Length", 0))
        daten = json.loads(self.rfile.read(n) or b"{}")
        with LOCK:
            if pfad == "/api/edl":
                alt = lies(self.p("edl.json"), {})
                daten["version"] = alt.get("version", 0) + 1
                schreib(self.p("edl.json"), daten)
                return self.json_out({"version": daten["version"]})
            if pfad == "/api/marker":
                schreib(self.p("marker.json"), daten)
                return self.json_out({"ok": True})
            if pfad == "/api/chat":
                chat = lies(self.p("chat.json"), [])
                daten["zeit"] = time.strftime("%Y-%m-%d %H:%M:%S"); daten["von"] = "user"; daten["erledigt"] = False
                chat.append(daten); schreib(self.p("chat.json"), chat)
                return self.json_out({"ok": True})
            if pfad == "/api/aktion":
                edl = lies(self.p("edl.json"), {})
                if daten.get("aktion") == "weitergeben":
                    edl["status"] = "weitergegeben"
                elif daten.get("aktion") == "rendern":
                    edl["status"] = "rendern"
                    open(self.p("render.log"), "w").write("Render gestartet ...\n")
                    subprocess.Popen(["nice", "-n", "10", sys.executable, os.path.join(HIER, "render.py"), self.projekt],
                                     stdout=open(self.p("render.log"), "a"), stderr=subprocess.STDOUT)
                edl["version"] = edl.get("version", 0) + 1
                schreib(self.p("edl.json"), edl)
                return self.json_out({"ok": True, "status": edl["status"]})
        self.send_error(404)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("projekt"); ap.add_argument("--port", type=int, default=4747)
    a = ap.parse_args()
    H.projekt = os.path.abspath(os.path.expanduser(a.projekt))
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), H)
    print(f"Video Studio: http://localhost:{a.port}  Projekt: {H.projekt}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
