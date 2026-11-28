/* A.R.C.H.I. — HUD client (Always Ready, Constantly Helping Ishan) */
(() => {
"use strict";

const $ = (s) => document.querySelector(s);
const store = {
  get(k, d) { try { const v = localStorage.getItem("jarvis." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("jarvis." + k, JSON.stringify(v)); } catch {} },
};

/* ======================================================================
   State
   ====================================================================== */
const S = {
  micOff: store.get("micOff", false),
  usage: null, poweredOff: false, engineSel: "plan",
  ws: null, connected: false, config: {},
  state: "idle",               // idle | listening | thinking | speaking
  busy: false,
  voiceOn: store.get("voiceOn", true),
  wake: store.get("wake", false),
  rate: store.get("rate", 1.02), pitch: store.get("pitch", 0.92),
  voiceName: store.get("voiceName", ""),
  theme: "auto", held: 0,
  aiEl: null, aiText: "", turns: 0, ops: 0,
  level: 0, targetLevel: 0,
  cpuHist: [],
  confirmId: null,
};

/* ======================================================================
   Themes: Aurora (night) / Solar (day) / Classic — Auto switches by time
   ====================================================================== */
function resolveTheme(pref, cfg = {}) {
  if (!pref || pref === "auto") return "sunshine";
  if (pref !== "daynight") return pref;
  const h = new Date().getHours(), a = +(cfg.day_start ?? 7), b = +(cfg.day_end ?? 19);
  return (h >= a && h < b) ? "sunshine" : "classic";
}
function applyTheme(pref = S.theme) {
  S.theme = pref || "auto"; store.set("theme", S.theme);
  const t = resolveTheme(S.theme, S.config || {});
  if (document.documentElement.dataset.theme !== t) document.documentElement.dataset.theme = t;
}
applyTheme(store.get("theme", "sunshine"));
setInterval(() => applyTheme(), 60000);
const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

/* ======================================================================
   Reactor geometry (ticks, triangles)
   ====================================================================== */
(function buildReactor() {
  const NS = "http://www.w3.org/2000/svg";
  const ticks = $("#ticks");
  for (let i = 0; i < 120; i++) {
    const a = (i / 120) * Math.PI * 2, major = i % 10 === 0;
    const r1 = 172, r2 = major ? 184 : 178;
    const l = document.createElementNS(NS, "line");
    l.setAttribute("x1", 200 + Math.cos(a) * r1); l.setAttribute("y1", 200 + Math.sin(a) * r1);
    l.setAttribute("x2", 200 + Math.cos(a) * r2); l.setAttribute("y2", 200 + Math.sin(a) * r2);
    l.setAttribute("class", "tick" + (major ? " major" : ""));
    l.setAttribute("stroke", "currentColor");
    ticks.appendChild(l);
  }
  const tri = $("#tri");
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2, w = 0.16;
    const p = [[86, a - w], [96, a - w * 0.8], [96, a + w * 0.8], [86, a + w]]
      .map(([r, t]) => `${200 + Math.cos(t) * r},${200 + Math.sin(t) * r}`).join(" ");
    const poly = document.createElementNS(NS, "polygon");
    poly.setAttribute("points", p); poly.setAttribute("class", "tri");
    tri.appendChild(poly);
  }
})();

/* ======================================================================
   Particles background
   ====================================================================== */
(function particles() {
  const c = $("#particles"), x = c.getContext("2d");
  let W, H, P = [];
  const resize = () => { W = c.width = innerWidth; H = c.height = innerHeight;
    P = Array.from({ length: Math.min(90, (W * H) / 18000) }, () => ({
      x: Math.random() * W, y: Math.random() * H, vx: (Math.random() - .5) * .15, vy: (Math.random() - .5) * .15,
      r: Math.random() * 1.4 + .3, a: Math.random() * .5 + .15 })); };
  addEventListener("resize", resize); resize();
  (function loop() {
    x.clearRect(0, 0, W, H);
    const col = getComputedStyle(document.documentElement).getPropertyValue("--accent-rgb");
    for (const p of P) {
      p.x = (p.x + p.vx + W) % W; p.y = (p.y + p.vy + H) % H;
      x.fillStyle = `rgba(${col}, ${p.a})`; x.beginPath(); x.arc(p.x, p.y, p.r, 0, 7); x.fill();
    }
    for (let i = 0; i < P.length; i++) for (let j = i + 1; j < P.length; j++) {
      const a = P[i], b = P[j], d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d < 110) { x.strokeStyle = `rgba(${col}, ${0.07 * (1 - d / 110)})`; x.beginPath(); x.moveTo(a.x, a.y); x.lineTo(b.x, b.y); x.stroke(); }
    }
    requestAnimationFrame(loop);
  })();
})();

/* ======================================================================
   Audio level: mic analyser + synthetic speech envelope → waveform ring
   ====================================================================== */
let audioCtx = null, analyser = null, micStream = null, freq = null;
async function ensureMicAnalyser() {
  if (analyser || S.micOff) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    const src = audioCtx.createMediaStreamSource(micStream);
    analyser = audioCtx.createAnalyser(); analyser.fftSize = 256; analyser.smoothingTimeConstant = .75;
    src.connect(analyser); freq = new Uint8Array(analyser.frequencyBinCount);
  } catch (e) { console.warn("mic analyser unavailable", e); }
}

(function wave() {
  const c = $("#wave"), x = c.getContext("2d");
  const N = 128; const bars = new Float32Array(N);
  let t = 0;
  function frame() {
    const dpr = devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
    if (c.width !== w * dpr) { c.width = w * dpr; c.height = h * dpr; }
    x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, w, h);
    t += 0.016;

    let bins = null;
    if (S.state === "listening" && analyser) { analyser.getByteFrequencyData(freq); bins = freq; }
    else if (S.state === "speaking" && NV.src && NV.out) { NV.out.getByteFrequencyData(NV.outFreq); bins = NV.outFreq.map(v => Math.min(255, v * 1.25)); }
    if (S.state === "speaking" && !bins) S.targetLevel = Math.max(S.targetLevel * 0.93, 0.25 + Math.random() * 0.35);
    else if (S.state === "thinking") S.targetLevel = 0.18 + 0.08 * Math.sin(t * 6);
    else if (S.state !== "listening") S.targetLevel = 0.05;
    S.level += (S.targetLevel - S.level) * 0.15;

    const cx = w / 2, cy = h / 2, R = Math.min(w, h) * 0.205;
    const acc = getComputedStyle(document.body).getPropertyValue("--accent").trim() || "#22e6ff";
    const c1 = (cssVar("--accent-rgb") || "34,230,255").split(",").map(Number), c2 = (cssVar("--accent2-rgb") || "139,92,255").split(",").map(Number);
    x.shadowColor = acc; x.shadowBlur = 8; x.lineCap = "round";
    for (let i = 0; i < N; i++) {
      const f = 0.5 + 0.5 * Math.sin((i / N) * Math.PI * 2 + t * 0.6);
      x.strokeStyle = `rgb(${c1.map((v, j) => Math.round(v + (c2[j] - v) * f)).join(",")})`;
      let v;
      if (bins) v = bins[Math.floor((i < N / 2 ? i : N - i) * 0.9)] / 255;
      else v = S.level * (0.55 + 0.45 * Math.sin(i * 0.37 + t * 5) * Math.sin(i * 0.11 - t * 3));
      bars[i] += (Math.max(0.02, v) - bars[i]) * 0.3;
      const a = (i / N) * Math.PI * 2 - Math.PI / 2, len = 4 + bars[i] * R * 0.55;
      x.globalAlpha = 0.35 + bars[i] * 0.65; x.lineWidth = 2;
      x.beginPath(); x.moveTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R);
      x.lineTo(cx + Math.cos(a) * (R + len), cy + Math.sin(a) * (R + len)); x.stroke();
    }
    x.globalAlpha = 1;
    const core = $("#core");
    if (S.state === "speaking" || S.state === "listening") {
      const lv = bins ? bins.slice(0, 24).reduce((a, b) => a + b, 0) / (24 * 255) : S.level;
      core.style.transform = `scale(${0.9 + lv * 0.35})`; core.style.opacity = 0.75 + lv * 0.25;
    } else { core.style.transform = ""; core.style.opacity = ""; }
    requestAnimationFrame(frame);
  }
  frame();
})();

/* ======================================================================
   UI state
   ====================================================================== */
const LABELS = {
  idle: ["STANDING BY", () => S.micOff ? "Microphone off: Archi can't hear anything" : VP.always ? "Always listening: just talk" : S.wake ? "Listening for “Archi”…" : "Press <kbd>Ctrl</kbd> + <kbd>Space</kbd> to speak, or type below"],
  listening: ["LISTENING", () => "Go ahead."],
  thinking: ["PROCESSING", () => "Working on it…"],
  speaking: ["RESPONDING", () => !VP.bargeIn || !(lastVoice || S.wake || VP.always) ? "Press <kbd>Esc</kbd> to interrupt"
    : VP.bargeMode === "normal" ? "Just start talking to interrupt" : "Say “Archi” or “stop” to interrupt"],
};
function setState(s, sub) {
  S.state = s;
  document.body.className = "s-" + s;
  $("#state-label").textContent = LABELS[s][0];
  $("#state-sub").innerHTML = sub || LABELS[s][1]();
}
function setBusy(b) { S.busy = b; $("#btn-send").hidden = b; $("#btn-stop").hidden = !b; }

/* ======================================================================
   Minimal, safe markdown renderer
   ====================================================================== */
