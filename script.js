/* ==========================================================================
   Vision Keyboard — script.js (vanilla ES module)
   MediaPipe Tasks Vision (Hand Landmarker) is loaded on demand from the CDN,
   so the mouse / touch keyboard keeps working even if the model cannot load.
   ========================================================================== */

/* ---------- Configuration ---------- */
const MP_VERSION = '0.10.14';
const MP_BUNDLE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}/vision_bundle.mjs`;
const MP_WASM = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}/wasm`;
const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

const PINCH_ON = 0.28;        // thumb-index distance / palm size below which a pinch starts
const PINCH_OFF = 0.42;       // ...and above which it is released (hysteresis)
const PRESS_COOLDOWN = 380;   // ms between two hand key presses
const LOOKBACK_MS = 120;      // key is chosen from where the cursor was just before the pinch
const MAP = { x0: 0.12, x1: 0.88, y0: 0.12, y1: 0.88 }; // camera region mapped onto the keyboard

const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];
const FINGERTIPS = new Set([4, 8, 12, 16, 20]);
const CANVAS_FONT = 'Cairo, "Space Grotesk", "Segoe UI", sans-serif';

/* ---------- DOM ---------- */
const $ = (id) => document.getElementById(id);
const els = {
  video: $('video'), overlay: $('overlay'), stage: $('stage'),
  stageMsgTitle: $('stageMsgTitle'), stageMsgText: $('stageMsgText'),
  pinchBadge: $('pinchBadge'), fpsBadge: $('fpsBadge'),
  btnStart: $('btnStart'), btnStop: $('btnStop'), btnRestart: $('btnRestart'),
  errorBox: $('errorBox'),
  pillCamera: $('pillCamera'), pillModel: $('pillModel'), pillHand: $('pillHand'),
  text: $('textArea'), btnCopy: $('btnCopy'), btnClear: $('btnClear'), charCount: $('charCount'),
  kb: $('keyboard'), langEn: $('langEn'), langAr: $('langAr'),
  cursor: $('handCursor'), toast: $('toast'),
};
const ctx = els.overlay.getContext('2d');

// One page-level cursor per hand (hand 1 = cyan, hand 2 = violet).
const cursors = [els.cursor, els.cursor.cloneNode(false)];
cursors[1].removeAttribute('id');
cursors[1].classList.add('second');
els.cursor.after(cursors[1]);

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function setPill(pill, state, text) {
  pill.dataset.state = state;
  pill.querySelector('.pill-text').textContent = text;
}

let toastTimer = 0;
function toast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2200);
}

/* ==========================================================================
   Keyboard layouts
   ========================================================================== */
const ch = (n, s = n, extra = {}) => ({ type: 'char', n, s, ...extra });
const lt = (c) => ch(c, c.toUpperCase(), { letter: true });
const sp = (type, w = 1) => ({ type, w });
const letters = (str) => str.split(' ').map(lt);

const U = {
  fatha: '\u064E', fathatan: '\u064B', damma: '\u064F', dammatan: '\u064C',
  kasra: '\u0650', kasratan: '\u064D', sukun: '\u0652', shadda: '\u0651',
  tatweel: '\u0640', lparen: '\uFD3E', rparen: '\uFD3F',
};

