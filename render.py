#!/usr/bin/env python3
"""Exportiert NUR den Schnitt aus der Original-Datei (keine Effekte).

Aufruf: render.py <projektordner>
Video in Originalaufloesung und Originalfarbe (HDR bleibt HDR), Stimme unveraendert,
20 ms Blende an jedem Schnitt, Musik im gelieferten Pegel (amix ohne Normalisierung).
Ausgabe: <projektordner>/schnitt.mp4
"""
import json, os, subprocess, sys

o = os.path.abspath(sys.argv[1])
edl = json.load(open(os.path.join(o, "edl.json")))
meta = json.load(open(os.path.join(o, "meta.json")))
roh = meta["roh"]


def luft(edl):
    basis = edl.get("luft_ms", 80) / 1000
    l = edl.get("luft_links_ms"); r = edl.get("luft_rechts_ms")
    return (basis if l is None else l / 1000), (basis if r is None else r / 1000)


ll, lr = luft(edl)
dauer = meta["duration"]
teile = []
for c in edl["clips"]:
    a = max(0.0, c["in"] - ll); b = min(dauer, c["out"] + lr)
    if b - a > 0.05:
        teile.append((a, b))

cmd = ["ffmpeg", "-nostdin", "-v", "error", "-stats", "-y"]
for a, b in teile:
    cmd += ["-ss", f"{a:.3f}", "-t", f"{b - a:.3f}", "-i", roh]
filt = []
for i, (a, b) in enumerate(teile):
    d = b - a
    filt.append(f"[{i}:v:0]setpts=PTS-STARTPTS[v{i}]")
    filt.append(f"[{i}:a:0]aresample=48000,asetpts=PTS-STARTPTS,afade=t=in:d=0.02,"
                f"afade=t=out:st={max(0, d - 0.02):.3f}:d=0.02[a{i}]")
n = len(teile)
filt.append("".join(f"[v{i}][a{i}]" for i in range(n)) + f"concat=n={n}:v=1:a=1[v][stimme]")
gesamt = sum(b - a for a, b in teile)


def musik_plan():
    """Wie im Studio: eine Datei fuer alles (Short) oder je Kapitelabschnitt eine Datei, jeweils von vorne, in Schleife."""
    m = edl.get("musik") or {}
    if m.get("an") is False:
        return []
    if not m.get("regeln"):
        return [(m["datei"], gesamt, m.get("offset", 0.0), False)] if m.get("datei") else []
    plan, t = [], 0.0
    for c, (a, b) in zip(edl["clips"], teile):
        name = (edl["kapitel"][c.get("kapitel", 0)] or {}).get("name", "")
        datei = m["regeln"].get(name) or m["regeln"].get("*")
        if plan and plan[-1][4] == c.get("kapitel", 0):
            plan[-1][1] += b - a
        else:
            plan.append([datei, b - a, 0.0, True, c.get("kapitel", 0)])
    return [(d, dur, off, loop) for d, dur, off, loop, _ in plan if d]


plan = musik_plan()
if plan:
    g = 10 ** ((edl.get("musik") or {}).get("gain_db", 0) / 20)
    stuecke = []
    for j, (datei, dur, off, loop) in enumerate(plan):
        k = n + j
        cmd += (["-stream_loop", "-1"] if loop else []) + ["-ss", f"{off:.3f}", "-i", os.path.join(o, datei)]
        filt.append(f"[{k}:a:0]aresample=48000,aformat=channel_layouts=stereo,atrim=0:{dur:.3f},asetpts=PTS-STARTPTS[m{j}]")
        stuecke.append(f"[m{j}]")
    filt.append("".join(stuecke) + f"concat=n={len(stuecke)}:v=0:a=1,volume={g:.4f}[m]")
    filt.append("[stimme][m]amix=inputs=2:duration=first:normalize=0[a]")
else:
    filt.append("[stimme]anull[a]")

ziel = os.path.join(o, "schnitt.mp4")
cmd += ["-filter_complex", ";".join(filt), "-map", "[v]", "-map", "[a]"]
if meta.get("hdr"):
    # Hardware-Encoder des Mac: x265 schaffte in 4K nur 0,3 Bilder pro Sekunde
    cmd += ["-c:v", "hevc_videotoolbox", "-profile:v", "main10", "-pix_fmt", "p010le", "-b:v", "45M",
            "-tag:v", "hvc1", "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc"]
else:
    cmd += ["-c:v", "libx264", "-crf", "12", "-preset", "slow", "-pix_fmt", "yuv420p"]
cmd += ["-threads", "4", "-c:a", "aac", "-b:a", "320k", "-ar", "48000", "-movflags", "+faststart", ziel]
print(f"{n} Teile, {gesamt:.2f} s", flush=True)
subprocess.run(cmd, check=True)
edl = json.load(open(os.path.join(o, "edl.json")))
edl["status"] = "gerendert"; edl["version"] = edl.get("version", 0) + 1
json.dump(edl, open(os.path.join(o, "edl.json"), "w"), ensure_ascii=False, indent=1)
print(f"FERTIG: {ziel}", flush=True)