function esc(s) { return s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function inline(s) {
  return s
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
}
function md(src) {
  const out = []; const lines = esc(src).split("\n");
  let i = 0;
  while (i < lines.length) {
    const L = lines[i];
    if (/^```/.test(L)) {
      const buf = []; i++;
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
      i++; out.push(`<pre><button class="copy">COPY</button><code>${buf.join("\n")}</code></pre>`); continue;
    }
    if (/^#{1,4}\s/.test(L)) { out.push(`<h4>${inline(L.replace(/^#+\s/, ""))}</h4>`); i++; continue; }
    if (/^\s*([-*•]|\d+\.)\s+/.test(L)) {
      const ordered = /^\s*\d+\./.test(L); const items = []; const start = ordered ? parseInt(L, 10) : 1;
      while (i < lines.length && /^\s*([-*•]|\d+\.)\s+/.test(lines[i])) items.push(`<li>${inline(lines[i++].replace(/^\s*([-*•]|\d+\.)\s+/, ""))}</li>`);
      out.push(`<${ordered ? `ol start="${start}"` : "ul"}>${items.join("")}</${ordered ? "ol" : "ul"}>`); continue;
    }
    if (/^\|.*\|\s*$/.test(L)) {
      const rows = [];
      while (i < lines.length && /^\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
      const cells = r => r.trim().replace(/^\||\|$/g, "").split("|").map(c => inline(c.trim()));
      const body = rows.filter(r => !/^\|[\s:|-]+\|$/.test(r.trim()));
      out.push("<table>" + body.map((r, k) => "<tr>" + cells(r).map(c => k ? `<td>${c}</td>` : `<th>${c}</th>`).join("") + "</tr>").join("") + "</table>");
      continue;
    }
    if (!L.trim()) { i++; continue; }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(```|#{1,4}\s|\s*([-*•]|\d+\.)\s|\|)/.test(lines[i])) para.push(lines[i++]);
    out.push(`<p>${inline(para.join("<br>"))}</p>`);
  }
  return out.join("");
}
function plain(s) {
  return s.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`([^`]*)`/g, "$1").replace(/\*\*?([^*]+)\*\*?/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/^#+\s/gm, "").replace(/^\s*[-*•]\s+/gm, "• ").trim();
}

/* ======================================================================
   Comms log
   ====================================================================== */
const log = $("#log");
function addMsg(kind, html, who) {
  const d = document.createElement("div"); d.className = "msg " + kind;
  d.innerHTML = (who ? `<span class="who">${who}</span>` : "") + `<div class="body">${html}</div>`;
  log.appendChild(d); log.scrollTop = log.scrollHeight; return d;
}
log.addEventListener("click", (e) => {
  if (e.target.classList.contains("copy")) {
    navigator.clipboard.writeText(e.target.nextElementSibling.textContent);
    e.target.textContent = "COPIED"; setTimeout(() => (e.target.textContent = "COPY"), 1200);
  }
});
let renderQueued = false;
function renderAI(sync = false) {
  if (sync) return paintAI();
  if (renderQueued) return; renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; paintAI(); });
}
function paintAI() {
    if (!S.aiEl) return;
    S.aiEl.querySelector(".body").innerHTML = md(S.aiText) || "&nbsp;";
    S.aiEl.querySelector(".body").classList.toggle("cursor", S.busy);
    log.scrollTop = log.scrollHeight;
    const cap = $("#caption .reply");
    if (cap) { const p = plain(S.aiText); cap.textContent = p.length > 420 ? "…" + p.slice(-420) : p; }
}
function setCaption(you, partial) {
  const c = $("#caption");
  c.innerHTML = (you ? `<div class="you">“${esc(you)}”</div>` : "") + (partial ? `<div class="partial">${esc(partial)}</div>` : "") + `<div class="reply"></div>`;
}

/* ======================================================================
   Activity panel
   ====================================================================== */
const TOOL_LABEL = {
  Read: ["Reading", i => (i.file_path || "").split("/").pop()], Write: ["Writing file", i => i.file_path],
  Edit: ["Editing", i => i.file_path], MultiEdit: ["Editing", i => i.file_path], Bash: ["Command", i => i.command],
  Glob: ["Finding files", i => i.pattern], Grep: ["Searching files", i => i.pattern],
  show_on_screen: ["Screen", i => i.title], sidebar_mode: ["Sidebar", i => (i.on ? "dock" : "expand")],
  web_search: ["Web search", i => i.query], web_fetch: ["Reading page", i => i.url],
  system_status: ["Diagnostics", () => "Polling system telemetry"], get_datetime: ["Chronometer", () => "Checking the time"],
  open_url: ["Browser", i => i.url], open_application: ["Launching", i => i.name],
  run_shell_command: ["Shell", i => i.command], list_directory: ["Filesystem", i => i.path || "~"],
  read_file: ["Reading file", i => i.path], write_file: ["Writing file", i => i.path],
  remember: ["Memory", i => "Storing: " + (i.fact || "")], forget: ["Memory", i => "Forgetting: " + (i.query || "")],
  set_timer: ["Timer", i => `${i.label || "Timer"} · ${fmtDur(i.seconds || 0)}`],
};
const ops = new Map();
function opDesc(name, input) {
  if (name && name.startsWith("mcp__")) return name.replace(/^mcp__(claude_ai_)?/, "").replace(/__/g, " · "); const t = TOOL_LABEL[name]; try { return t ? (t[1](input || {}) || "") : JSON.stringify(input); } catch { return ""; } }
function opStart(id, name, input) {
  const list = $("#activity"); list.querySelector(".empty")?.remove();
  let li = ops.get(id);
  if (!li) {
    li = document.createElement("li"); li.className = "op";
    li.innerHTML = `<span class="ic"></span><span class="nm"></span><span class="ds"></span>`;
    list.prepend(li); ops.set(id, li);
    S.ops++; $("#act-count").textContent = `${S.ops} op${S.ops === 1 ? "" : "s"}`;
  }
  li.querySelector(".nm").textContent = (TOOL_LABEL[name]?.[0] || name).toUpperCase();
  li.querySelector(".ds").textContent = opDesc(name, input);
  li.dataset.name = name;
  setState("thinking", esc(TOOL_LABEL[name]?.[0] || name) + "…");
}
function opUpdate(id, input) { const li = ops.get(id); if (li) li.querySelector(".ds").textContent = opDesc(li.dataset.name, input); }
function opEnd(id, ok, summary) {
  const li = ops.get(id); if (!li) return;
  li.classList.add(ok ? "done" : "fail");
  if (summary && (!ok || li.dataset.name === "web_search")) li.querySelector(".ds").textContent += (li.querySelector(".ds").textContent ? " — " : "") + summary;
}

/* ======================================================================
   Speech output — neural British voice (local Kokoro) with system-voice fallback.
   Speaks sentence by sentence as text streams in; next sentence is synthesised
   while the current one plays.
   ====================================================================== */
const synth = window.speechSynthesis;
let voices = [];
const TTS = { buf: "", inCode: false, saidCodeNote: false, queue: 0 };
const NV = { state: "idle", progress: 0, voices: {}, chain: Promise.resolve(), gen: 0, src: null, out: null, outFreq: null };

function pickVoice() {
  voices = synth ? synth.getVoices() : [];
  if (S.voiceName) { const v = voices.find(v => v.name === S.voiceName); if (v) return v; }
  const prefs = [/Daniel/i, /Google UK English Male/i, /Ryan.*Online/i, /George/i, /Arthur/i, /Oliver/i, /Thomas/i, /en-GB/i, /^en/i];
  for (const p of prefs) { const v = voices.find(v => p.test(v.name) || p.test(v.lang)); if (v) return v; }
  return voices[0];
}
function speakablize(s) {
  s = s.replace(/A\.R\.C\.H\.I\.(E\.)?/g, "Archie").replace(/\bARCHI\b/g, "Archie").replace(/\bArchi\b/g, "Archie");  // pronounce "Archie"
  return s.replace(/`([^`]*)`/g, "$1").replace(/\*\*?|__|#+\s/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "the link on screen").replace(/^\s*[-*•]\s+/gm, "").replace(/\|/g, " ")
    .replace(/\s+/g, " ").trim();
}
const useNeural = () => NV.state === "ready" && (S.config.tts_voice || "bm_george") !== "system";

function ctx() {
  audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === "suspended") audioCtx.resume();
  if (!NV.out) {
    NV.out = audioCtx.createAnalyser(); NV.out.fftSize = 256; NV.out.smoothingTimeConstant = .6;
    NV.outFreq = new Uint8Array(NV.out.frequencyBinCount); NV.out.connect(audioCtx.destination);
  }
  return audioCtx;
}
function holoChain(ac, src) {
  // Subtle "AI system" sheen: tighten lows, add presence/air, and a faint short doubling.
  const lo = ac.createBiquadFilter(); lo.type = "highpass"; lo.frequency.value = 90;
  const pres = ac.createBiquadFilter(); pres.type = "peaking"; pres.frequency.value = 3200; pres.Q.value = .9; pres.gain.value = 2.5;
  const air = ac.createBiquadFilter(); air.type = "highshelf"; air.frequency.value = 8000; air.gain.value = 3;
  const dry = ac.createGain(); dry.gain.value = 1;
  const dly = ac.createDelay(); dly.delayTime.value = 0.011;
  const wet = ac.createGain(); wet.gain.value = 0.16;
  const comp = ac.createDynamicsCompressor(); comp.threshold.value = -20; comp.ratio.value = 3;
  src.connect(lo); lo.connect(pres); pres.connect(air); air.connect(dry); air.connect(dly); dly.connect(wet);
  dry.connect(comp); wet.connect(comp); return comp;
}
function playBuffer(buf, g) {
  return new Promise((res) => {
    if (g !== NV.gen) return res();
    const ac = ctx(); const src = ac.createBufferSource(); src.buffer = buf;
    const tail = S.config.holo_filter !== false ? holoChain(ac, src) : src;
    tail.connect(NV.out); NV.src = src;
    src.onended = () => { if (NV.src === src) NV.src = null; res(); };
    setState("speaking"); pauseRecognition(); src.start();
  });
}
function speechDone() {
  TTS.queue = Math.max(0, TTS.queue - 1);
  if (TTS.queue === 0 && !(synth && synth.speaking) && !NV.src) {
    if (!S.busy) afterReply(); else setState("thinking");
    resumeRecognition();
  }
}
function say(text, force = false) {
  if ((!S.voiceOn && !force)) return;
  const t = speakablize(text); if (!t || !/[a-z0-9]/i.test(t)) return;
  noteSpoken(t);
  TTS.queue++;
  if (useNeural()) {
    const g = NV.gen;
    const audio = fetch("/api/tts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: t }) })
      .then(r => { if (!r.ok) throw new Error("tts"); return r.arrayBuffer(); })
      .then(b => ctx().decodeAudioData(b));
    audio.catch(() => {});
    NV.chain = NV.chain.then(async () => {
      if (g !== NV.gen) return;
      try { await playBuffer(await audio, g); } catch { if (g === NV.gen) await sayBrowser(t); }
    }).finally(speechDone);
  } else { sayBrowser(t).finally(speechDone); }
}
function sayBrowser(t) {
  return new Promise((res) => {
    if (!synth) return res();
    const u = new SpeechSynthesisUtterance(t);
    u.voice = pickVoice(); u.rate = S.rate; u.pitch = S.pitch;
    u.onstart = () => { setState("speaking"); pauseRecognition(); };
    u.onboundary = () => { S.targetLevel = 0.75 + Math.random() * 0.25; };
    u.onend = u.onerror = () => res();
    synth.speak(u);
  });
}
function ttsFeed(delta, final = false) {
  TTS.buf += delta;
  for (;;) {
    if (TTS.inCode) {
      const end = TTS.buf.indexOf("```"); if (end < 0) { if (final) TTS.buf = ""; return; }
      TTS.buf = TTS.buf.slice(end + 3).replace(/^[^\n]*\n?/, ""); TTS.inCode = false; continue;
    }
    const fence = TTS.buf.indexOf("```");
    const m = TTS.buf.match(/[\s\S]*?([.!?…]["”')\]]?(\s|$)|\n\n|\n(?=\s*[-*•\d]))/);
    const sEnd = m && (m.index + m[0].length < TTS.buf.length || final) ? m.index + m[0].length : -1;
    if (fence >= 0 && (sEnd < 0 || fence < sEnd)) {
      say(TTS.buf.slice(0, fence));
      if (!TTS.saidCodeNote) { say("I've put the details on screen."); TTS.saidCodeNote = true; }
      TTS.buf = TTS.buf.slice(fence + 3); TTS.inCode = true; continue;
    }
    if (sEnd > 0) { say(TTS.buf.slice(0, sEnd)); TTS.buf = TTS.buf.slice(sEnd); continue; }
    if (final) { say(TTS.buf); TTS.buf = ""; }
    return;
  }
}
function ttsReset() { TTS.buf = ""; TTS.inCode = false; TTS.saidCodeNote = false; }
function stopSpeaking() {
  if (typeof BARGE !== "undefined" && BARGE.paused) endBarge(false);
  NV.gen++; NV.chain = Promise.resolve();
  try { NV.src && NV.src.stop(); } catch {} NV.src = null;
  if (synth) synth.cancel(); TTS.queue = 0; ttsReset();
}
async function pollVoice() {
  try {
    const v = await (await fetch("/api/tts/status")).json();
    NV.state = v.state; NV.progress = v.progress; NV.voices = v.voices || {};
    const pill = $("#voice-pill");
    const label = { ready: "VOICE NEURAL", downloading: `VOICE ${Math.round(v.progress * 100)}%`, loading: "VOICE LOADING",
      unavailable: "VOICE SYSTEM", error: "VOICE SYSTEM", idle: "VOICE …" }[v.state];
    pill.textContent = label; pill.className = "pill " + (v.state === "ready" ? "good" : "dim");
    pill.title = v.state === "downloading" ? "Downloading the neural voice (one time, ~350 MB). Using the system voice meanwhile."
      : v.error ? "Neural voice unavailable: " + v.error + ". Using the system voice." : "Local neural voice: free, no usage";
    if (!["ready", "unavailable", "error"].includes(v.state)) setTimeout(pollVoice, 1500);
    if (!$("#settings").hidden) renderVoiceStatus();
  } catch { setTimeout(pollVoice, 3000); }
}

/* ======================================================================
   Speech input (Web Speech API)
   • Push-to-talk (mic button / Ctrl+Space)
   • Wake word "Archi" — or none at all in Always-listening mode
   • Follow-up window: after Archi answers a spoken question he keeps
     listening for a few seconds, so you can just keep talking
   • Barge-in: start talking while he speaks and he stops and listens
     (his own voice coming out of the speakers is filtered out)
   ====================================================================== */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const VP = {
  bargeMode: store.get("bargeMode", store.get("bargeIn", true) === false ? "off" : "strict"),  // off | strict | normal
  get bargeIn() { return this.bargeMode !== "off"; },
  followUp: store.get("followUp", true),
  followSecs: store.get("followSecs", 8), always: store.get("always", false),
};
let rec = null, recActive = false, recMode = null, pttFinal = "", armedUntil = 0, lastVoice = false;
const WAKE = /\b(?:hey|ok|okay|yo)?[\s,]*\b(archie|archy|archi|archee|harchie|r\.? ?chi)\b[,.!?]?\s*/i;
const SPOKEN = [];  // everything Archi said in this reply (+60s after), for echo filtering
const ECHO_MS = 90000;

const words = (t) => (t.toLowerCase().match(/[a-z0-9']+/g) || []);
function noteSpoken(t) { SPOKEN.push({ at: Date.now(), w: new Set(words(t)) }); while (SPOKEN.length && Date.now() - SPOKEN[0].at > ECHO_MS) SPOKEN.shift(); }
function isEcho(t) {
  const w = words(t); if (!w.length) return true;
  const recent = SPOKEN.filter(x => Date.now() - x.at < ECHO_MS);
  if (!recent.length) return false;
  const hit = w.filter(x => recent.some(r => r.w.has(x))).length;
  // Long transcripts that largely match what he said are his own voice coming back through the speakers.
  return hit / w.length >= (w.length >= 6 ? 0.4 : 0.5);
}
const isSpeaking = () => S.state === "speaking" || !!NV.src || !!(synth && synth.speaking);

function makeRec(continuous) {
  const r = new SR(); r.lang = navigator.language || "en-US"; r.continuous = continuous; r.interimResults = true;
  r.onstart = () => { recActive = true; };
  r.onend = () => {
    recActive = false;
    if (recMode === "ptt") {
      $("#btn-mic").classList.remove("on"); recMode = null;
      if (pttFinal.trim()) { lastVoice = true; sendUser(pttFinal.trim()); } else if (S.state === "listening") setState("idle");
      pttFinal = "";
    } else recMode = null;
  };
  r.onerror = (e) => {
    if (e.error === "not-allowed" || e.error === "service-not-allowed") {
      S.wake = false; VP.always = false; $("#wake-toggle").checked = false; store.set("wake", false);
      sysMsg("Microphone access was denied. Allow it in Chrome to use voice.");
    }
  };
  return r;
}
function startPTT() {
  if (S.micOff) { toast("<b>Microphone is off</b><p>Press the mic button in the top bar to let Archi hear you again.</p>", "", 5000); return; }
  if (!SR) return sysMsg("Speech recognition isn't supported in this browser. Use Chrome or Edge.");
  interrupt();
  stopRec();
  ensureMicAnalyser();
  recMode = "ptt"; pttFinal = ""; rec = makeRec(false);
  rec.onresult = (e) => {
    let interim = ""; pttFinal = "";
    for (const r of e.results) (r.isFinal ? (pttFinal += r[0].transcript) : (interim += r[0].transcript));
    setCaption(null, pttFinal + interim);
  };
  try { rec.start(); } catch {}
  $("#btn-mic").classList.add("on"); setState("listening"); setCaption(null, "");
}

function loopShouldRun() {
  if (S.micOff) return false;
  if (!SR || S.poweredOff || recMode === "ptt" || !$("#confirm").hidden) return false;
  if (S.wake || VP.always || Date.now() < armedUntil) return true;
  return isSpeaking() && VP.bargeIn && lastVoice;
}
function ensureLoop() {
  if (recMode === "loop" && recActive && !loopShouldRun()) { stopRec(); recMode = null; return; }
  if (!loopShouldRun() || recActive || recMode) return;
  recMode = "loop"; rec = makeRec(true);
  rec.onresult = onLoopResult;
  try { rec.start(); } catch { recMode = null; }
}
const startWake = ensureLoop;
setInterval(() => {
  ensureLoop();
  // follow-up window expired → back to standby
  if (S.state === "listening" && recMode !== "ptt" && !VP.always && armedUntil && Date.now() > armedUntil) {
    armedUntil = 0; setState("idle");
  }
}, 700);

function onLoopResult(e) {
  for (let k = e.resultIndex; k < e.results.length; k++) {
    const r = e.results[k], txt = r[0].transcript.trim();
    if (!txt) continue;
    if (isSpeaking()) {
      // Barge-in, made robust: a possible interruption only PAUSES Archi. He stops for real only
      // when a genuine command follows; otherwise he carries on where he left off.
      if (!VP.bargeIn || isEcho(txt)) continue;
      const called = WAKE.test(txt) || STOP_RX.test(txt);
      const sustained = VP.bargeMode === "normal" && words(txt).length >= 3;
      if (!called && !sustained && !BARGE.paused) continue;
      if (!BARGE.paused) pauseSpeech();
      if (!r.isFinal) { BARGE.heard = txt; continue; }
      const cmd = txt.replace(WAKE, "").trim();
      if (STOP_RX.test(txt) && words(cmd).length <= 3) {            // "stop" / "wait" / "never mind"
        endBarge(false); interrupt(); afterReply(); continue;
      }
      if (words(cmd).length >= 2 && (called || sustained)) {          // a real new request
        endBarge(false); interrupt(); armedUntil = Date.now() + 8000; fire(cmd); continue;
      }
      if (WAKE.test(txt) && words(cmd).length < 2) {                // just "Archi" → stop and listen
        endBarge(false); interrupt(); armWake(); continue;
      }
      endBarge(true);                                               // noise: keep talking
      continue;
    }
    const armed = VP.always || Date.now() < armedUntil;
    if (armed) {
      if (!r.isFinal) { setState("listening"); setCaption(null, txt.replace(WAKE, "")); armedUntil = Math.max(armedUntil, Date.now() + 4000); continue; }
      if (isEcho(txt)) continue;
      const cmd = txt.replace(WAKE, "").trim();
      if (words(cmd).length >= 1 && cmd.length > 1) fire(cmd); else armWake();
      continue;
    }
    const m = txt.match(WAKE);  // standby: needs the wake word
    if (m) {
      const cmd = txt.slice(m.index + m[0].length).trim();
      if (r.isFinal) { cmd.length > 1 ? fire(cmd) : armWake(); }
      else { setState("listening"); setCaption(null, cmd); armedUntil = Date.now() + 8000; ensureMicAnalyser(); }
    }
  }
}
/* ---- pause-then-confirm barge-in ---- */
const STOP_RX = /\b(stop|wait|hold on|hang on|pause|quiet|shush|shut up|enough|never ?mind|cancel|that's enough)\b/i;
const BARGE = { paused: false, timer: null, heard: "" };
function pauseSpeech() {
  BARGE.paused = true; BARGE.heard = "";
  try { audioCtx && audioCtx.state === "running" && audioCtx.suspend(); } catch {}
  try { synth && synth.speaking && synth.pause(); } catch {}
  clearTimeout(BARGE.timer);
  BARGE.timer = setTimeout(() => endBarge(true), 2500);  // nothing real followed → carry on
}
function endBarge(resume) {
  clearTimeout(BARGE.timer); BARGE.paused = false; BARGE.heard = "";
  try { audioCtx && audioCtx.state === "suspended" && audioCtx.resume(); } catch {}
  if (resume) { try { synth && synth.paused && synth.resume(); } catch {} }
}

function armWake() {
  armedUntil = Date.now() + 8000; chime(); setState("listening"); ensureMicAnalyser();
}
function fire(cmd) { armedUntil = 0; if (cmd.trim()) { chime(); lastVoice = true; sendUser(cmd.trim()); } }
function interrupt() {
  const was = isSpeaking() || S.busy;
  stopSpeaking();
  if (S.busy) cancelTurn();
  return was;
}
function afterReply() {
  // Flush anything the recognizer buffered while Archi was talking (his own voice),
  // so the follow-up window starts with a clean slate.
  if (recMode === "loop") { stopRec(); recMode = null; }
  // Follow-up window: keep listening briefly after a spoken exchange, no wake word needed.
  if (VP.followUp && lastVoice && !S.poweredOff && SR) {
    armedUntil = Date.now() + VP.followSecs * 1000;
    setState("listening", "Go ahead, no need to say “Archi”.");
    ensureLoop();
  } else if (!S.busy) setState("idle");
}
function stopRec() { try { rec && rec.abort(); } catch {} recActive = false; if (recMode === "loop") recMode = null; }
function pauseRecognition() { if (!VP.bargeIn && recMode === "loop") stopRec(); }
function resumeRecognition() { ensureLoop(); }

/* ======================================================================
   Sounds
   ====================================================================== */
function tone(freqs, dur = 0.12, vol = 0.05) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    let t = audioCtx.currentTime;
    for (const f of freqs) {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = "sine"; o.frequency.value = f; o.connect(g); g.connect(audioCtx.destination);
      g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vol, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.start(t); o.stop(t + dur + 0.02); t += dur * 0.7;
    }
  } catch {}
}
const chime = () => tone([880, 1320], 0.11, 0.04);
const alarm = () => tone([988, 784, 988, 784, 988], 0.22, 0.08);

/* ======================================================================
   WebSocket
   ====================================================================== */
function connect() {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  S.ws = ws;
  ws.onopen = () => { S.connected = true; S.offlineNoted = false; setConn("ONLINE", "live"); };
  ws.onclose = () => {
    if (S.poweredOff || S.updating) { if (S.updating) setTimeout(connect, 1500); return; }
    S.connected = false; setConn("OFFLINE", "down");
    if (S.busy) { setBusy(false); setState("idle"); }
    setTimeout(connect, 1500);
  };
  ws.onmessage = (e) => handle(JSON.parse(e.data));
}
function setConn(t, cls) { const c = $("#conn"); c.className = "pill " + cls; c.querySelector("b").textContent = t; }
function wsSend(o) { if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(o)); }

function handle(m) {
  switch (m.type) {
    case "ready": $("#model-pill").textContent = m.model.toUpperCase(); setMem(m.memory_count); break;
    case "turn_start": setBusy(true); setState("thinking"); break;
    case "thinking": if (S.state !== "speaking") setState("thinking"); break;
    case "text":
      if (!S.aiEl) S.aiEl = addMsg("ai", "", "A.R.C.H.I.");
      S.aiText += m.delta; renderAI(); ttsFeed(m.delta);
      if (S.state === "thinking" && !S.voiceOn) setState("speaking", "Streaming response…");
      break;
    case "reset_text": S.aiText = ""; stopSpeaking(); renderAI(); break;
    case "tool_pending": opStart(m.id, m.name, {}); break;
    case "tool_start": opStart(m.id, m.name, m.input); break;
    case "tool_update": opUpdate(m.id, m.input); break;
    case "tool_end": opEnd(m.id, m.ok, m.summary); if (S.state === "thinking") setState("thinking"); break;
    case "confirm_request": showConfirm(m); break;
    case "timer": addTimer(m.seconds, m.label); break;
    case "memory": setMem(m.count); break;
    case "usage": renderUsage(m); break;
    case "context_refresh": sysMsg("Conversation refreshed to keep usage low. Long-term memories are kept."); break;
    case "error": addMsg("err", esc(m.message)); say(m.message); break;
    case "reset_done": sysMsg("Context cleared. New session started."); break;
    case "turn_end":
      ttsFeed("", true);
      if (S.aiEl) { S.aiEl.querySelector(".body").classList.remove("cursor"); }
      setBusy(false); renderAI(true);
      if (m.cancelled && S.aiEl) S.aiEl.querySelector(".body").insertAdjacentHTML("beforeend", '<p class="dimmed" style="color:var(--dim)">— interrupted —</p>');
      S.aiEl = null; S.aiText = "";
      S.turns++; $("#turns").textContent = `${S.turns} exchange${S.turns === 1 ? "" : "s"}`;
      if (m.cancelled) { if (!isSpeaking() && S.state !== "listening") setState("idle"); }
      else if (TTS.queue === 0 && !isSpeaking()) afterReply();
      break;
    case "message_alert": onMessageAlert(m); break;
    case "messages_held": setHeld(m.count, m.why); break;
    case "messages_release": onMessagesRelease(m); break;
    case "focus": setFocusPill(m.minutes > 0 ? Date.now() + m.minutes * 60000 : 0, m.reason); break;
    case "screen_glance": flashGlance(); break;
    case "sidebar": break;  // layout follows the window width automatically
    case "screen_url": showScreenUrl(m.url, m.title); break;
    case "model": $("#model-pill").textContent = `PLAN · ${String(m.name).toUpperCase()}`; break;
    case "screen_doc": showScreenDoc(m.title, m.content); break;
  }
}
function setMem(n) { $("#mem-pill").textContent = `MEM ${n}`; }
function sysMsg(t) { addMsg("sys", esc(t)); }

/* ---- plan usage meter ---- */
function renderUsage(u) {
  S.usage = u;
  const pill = $("#usage-pill");
  const w5 = u.plan?.five_hour, w7 = u.plan?.seven_day;
  const pct = (w) => (w && w.utilization != null ? Math.round(w.utilization * 100) : null);
  const p5 = pct(w5), p7 = pct(w7);
  const parts = [];
  if (p5 != null) parts.push(`5H ${p5}%`);
  if (p7 != null) parts.push(`WK ${p7}%`);
  parts.push(`${u.requests_today}/${u.daily_limit}`);
  pill.textContent = "PLAN " + parts.join(" · ");
  const worst = Math.max(p5 ?? 0, p7 ?? 0);
  pill.className = "pill " + (worst >= u.cap_percent ? "crit" : worst >= u.cap_percent * 0.8 ? "warn" : "good");
  pill.title = `Claude plan usage. 5-hour window: ${p5 ?? "?"}%, weekly: ${p7 ?? "?"}%. Requests today: ${u.requests_today} of ${u.daily_limit}. Archi pauses himself at ${u.cap_percent}%.`;
  if (S.config.engine === "api") pill.hidden = true; else pill.hidden = false;
}

/* ---- power ---- */
const SHUTDOWN_RX = /^\s*(please\s+)?(shut\s*(yourself\s*)?down|power\s*(down|off)|turn\s*(yourself\s*)?off|go\s+offline|switch\s*off)\b/i;
async function powerOff() {
  $("#power").hidden = true; stopSpeaking(); stopRec(); S.wake = false;
  const bye = "Powering down. Goodbye.";
  setCaption(null); $("#caption .reply").textContent = bye; say(bye, true);
  await new Promise(r => setTimeout(r, useNeural() ? 1800 : 1400));
  S.poweredOff = true;
  try { await fetch("/api/shutdown", { method: "POST" }); } catch {}
  $("#offline").hidden = false;
  try { micStream && micStream.getTracks().forEach(t => t.stop()); } catch {}
}
$("#btn-power").onclick = () => { $("#power").hidden = false; $("#power-ok").focus(); };
$("#power-cancel").onclick = () => ($("#power").hidden = true);
$("#power-ok").onclick = powerOff;

function sendUser(text) {
  if (!text && !ATT.items.length) return;
  if (SHUTDOWN_RX.test(text) && text.split(/\s+/).length <= 6) { addMsg("user", esc(text), "YOU"); return powerOff(); }
  if (!S.connected) { if (!S.offlineNoted) { sysMsg("Not connected to the core. Retrying…"); S.offlineNoted = true; } return; }
  stopSpeaking(); ttsReset();
  if (S.busy) finalizeAI();
  const files = ATT.items.filter(a => a.path);
  if (!text) text = files.some(f => f.image) ? "What's in this? Help me with it." : "Take a look at this file and help me with it.";
  addMsg("user", esc(text) + (files.length ? `<div class="files">📎 ${files.map(f => esc(f.name)).join(", ")}</div>` : ""), "YOU");
  setCaption(text);
  S.aiEl = null; S.aiText = "";
  wsSend({ type: "user", text, files: files.map(f => f.path) });
  clearAttachments();
  setState("thinking");
}
function finalizeAI() { if (S.aiEl) S.aiEl.querySelector(".body").classList.remove("cursor"); S.aiEl = null; S.aiText = ""; }
function cancelTurn() { stopSpeaking(); if (S.busy) wsSend({ type: "cancel" }); if (S.state !== "listening") setState("idle"); }

/* ======================================================================
   Confirmation modal
   ====================================================================== */
function showConfirm(m) {
  S.confirmId = m.id;
  $("#confirm-reason").textContent = m.reason || (m.kind === "write_file" ? "Requesting permission to write a file." : "Requesting permission to run a command.");
  $("#confirm-detail").textContent = m.detail;
  $("#confirm").hidden = false; tone([660, 520], 0.15, 0.05);
  if (S.voiceOn) say("I'll need your authorization for that.");
  setTimeout(() => $("#confirm-ok").focus(), 50);
}
function answerConfirm(ok) {
  if (!S.confirmId) return;
  wsSend({ type: "confirm", id: S.confirmId, approved: ok }); S.confirmId = null; $("#confirm").hidden = true;
}
$("#confirm-ok").onclick = () => answerConfirm(true);
$("#confirm-deny").onclick = () => answerConfirm(false);

/* ======================================================================
   Timers
   ====================================================================== */
function fmtDur(s) { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0"); }
function addTimer(sec, label) {
  const end = Date.now() + sec * 1000;
  const el = document.createElement("div"); el.className = "timer";
  el.innerHTML = `<span>${esc(label)}</span><b>${fmtDur(sec)}</b><button title="Dismiss">×</button>`;
  $("#timers").appendChild(el);
  let rang = false, alarmIv = null;
  const iv = setInterval(() => {
    const left = (end - Date.now()) / 1000;
    el.querySelector("b").textContent = fmtDur(left);
    if (left <= 0 && !rang) {
      rang = true; el.classList.add("ring"); alarm(); alarmIv = setInterval(alarm, 2500);
      say(`Your ${label.toLowerCase().includes("timer") ? label : label + " timer"} is complete.`);
      setTimeout(() => clearInterval(alarmIv), 20000);
    }
  }, 250);
  el.querySelector("button").onclick = () => { clearInterval(iv); clearInterval(alarmIv); el.remove(); };
}

/* ======================================================================
   Telemetry
   ====================================================================== */
function setGauge(id, v) {
  const g = $(id); const off = 264 - (264 * Math.min(100, v)) / 100;
  g.querySelector(".val").style.strokeDashoffset = off;
  g.querySelector("b").textContent = Math.round(v);
  g.classList.toggle("hot", v >= 75 && v < 90); g.classList.toggle("crit", v >= 90);
}
function drawSpark() {
  const c = $("#spark"), x = c.getContext("2d"), dpr = devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
  c.width = w * dpr; c.height = h * dpr; x.scale(dpr, dpr);
  const acc = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
  const rgb = getComputedStyle(document.documentElement).getPropertyValue("--accent-rgb");
  x.strokeStyle = `rgba(${rgb}, .12)`; x.lineWidth = 1;
  for (let i = 1; i < 4; i++) { x.beginPath(); x.moveTo(0, h * i / 4); x.lineTo(w, h * i / 4); x.stroke(); }
  const d = S.cpuHist; if (d.length < 2) return;
  const step = w / 59;
  const pts = d.map((v, i) => [w - (d.length - 1 - i) * step, h - 2 - (v / 100) * (h - 4)]);
  const grad = x.createLinearGradient(0, 0, 0, h); grad.addColorStop(0, `rgba(${rgb}, .35)`); grad.addColorStop(1, `rgba(${rgb}, 0)`);
  x.beginPath(); x.moveTo(pts[0][0], h); pts.forEach(p => x.lineTo(...p)); x.lineTo(w, h); x.fillStyle = grad; x.fill();
  x.beginPath(); pts.forEach((p, i) => i ? x.lineTo(...p) : x.moveTo(...p));
  x.strokeStyle = acc; x.lineWidth = 1.5; x.shadowColor = acc; x.shadowBlur = 6; x.stroke();
  x.fillStyle = `rgba(${rgb}, .7)`; x.font = "10px JetBrains Mono, monospace"; x.shadowBlur = 0; x.fillText("CPU · 2 MIN", 4, 11);
}
async function pollStatus() {
  try {
    const s = await (await fetch("/api/status")).json();
    setGauge("#g-cpu", s.cpu_percent); setGauge("#g-mem", s.memory_percent); setGauge("#g-disk", s.disk_percent);
    S.cpuHist.push(s.cpu_percent); if (S.cpuHist.length > 60) S.cpuHist.shift(); drawSpark();
    $("#host").textContent = s.host; $("#s-os").textContent = s.os;
    $("#s-up").textContent = s.uptime_hours >= 24 ? `${(s.uptime_hours / 24).toFixed(1)} days` : `${s.uptime_hours} h`;
    $("#s-proc").textContent = s.process_count;
    $("#s-net").textContent = `${fmtMB(s.net_sent_mb)} / ${fmtMB(s.net_recv_mb)}`;
    $("#s-batt").textContent = s.battery ? `${s.battery.percent}% ${s.battery.plugged_in ? "⚡ AC" : "battery"}` : "AC power";
  } catch {}
}
const fmtMB = (mb) => mb > 1024 ? (mb / 1024).toFixed(1) + " GB" : Math.round(mb) + " MB";

function tickClock() {
  const d = new Date();
  $("#clock-time").textContent = d.toLocaleTimeString([], { hour12: false });
  $("#clock-date").textContent = d.toLocaleDateString([], { weekday: "short", day: "2-digit", month: "short", year: "numeric" });
}

/* ======================================================================
   Settings
   ====================================================================== */
async function loadConfig() { try { S.config = await (await fetch("/api/config")).json(); } catch { S.config = {}; } return S.config; }
async function saveConfig(body) {
  await fetch("/api/config", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return loadConfig();
}
function fillVoices() {
  const sel = $("#cfg-voice"); voices = synth ? synth.getVoices() : [];
  const cur = S.config.tts_voice || "bm_george";
  let html = `<optgroup label="Neural · British (local, free)">` +
    Object.entries(NV.voices || {}).map(([id, d]) => `<option value="${id}" ${cur === id ? "selected" : ""}>${esc(d)}</option>`).join("") + `</optgroup>`;
  const sys = pickVoice();
  html += `<optgroup label="System voice (fallback)">` +
    voices.filter(v => /^en/i.test(v.lang)).map(v => `<option value="system:${esc(v.name)}" ${cur === "system" && sys && sys.name === v.name ? "selected" : ""}>${esc(v.name)} (${v.lang})</option>`).join("") + `</optgroup>`;
  sel.innerHTML = html;
}
if (synth) synth.onvoiceschanged = () => { if (!$("#settings").hidden) fillVoices(); };
function renderVoiceStatus() {
  const el = $("#voice-status");
  const m = { ready: ["ok", "Neural voice online. Runs locally on your computer: free, and uses none of your Claude plan."],
    downloading: ["", `Downloading the neural voice, one time only (${Math.round(NV.progress * 100)}%). Using the system voice until it's ready.`],
    loading: ["", "Loading the neural voice…"],
    unavailable: ["bad", "Neural voice isn't installed, so the system voice is in use. Re-run the installer to add it."],
    error: ["bad", "Neural voice failed to load, so the system voice is in use."], idle: ["", "Starting voice engine…"] }[NV.state] || ["", ""];
  el.className = "note " + m[0]; el.textContent = m[1];
}
function selectEngine(v) {
  document.querySelectorAll("#engine-ctl button").forEach(b => b.classList.toggle("sel", b.dataset.v === v));
  $("#plan-box").hidden = v !== "plan"; $("#api-box").hidden = v !== "api"; S.engineSel = v;
}
function renderPlanStatus() {
  const a = S.config.plan_auth, el = $("#plan-status");
  if (!a) { el.className = "note"; el.textContent = ""; return; }
  if (!a.installed) { el.className = "note bad"; el.innerHTML = "Claude Code isn't installed. Quit ARCHI and run the installer again; it sets this up for you."; }
  else if (a.loggedIn === false) { el.className = "note bad"; el.innerHTML = "Claude Code isn't signed in. Open Terminal and run <code>claude auth login</code>, then sign in with your Claude account."; }
  else { el.className = "note ok"; el.innerHTML = "Connected to your Claude plan through Claude Code. No API key needed."; }
}
function openSettings() {
  const c = S.config;
  selectEngine(c.engine || "plan"); renderPlanStatus();
  $("#cfg-plan-model").value = c.plan_model || "haiku"; $("#cfg-steps").value = c.max_steps ?? 6;
  $("#cfg-cap").value = c.usage_cap_percent ?? 60; $("#cap-val").textContent = $("#cfg-cap").value;
  $("#cfg-daily").value = c.daily_request_limit ?? 100; $("#cfg-exch").value = c.max_exchanges ?? 12;
  $("#cfg-web").checked = c.web_enabled !== false;
  $("#cfg-smart").checked = c.smart_routing !== false; $("#cfg-smart-model").value = c.smart_model || "sonnet";
  $("#cfg-full").checked = c.full_tools !== false; $("#cfg-connectors").checked = c.claude_connectors !== false;
  fetch("/api/connections").then(r => r.json()).then(x => {
    const l = x.claude_connectors || [];
    $("#conn-list").textContent = l.length ? `(found: ${l.join(", ")})` : "(none found yet: they appear after Archi's next request, if your Claude account has any)";
  }).catch(() => {});
  $("#cfg-key").value = ""; $("#cfg-key-hint").textContent = c.key_from_env ? "Using ANTHROPIC_API_KEY from your environment." : c.has_key ? "A key is saved. Leave blank to keep it." : "Get one at console.anthropic.com → API Keys.";
  $("#cfg-effort").value = ["low", "medium", "high"].includes(c.effort) ? c.effort : "low";
  $("#cfg-name").value = c.user_name || ""; $("#cfg-hon").value = c.honorific || "";
  $("#cfg-rate").value = c.tts_speed ?? 1.0; $("#rate-val").textContent = (+$("#cfg-rate").value).toFixed(2) + "×";
  $("#cfg-holo").checked = c.holo_filter !== false;
  fillVoices(); renderVoiceStatus(); fillConnections(c); renderVoicePrefs();
  $("#cfg-theme").value = (!c.theme || c.theme === "auto") ? "sunshine" : c.theme;
  $("#cfg-login").checked = !!c.open_at_login; $("#cfg-fullscreen").checked = !!c.start_fullscreen;
  $("#cfg-autooff").value = c.auto_off_minutes ?? 30; $("#cfg-day-start").value = c.day_start ?? 7; $("#cfg-day-end").value = c.day_end ?? 19;
  if (!S.update) $("#upd-status").innerHTML = `Version <b>${esc(c.version || "—")}</b>`;
  $("#settings").hidden = false;
}
$("#engine-ctl").onclick = (e) => { const b = e.target.closest("button"); if (b) selectEngine(b.dataset.v); };
$("#cfg-cap").oninput = () => ($("#cap-val").textContent = $("#cfg-cap").value);
$("#cfg-rate").oninput = () => ($("#rate-val").textContent = (+$("#cfg-rate").value).toFixed(2) + "×");
$("#btn-settings").onclick = openSettings;
$("#settings-cancel").onclick = () => ($("#settings").hidden = true);
$("#cfg-theme").onchange = () => { S.config.day_start = +$("#cfg-day-start").value; S.config.day_end = +$("#cfg-day-end").value; applyTheme($("#cfg-theme").value); };
$("#tabs").onclick = (e) => {
  const b = e.target.closest("button"); if (!b) return;
  document.querySelectorAll("#tabs button").forEach(x => x.classList.toggle("sel", x === b));
  document.querySelectorAll("#settings .tab").forEach(t => (t.hidden = t.dataset.tab !== b.dataset.tab));
  if (b.dataset.tab === "conn") refreshConnections();
};
function voiceFields() {
  const v = $("#cfg-voice").value;
  if (v.startsWith("system:")) { S.voiceName = v.slice(7); store.set("voiceName", S.voiceName); return { tts_voice: "system" }; }
  return { tts_voice: v };
}
$("#cfg-test").onclick = async () => {
  const speed = +$("#cfg-rate").value; S.rate = speed;
  await saveConfig({ ...voiceFields(), tts_speed: speed, holo_filter: $("#cfg-holo").checked });
  stopSpeaking(); say("Good evening. All systems are operating within normal parameters, and I've taken the liberty of running a diagnostic.", true);
};
$("#settings-form").onsubmit = async (e) => {
  e.preventDefault();
  const body = {
    engine: S.engineSel, plan_model: $("#cfg-plan-model").value, max_steps: +$("#cfg-steps").value || 6,
    usage_cap_percent: +$("#cfg-cap").value, daily_request_limit: +$("#cfg-daily").value || 100,
    max_exchanges: +$("#cfg-exch").value || 12, web_enabled: $("#cfg-web").checked,
    smart_routing: $("#cfg-smart").checked, smart_model: $("#cfg-smart-model").value,
    full_tools: $("#cfg-full").checked, claude_connectors: $("#cfg-connectors").checked,
    effort: $("#cfg-effort").value, user_name: $("#cfg-name").value, honorific: $("#cfg-hon").value,
    tts_speed: +$("#cfg-rate").value, holo_filter: $("#cfg-holo").checked, ...voiceFields(),
    theme: $("#cfg-theme").value, day_start: +$("#cfg-day-start").value, day_end: +$("#cfg-day-end").value,
    ...connectionFields(),
    open_at_login: $("#cfg-login").checked, start_fullscreen: $("#cfg-fullscreen").checked, auto_off_minutes: Math.max(0, +$("#cfg-autooff").value || 0),
  };
  saveVoicePrefs();
  S.rate = body.tts_speed; store.set("rate", S.rate);
  const k = $("#cfg-key").value.trim(); if (k) body.api_key = k;
  await saveConfig(body); $("#settings").hidden = true; applyTheme(S.config.theme);
  $("#model-pill").textContent = S.config.model;
  wsSend({ type: "reset" });
  try { renderUsage(await (await fetch("/api/usage")).json()); } catch {}
  sysMsg("Configuration saved.");
};

/* ======================================================================
   Updates (from GitHub)
   ====================================================================== */
async function checkUpdates(manual = false) {
  const st = $("#upd-status");
  if (manual) { st.className = "note"; st.textContent = "Checking GitHub…"; }
  try {
    const r = await fetch("/api/update/check"); const u = await r.json();
    if (!r.ok) throw new Error(u.error || "check failed");
    S.update = u;
    $("#update-pill").hidden = !u.available;
    if (u.available) $("#update-pill").textContent = `⬆ UPDATE ${u.latest}`;
    $("#upd-apply").hidden = !u.available;
    st.className = "note " + (u.available ? "" : "ok");
    st.innerHTML = u.available
      ? `Version <b>${esc(u.current)}</b> → <b>${esc(u.latest)}</b> available.<br>${esc(u.notes || "")}`
      : `Version <b>${esc(u.current)}</b>. You're up to date.`;
  } catch (e) {
    if (manual) { st.className = "note bad"; st.textContent = "Couldn't reach GitHub. Check your internet connection."; }
  }
}
async function applyUpdate() {
  $("#settings").hidden = true; stopSpeaking();
  if (S.busy) cancelTurn();
  const ov = $("#updating"); ov.hidden = false; S.updating = true;
  const msg = $("#upd-msg");
  try {
    const r = await fetch("/api/update/apply", { method: "POST" }); const res = await r.json();
    if (!r.ok) throw new Error(res.error || "update failed");
    msg.textContent = `Installed ${res.version}. Restarting…`;
    const target = res.version;
    for (let i = 0; i < 90; i++) {
      await new Promise(r => setTimeout(r, 1000));
      try { const c = await (await fetch("/api/config", { cache: "no-store" })).json(); if (c.version === target) { location.reload(); return; } } catch {}
    }
    msg.textContent = "Update installed. Please close this window and open ARCHI again.";
  } catch (e) {
    msg.textContent = String(e.message || e) + "  Your current version is unchanged.";
    setTimeout(() => { ov.hidden = true; S.updating = false; }, 4000);
  }
}
$("#upd-check").onclick = () => checkUpdates(true);
$("#upd-apply").onclick = applyUpdate;
$("#update-pill").onclick = () => { openSettings(); setTimeout(() => $("#upd-status").scrollIntoView({ behavior: "smooth", block: "center" }), 100); };

/* ======================================================================
   A.R.C.H.I. 3: messages, focus, screen, connections, quick actions
   ====================================================================== */
function toast(html, cls = "", ms = 9000) {
  const t = document.createElement("div"); t.className = "toast " + cls; t.innerHTML = html;
  t.onclick = () => t.remove();
  $("#toasts").appendChild(t); setTimeout(() => t.classList.add("out"), ms); setTimeout(() => t.remove(), ms + 600);
}
function onMessageAlert(m) {
  const where = m.group ? ` in ${esc(m.group)}` : "";
  toast(`<b>✉ ${esc(m.from)}</b>${where}${m.priority ? ' <em class="vip">PRIORITY</em>' : ""}<p>${esc(m.text)}</p>`, m.priority ? "vip" : "", 12000);
  tone([1046, 1318], 0.12, 0.05);
  if (!m.speak) return;
  const who = m.from + (m.group ? ` in ${m.group}` : "");
  // Don't talk over Ishan or Archi mid-sentence; wait until quiet.
  const speakIt = () => say(m.read_text ? `Message from ${who}: ${m.text.slice(0, 220)}` : `You have a message from ${who}.`, true);
  if (isSpeaking() || S.state === "listening") setTimeout(speakIt, 2500); else speakIt();
}
function setHeld(n, why) {
  S.held = n || 0;
  const p = $("#held-pill"); p.hidden = !S.held; p.textContent = `✉ ${S.held} HELD`;
  if (why) p.title = `Held because ${why}. Click to hear them.`;
}
function onMessagesRelease(m) {
  setHeld(0);
  const list = m.messages || []; if (!list.length) return;
  const counts = {}; list.forEach(x => (counts[x.from] = (counts[x.from] || 0) + 1));
  const summary = Object.entries(counts).map(([k, v]) => `${v} from ${k}`).join(", ");
  addMsg("sys", esc(`While you were busy: ${summary}.`));
  list.forEach(x => toast(`<b>✉ ${esc(x.from)}</b>${x.group ? " in " + esc(x.group) : ""}<p>${esc(x.text)}</p>`, "", 15000));
  say(`While you were busy, you got ${list.length} message${list.length > 1 ? "s" : ""}: ${summary}.`, true);
  if (m.read_text) list.slice(0, 5).forEach(x => say(`${x.from} said: ${x.text.slice(0, 200)}`, true));
}
$("#held-pill").onclick = () => { lastVoice = false; sendUser("Read me the messages you held for me."); };

/* ---- focus mode ---- */
let focusTimer = null;
function setFocusPill(until, reason) {
  const p = $("#focus-pill"); clearInterval(focusTimer);
  if (!until || until < Date.now()) { p.hidden = true; return; }
  p.hidden = false;
  const tick = () => {
    const left = Math.max(0, until - Date.now());
    p.textContent = `◎ FOCUS ${Math.ceil(left / 60000)}m`; p.title = `${reason || "Focus mode"}: non-urgent messages are held. Click to end.`;
    if (!left) { clearInterval(focusTimer); p.hidden = true; }
  };
  tick(); focusTimer = setInterval(tick, 15000);
}
async function setFocus(minutes, reason = "focus mode") {
  await fetch("/api/focus", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ minutes, reason }) });
  setFocusPill(minutes ? Date.now() + minutes * 60000 : 0, reason);
  sysMsg(minutes ? `Focus mode on for ${minutes} minutes. Non-urgent messages will wait.` : "Focus mode off.");
}
$("#focus-pill").onclick = () => setFocus(0);

/* ---- microphone off: Archi hears nothing until it's turned back on ---- */
function setMicOff(off) {
  S.micOff = off; store.set("micOff", off);
  document.documentElement.classList.toggle("mic-off", off);
  const b = $("#btn-hear"); b.classList.toggle("off", off);
  b.title = off ? "Microphone OFF: Archi can't hear anything. Click to turn it back on (M)" : "Microphone on: click so Archi can't hear anything (M)";
  $("#btn-mic").disabled = off;
  if (off) {
    armedUntil = 0; stopRec(); recMode = null; $("#btn-mic").classList.remove("on");
    try { micStream && micStream.getTracks().forEach(t => t.stop()); } catch {}  // release the mic (macOS orange dot goes away)
    micStream = null; analyser = null;
  } else if (S.wake || VP.always) { ensureMicAnalyser(); ensureLoop(); }
  if (S.state === "idle" || S.state === "listening") setState("idle");
}
$("#btn-hear").onclick = () => { setMicOff(!S.micOff); sysMsg(S.micOff ? "Microphone off. Archi can't hear anything until you turn it back on." : "Microphone on."); };
setMicOff(S.micOff);

/* ---- Archi's screen (pages + study sheets inside his window) ---- */
const SCR = { url: "", doc: "" };
async function openScreen(title) {
  $("#screen-title").textContent = title || "Screen";
  $("#screen").hidden = false; document.documentElement.classList.add("screen-on");
  if (innerWidth < 900) { try { await fetch("/api/sidebar/off", { method: "POST" }); } catch {} }  // un-dock to full size
}
function showScreenUrl(url, title) {
  SCR.url = url; SCR.doc = "";
  $("#screen-doc").hidden = true; const f = $("#screen-frame"); f.hidden = false; f.src = url;
  openScreen(title && title !== url ? title : new URL(url).hostname.replace(/^www\./, ""));
}
function renderMathDoc(text) {
  const math = [];
  const keep = (m) => { math.push(m); return `@@MATH${math.length - 1}@@`; };
  const prot = text.replace(/\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\$[^$\n]+?\$|\\\([\s\S]+?\\\)/g, keep);
  return md(prot).replace(/@@MATH(\d+)@@/g, (_, i) => esc(math[+i]));
}
function showScreenDoc(title, content) {
  SCR.url = ""; SCR.doc = content;
  const [q, ans] = content.split(/^\s*-{3}answers-{3}\s*$/m);
  const el = $("#screen-doc");
  el.innerHTML = renderMathDoc(q) + (ans ? `<button type="button" class="hud-btn ghost answers-btn">SHOW ANSWERS</button><div class="answers" hidden>${renderMathDoc(ans)}</div>` : "");
  const btn = el.querySelector(".answers-btn");
  if (btn) btn.onclick = () => { const a = el.querySelector(".answers"); a.hidden = !a.hidden; btn.textContent = a.hidden ? "SHOW ANSWERS" : "HIDE ANSWERS"; };
  if (window.renderMathInElement) renderMathInElement(el, { delimiters: [
    { left: "$$", right: "$$", display: true }, { left: "\\[", right: "\\]", display: true },
    { left: "$", right: "$", display: false }, { left: "\\(", right: "\\)", display: false } ], throwOnError: false });
  $("#screen-frame").hidden = true; $("#screen-frame").src = "about:blank"; el.hidden = false; el.scrollTop = 0;
  openScreen(title);
}
function closeScreen() {
  $("#screen").hidden = true; document.documentElement.classList.remove("screen-on");
  $("#screen-frame").src = "about:blank";
}
$("#screen-close").onclick = closeScreen;
$("#screen-ext").onclick = () => {
  if (SCR.url) { window.open(SCR.url, "_blank"); return; }
  const w = window.open("", "_blank"); if (w) { w.document.title = $("#screen-title").textContent; w.document.body.innerHTML = $("#screen-doc").innerHTML; }
};

/* ---- attachments: files & photos for Claude ---- */
const ATT = { items: [] };
function renderAttachments() {
  const box = $("#attachments"); box.hidden = !ATT.items.length;
  box.innerHTML = ATT.items.map((a, i) => `<div class="att ${a.path ? "" : "up"}">${a.preview ? `<img src="${a.preview}" alt="">` : `<div class="ico">${esc((a.name.split(".").pop() || "FILE").slice(0, 4).toUpperCase())}</div>`}<span>${esc(a.name)}</span><button type="button" data-i="${i}" title="Remove">×</button></div>`).join("");
}
function clearAttachments() { ATT.items.forEach(a => a.preview && URL.revokeObjectURL(a.preview)); ATT.items = []; renderAttachments(); }
async function addFiles(list) {
  for (const f of list) {
    if (f.size > 30 * 1024 * 1024) { toast(`<b>${esc(f.name)}</b><p>Too large (30 MB max).</p>`); continue; }
    const item = { name: f.name || "pasted-image.png", preview: f.type.startsWith("image/") ? URL.createObjectURL(f) : "", path: "" };
    ATT.items.push(item); renderAttachments();
    try {
      const r = await (await fetch("/api/upload?name=" + encodeURIComponent(item.name), { method: "POST", body: f })).json();
      if (r.error) throw new Error(r.error);
      item.path = r.path; item.image = r.image;
    } catch (e) { ATT.items = ATT.items.filter(x => x !== item); toast(`<b>Couldn't attach ${esc(item.name)}</b><p>${esc(String(e.message || e))}</p>`); }
    renderAttachments();
  }
  $("#input").focus();
}
$("#btn-attach").onclick = () => $("#file-input").click();
$("#file-input").onchange = (e) => { addFiles([...e.target.files]); e.target.value = ""; };
$("#attachments").onclick = (e) => { const b = e.target.closest("button[data-i]"); if (b) { ATT.items.splice(+b.dataset.i, 1); renderAttachments(); } };
let dragDepth = 0;
addEventListener("dragenter", (e) => { if (e.dataTransfer?.types?.includes("Files")) { dragDepth++; $("#dropzone").hidden = false; } });
addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; $("#dropzone").hidden = true; } });
addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", (e) => { e.preventDefault(); dragDepth = 0; $("#dropzone").hidden = true; if (e.dataTransfer?.files?.length) addFiles([...e.dataTransfer.files]); });
addEventListener("paste", (e) => { const fs = [...(e.clipboardData?.files || [])]; if (fs.length) { e.preventDefault(); addFiles(fs); } });

/* ---- sidebar mode (dock beside Chrome) ---- */
$("#btn-dock").onclick = async () => {
  const docked = innerWidth < 560;
  const r = await (await fetch("/api/sidebar/" + (docked ? "off" : "on"), { method: "POST" })).json();
  if (!r.ok) toast(`<b>Sidebar mode</b><p>${esc(r.error)}. If macOS asked to let ARCHI control Chrome, click OK and try again.</p>`, "", 9000);
};

/* ---- screen ---- */
function flashGlance() { const r = $("#reactor-wrap"); r.classList.remove("glance"); void r.offsetWidth; r.classList.add("glance"); }
async function lookCountdown(prompt) {
  const box = $("#look-count"); box.hidden = false;
  for (let n = 3; n > 0; n--) { box.querySelector("b").textContent = n; tone([660], 0.08, 0.04); await new Promise(r => setTimeout(r, 1000)); }
  box.hidden = true; lastVoice = false;
  sendUser(prompt || "Look at my screen and tell me anything useful about what I'm working on.");
}
$("#btn-look").onclick = () => lookCountdown();

/* ---- quick actions ---- */
$("#chips").onclick = (e) => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.focus) return setFocus(+b.dataset.focus, "focus session");
  if (b.dataset.look) return lookCountdown(b.dataset.say);
  lastVoice = false; sendUser(b.dataset.say);
};

/* ---- morning briefing ---- */
function shouldMorningBrief() {
  const h = new Date().getHours();
  return S.config.morning_briefing !== false && h >= 4 && h < 12 && store.get("lastBrief", "") !== new Date().toDateString();
}

/* ---- voice prefs (interrupt / follow-up / always listening) ---- */
function renderVoicePrefs() {
  $("#vp-barge").value = VP.bargeMode; $("#vp-follow").checked = VP.followUp;
  $("#vp-secs").value = VP.followSecs; $("#vp-always").checked = VP.always;
}
function saveVoicePrefs() {
  VP.bargeMode = $("#vp-barge").value; VP.followUp = $("#vp-follow").checked;
  VP.followSecs = Math.max(3, Math.min(30, +$("#vp-secs").value || 8)); VP.always = $("#vp-always").checked;
  store.set("bargeMode", VP.bargeMode); store.set("followUp", VP.followUp); store.set("followSecs", VP.followSecs); store.set("always", VP.always);
  if (VP.always) ensureMicAnalyser();
  ensureLoop(); if (S.state === "idle") setState("idle");
}

/* ---- connections tab ---- */
function fillConnections(c) {
  $("#cfg-msg").checked = !!c.messages_enabled; $("#cfg-vip").value = c.priority_contacts || "";
  $("#cfg-hold").value = String(Math.round(c.hold_hours || 3)); $("#cfg-busy").value = c.busy_apps || "";
  $("#cfg-readaloud").checked = c.read_messages_aloud !== false;
  $("#cfg-gurl").value = c.google_url || ""; $("#cfg-planner").value = c.planner_links || "";
  $("#cfg-city").value = c.city || ""; $("#cfg-units").value = c.temp_units || "fahrenheit";
  $("#cfg-region").value = c.news_region || "US"; $("#cfg-morning").checked = c.morning_briefing !== false;
}
function connectionFields() {
  return {
    messages_enabled: $("#cfg-msg").checked, priority_contacts: $("#cfg-vip").value, hold_hours: +$("#cfg-hold").value,
    busy_apps: $("#cfg-busy").value, read_messages_aloud: $("#cfg-readaloud").checked,
    google_url: $("#cfg-gurl").value.trim(), planner_links: $("#cfg-planner").value,
    city: $("#cfg-city").value.trim(), temp_units: $("#cfg-units").value, news_region: $("#cfg-region").value,
    morning_briefing: $("#cfg-morning").checked,
  };
}
async function refreshConnections() {
  try {
    const c = await (await fetch("/api/connections")).json();
    setHeld(c.held);
    if (c.busy?.until) setFocusPill(c.busy.until * 1000, c.busy.why);
    const ms = $("#msg-status");
    const txt = { ok: ["ok", "Connected. Archi is watching for new texts."], no_access: ["bad", "Archi needs Full Disk Access to see your Messages. Open Full Disk Access, click +, and add the ARCHI app from your Applications folder (if it's not listed, also add Terminal), then restart ARCHI."],
      off: ["", "Off."], unsupported: ["bad", "Messages are only available on a Mac."] }[c.messages] || ["", ""];
    ms.className = "note " + txt[0]; ms.textContent = c.messages_enabled || c.messages !== "ok" ? txt[1] : "Ready. Tick the box above to turn it on.";
  } catch {}
}
document.querySelectorAll("[data-pane]").forEach(b => (b.onclick = () => fetch("/api/open_pane/" + b.dataset.pane, { method: "POST" })));
$("#screen-test").onclick = async () => {
  const el = $("#screen-status"); el.className = "note"; el.textContent = "Testing…";
  const r = await (await fetch("/api/screen/test")).json();
  el.className = "note " + (r.screen === "ok" ? "ok" : "bad");
  el.textContent = r.screen === "ok" ? "Screen access works. If Archi only ever sees your wallpaper, give the ARCHI app Screen Recording permission and restart it."
    : r.screen === "unsupported" ? "Screen capture is only available on a Mac." : "Screen access blocked. Open Screen Recording, add the ARCHI app, then restart ARCHI.";
};
document.querySelectorAll("[data-wp]").forEach(b => (b.onclick = async () => {
  const el = $("#wp-status"); el.className = "note"; el.textContent = "Setting your wallpaper… (if macOS asks to let ARCHI control System Events, click OK)";
  const r = await (await fetch("/api/wallpaper", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ theme: b.dataset.wp }) })).json();
  el.className = "note " + (r.ok ? "ok" : "bad");
  el.textContent = r.ok ? "Done. Archi is now your desktop wallpaper." : `Couldn't set it: ${r.error}`;
}));
$("#g-copy").onclick = async () => {
  const code = await (await fetch("/api/google/script")).text();
  try { await navigator.clipboard.writeText(code); $("#g-copy").textContent = "COPIED ✓"; }
  catch { const w = window.open("", "_blank"); w.document.write("<pre>" + esc(code) + "</pre>"); }
  setTimeout(() => ($("#g-copy").textContent = "COPY SCRIPT"), 2500);
};
$("#g-test").onclick = async () => {
  const el = $("#g-status"); el.className = "note"; el.textContent = "Connecting to Google…";
  await saveConfig({ google_url: $("#cfg-gurl").value.trim(), planner_links: $("#cfg-planner").value });
  const r = await (await fetch("/api/google/test")).json();
  el.className = "note " + (r.ok ? "ok" : "bad");
  el.textContent = r.ok ? `Connected to ${r.email || "your Google account"}. Gmail and planner are ready.` : `Not connected yet: ${r.error}`;
};