const LAYOUTS = {
  en: [
    [ch('1', '!'), ch('2', '@'), ch('3', '#'), ch('4', '$'), ch('5', '%'), ch('6', '^'), ch('7', '&'), ch('8', '*'), ch('9', '('), ch('0', ')'), sp('backspace', 2)],
    [...letters('q w e r t y u i o p'), ch('-', '_')],
    [...letters('a s d f g h j k l'), ch(';', ':'), ch("'", '"')],
    [sp('shift', 1.8), ...letters('z x c v b n m'), ch(',', '<'), ch('.', '>'), ch('/', '?')],
    [sp('caps', 1.6), sp('lang', 1.6), sp('space', 6), sp('enter', 2)],
  ],
  ar: [
    [ch('١', '1'), ch('٢', '2'), ch('٣', '3'), ch('٤', '4'), ch('٥', '5'), ch('٦', '6'), ch('٧', '7'), ch('٨', '8'), ch('٩', '9'), ch('٠', '0'), sp('backspace', 2)],
    [ch('ض', U.fatha), ch('ص', U.fathatan), ch('ث', U.damma), ch('ق', U.dammatan), ch('ف', U.kasra), ch('غ', U.kasratan),
      ch('ع', U.sukun), ch('ه', U.shadda), ch('خ', '('), ch('ح', ')'), ch('ج', '<'), ch('د', '>')],
    [ch('ش', U.tatweel), ch('س', U.lparen), ch('ي', U.rparen), ch('ب', '['), ch('ل', ']'), ch('ا', 'أ'),
      ch('ت', 'إ'), ch('ن', 'آ'), ch('م', '’'), ch('ك', ':'), ch('ط', '"')],
    [sp('shift', 1.6), ch('ئ', '~'), ch('ء', '!'), ch('ؤ', '@'), ch('ر', '#'), ch('لا', 'لأ'), ch('ى', '%'),
      ch('ة', '$'), ch('و', '^'), ch('ز', '&'), ch('ظ', '*'), ch('،', '؛'), ch('.', '؟')],
    [sp('caps', 1.6), sp('lang', 1.6), sp('space', 6), sp('enter', 2)],
  ],
};

const state = { lang: 'en', shift: false, caps: false };
let keyEls = [];     // flat list of key objects: { ...def, el }

const COMBINING = /^[\u064B-\u065F\u0670]$/;
const decorate = (c) => (COMBINING.test(c) ? '\u25CC' + c : c);

/** Character produced by a character key with the current Shift / Caps state. */
function charFor(key) {
  if (key.letter) return state.shift !== state.caps ? key.s : key.n; // English letters
  const useShift = state.lang === 'ar' ? state.shift || state.caps : state.shift;
  return useShift ? key.s : key.n;
}

function keyLabel(key) {
  switch (key.type) {
    case 'char': return decorate(charFor(key));
    case 'space': return 'Space';
    case 'enter': return 'Enter ↵';
    case 'backspace': return '⌫';
    case 'shift': return '⇧ Shift';
    case 'caps': return '⇪ Caps';
    case 'lang': return state.lang === 'en' ? '🌐 عربي' : '🌐 EN';
    default: return '';
  }
}

const ARIA = {
  space: 'Space', enter: 'Enter', backspace: 'Backspace', shift: 'Shift', caps: 'Caps Lock', lang: 'Switch language',
};

function buildKeyboard() {
  els.kb.innerHTML = '';
  els.kb.dataset.lang = state.lang;
  keyEls = [];

  LAYOUTS[state.lang].forEach((rowDef) => {
    const rowEl = document.createElement('div');
    rowEl.className = 'kb-row';
    rowDef.forEach((def) => {
      const key = { ...def };
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.tabIndex = -1;
      btn.className = `key key-${key.type}`;
      btn.style.setProperty('--w', String(key.w || 1));
      btn.dataset.i = String(keyEls.length);
      if (ARIA[key.type]) btn.setAttribute('aria-label', ARIA[key.type]);
      key.el = btn;
      keyEls.push(key);
      rowEl.appendChild(btn);
    });
    els.kb.appendChild(rowEl);
  });
  refreshLabels();
}

function refreshLabels() {
  for (const key of keyEls) {
    key.el.textContent = keyLabel(key);
    if (key.type === 'shift') key.el.classList.toggle('active', state.shift);
    if (key.type === 'caps') key.el.classList.toggle('active', state.caps);
  }
}

function setLanguage(lang) {
  if (lang !== 'en' && lang !== 'ar') return;
  const changed = lang !== state.lang;
  state.lang = lang;
  state.shift = false;
  if (changed || !keyEls.length) buildKeyboard();
  els.langEn.setAttribute('aria-pressed', String(lang === 'en'));
  els.langAr.setAttribute('aria-pressed', String(lang === 'ar'));
}

function flashKey(key) {
  const el = key.el;
  clearTimeout(el._flashTimer);
  el.classList.remove('pressed');
  void el.offsetWidth; // restart the CSS animation
  el.classList.add('pressed');
  el._flashTimer = setTimeout(() => el.classList.remove('pressed'), 280);
}

/* ==========================================================================
   Text editing
   ========================================================================== */
