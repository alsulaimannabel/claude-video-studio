// Video Studio: Rohschnitt ansehen und anpassen. Die Schnittliste (edl.json) ist die einzige Wahrheit.
'use strict';
const $ = (id) => document.getElementById(id);
const FARBEN = ['#6c7ee1', '#4f9fd1', '#9b6fd6', '#c9c64a', '#4fb3a1', '#d98b4a', '#d1648f', '#7fbf5a'];

let edl = null, meta = {}, words = [], peaks = null, marker = [], chat = [];
let sel = -1, kopf = 0, spielt = false, zoom = 60, scrollX = 0;
let undoStapel = [], redoStapel = [], ziehen = null, speicherTimer = null, ungespeichert = false;
let vids = [], aktiv = 0, musikBufs = {};
let ctx = null, stimmeBuf = null, musikBuf = null, knoten = [], start0 = 0, startT = 0, musikAn = true;

// ---------- Zeit und Layout ----------
const fps = () => (edl && edl.fps) || 30;
const fmt = (t) => {
  t = Math.max(0, t); const m = Math.floor(t / 60), s = Math.floor(t % 60), f = Math.floor((t % 1) * 100);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(f).padStart(2, '0')}`;
};
// Musik: entweder eine Datei fuer alles (Short) oder je Kapitel (Long: Regeln Kapitelname -> Datei, '*' fuer alle anderen).
// Jeder Kapitelabschnitt startet seine Musik von vorne, laeuft sie aus, beginnt sie wieder (Schleife). Pegel immer original.
function musikPlan() {
  const m = edl.musik || {}; if (m.an === false) return [];
  const L = layout(); if (!L.length) return [];
  if (!m.regeln) return m.datei ? [{ datei: m.datei, t0: 0, t1: L[L.length - 1].t1, offset: m.offset || 0, schleife: false }] : [];
  const plan = [];
  for (const x of L) {
    const name = (edl.kapitel[x.c.kapitel] || {}).name || '';
    const datei = m.regeln[name] || m.regeln['*'];
    const letzt = plan[plan.length - 1];
    if (letzt && letzt.k === x.c.kapitel) letzt.t1 = x.t1;
    else plan.push({ k: x.c.kapitel, datei, t0: x.t0, t1: x.t1, offset: 0, schleife: true });
  }
  return plan.filter((p) => p.datei);
}
function luft() {
  const b = (edl.luft_ms ?? 80) / 1000;
  return [edl.luft_links_ms == null ? b : edl.luft_links_ms / 1000, edl.luft_rechts_ms == null ? b : edl.luft_rechts_ms / 1000];
}
function layout() {
  const [ll, lr] = luft(); const dur = meta.duration || edl.dauer_quelle || 1e9; let t = 0;
  return edl.clips.map((c, i) => {
    const a = Math.max(0, c.in - (c.nL ? 0 : ll)), b = Math.min(dur, c.out + (c.nR ? 0 : lr));
    const L = { i, c, a, b, t0: t, t1: t + Math.max(0, b - a) }; t = L.t1; return L;
  });
}
const gesamt = () => { const L = layout(); return L.length ? L[L.length - 1].t1 : 0; };
function clipBei(t, L = layout()) {
  for (const x of L) if (t >= x.t0 && t < x.t1) return x;
  return L.length && t >= L[L.length - 1].t1 - 1e-6 ? L[L.length - 1] : null;
}
const tZuQuelle = (t) => { const x = clipBei(t); return x ? x.a + (t - x.t0) : 0; };
function quelleZuT(s) { for (const x of layout()) if (s >= x.a && s < x.b) return x.t0 + (s - x.a); return null; }

// ---------- Laden und Speichern ----------
async function laden() {
  const st = await (await fetch('/api/state')).json();
  edl = st.edl; meta = st.meta; marker = st.marker || []; chat = st.chat || [];
  $('projekt').textContent = st.projekt || '';
  const v = '?p=' + encodeURIComponent((st.projekt || '') + '_' + (meta.duration || '')); // eigene Adresse je Projekt
  words = await (await fetch('/p/words.json' + v)).json();
  try { peaks = await (await fetch('/p/peaks.json' + v)).json(); } catch (e) { peaks = null; }
  vids = [$('video'), $('video2')]; vids.forEach((x) => { x.src = '/p/proxy.mp4' + v; }); window.__v = v;
  $('info').textContent = `Vorschau 1080p · Export in Originalqualität (${meta.width} × ${meta.height}${meta.hdr ? ', HDR' : ''})`;
  luftFelder(); alles(); renderChat(); renderMarker();
  ladeAudio();
  setInterval(abfragen, 2000);
}
async function ladeAudio() {
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  const dek = async (url) => { const r = await fetch(url); if (!r.ok) return null; return await ctx.decodeAudioData(await r.arrayBuffer()); };
  stimmeBuf = await dek('/p/voice.wav' + (window.__v || ''));
  const dateien = new Set(); const m = edl.musik || {};
  if (m.datei) dateien.add(m.datei); for (const d of Object.values(m.regeln || {})) dateien.add(d);
  for (const d of dateien) musikBufs[d] = await dek('/p/' + d + (window.__v || ''));
  musikBuf = Object.values(musikBufs)[0] || null;
  status();
}
function speichern() {
  ungespeichert = true; status();
  clearTimeout(speicherTimer);
  speicherTimer = setTimeout(async () => {
    const r = await fetch('/api/edl', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(edl) });
    edl.version = (await r.json()).version; ungespeichert = false; status();
  }, 300);
}
async function abfragen() {
  if (ziehen || ungespeichert) return;
  const st = await (await fetch('/api/state')).json();
  if (st.edl && st.edl.version > edl.version) {
    undoStapel.push(JSON.stringify(edl)); edl = st.edl; luftFelder();
    if (spielt) { stop(); play(); }
    alles();
  }
  if (JSON.stringify(st.chat) !== JSON.stringify(chat)) { chat = st.chat || []; renderChat(); }
  if (JSON.stringify(st.marker) !== JSON.stringify(marker)) { marker = st.marker || []; renderMarker(); zeichne(); }
  if (st.render) $('status').title = st.render;
  status(st.render);
}
function status(render) {
  if (!edl) return;
  const st = { entwurf: 'Entwurf', weitergegeben: 'Weitergegeben', rendern: 'Rendert …', gerendert: 'Gerendert' }[edl.status] || edl.status;
  let s = `${st} · Version ${edl.version} · ${ungespeichert ? 'speichert …' : 'gespeichert'}`;
  if (!stimmeBuf) s += ' · Ton lädt …';
  if (render && edl.status === 'rendern') s += ' · ' + render.trim().split('\n').pop().slice(0, 60);
  $('status').textContent = s;
}

// ---------- Rueckgaengig ----------
function aenderung(fn) {
  undoStapel.push(JSON.stringify(edl)); redoStapel = [];
  fn(); if (spielt) { const t = kopf; stop(); kopf = t; play(); }
  speichern(); alles();
}
function undo() { if (!undoStapel.length) return; redoStapel.push(JSON.stringify(edl)); const v = edl.version; edl = JSON.parse(undoStapel.pop()); edl.version = v; luftFelder(); speichern(); alles(); }
function redo() { if (!redoStapel.length) return; undoStapel.push(JSON.stringify(edl)); const v = edl.version; edl = JSON.parse(redoStapel.pop()); edl.version = v; luftFelder(); speichern(); alles(); }

// ---------- Wiedergabe ----------
function play() {
  if (!stimmeBuf) return;
  ctx.resume(); stop(true);
  const L = layout(), T = gesamt(); if (kopf >= T - 0.02) kopf = 0;
  start0 = ctx.currentTime + 0.06; startT = kopf;
  for (const x of L) {
    if (x.t1 <= kopf) continue;
    const wann = start0 + Math.max(0, x.t0 - kopf), off = x.a + Math.max(0, kopf - x.t0), d = x.b - off;
    if (d <= 0.005) continue;
    const n = ctx.createBufferSource(), g = ctx.createGain(); n.buffer = stimmeBuf;
    const f = Math.min(0.02, d / 3);
    g.gain.setValueAtTime(0, wann); g.gain.linearRampToValueAtTime(1, wann + f);
    g.gain.setValueAtTime(1, wann + d - f); g.gain.linearRampToValueAtTime(0, wann + d);
    n.connect(g).connect(ctx.destination); n.start(wann, off, d); knoten.push(n);
  }
  if (musikAn) for (const p of musikPlan()) {
    const buf = musikBufs[p.datei]; if (!buf || p.t1 <= kopf) continue;
    const n = ctx.createBufferSource(), g = ctx.createGain(); n.buffer = buf; n.loop = p.schleife;
    g.gain.value = Math.pow(10, ((edl.musik && edl.musik.gain_db) || 0) / 20); // Originalpegel, nichts normalisiert
    const wann = start0 + Math.max(0, p.t0 - kopf), off = (p.offset + Math.max(0, kopf - p.t0)) % buf.duration;
    n.connect(g).connect(ctx.destination); n.start(wann, off); n.stop(start0 + (p.t1 - kopf)); knoten.push(n);
  }
  spielt = true; letzterClip = null; $('play').textContent = '❚❚'; synchVideo(true); aktuell().play().catch(() => {});
}
function stop(still) {
  for (const n of knoten) { try { n.stop(); } catch (e) {} }
  knoten = [];
  if (!still) { spielt = false; $('play').textContent = '▶'; vids.forEach((y) => y.pause()); }
}
function umschalten() { spielt ? stop() : play(); }
function springe(t) { kopf = Math.max(0, Math.min(gesamt(), t)); if (spielt) { stop(); play(); } else synchVideo(true); zeichne(); markiereWort(); }

let letzterClip = null, letzterKopf = -1;
const aktuell = () => vids[aktiv] || $('video');
function zeige(i) { aktiv = i; vids.forEach((x, j) => { x.style.opacity = j === i ? 1 : 0; }); }
// Zwei Player: der zweite springt schon vorher an den Anfang des naechsten Clips, damit das Bild am Schnitt nicht stockt
function synchVideo(hart) {
  const x = clipBei(kopf); if (!x) return;
  const v = aktuell(), sb = vids[1 - aktiv], s = x.a + (kopf - x.t0);
  if (spielt) {
    if (letzterClip !== x.c.id && letzterClip !== null) {
      if (Math.abs(v.currentTime - s) <= 0.2) { /* Quelle laeuft durch (Teilung ohne Luecke), nichts tun */ }
      else if (sb && sb.dataset.ziel !== undefined && Math.abs(+sb.dataset.ziel - x.a) < 0.05 && sb.readyState >= 2) {
        sb.play().catch(() => {}); zeige(1 - aktiv); v.pause(); delete sb.dataset.ziel;
      } else v.currentTime = s;
    } else if (Math.abs(v.currentTime - s) > 0.3) v.currentTime = s;
    if (aktuell().paused) aktuell().play().catch(() => {});
    const L = layout(), n = L[x.i + 1], frei = vids[1 - aktiv];
    if (n && frei && Math.abs(x.b - n.a) > 0.2 && frei.dataset.ziel !== String(n.a)) { frei.pause(); frei.currentTime = n.a; frei.dataset.ziel = String(n.a); }
  } else {
    vids.forEach((y) => y.pause());
    if (hart || Math.abs(v.currentTime - s) > 0.02) v.currentTime = s;
  }
  letzterClip = x.c.id;
}
function schleife() {
  if (spielt) {
    kopf = startT + Math.max(0, ctx.currentTime - start0);
    if (kopf >= gesamt()) { kopf = gesamt(); stop(); }
    synchVideo(false);
    if (Math.abs(kopf - letzterKopf) > 0.03) { zeichne(); markiereWort(); letzterKopf = kopf; }
  }
  $('zeit').textContent = fmt(kopf);
  requestAnimationFrame(schleife);
}

// ---------- Schnitt-Werkzeuge ----------
function teilen() {
  const x = clipBei(kopf); if (!x) return; const s = x.a + (kopf - x.t0);
  if (s - x.c.in < 0.05 || x.c.out - s < 0.05) return;
  aenderung(() => {
    const neu = { ...x.c, id: 'c' + Date.now().toString(36), in: s, nL: true, nR: x.c.nR };
    x.c.out = s; x.c.nR = true; edl.clips.splice(x.i + 1, 0, neu); sel = x.i + 1;
  });
}
function wegQ() { const x = clipBei(kopf); if (!x) return; const s = x.a + (kopf - x.t0); if (x.c.out - s < 0.05) return; aenderung(() => { x.c.in = s; x.c.nL = true; }); springe(x.t0); }
function wegW() { const x = clipBei(kopf); if (!x) return; const s = x.a + (kopf - x.t0); if (s - x.c.in < 0.05) return; aenderung(() => { x.c.out = s; x.c.nR = true; }); }
function loeschen() { if (sel < 0 || sel >= edl.clips.length) return; aenderung(() => { edl.clips.splice(sel, 1); sel = Math.min(sel, edl.clips.length - 1); }); }
function neuerMarker() {
  const text = prompt(`Feedback an Claude bei ${fmt(kopf)}:`); if (!text) return;
  marker.push({ id: 'm' + Date.now().toString(36), quelle: +tZuQuelle(kopf).toFixed(3), t: +kopf.toFixed(3), text, erledigt: false });
  fetch('/api/marker', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(marker) });
  renderMarker(); zeichne();
}
function entfernteBereiche() {
  const dur = meta.duration || edl.dauer_quelle; const r = layout().map((x) => [x.a, x.b]).sort((p, q) => p[0] - q[0]);
  const weg = []; let pos = 0;
  for (const [a, b] of r) { if (a - pos > 0.1) weg.push([pos, a]); pos = Math.max(pos, b); }
  if (dur - pos > 0.1) weg.push([pos, dur]);
  return weg;
}
function wiederherstellen(a, b) {
  aenderung(() => {
    let i = edl.clips.findIndex((c) => c.in > a); if (i < 0) i = edl.clips.length;
    edl.clips.splice(i, 0, { id: 'c' + Date.now().toString(36), in: +a.toFixed(3), out: +b.toFixed(3), nL: true, nR: true, kapitel: edl.clips[Math.max(0, i - 1)]?.kapitel || 0, text: '' });
    sel = i;
  });
}
function anhoeren(a, b) {
  if (!stimmeBuf) return; stop(); ctx.resume();
  const n = ctx.createBufferSource(); n.buffer = stimmeBuf; n.connect(ctx.destination); n.start(ctx.currentTime + 0.02, a, b - a); knoten.push(n);
  const v = aktuell(); v.currentTime = a; v.play().catch(() => {}); setTimeout(() => v.pause(), (b - a) * 1000);
}

// ---------- Zeitleiste ----------
const cv = $('zeitleiste'), g2 = cv.getContext('2d');
const Y = { lineal: 0, marker: 26, clip: 50, clipH: 150, musik: 210, musikH: 26 };
const xVon = (t) => t * zoom - scrollX + 12;
const tVon = (x) => (x - 12 + scrollX) / zoom;
function groesse() { const r = cv.getBoundingClientRect(), d = window.devicePixelRatio || 1; cv.width = r.width * d; cv.height = r.height * d; g2.setTransform(d, 0, 0, d, 0, 0); zeichne(); }
function zeichne() {
  if (!edl) return;
  const W = cv.clientWidth, H = cv.clientHeight, L = layout(), T = gesamt();
  g2.clearRect(0, 0, W, H); g2.fillStyle = '#1a1c22'; g2.fillRect(0, 0, W, H);
  // Lineal
  g2.fillStyle = '#8b91a1'; g2.font = '11px -apple-system, sans-serif';
  const schritt = [0.5, 1, 2, 5, 10, 30, 60].find((s) => s * zoom > 70) || 120;
  for (let t = Math.floor(scrollX / zoom / schritt) * schritt; xVon(t) < W; t += schritt) {
    const x = xVon(t); g2.fillRect(x, 16, 1, 8); g2.fillText(fmt(t).slice(0, 5), x + 3, 13);
  }
  // Kapitel-Marker oben
  let altK = -1;
  for (const x of L) {
    if (x.c.kapitel !== altK) {
      const k = edl.kapitel[x.c.kapitel] || { name: '?' }; const px = xVon(x.t0);
      g2.fillStyle = '#E8B741'; g2.beginPath(); g2.moveTo(px, Y.marker + 2); g2.lineTo(px + 9, Y.marker + 2); g2.lineTo(px + 9, Y.marker + 12); g2.lineTo(px + 4.5, Y.marker + 16); g2.lineTo(px, Y.marker + 12); g2.fill();
      g2.fillText(k.name, px + 13, Y.marker + 13); altK = x.c.kapitel;
    }
  }
  // Clips mit Tonwelle
  for (const x of L) {
    const x0 = xVon(x.t0), x1 = xVon(x.t1); if (x1 < 0 || x0 > W) continue;
    const k = edl.kapitel[x.c.kapitel] || { farbe: FARBEN[0] };
    g2.fillStyle = k.farbe + '55'; g2.fillRect(x0 + 1, Y.clip, x1 - x0 - 2, Y.clipH);
    g2.fillStyle = k.farbe + 'cc'; g2.fillRect(x0 + 1, Y.clip, x1 - x0 - 2, 18);
    if (peaks) {
      g2.fillStyle = k.farbe; const mitte = Y.clip + 18 + (Y.clipH - 18) / 2, hoehe = (Y.clipH - 24) / 2;
      for (let px = Math.max(x0 + 1, 0); px < Math.min(x1 - 1, W); px += 2) {
        const s = x.a + (px - x0) / zoom, j = Math.floor(s * peaks.pro_s);
        const v = (peaks.p[j] || 0) / 255 * hoehe; g2.fillRect(px, mitte - v, 1.5, v * 2 + 1);
      }
    }
    g2.save(); g2.beginPath(); g2.rect(x0 + 1, Y.clip, x1 - x0 - 2, 18); g2.clip();
    g2.fillStyle = '#fff'; g2.font = '600 11px -apple-system, sans-serif';
    g2.fillText(`${x.i + 1} · ${(x.c.text || '').slice(0, 60)}`, x0 + 6, Y.clip + 13); g2.restore();
    if (x.i === sel) { g2.strokeStyle = '#fff'; g2.lineWidth = 2; g2.strokeRect(x0 + 1, Y.clip, x1 - x0 - 2, Y.clipH); }
    g2.fillStyle = '#0d0e11'; g2.fillRect(x1 - 1, Y.clip, 2, Y.clipH);
  }
  // Musikspur (je Kapitel ein Abschnitt)
  for (const p of musikPlan()) {
    const x0 = xVon(p.t0), x1 = xVon(p.t1);
    g2.fillStyle = musikAn ? '#2f6b3b' : '#34373f'; g2.fillRect(x0 + 1, Y.musik, x1 - x0 - 2, Y.musikH);
    g2.save(); g2.beginPath(); g2.rect(x0 + 1, Y.musik, x1 - x0 - 2, Y.musikH); g2.clip();
    g2.fillStyle = '#d7f0dc'; g2.font = '11px -apple-system, sans-serif';
    g2.fillText(`♫ ${p.datei.replace(/^m_|\.wav$/gi, '')} (Originalpegel${musikAn ? '' : ', stumm'})`, x0 + 8, Y.musik + 17); g2.restore();
  }
  // Feedback-Marker
  for (const m of marker) {
    const t = quelleZuT(m.quelle) ?? m.t; const px = xVon(t);
    g2.fillStyle = m.erledigt ? '#5a6070' : '#ff9f1c'; g2.fillRect(px - 1, Y.clip, 2, Y.clipH);
    g2.beginPath(); g2.arc(px, Y.clip + 4, 5, 0, 7); g2.fill();
  }
  // Abspielkopf
  const pk = xVon(kopf); g2.fillStyle = '#ef4444'; g2.fillRect(pk - 1, 0, 2, H);
  g2.beginPath(); g2.moveTo(pk - 6, 0); g2.lineTo(pk + 6, 0); g2.lineTo(pk, 9); g2.fill();
  $('gesamt').textContent = fmt(T);
  const xs = clipBei(kopf, L);
  $('clipinfo').textContent = `${edl.clips.length} Clips${xs ? ' · Clip ' + (xs.i + 1) : ''}`;
  $('chatort').textContent = `${fmt(kopf)}${xs ? ' · Clip ' + (xs.i + 1) : ''}`;
}
cv.addEventListener('mousedown', (e) => {
  const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top, t = tVon(x), L = layout();
  if (e.button !== 0) return;
  if (y >= Y.clip && y <= Y.clip + Y.clipH) {
    for (const z of L) {
      const x0 = xVon(z.t0), x1 = xVon(z.t1);
      if (Math.abs(x - x0) < 7 && x > x0 - 7) { ziehen = { art: 'links', i: z.i, x, alt: JSON.stringify(edl), wert: z.c.in }; sel = z.i; zeichne(); return; }
      if (Math.abs(x - x1) < 7) { ziehen = { art: 'rechts', i: z.i, x, alt: JSON.stringify(edl), wert: z.c.out }; sel = z.i; zeichne(); return; }
    }
    const z = clipBei(t, L); sel = z ? z.i : -1;
  }
  ziehen = { art: 'kopf' }; springe(t);
});
window.addEventListener('mousemove', (e) => {
  const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  if (!ziehen) {
    let rand = false;
    if (y >= Y.clip && y <= Y.clip + Y.clipH && x >= 0) for (const z of layout()) if (Math.abs(x - xVon(z.t0)) < 7 || Math.abs(x - xVon(z.t1)) < 7) rand = true;
    cv.style.cursor = rand ? 'ew-resize' : 'default'; return;
  }
  if (ziehen.art === 'kopf') { springe(tVon(x)); return; }
  const c = edl.clips[ziehen.i], dt = (x - ziehen.x) / zoom, dur = meta.duration || edl.dauer_quelle;
  const rund = (v) => Math.round(v * fps()) / fps();
  if (ziehen.art === 'links') c.in = rund(Math.min(Math.max(0, ziehen.wert + dt), c.out - 0.1));
  else c.out = rund(Math.max(Math.min(dur, ziehen.wert + dt), c.in + 0.1));
  zeichne();
});
window.addEventListener('mouseup', () => {
  if (ziehen && ziehen.art !== 'kopf') {
    undoStapel.push(ziehen.alt); redoStapel = []; speichern(); alles();
    const z = layout()[ziehen.i]; if (z) springe(ziehen.art === 'links' ? z.t0 : Math.max(z.t0, z.t1 - 1.5));
  }
  ziehen = null;
});
cv.addEventListener('contextmenu', (e) => {
  e.preventDefault(); const r = cv.getBoundingClientRect(); const z = clipBei(tVon(e.clientX - r.left)); if (!z) return;
  const name = prompt('Kapitel für diesen Clip:', (edl.kapitel[z.c.kapitel] || {}).name || ''); if (!name) return;
  aenderung(() => {
    let k = edl.kapitel.findIndex((x) => x.name === name);
    if (k < 0) { edl.kapitel.push({ name, farbe: FARBEN[edl.kapitel.length % FARBEN.length] }); k = edl.kapitel.length - 1; }
    z.c.kapitel = k;
  });
});
cv.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (e.metaKey || e.ctrlKey) {
    const r = cv.getBoundingClientRect(), t = tVon(e.clientX - r.left);
    zoom = Math.min(400, Math.max(5, zoom * (e.deltaY < 0 ? 1.12 : 0.89))); $('zoom').value = zoom;
    scrollX = Math.max(0, t * zoom - (e.clientX - r.left) + 12);
  } else scrollX = Math.max(0, scrollX + (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY));
  zeichne();
}, { passive: false });

// ---------- Rechte Seite ----------
// Whisper setzt Wortanfaenge oft zu frueh: ein Wort gehoert zum Bereich, wenn es mit ihm ueberlappt
const wortImBereich = (w, a, b) => Math.min(w.e, b) - Math.max(w.s, a) > Math.min(0.04, (w.e - w.s) / 2);
function renderTranskript() {
  const box = $('transkript'); box.innerHTML = ''; let altK = -1;
  for (const x of layout()) {
    if (x.c.kapitel !== altK) { const h = document.createElement('h4'); h.textContent = (edl.kapitel[x.c.kapitel] || {}).name || ''; box.appendChild(h); altK = x.c.kapitel; }
    const p = document.createElement('p'); p.className = 'absatz';
    for (const w of words) {
      if (!wortImBereich(w, x.a, x.b)) continue;
      const sp = document.createElement('span'); sp.textContent = w.w + ' '; sp.dataset.s = w.s; sp.dataset.e = w.e;
      sp.onclick = () => springe(x.t0 + Math.min(Math.max(0, w.s - x.a), x.t1 - x.t0 - 0.05)); p.appendChild(sp);
    }
    const n = document.createElement('span'); n.className = 'schnitt'; n.textContent = '│ '; p.appendChild(n);
    box.appendChild(p);
  }
  markiereWort();
}
function markiereWort() {
  const s = tZuQuelle(kopf);
  for (const sp of document.querySelectorAll('#transkript span[data-s]')) {
    const an = s >= +sp.dataset.s && s < +sp.dataset.e + 0.05;
    if (an !== sp.classList.contains('jetzt')) { sp.classList.toggle('jetzt', an); if (an && spielt) sp.scrollIntoView({ block: 'nearest' }); }
  }
}
function renderMarker() {
  const box = $('marker'); box.innerHTML = marker.length ? '' : '<p style="color:#8b91a1">Noch keine Marker. Taste M setzt einen Marker mit Feedback an Claude.</p>';
  for (const m of marker) {
    const d = document.createElement('div'); d.className = 'zeile';
    d.innerHTML = `<div class="zeit">${fmt(quelleZuT(m.quelle) ?? m.t)}${m.erledigt ? ' · erledigt' : ''}</div><div class="txt"></div><div class="akt"><button>Entfernen</button></div>`;
    d.querySelector('.txt').textContent = m.text + (m.antwort ? `\n→ ${m.antwort}` : '');
    d.onclick = () => springe(quelleZuT(m.quelle) ?? m.t);
    d.querySelector('button').onclick = (e) => { e.stopPropagation(); marker = marker.filter((x) => x !== m); fetch('/api/marker', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(marker) }); renderMarker(); zeichne(); };
    box.appendChild(d);
  }
}
function renderEntfernt() {
  const box = $('entfernt'); box.innerHTML = '';
  for (const [a, b] of entfernteBereiche()) {
    const text = words.filter((w) => wortImBereich(w, a, b) && !layout().some((x) => wortImBereich(w, x.a, x.b))).map((w) => w.w).join(' ');
    const d = document.createElement('div'); d.className = 'zeile';
    d.innerHTML = `<div class="zeit">Quelle ${fmt(a)} bis ${fmt(b)} · ${(b - a).toFixed(2)} s</div><div class="txt weg"></div><div class="akt"><button>▶ Anhören</button><button>Wiederherstellen</button></div>`;
    d.querySelector('.txt').textContent = text || '(Pause, kein Wort)';
    const [h, w] = d.querySelectorAll('button'); h.onclick = () => anhoeren(a, b); w.onclick = () => wiederherstellen(a, b);
    box.appendChild(d);
  }
}
function renderChat() {
  const box = $('chatliste'); if (!chat.length) return; box.innerHTML = '';
  for (const m of chat) {
    const d = document.createElement('div'); d.className = 'msg ' + (m.von === 'claude' ? 'claude' : 'user');
    d.textContent = m.text;
    const sm = document.createElement('small'); sm.textContent = m.von === 'claude' ? 'Claude' : `${m.ort || ''}${m.erledigt ? ' · erledigt' : ' · offen'}`;
    d.appendChild(sm); box.appendChild(d);
  }
  box.scrollTop = box.scrollHeight;
}
async function senden() {
  const text = $('chattext').value.trim(); if (!text) return;
  const x = clipBei(kopf);
  const m = { text, kopf: +kopf.toFixed(3), quelle: +tZuQuelle(kopf).toFixed(3), clip: x ? x.c.id : null, clip_nr: x ? x.i + 1 : null, ort: `${fmt(kopf)}${x ? ' · Clip ' + (x.i + 1) : ''}` };
  $('chattext').value = '';
  await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(m) });
  chat.push({ ...m, von: 'user', erledigt: false }); renderChat();
}
function alles() { zeichne(); renderTranskript(); renderEntfernt(); status(); $('undo').disabled = !undoStapel.length; $('redo').disabled = !redoStapel.length; }

// ---------- Luft je Schnitt ----------
function luftFelder() {
  $('luft').value = edl.luft_ms ?? 80;
  const getrennt = edl.luft_links_ms != null || edl.luft_rechts_ms != null;
  $('luftmodus').value = getrennt ? 'getrennt' : 'gleich'; $('luftgetrennt').hidden = !getrennt; $('luft').parentElement.hidden = getrennt;
  $('luftl').value = edl.luft_links_ms ?? edl.luft_ms ?? 80; $('luftr').value = edl.luft_rechts_ms ?? edl.luft_ms ?? 80;
  $('musik').textContent = (musikAn && edl.musik?.an !== false) ? '♫ Musik an' : '♫ Musik aus';
}
$('luft').onchange = () => aenderung(() => { edl.luft_ms = Math.max(0, +$('luft').value || 0); });
$('luftl').onchange = () => aenderung(() => { edl.luft_links_ms = Math.max(0, +$('luftl').value || 0); });
$('luftr').onchange = () => aenderung(() => { edl.luft_rechts_ms = Math.max(0, +$('luftr').value || 0); });
$('luftmodus').onchange = () => aenderung(() => {
  if ($('luftmodus').value === 'gleich') { edl.luft_links_ms = null; edl.luft_rechts_ms = null; }
  else { edl.luft_links_ms = edl.luft_ms ?? 80; edl.luft_rechts_ms = edl.luft_ms ?? 80; }
  luftFelder();
});

// ---------- Knoepfe und Tasten ----------
$('play').onclick = umschalten; $('anfang').onclick = () => springe(0); $('ende').onclick = () => springe(gesamt());
$('teilen').onclick = teilen; $('q').onclick = wegQ; $('w').onclick = wegW; $('loeschen').onclick = loeschen; $('neuermarker').onclick = neuerMarker;
$('undo').onclick = undo; $('redo').onclick = redo; $('senden').onclick = senden;
$('musik').onclick = () => { musikAn = !musikAn; luftFelder(); if (spielt) { stop(); play(); } zeichne(); };
$('hilfe').onclick = () => { $('hilfeplatte').hidden = !$('hilfeplatte').hidden; };
$('zoom').oninput = () => { zoom = +$('zoom').value; zeichne(); };
$('weiter').onclick = async () => { if (!confirm('Schnitt abnehmen und zum Editieren weitergeben?')) return; await fetch('/api/aktion', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ aktion: 'weitergeben' }) }); };
$('rendern').onclick = async () => { if (!confirm('Nur den Schnitt jetzt in Originalqualität rendern?')) return; await fetch('/api/aktion', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ aktion: 'rendern' }) }); };
document.querySelectorAll('.tabs button').forEach((b) => b.onclick = () => {
  document.querySelectorAll('.tabs button, .tab').forEach((x) => x.classList.remove('an'));
  b.classList.add('an'); $(b.dataset.tab).classList.add('an');
});
$('chattext').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) senden(); });
window.addEventListener('keydown', (e) => {
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;
  const k = e.key.toLowerCase();
  if (e.key === ' ') { e.preventDefault(); umschalten(); }
  else if ((e.metaKey || e.ctrlKey) && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  else if (k === 's' && !e.metaKey) teilen();
  else if (k === 'q' && !e.metaKey) wegQ();
  else if (k === 'w' && !e.metaKey) wegW();
  else if (k === 'm') neuerMarker();
  else if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); loeschen(); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); springe(kopf - (e.shiftKey ? 1 : 1 / fps())); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); springe(kopf + (e.shiftKey ? 1 : 1 / fps())); }
  else if (e.key === 'Home') springe(0);
  else if (e.key === 'End') springe(gesamt());
});
window.addEventListener('resize', groesse);
groesse(); laden().then(() => { groesse(); synchVideo(true); requestAnimationFrame(schleife); });