/* ======================================================================
   Controls & hotkeys
   ====================================================================== */
$("#composer").onsubmit = (e) => { e.preventDefault(); const v = $("#input").value.trim(); if (!v && !ATT.items.length) return; $("#input").value = ""; lastVoice = false; sendUser(v); };
$("#btn-stop").onclick = cancelTurn;
$("#btn-mic").onclick = () => (recMode === "ptt" ? rec?.stop() : startPTT());
$("#btn-voice").onclick = () => { S.voiceOn = !S.voiceOn; store.set("voiceOn", S.voiceOn); $("#btn-voice").classList.toggle("off", !S.voiceOn); if (!S.voiceOn) stopSpeaking(); };
$("#btn-voice").classList.toggle("off", !S.voiceOn);
$("#btn-reset").onclick = () => { stopSpeaking(); wsSend({ type: "reset" }); log.innerHTML = ""; setCaption(""); S.turns = 0; $("#turns").textContent = "0 exchanges"; };
$("#wake-toggle").checked = S.wake;
$("#wake-toggle").onchange = (e) => {
  S.wake = e.target.checked; store.set("wake", S.wake);
  if (S.wake) { if (!SR) { sysMsg("Wake word needs Chrome or Edge."); e.target.checked = S.wake = false; return; } ensureMicAnalyser(); startWake(); sysMsg("Wake word active: say “Archi, …”."); }
  else { stopRec(); recMode = null; }
  if (S.state === "idle") setState("idle");
};
addEventListener("keydown", (e) => {
  if (!$("#confirm").hidden) {
    if (e.key === "y" || e.key === "Y") { e.preventDefault(); answerConfirm(true); }
    if (e.key === "n" || e.key === "N" || e.key === "Escape") { e.preventDefault(); answerConfirm(false); }
    return;
  }
  if (e.key === "Escape") { if (!$("#power").hidden) $("#power").hidden = true; else if (!$("#settings").hidden) $("#settings").hidden = true; else cancelTurn(); }
  if (e.code === "Space" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); recMode === "ptt" ? rec?.stop() : startPTT(); }
  const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName);
  if (!typing && (e.key === "m" || e.key === "M") && !e.metaKey && !e.ctrlKey) { e.preventDefault(); $("#btn-hear").click(); }
  if (!typing && e.key === "/") { e.preventDefault(); $("#input").focus(); }
});