function updateCounter() {
  const v = els.text.value;
  const chars = Array.from(v).length;
  const words = v.trim() ? v.trim().split(/\s+/).length : 0;
  els.charCount.textContent =
    `${chars.toLocaleString('en-US')} character${chars === 1 ? '' : 's'} · ${words.toLocaleString('en-US')} word${words === 1 ? '' : 's'}`;
}

function afterEdit() {
  updateCounter();
  if (els.text.selectionStart === els.text.value.length) els.text.scrollTop = els.text.scrollHeight;
}

function insertText(text) {
  const ta = els.text;
  const start = ta.selectionStart ?? ta.value.length;
  const end = ta.selectionEnd ?? start;
  ta.setRangeText(text, start, end, 'end');
  afterEdit();
}

function backspace() {
  const ta = els.text;
  const s = ta.selectionStart ?? 0;
  const e = ta.selectionEnd ?? s;
  if (s !== e) {
    ta.setRangeText('', s, e, 'end');
  } else if (s > 0) {
    let from = s - 1;
    const code = ta.value.charCodeAt(from);
    if (code >= 0xDC00 && code <= 0xDFFF && from > 0) from -= 1; // surrogate pair (emoji etc.)
    ta.setRangeText('', from, s, 'end');
  }
  afterEdit();
}

/** Performs the action of a key. `source` is 'pointer' or 'hand'. */
function pressKey(key, source = 'pointer') {
  flashKey(key);
  switch (key.type) {
    case 'char':
      insertText(charFor(key));
      if (state.shift) { state.shift = false; refreshLabels(); }
      break;
    case 'space': insertText(' '); break;
    case 'enter': insertText('\n'); break;
    case 'backspace': backspace(); break;
    case 'shift': state.shift = !state.shift; refreshLabels(); break;
    case 'caps': state.caps = !state.caps; refreshLabels(); break;
    case 'lang': setLanguage(state.lang === 'en' ? 'ar' : 'en'); break;
    default: break;
  }
  return source;
}

async function copyAll() {
  const ta = els.text;
  const text = ta.value;
  if (!text) { toast('Nothing to copy yet'); return; }
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied to clipboard ✓');
  } catch (err) {
    // Fallback for browsers / contexts without the async clipboard API.
    const s = ta.selectionStart, e = ta.selectionEnd;
    ta.focus();
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    ta.setSelectionRange(s, e);
    toast(ok ? 'Copied to clipboard ✓' : 'Copy blocked — select the text and press Ctrl+C');
  }
}

function clearText() {
  if (!els.text.value) { toast('Text is already empty'); return; }
  els.text.value = '';
  afterEdit();
  toast('Text cleared');
}

/* Backspace auto-repeat for mouse / touch hold */
let repeatDelay = null, repeatTimer = null;
function startRepeat() {
  stopRepeat();
  repeatDelay = setTimeout(() => { repeatTimer = setInterval(backspace, 70); }, 450);
}
function stopRepeat() {
  clearTimeout(repeatDelay);
  clearInterval(repeatTimer);
  repeatDelay = repeatTimer = null;
}

/* ==========================================================================
   Camera + MediaPipe
   ========================================================================== */
const cam = { state: 'idle', stream: null, raf: 0, token: 0, lastVideoTime: -1, failures: 0 };
let landmarker = null;
let landmarkerPromise = null;

const ACCENTS = ['34,230,255', '167,139,250']; // overlay colour per hand (cyan, violet)

const makeHand = () => ({
  present: false,
  sm: { x: 0.5, y: 0.5 },   // smoothed, mirrored index-tip position (0..1)
  history: [],              // recent screen-space cursor positions
  hover: null,              // key under the fingertip
  pinching: false,
  pinchStart: 0,
  lastPress: -1e9,
  flash: null,              // { text, t } — last key pressed by this hand
});
const hands = [makeHand(), makeHand()]; // up to two hands, tracked independently
let handStatus = '';
const fps = { frames: 0, last: performance.now() };

