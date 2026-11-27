#!/usr/bin/env python3
"""Bereitet ein Rohvideo fuer das Video Studio vor und macht den automatischen Rohschnitt.

Aufruf: prepare.py <rohvideo> <projektordner> [--musik datei] [--neu-schneiden]
Legt im Projektordner an: meta.json, proxy.mp4 (1080p, SDR, kurze GOP), voice.wav, music.wav,
words.json (Whisper, Wortzeiten), peaks.json (Tonwelle), edl.json (Schnittliste).
Nur Schnitt, kein Editieren: Pegel von Stimme und Musik bleiben unveraendert.
"""
import argparse, difflib, json, os, re, shutil, subprocess, sys
import numpy as np

HIER = os.path.dirname(os.path.abspath(__file__))
# Musikordner per Umgebungsvariable (VIDEO_STUDIO_MUSIK), Standard: ./musik neben diesem Skript
LONG_MUSIK_ORDNER = os.path.expanduser(os.environ.get("VIDEO_STUDIO_MUSIK", os.path.join(HIER, "musik")))
STANDARD_MUSIK = os.path.join(LONG_MUSIK_ORDNER, "reel.wav")
# YouTube (Long): je Kapitel eine Musik, Pegel original
LONG_MUSIK = {"hook": "hook.wav", "vorstellung": "vorstellung.wav", "infoteil": "infoteil.wav", "outro": "outro.wav"}
LONG_REGELN = {"Hook": "m_hook.wav", "Vorstellung": "m_vorstellung.wav", "Outro": "m_outro.wav", "*": "m_infoteil.wav"}

STILLE_DB = -35      # unter diesem Pegel gilt es als Pause
STILLE_MIN = 0.25    # kuerzeste Pause, die erkannt wird (s)
PAUSE_BEHALTEN = 0.35  # kuerzere Pausen bleiben im Satz drin (s)
FUELLWOERTER = {"äh", "ähm", "hm", "hmm", "öhm", "eh", "ehm", "mh"}
FARBEN = ["#6c7ee1", "#4f9fd1", "#9b6fd6", "#c9c64a", "#4fb3a1", "#d98b4a", "#d1648f", "#7fbf5a"]


def sh(cmd, **kw):
    return subprocess.run(cmd, check=True, capture_output=True, text=True, **kw)


def probe(path):
    out = sh(["ffprobe", "-v", "error", "-show_entries",
              "stream=index,codec_type,width,height,r_frame_rate,color_transfer:stream_side_data=rotation:format=duration",
              "-of", "json", path]).stdout
    d = json.loads(out)
    v = next(s for s in d["streams"] if s["codec_type"] == "video")
    rot = 0
    for sd in v.get("side_data_list", []) or []:
        if "rotation" in sd:
            rot = int(sd["rotation"])
    w, h = v["width"], v["height"]
    if abs(rot) in (90, 270):
        w, h = h, w
    num, den = v["r_frame_rate"].split("/")
    return {"width": w, "height": h, "fps": round(int(num) / int(den), 3),
            "duration": float(d["format"]["duration"]),
            "hdr": v.get("color_transfer") in ("arib-std-b67", "smpte2084")}


def proxy(src, dst, meta):
    """Vorschau in 1080p. HDR bleibt HDR (HLG, 10 bit): Safari zeigt es dann wie QuickTime das Original.
    (Die fruehere eigene Umrechnung nach SDR machte die Farben flacher.)"""
    if meta["height"] >= meta["width"]:
        scale = f"scale=-2:{min(1920, meta['height'])}:flags=bicubic"
    else:
        scale = f"scale={min(1920, meta['width'])}:-2:flags=bicubic"
    if meta["hdr"]:
        enc = ["-vf", f"{scale},format=p010le", "-c:v", "hevc_videotoolbox", "-profile:v", "main10", "-b:v", "14M",
               "-tag:v", "hvc1", "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc"]
    else:
        enc = ["-vf", f"{scale},format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20"]
    sh(["nice", "-n", "10", "ffmpeg", "-nostdin", "-v", "error", "-y", "-i", src, "-an", *enc,
        "-g", "10", "-movflags", "+faststart", dst])


