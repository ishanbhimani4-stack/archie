/* J.A.R.V.I.S. — HUD client */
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
  usage: null, poweredOff: false, engineSel: "plan",
  ws: null, connected: false, config: {},
  state: "idle",               // idle | listening | thinking | speaking
  busy: false,
  voiceOn: store.get("voiceOn", true),
  wake: store.get("wake", false),
  rate: store.get("rate", 1.02), pitch: store.get("pitch", 0.92),
  voiceName: store.get("voiceName", ""),
  accent: store.get("accent", "#00e5ff"),
  aiEl: null, aiText: "", turns: 0, ops: 0,
  level: 0, targetLevel: 0,
  cpuHist: [],
  confirmId: null,
};

/* ======================================================================
   Accent colour
   ====================================================================== */
function applyAccent(hex) {
  const n = parseInt(hex.slice(1), 16);
  const rgb = `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
  document.documentElement.style.setProperty("--accent", hex);
  document.documentElement.style.setProperty("--accent-rgb", rgb);
  S.accent = hex; store.set("accent", hex);
  document.querySelectorAll("#swatches button").forEach(b => b.classList.toggle("sel", b.dataset.c === hex));
}
applyAccent(S.accent);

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
  if (analyser) return;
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
    const acc = getComputedStyle(document.body).getPropertyValue("--accent").trim() || "#00e5ff";
    x.strokeStyle = acc; x.shadowColor = acc; x.shadowBlur = 8; x.lineCap = "round";
    for (let i = 0; i < N; i++) {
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
  idle: ["STANDING BY", () => S.wake ? "Listening for “Jarvis”…" : "Press <kbd>Ctrl</kbd> + <kbd>Space</kbd> to speak, or type below"],
  listening: ["LISTENING", () => "Go ahead."],
  thinking: ["PROCESSING", () => "Working on it…"],
  speaking: ["RESPONDING", () => "Press <kbd>Esc</kbd> to interrupt"],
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
      const ordered = /^\s*\d+\./.test(L); const items = [];
      while (i < lines.length && /^\s*([-*•]|\d+\.)\s+/.test(lines[i])) items.push(`<li>${inline(lines[i++].replace(/^\s*([-*•]|\d+\.)\s+/, ""))}</li>`);
      out.push(`<${ordered ? "ol" : "ul"}>${items.join("")}</${ordered ? "ol" : "ul"}>`); continue;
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
  web_search: ["Web search", i => i.query], web_fetch: ["Reading page", i => i.url],
  system_status: ["Diagnostics", () => "Polling system telemetry"], get_datetime: ["Chronometer", () => "Checking the time"],
  open_url: ["Browser", i => i.url], open_application: ["Launching", i => i.name],
  run_shell_command: ["Shell", i => i.command], list_directory: ["Filesystem", i => i.path || "~"],
  read_file: ["Reading file", i => i.path], write_file: ["Writing file", i => i.path],
  remember: ["Memory", i => "Storing: " + (i.fact || "")], forget: ["Memory", i => "Forgetting: " + (i.query || "")],
  set_timer: ["Timer", i => `${i.label || "Timer"} · ${fmtDur(i.seconds || 0)}`],
};
const ops = new Map();
function opDesc(name, input) { const t = TOOL_LABEL[name]; try { return t ? (t[1](input || {}) || "") : JSON.stringify(input); } catch { return ""; } }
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
    if (!S.busy) setState("idle"); else setState("thinking"); resumeRecognition();
  }
}
function say(text, force = false) {
  if ((!S.voiceOn && !force)) return;
  const t = speakablize(text); if (!t || !/[a-z0-9]/i.test(t)) return;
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
   Speech input (Web Speech API) — push-to-talk + wake word
   ====================================================================== */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null, recActive = false, recMode = null, pttFinal = "", wakeArmed = false, wakeTimer = null, recPaused = false;
const WAKE = /\b(jarvis|jarvas|jervis)\b[,.!?]?\s*/i;

function makeRec(continuous) {
  const r = new SR(); r.lang = navigator.language || "en-US"; r.continuous = continuous; r.interimResults = true;
  r.onstart = () => { recActive = true; };
  r.onend = () => {
    recActive = false;
    if (recMode === "ptt") {
      $("#btn-mic").classList.remove("on"); recMode = null;
      if (pttFinal.trim()) sendUser(pttFinal.trim()); else if (S.state === "listening") setState("idle");
      pttFinal = "";
    }
    if (S.wake && !recPaused && recMode !== "ptt") setTimeout(startWake, 250);
  };
  r.onerror = (e) => {
    if (e.error === "not-allowed" || e.error === "service-not-allowed") {
      S.wake = false; $("#wake-toggle").checked = false; store.set("wake", false);
      sysMsg("Microphone access was denied. Allow it in your browser to use voice.");
    }
  };
  return r;
}
function startPTT() {
  if (!SR) return sysMsg("Speech recognition isn't supported in this browser — use Chrome or Edge.");
  stopSpeaking();
  if (S.busy) cancelTurn();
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
function startWake() {
  if (!SR || !S.wake || recActive || recPaused || S.state === "speaking") return;
  recMode = "wake"; rec = makeRec(true);
  rec.onresult = (e) => {
    for (let k = e.resultIndex; k < e.results.length; k++) {
      const r = e.results[k], txt = r[0].transcript;
      if (!wakeArmed) {
        const m = txt.match(WAKE);
        if (m) {
          const cmd = txt.slice(m.index + m[0].length);
          if (r.isFinal && cmd.trim().length > 1) { fire(cmd); continue; }
          if (!r.isFinal) { setState("listening"); setCaption(null, cmd); }
          else armWake();
        }
      } else {
        setCaption(null, txt);
        if (r.isFinal && txt.trim()) fire(txt.replace(WAKE, ""));
      }
    }
  };
  try { rec.start(); } catch {}
}
function armWake() {
  wakeArmed = true; chime(); setState("listening"); ensureMicAnalyser();
  clearTimeout(wakeTimer); wakeTimer = setTimeout(() => { wakeArmed = false; if (S.state === "listening") setState("idle"); }, 8000);
}
function fire(cmd) { wakeArmed = false; clearTimeout(wakeTimer); if (cmd.trim()) { chime(); sendUser(cmd.trim()); } }
function stopRec() { try { rec && rec.abort(); } catch {} recActive = false; }
function pauseRecognition() { if (recMode === "wake") { recPaused = true; stopRec(); } }
function resumeRecognition() { if (recPaused) { recPaused = false; setTimeout(startWake, 300); } }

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
  ws.onopen = () => { S.connected = true; setConn("ONLINE", "live"); };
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
      if (!S.aiEl) S.aiEl = addMsg("ai", "", "J.A.R.V.I.S.");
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
      if (!synth || !synth.speaking) setState("idle");
      break;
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
  pill.title = `Claude plan usage. 5-hour window: ${p5 ?? "?"}%, weekly: ${p7 ?? "?"}%. Requests today: ${u.requests_today} of ${u.daily_limit}. JARVIS pauses itself at ${u.cap_percent}%.`;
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
  if (SHUTDOWN_RX.test(text) && text.split(/\s+/).length <= 6) { addMsg("user", esc(text), "YOU"); return powerOff(); }
  if (!S.connected) return sysMsg("Not connected to the core. Retrying…");
  stopSpeaking(); ttsReset();
  if (S.busy) finalizeAI();
  addMsg("user", esc(text), "YOU");
  setCaption(text);
  S.aiEl = null; S.aiText = "";
  wsSend({ type: "user", text });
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
  if (!a.installed) { el.className = "note bad"; el.innerHTML = "Claude Code isn't installed. Quit JARVIS and run the installer again; it sets this up for you."; }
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
  $("#cfg-key").value = ""; $("#cfg-key-hint").textContent = c.key_from_env ? "Using ANTHROPIC_API_KEY from your environment." : c.has_key ? "A key is saved. Leave blank to keep it." : "Get one at console.anthropic.com → API Keys.";
  $("#cfg-effort").value = ["low", "medium", "high"].includes(c.effort) ? c.effort : "low";
  $("#cfg-name").value = c.user_name || ""; $("#cfg-hon").value = c.honorific || "";
  $("#cfg-rate").value = c.tts_speed ?? 1.0; $("#rate-val").textContent = (+$("#cfg-rate").value).toFixed(2) + "×";
  $("#cfg-holo").checked = c.holo_filter !== false;
  fillVoices(); renderVoiceStatus(); applyAccent(S.accent);
  if (!S.update) $("#upd-status").innerHTML = `Version <b>${esc(c.version || "—")}</b>`;
  $("#settings").hidden = false;
}
$("#engine-ctl").onclick = (e) => { const b = e.target.closest("button"); if (b) selectEngine(b.dataset.v); };
$("#cfg-cap").oninput = () => ($("#cap-val").textContent = $("#cfg-cap").value);
$("#cfg-rate").oninput = () => ($("#rate-val").textContent = (+$("#cfg-rate").value).toFixed(2) + "×");
$("#btn-settings").onclick = openSettings;
$("#settings-cancel").onclick = () => ($("#settings").hidden = true);
$("#swatches").onclick = (e) => { if (e.target.dataset.c) applyAccent(e.target.dataset.c); };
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
    effort: $("#cfg-effort").value, user_name: $("#cfg-name").value, honorific: $("#cfg-hon").value,
    tts_speed: +$("#cfg-rate").value, holo_filter: $("#cfg-holo").checked, ...voiceFields(),
  };
  S.rate = body.tts_speed; store.set("rate", S.rate);
  const k = $("#cfg-key").value.trim(); if (k) body.api_key = k;
  await saveConfig(body); $("#settings").hidden = true;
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
    msg.textContent = "Update installed. Please close this window and open JARVIS again.";
  } catch (e) {
    msg.textContent = String(e.message || e) + "  Your current version is unchanged.";
    setTimeout(() => { ov.hidden = true; S.updating = false; }, 4000);
  }
}
$("#upd-check").onclick = () => checkUpdates(true);
$("#upd-apply").onclick = applyUpdate;
$("#update-pill").onclick = () => { openSettings(); setTimeout(() => $("#upd-status").scrollIntoView({ behavior: "smooth", block: "center" }), 100); };

/* ======================================================================
   Controls & hotkeys
   ====================================================================== */
$("#composer").onsubmit = (e) => { e.preventDefault(); const v = $("#input").value.trim(); if (!v) return; $("#input").value = ""; sendUser(v); };
$("#btn-stop").onclick = cancelTurn;
$("#btn-mic").onclick = () => (recMode === "ptt" ? rec?.stop() : startPTT());
$("#btn-voice").onclick = () => { S.voiceOn = !S.voiceOn; store.set("voiceOn", S.voiceOn); $("#btn-voice").classList.toggle("off", !S.voiceOn); if (!S.voiceOn) stopSpeaking(); };
$("#btn-voice").classList.toggle("off", !S.voiceOn);
$("#btn-reset").onclick = () => { stopSpeaking(); wsSend({ type: "reset" }); log.innerHTML = ""; setCaption(""); S.turns = 0; $("#turns").textContent = "0 exchanges"; };
$("#wake-toggle").checked = S.wake;
$("#wake-toggle").onchange = (e) => {
  S.wake = e.target.checked; store.set("wake", S.wake);
  if (S.wake) { if (!SR) { sysMsg("Wake word needs Chrome or Edge."); e.target.checked = S.wake = false; return; } ensureMicAnalyser(); startWake(); sysMsg("Wake word active — say “Jarvis, …”."); }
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
  if (!typing && e.key === "/") { e.preventDefault(); $("#input").focus(); }
});

/* ======================================================================
   Boot sequence
   ====================================================================== */
const BOOT_LINES = [
  ["Initializing neural interface", "ok"], ["Loading language core · Claude", "ok"], ["Calibrating voice synthesis", "ok"],
  ["Mounting local toolchain · 11 modules", "ok"], ["Linking web search uplink", "ok"], ["Restoring long-term memory", "ok"],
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
  return `${part}${who ? ", " + who : ""}. All systems are online.`;
}
let launched = false;
function launch() {
  if (launched) return; launched = true;
  $("#boot").classList.add("gone"); $("#app").classList.add("on");
  tone([440, 660, 990], 0.18, 0.04);
  connect(); setState("idle"); tickClock(); setInterval(tickClock, 1000); pollStatus(); setInterval(pollStatus, 2000);
  if (synth) synth.getVoices();
  ctx(); pollVoice(); setTimeout(() => checkUpdates(false), 4000);
  setTimeout(() => {
    if (!S.config.ready) {
      say(S.config.engine === "plan" ? "Before I can be of use, Claude Code needs to be signed in to your Claude account." : "Before I can be of use, I'll need an Anthropic API key.");
      openSettings();
    }
    else { const g = greeting(); setCaption(null); $("#caption .reply").textContent = g; say(g); }
    if (S.wake) { ensureMicAnalyser(); startWake(); }
  }, 900);
  $("#input").focus();
}
addEventListener("keydown", (e) => { if (e.key === "Enter" && !$("#boot").classList.contains("gone") && !$("#boot-btn").disabled) launch(); }, { once: false });
boot();
})();