function ensureLandmarker() {
  if (landmarker) return Promise.resolve(landmarker);
  if (!landmarkerPromise) {
    setPill(els.pillModel, 'loading', 'Loading model…');
    landmarkerPromise = (async () => {
      const mod = await import(MP_BUNDLE);
      const fileset = await mod.FilesetResolver.forVisionTasks(MP_WASM);
      const create = (delegate) =>
        mod.HandLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: MODEL_URL, delegate },
          runningMode: 'VIDEO',
          numHands: 2,
          minHandDetectionConfidence: 0.6,
          minHandPresenceConfidence: 0.6,
          minTrackingConfidence: 0.5,
        });
      try {
        landmarker = await create('GPU');
      } catch (gpuErr) {
        console.warn('GPU delegate unavailable, falling back to CPU:', gpuErr);
        landmarker = await create('CPU');
      }
      setPill(els.pillModel, 'ok', 'Model ready');
      return landmarker;
    })().catch((err) => {
      landmarkerPromise = null;
      landmarker = null;
      setPill(els.pillModel, 'error', 'Model failed');
      throw err;
    });
  }
  return landmarkerPromise;
}

function showError(title, detail) {
  els.errorBox.innerHTML = '';
  const strong = document.createElement('strong');
  strong.textContent = title;
  els.errorBox.appendChild(strong);
  els.errorBox.appendChild(document.createTextNode(detail));
  els.errorBox.hidden = false;
}
function hideError() { els.errorBox.hidden = true; els.errorBox.innerHTML = ''; }

function updateButtons() {
  els.btnStart.disabled = cam.state !== 'idle';
  els.btnStop.disabled = cam.state === 'idle';
  els.btnRestart.disabled = cam.state === 'starting';
  els.stage.dataset.state = cam.state === 'idle' ? 'idle' : cam.state;
  if (cam.state === 'idle') {
    els.stageMsgTitle.textContent = 'Camera is off';
    els.stageMsgText.textContent = 'Press “Start Camera”, allow access, then raise one or both hands. Move a fingertip over a key and pinch to type.';
  } else if (cam.state === 'starting') {
    els.stageMsgTitle.textContent = 'Starting camera…';
    els.stageMsgText.textContent = 'If your browser asks, choose “Allow”.';
  }
}

function syncSizes() {
  const vw = els.video.videoWidth, vh = els.video.videoHeight;
  if (!vw || !vh) return;
  if (els.overlay.width !== vw || els.overlay.height !== vh) {
    els.overlay.width = vw;
    els.overlay.height = vh;
    els.stage.style.setProperty('--ar', (vw / vh).toFixed(4));
  }
}

async function getStream() {
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
      audio: false,
    });
  } catch (err) {
    if (err && err.name === 'OverconstrainedError') {
      return navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    }
    throw err;
  }
}

function stopStream(stream) {
  if (!stream) return;
  stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
}

function handleCameraError(err) {
  console.error('Camera error:', err);
  const name = err && err.name;
  let title = 'Could not start the camera';
  let detail = ' ' + ((err && err.message) || 'Unknown error.');
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    title = 'Camera permission denied';
    detail = ' Click the camera / lock icon in the address bar, set Camera to “Allow”, then press Start Camera. On Windows also check Settings → Privacy & security → Camera.';
  } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    title = 'No camera found';
    detail = ' Connect a webcam (or enable the built-in one) and press Start Camera again.';
  } else if (name === 'NotReadableError' || name === 'TrackStartError') {
    title = 'Camera is busy';
    detail = ' Another app or browser tab (Zoom, Teams, OBS, …) is using the camera. Close it and press Start Camera again.';
  } else if (name === 'AbortError') {
    title = 'Camera start was interrupted';
    detail = ' Please try again.';
  }
  setPill(els.pillCamera, 'error', 'Camera error');
  showError(title + '.', detail);
}