def transkript(voice, ordner):
    ziel = os.path.join(ordner, "words.json")
    if os.path.exists(ziel):
        return json.load(open(ziel))
    tmp = os.path.join(ordner, "_whisper")
    os.makedirs(tmp, exist_ok=True)
    mono = os.path.join(tmp, "v16.wav")
    sh(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", voice, "-ac", "1", "-ar", "16000", mono])
    sh(["mlx_whisper", mono, "--model", "mlx-community/whisper-large-v3-turbo", "--language", "de",
        "--word-timestamps", "True", "--output-format", "json", "--output-dir", tmp])
    d = json.load(open(os.path.join(tmp, "v16.json")))
    words = []
    for s in d["segments"]:
        for w in s.get("words", []):
            t = w["word"].strip()
            if t.startswith("-") and words:  # "Start -up" zusammenfuehren
                words[-1]["w"] += t
                words[-1]["e"] = round(w["end"], 3)
                continue
            words.append({"w": t, "s": round(w["start"], 3), "e": round(w["end"], 3)})
    json.dump(words, open(ziel, "w"), ensure_ascii=False, indent=0)
    shutil.rmtree(tmp, ignore_errors=True)
    return words


def lade_mono(voice, sr=8000):
    raw = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", voice, "-ac", "1", "-ar", str(sr),
                          "-f", "f32le", "-"], check=True, capture_output=True).stdout
    return np.frombuffer(raw, dtype=np.float32), sr


def peaks(y, sr, ordner, pro_s=100):
    hop = sr // pro_s
    n = len(y) // hop
    p = np.abs(y[: n * hop]).reshape(n, hop).max(axis=1)
    m = p.max() or 1
    json.dump({"pro_s": pro_s, "p": [int(v) for v in np.round(p / m * 255)]},
              open(os.path.join(ordner, "peaks.json"), "w"))


def sprachbereiche(y, sr):
    """Bereiche ueber der Pausenschwelle, in 10-ms-Schritten."""
    hop = sr // 100
    n = len(y) // hop
    rms = np.sqrt((y[: n * hop].reshape(n, hop) ** 2).mean(axis=1) + 1e-12)
    db = 20 * np.log10(rms)
    laut = db > STILLE_DB
    bereiche, start = [], None
    for i, l in enumerate(laut):
        if l and start is None:
            start = i
        if not l and start is not None:
            bereiche.append([start / 100, i / 100]); start = None
    if start is not None:
        bereiche.append([start / 100, n / 100])
    # kurze Pausen fuellen
    zus = []
    for b in bereiche:
        if zus and b[0] - zus[-1][1] < STILLE_MIN:
            zus[-1][1] = b[1]
        else:
            zus.append(b)
    return zus


def norm(t):
    return re.sub(r"[^\wäöüß]", "", t.lower())