/* ======================================================================
   Boot sequence
   ====================================================================== */
const BOOT_LINES = [
  ["Initializing neural interface", "ok"], ["Loading language core · Claude", "ok"], ["Calibrating voice synthesis", "ok"],
  ["Mounting local toolchain · 19 modules", "ok"], ["Linking news & web uplink", "ok"], ["Restoring long-term memory", "ok"],
  ["Checking on Ishan's messages, discreetly", "ok"], ["Brewing a fresh pot of competence", "ok"],
  ["Establishing secure local channel · 127.0.0.1", "ok"], ["Running diagnostics", "ok"],
];
async function boot() {
  const logEl = $("#boot-log"); const cfgP = loadConfig();
  for (const [t] of BOOT_LINES) {
    logEl.innerHTML += `<span class="acc">›</span> ${t} `;
    await new Promise(r => setTimeout(r, 140 + Math.random() * 160));
    logEl.innerHTML += `<span class="ok">[ OK ]</span>\n`; logEl.scrollTop = 1e9;
  }
  const cfg = await cfgP;
  const why = cfg.engine === "plan"
    ? (!cfg.plan_auth?.installed ? "Claude Code not installed. Setup required." : "Claude Code not signed in. Setup required.")
    : "API key not configured. Setup required.";
  logEl.innerHTML += cfg.ready ? `<span class="ok">All systems nominal.</span>` : `<span style="color:var(--warn)">${why}</span>`;
  const btn = $("#boot-btn"); btn.disabled = false; btn.focus();
  btn.onclick = launch;
}
function greeting() {
  const h = new Date().getHours();
  const part = h < 5 ? "You're up late" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
  const who = S.config.honorific || S.config.user_name;
  return `${part}${who ? ", " + who : ""}. Archi here. All systems are online, more or less on time.`;
}
let launched = false;
function launch() {
  if (launched) return; launched = true;
  $("#boot").classList.add("gone"); $("#app").classList.add("on");
  tone([440, 660, 990], 0.18, 0.04);
  connect(); setState("idle"); tickClock(); setInterval(tickClock, 1000); pollStatus(); setInterval(pollStatus, 2000);
  if (synth) synth.getVoices();
  ctx(); pollVoice(); setTimeout(() => checkUpdates(false), 4000); setInterval(() => checkUpdates(false), 30 * 60 * 1000);
  applyTheme(S.config.theme || S.theme); refreshConnections(); setInterval(refreshConnections, 20000);
  setTimeout(() => {
    if (!S.config.ready) {
      say(S.config.engine === "plan" ? "Before I can be of use, Claude Code needs to be signed in to your Claude account." : "Before I can be of use, I'll need an Anthropic API key.");
      openSettings();
    }
    else if (shouldMorningBrief()) { store.set("lastBrief", new Date().toDateString()); lastVoice = false; sendUser("Good morning. Give me my morning briefing."); }
    else { const g = greeting(); setCaption(null); $("#caption .reply").textContent = g; say(g); }
    if (S.wake) { ensureMicAnalyser(); startWake(); }
  }, 900);
  $("#input").focus();
}
addEventListener("keydown", (e) => { if (e.key === "Enter" && !$("#boot").classList.contains("gone") && !$("#boot-btn").disabled) launch(); }, { once: false });
boot();
})();