async function startCamera() {
  if (cam.state !== 'idle') return; // never open a second stream
  hideError();

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setPill(els.pillCamera, 'error', 'Unsupported');
    showError('Camera API not available.', ' Your browser does not support camera access. Please use a recent Chrome, Edge, Firefox or Safari.');
    return;
  }
  if (!window.isSecureContext) {
    setPill(els.pillCamera, 'error', 'Insecure page');
    showError('Secure context required.', ' Camera access only works on https:// or http://localhost. Open this page through a local server (for example http://localhost:8000) instead of opening the file directly.');
    return;
  }

  const token = ++cam.token;
  cam.state = 'starting';
  setPill(els.pillCamera, 'loading', 'Starting…');
  updateButtons();

  const modelPromise = ensureLandmarker(); // load the model while the camera opens
  modelPromise.catch(() => {});

  try {
    const stream = await getStream();
    if (token !== cam.token) { stopStream(stream); return; } // stopped while waiting for permission
    cam.stream = stream;
    const track = stream.getVideoTracks()[0];
    if (track) {
      track.onended = () => {
        if (cam.stream === stream) {
          stopCamera();
          setPill(els.pillCamera, 'error', 'Disconnected');
          showError('Camera disconnected.', ' The camera stopped sending video. Reconnect it and press Start Camera.');
        }
      };
    }
    els.video.srcObject = stream;
    await els.video.play();
    if (token !== cam.token) return;
    syncSizes();
    cam.state = 'running';
    setPill(els.pillCamera, 'ok', 'Camera live');
    updateButtons();
  } catch (err) {
    if (token !== cam.token) return;
    stopCamera();
    handleCameraError(err);
    return;
  }

  try {
    await modelPromise;
  } catch (err) {
    if (token !== cam.token) return;
    console.error('Model error:', err);
    showError(
      'Hand-tracking model failed to load.',
      ' The camera works, but hand tracking needs an internet connection to download MediaPipe (jsDelivr) and the model (Google storage). Check your connection or firewall, then press Restart. Mouse and touch typing still work.'
    );
    return;
  }
  if (token !== cam.token) return;

  cam.lastVideoTime = -1;
  cam.failures = 0;
  fps.frames = 0;
  fps.last = performance.now();
  cam.raf = requestAnimationFrame(loop);
}

function stopCamera() {
  cam.token++; // invalidates any pending start
  cancelAnimationFrame(cam.raf);
  cam.raf = 0;
  stopStream(cam.stream);
  cam.stream = null;
  els.video.pause();
  els.video.srcObject = null;
  ctx.clearRect(0, 0, els.overlay.width, els.overlay.height);
  onHandLost();
  cam.state = 'idle';
  els.fpsBadge.textContent = '-- FPS';
  setPill(els.pillCamera, 'off', 'Camera off');
  updateButtons();
}

async function restartCamera() {
  if (cam.state === 'starting') return;
  stopCamera();
  hideError();
  await new Promise((r) => setTimeout(r, 250)); // let the device release
  startCamera();
}

/* ---------- Detection loop ---------- */
function loop() {
  cam.raf = requestAnimationFrame(loop);
  const video = els.video;
  if (video.readyState < 2 || !landmarker) return;
  if (video.currentTime === cam.lastVideoTime) return; // no new frame — skip processing
  cam.lastVideoTime = video.currentTime;

  let result;
  try {
    result = landmarker.detectForVideo(video, performance.now());
    cam.failures = 0;
  } catch (err) {
    console.error('detectForVideo failed:', err);
    if (++cam.failures > 20) {
      stopCamera();
      setPill(els.pillModel, 'error', 'Tracking error');
      showError('Hand tracking stopped.', ' The tracker kept failing. Press Start Camera to try again.');
    }
    return;
  }
  processResult(result);

  fps.frames++;
  const now = performance.now();
  if (now - fps.last >= 500) {
    els.fpsBadge.textContent = `${Math.round((fps.frames * 1000) / (now - fps.last))} FPS`;
    fps.frames = 0;
    fps.last = now;
  }
}

function updateHandStatus() {
  const active = hands.filter((h) => h.present);
  const pinch = active.some((h) => h.pinching);
  els.pinchBadge.classList.toggle('show', pinch);
  const s = !active.length ? 'none' : pinch ? 'pinch' : active.length === 2 ? 'two' : 'one';
  if (s === handStatus) return;
  handStatus = s;
  if (s === 'none') setPill(els.pillHand, 'off', 'No hand');
  else if (s === 'pinch') setPill(els.pillHand, 'accent', 'Pinch!');
  else if (s === 'two') setPill(els.pillHand, 'ok', '2 hands tracked');
  else setPill(els.pillHand, 'ok', 'Hand tracked');
}

/** Highlights every key that currently has a fingertip over it. */
function refreshHover() {
  const hovered = new Set();
  for (const hd of hands) if (hd.present && hd.hover) hovered.add(hd.hover);
  for (const key of keyEls) key.el.classList.toggle('hover', hovered.has(key));
}