def rohschnitt(words, bereiche):
    # Woerter den Bereichen zuordnen (Whisper verschmiert manchmal Woerter ueber Stille)
    for w in words:
        mid = (w["s"] + w["e"]) / 2
        best = min(range(len(bereiche)), key=lambda i: 0 if bereiche[i][0] <= mid <= bereiche[i][1]
                   else min(abs(bereiche[i][0] - mid), abs(bereiche[i][1] - mid)))
        w["_b"] = best
    phrasen = []
    for i, b in enumerate(bereiche):
        ws = [w for w in words if w["_b"] == i]
        inhalt = [w for w in ws if norm(w["w"]) not in FUELLWOERTER]
        if not inhalt:
            continue  # Raeuspern, Atmen, Geraeusch, nur Fuellwoerter
        if phrasen and b[0] - phrasen[-1]["out"] < PAUSE_BEHALTEN:
            phrasen[-1]["out"] = b[1]; phrasen[-1]["w"] += ws
        else:
            phrasen.append({"in": b[0], "out": b[1], "w": ws})
    # Saetze bilden: Phrase endet mit Satzzeichen, sonst mit der naechsten zusammen betrachten
    for p in phrasen:
        p["text"] = " ".join(w["w"] for w in p["w"])
        p["key"] = [norm(w["w"]) for w in p["w"]][:6]
    # Doppelte Anlaeufe: der letzte gewinnt
    for i, p in enumerate(phrasen):
        for q in phrasen[i + 1: i + 4]:
            if len(p["key"]) >= 3 and difflib.SequenceMatcher(None, p["key"], q["key"]).ratio() >= 0.6:
                p["anlauf_verworfen"] = q["text"]
                break
    clips, verworfen = [], []
    for p in phrasen:
        if "anlauf_verworfen" in p:
            verworfen.append({"in": p["in"], "out": p["out"], "text": p["text"], "grund": "frueherer Anlauf"})
            continue
        clips.append({"in": round(p["in"], 3), "out": round(p["out"], 3), "text": p["text"]})
    return clips, verworfen


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("roh"); ap.add_argument("ordner")
    ap.add_argument("--musik", default=STANDARD_MUSIK)
    ap.add_argument("--neu-schneiden", action="store_true")
    ap.add_argument("--long", action="store_true", help="YouTube: Musik je Kapitel (Hook, Vorstellung, Infoteil je Punkt, Outro)")
    a = ap.parse_args()
    o = os.path.abspath(os.path.expanduser(a.ordner)); os.makedirs(o, exist_ok=True)
    roh = os.path.abspath(os.path.expanduser(a.roh))
    meta = probe(roh); meta["roh"] = roh
    json.dump(meta, open(os.path.join(o, "meta.json"), "w"), indent=1)
    print("Technik:", meta, flush=True)

    voice = os.path.join(o, "voice.wav")
    if not os.path.exists(voice):
        sh(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", roh, "-map", "0:a:0", "-ar", "48000", "-ac", "2",
            "-c:a", "pcm_s16le", voice])
    if a.long:
        for rolle, name in LONG_MUSIK.items():
            ziel = os.path.join(o, f"m_{rolle}.wav")
            if not os.path.exists(ziel):
                shutil.copy(os.path.join(LONG_MUSIK_ORDNER, name), ziel)  # Pegel bleibt exakt wie geliefert
    elif a.musik and os.path.exists(a.musik) and not os.path.exists(os.path.join(o, "music.wav")):
        shutil.copy(a.musik, os.path.join(o, "music.wav"))  # Pegel bleibt exakt wie geliefert
    if not os.path.exists(os.path.join(o, "proxy.mp4")):
        print("Proxy wird gebaut ...", flush=True)
        proxy(roh, os.path.join(o, "proxy.mp4"), meta)
    words = transkript(voice, o)
    y, sr = lade_mono(voice)
    peaks(y, sr, o)

    edl_pfad = os.path.join(o, "edl.json")
    if os.path.exists(edl_pfad) and not a.neu_schneiden:
        print("edl.json existiert, Schnitt bleibt."); return
    clips, verworfen = rohschnitt(words, sprachbereiche(y, sr))
    for i, c in enumerate(clips):
        c["id"] = f"c{i + 1}"; c["kapitel"] = 0
    edl = {"version": 1, "fps": meta["fps"], "dauer_quelle": meta["duration"], "luft_ms": 80,
           "luft_links_ms": None, "luft_rechts_ms": None,
           "musik": ({"regeln": LONG_REGELN, "an": True, "gain_db": 0.0} if a.long else
                     {"datei": "music.wav" if os.path.exists(os.path.join(o, "music.wav")) else None,
                      "an": True, "offset": 0.0, "gain_db": 0.0}),
           "kapitel": [{"name": "Video", "farbe": FARBEN[0]}],
           "clips": clips, "verworfen_auto": verworfen, "status": "entwurf"}
    json.dump(edl, open(edl_pfad, "w"), ensure_ascii=False, indent=1)
    vorher = meta["duration"]; nachher = sum(c["out"] - c["in"] + 0.16 for c in clips)
    print(f"Rohschnitt: {len(clips)} Clips, {vorher:.1f} s auf ca. {nachher:.1f} s")
    for v in verworfen:
        print(f"  verworfen {v['in']:.2f} bis {v['out']:.2f} ({v['grund']}): {v['text']}")


if __name__ == "__main__":
    main()