/** Forget one hand (slot 0 or 1), or both when no slot is given. */
function onHandLost(slot) {
  const list = slot === undefined ? [0, 1] : [slot];
  for (const s of list) {
    const hd = hands[s];
    hd.present = false;
    hd.pinching = false;
    hd.hover = null;
    hd.history.length = 0;
    cursors[s].classList.remove('visible', 'pinching');
  }
  refreshHover();
  updateHandStatus();
}

/** Map a normalized (mirrored) camera position onto the visible part of the keyboard. */
function mapToScreen(nx, ny) {
  const r = els.kb.getBoundingClientRect();
  const top = Math.max(r.top, 0);
  const bottom = Math.min(r.bottom, window.innerHeight);
  const useTop = bottom > top ? top : r.top;
  const useH = bottom > top ? bottom - top : r.height;
  const mx = clamp((nx - MAP.x0) / (MAP.x1 - MAP.x0), 0, 1);
  const my = clamp((ny - MAP.y0) / (MAP.y1 - MAP.y0), 0, 1);
  return { x: r.left + mx * r.width, y: useTop + my * useH };
}

function hitTest(x, y, rects) {
  const pad = 4;
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    if (x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad) return keyEls[i];
  }
  return null;
}

function historyAt(hd, t) {
  let best = null, bestD = Infinity;
  for (const h of hd.history) {
    const d = Math.abs(h.t - t);
    if (d < bestD) { bestD = d; best = h; }
  }
  return best;
}

/**
 * Decide which hand slot each detected hand belongs to, so that every hand keeps its own
 * cursor and pinch state from frame to frame (the detector's order is not stable).
 * Returns an array: slot number for each detection.
 */
function assignDetections(lms) {
  const tips = lms.map((lm) => ({ x: 1 - lm[8].x, y: lm[8].y }));
  const slotOf = new Array(lms.length).fill(-1);
  const used = new Set();

  hands.forEach((hd, s) => {           // 1) tracked hands keep their slot (nearest fingertip)
    if (!hd.present) return;
    let best = -1, bestD = 0.35;
    tips.forEach((p, i) => {
      if (slotOf[i] !== -1) return;
      const d = Math.hypot(p.x - hd.sm.x, p.y - hd.sm.y);
      if (d < bestD) { bestD = d; best = i; }
    });
    if (best !== -1) { slotOf[best] = s; used.add(s); }
  });
  hands.forEach((hd, s) => { if (hd.present && !used.has(s)) onHandLost(s); }); // hands that left
  lms.forEach((_, i) => {              // 2) new hands take a free slot
    if (slotOf[i] !== -1) return;
    const s = [0, 1].find((n) => !used.has(n));
    if (s === undefined) return;
    slotOf[i] = s;
    used.add(s);
  });
  return slotOf;
}

function processResult(result) {
  syncSizes();
  const w = els.overlay.width, h = els.overlay.height;
  ctx.clearRect(0, 0, w, h);

  const lms = ((result && result.landmarks) || []).slice(0, 2);
  if (!lms.length) {
    if (hands.some((x) => x.present)) onHandLost();
    return;
  }

  const t = performance.now();
  const slotOf = assignDetections(lms);
  slotOf.forEach((slot, i) => { if (slot !== -1) processHand(slot, lms[i], w, h, t); });
  refreshHover();
  updateHandStatus();
}

function processHand(slot, lm, w, h, t) {
  const hd = hands[slot];
  const dist = (a, b) => Math.hypot((a.x - b.x) * w, (a.y - b.y) * h);

  // Smooth the index fingertip (mirrored x so it matches the mirrored video).
  const raw = { x: 1 - lm[8].x, y: lm[8].y };
  const firstFrame = !hd.present;
  if (firstFrame) {
    hd.sm = { ...raw };
    hd.present = true;
    hd.history.length = 0;
  } else {
    const d = Math.hypot(raw.x - hd.sm.x, raw.y - hd.sm.y);
    const a = clamp(0.3 + d * 8, 0.3, 0.85); // faster when moving fast, steadier when still
    hd.sm.x += (raw.x - hd.sm.x) * a;
    hd.sm.y += (raw.y - hd.sm.y) * a;
  }

  // Keyboard hit-testing (rects are re-read per hand: the other hand may just have switched layout).
  const rects = keyEls.map((k) => k.el.getBoundingClientRect());
  const scr = mapToScreen(hd.sm.x, hd.sm.y);
  hd.history.push({ t, x: scr.x, y: scr.y });
  while (hd.history.length && t - hd.history[0].t > 500) hd.history.shift();
  const hovered = hitTest(scr.x, scr.y, rects);
  hd.hover = hovered;

  // Pinch detection (thumb tip 4 <-> index tip 8, normalised by palm size 0 <-> 9).
  const ratio = dist(lm[4], lm[8]) / Math.max(dist(lm[0], lm[9]), 1e-6);
  if (firstFrame) {
    hd.pinching = ratio < PINCH_ON; // a hand entering already pinched does not type
    if (hd.pinching) hd.pinchStart = t;
  } else if (!hd.pinching && ratio < PINCH_ON) {
    hd.pinching = true;
    hd.pinchStart = t;
    triggerHandPress(hd, t, rects, hovered);
  } else if (hd.pinching && ratio > PINCH_OFF) {
    hd.pinching = false;
  }

  const cur = cursors[slot];
  cur.classList.add('visible');
  cur.classList.toggle('pinching', hd.pinching);
  cur.style.transform = `translate3d(${scr.x.toFixed(1)}px, ${scr.y.toFixed(1)}px, 0)`;

  drawOverlay(hd, slot, lm, w, h, t, hovered);
}

function triggerHandPress(hd, t, rects, hovered) {
  if (t - hd.lastPress < PRESS_COOLDOWN) return; // guards against accidental repeats
  const past = historyAt(hd, t - LOOKBACK_MS);
  let key = past ? hitTest(past.x, past.y, rects) : null;
  if (!key) key = hovered;
  if (!key) return;
  hd.lastPress = t;
  hd.flash = { text: keyLabel(key), t };
  pressKey(key, 'hand');
}

/* ---------- Canvas overlay ---------- */
function roundRectPath(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawOverlay(hd, slot, lm, w, h, t, hovered) {
  const s = w / 640;
  const accent = ACCENTS[slot];
  const pts = lm.map((p) => ({ x: (1 - p.x) * w, y: p.y * h })); // mirrored to match the video
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Skeleton
  ctx.strokeStyle = 'rgba(245,245,247,0.65)';
  ctx.lineWidth = 2.2 * s;
  ctx.shadowColor = 'rgba(225,29,72,0.95)';
  ctx.shadowBlur = 8 * s;
  ctx.beginPath();
  for (const [a, b] of HAND_CONNECTIONS) {
    ctx.moveTo(pts[a].x, pts[a].y);
    ctx.lineTo(pts[b].x, pts[b].y);
  }
  ctx.stroke();
  ctx.shadowBlur = 0;

  // Joints
  pts.forEach((p, i) => {
    const tip = FINGERTIPS.has(i);
    ctx.fillStyle = tip ? '#E11D48' : '#F5F5F7';
    ctx.beginPath();
    ctx.arc(p.x, p.y, (tip ? 4.8 : 3) * s, 0, Math.PI * 2);
    ctx.fill();
  });

  // Thumb <-> index link
  ctx.setLineDash(hd.pinching ? [] : [6 * s, 6 * s]);
  ctx.strokeStyle = hd.pinching ? '#E11D48' : `rgba(${accent},0.95)`;
  ctx.lineWidth = 2.6 * s;
  ctx.beginPath();
  ctx.moveTo(pts[4].x, pts[4].y);
  ctx.lineTo(pts[8].x, pts[8].y);
  ctx.stroke();
  ctx.setLineDash([]);

  // Glowing cursor at the (smoothed) index fingertip
  const c = { x: hd.sm.x * w, y: hd.sm.y * h };
  const rgb = hd.pinching ? '225,29,72' : accent;
  const r = (hd.pinching ? 20 : 27) * s;
  const g = ctx.createRadialGradient(c.x, c.y, 0, c.x, c.y, r);
  g.addColorStop(0, `rgba(${rgb},0.95)`);
  g.addColorStop(0.45, `rgba(${rgb},0.35)`);
  g.addColorStop(1, `rgba(${rgb},0)`);
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.beginPath();
  ctx.arc(c.x, c.y, 4 * s, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = `rgba(${rgb},0.95)`;
  ctx.lineWidth = 2 * s;
  ctx.beginPath();
  ctx.arc(c.x, c.y, 11 * s, 0, Math.PI * 2);
  ctx.stroke();

  // Pinch indicator: pulsing ring at the pinch point
  if (hd.pinching) {
    const mid = { x: (pts[4].x + pts[8].x) / 2, y: (pts[4].y + pts[8].y) / 2 };
    const k = ((t - hd.pinchStart) % 600) / 600;
    ctx.strokeStyle = `rgba(251,113,133,${(1 - k).toFixed(2)})`;
    ctx.lineWidth = 3 * s;
    ctx.beginPath();
    ctx.arc(mid.x, mid.y, (12 + k * 30) * s, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Selected character near the fingertip
  const flashing = hd.flash && t - hd.flash.t < 600;
  const text = flashing ? hd.flash.text : hovered ? keyLabel(hovered) : '';
  if (text) {
    ctx.font = `700 ${Math.round((flashing ? 24 : 20) * s)}px ${CANVAS_FONT}`;
    const padX = 12 * s;
    const bw = ctx.measureText(text).width + padX * 2;
    const bh = 36 * s;
    let bx = c.x + 20 * s;
    let by = c.y - 22 * s - bh;
    if (bx + bw > w - 4) bx = c.x - 20 * s - bw;
    if (bx < 4) bx = 4;
    if (by < 4) by = c.y + 22 * s;
    roundRectPath(bx, by, bw, bh, 10 * s);
    ctx.fillStyle = flashing ? 'rgba(225,29,72,0.95)' : 'rgba(8,8,13,0.85)';
    ctx.fill();
    ctx.strokeStyle = flashing ? 'rgba(251,113,133,1)' : `rgba(${accent},0.95)`;
    ctx.lineWidth = 1.6 * s;
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, bx + bw / 2, by + bh / 2 + 1 * s);
  }
}

/* ==========================================================================
   Event wiring
   ========================================================================== */
els.kb.addEventListener('pointerdown', (e) => {
  const btn = e.target.closest('.key');
  if (!btn) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  const key = keyEls[Number(btn.dataset.i)];
  if (!key) return;
  pressKey(key, 'pointer');
  if (key.type === 'backspace') startRepeat();
});
// Keep the caret / selection in the text area while clicking keys.
els.kb.addEventListener('mousedown', (e) => e.preventDefault());
els.kb.addEventListener('contextmenu', (e) => e.preventDefault());
window.addEventListener('pointerup', stopRepeat);
window.addEventListener('pointercancel', stopRepeat);
window.addEventListener('blur', stopRepeat);

els.langEn.addEventListener('click', () => setLanguage('en'));
els.langAr.addEventListener('click', () => setLanguage('ar'));
els.btnCopy.addEventListener('click', copyAll);
els.btnClear.addEventListener('click', clearText);
els.text.addEventListener('input', updateCounter);

els.btnStart.addEventListener('click', startCamera);
els.btnStop.addEventListener('click', () => { stopCamera(); hideError(); });
els.btnRestart.addEventListener('click', restartCamera);

window.addEventListener('pagehide', () => stopStream(cam.stream));

/* ---------- Day / Night theme ---------- */
const themeMeta = document.querySelector('meta[name="theme-color"]');
function applyTheme(theme, save) {
  const dark = theme === 'dark';
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  if (themeMeta) themeMeta.setAttribute('content', dark ? '#08080D' : '#FFFFFF');
  $('themeLabel').textContent = dark ? 'Day' : 'Night';
  $('btnTheme').setAttribute('aria-label', dark ? 'Switch to day mode' : 'Switch to night mode');
  if (save) { try { localStorage.setItem('vk-theme', dark ? 'dark' : 'light'); } catch (_) { /* storage blocked */ } }
}
$('btnTheme').addEventListener('click', () => {
  applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark', true);
});
applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light', false);

/* ---------- Init ---------- */
buildKeyboard();
setLanguage('en');
updateCounter();
updateButtons();
if (!window.isSecureContext) {
  showError('Secure context required.', ' Camera access only works on https:// or http://localhost. Start a local server and open http://localhost:8000.');
}