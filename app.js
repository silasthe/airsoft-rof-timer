/* Airsoft ROF + Shot Timer — Pure Frontend, Web Audio API
   - Live shot detection with band-pass and dynamic noise floor
   - Shot timer, splits, ROF (RPS/RPM)
   - Visual oscilloscope + spectrum
   - CSV export, copy
   - Simulator for testing
   - PWA ready (offline, install)
*/

// ---------- DOM helpers ----------
const $ = (sel) => document.querySelector(sel);
const fmt = (n, d=1) => Number.isFinite(n) ? n.toFixed(d) : '–';
const now = () => performance.now();

// Elements
const micBar = $("#micBar");
const noiseBar = $("#noiseBar");
const suggestBar = $("#suggestBar");

const rpsEl = $("#rps");
const rpmEl = $("#rpm");
const currentSplitEl = $("#currentSplit");
const shotCountEl = $("#shotCount");
const totalTimeEl = $("#totalTime");
const mmmEl = $("#mmm");
const confEl = $("#confidence");
const splitList = $("#splitList");

const thresholdMul = $("#thresholdMul");
const thresholdOut = $("#thresholdOut");
const bpLow = $("#bpLow");
const bpLowOut = $("#bpLowOut");
const bpHigh = $("#bpHigh");
const bpHighOut = $("#bpHighOut");
const refractory = $("#refractory");
const refractoryOut = $("#refractoryOut");
const minSplit = $("#minSplit");
const minSplitOut = $("#minSplitOut");
const minConf = $("#minConf");
const minConfOut = $("#minConfOut");

const delaySec = $("#delaySec");
const parSec = $("#parSec");
const agcToggle = $("#agcToggle");

const scope = $("#scope");
const spectrum = $("#spectrum");

const armBtn = $("#armBtn");
const stopBtn = $("#stopBtn");
const resetBtn = $("#resetBtn");
const saveBtn = $("#saveBtn");
const exportCsvBtn = $("#exportCsv");
const copyCsvBtn = $("#copyCsv");
const fab = $("#fab");

const helpBtn = $("#helpBtn");
const helpModal = $("#helpModal");
const themeToggle = $("#themeToggle");
const toast = $("#toast");

const simRps = $("#simRps");
const simRpsOut = $("#simRpsOut");
const simStart = $("#simStart");
const simStop = $("#simStop");
const presetPistol = $("#presetPistol");
const presetRifle = $("#presetRifle");
const presetHPA = $("#presetHPA");
const calibrateBtn = $("#calibrate");

// ---------- App state ----------
let audioCtx, micStream, analyser, analyserFreq, hp, lp, meterGain, scriptNode, workletNode;
let simInterval = null;
let deviceSampleRate = 48000;

// Noise floor tracking (RMS) — rolling window (ms)
const NOISE_WINDOW_MS = 500; // history for floor
let rmsHistory = []; // [{t, rms}]
let noiseFloor = 0.01;
let dynamicThreshold = 0.02;

let isArmed = false;
let lastShotTime = 0;
let startTime = 0;
let splits = [];
let detectionCount = 0;

// ---------- UI wiring ----------
function updateOutputs() {
  thresholdOut.textContent = thresholdMul.value;
  bpLowOut.textContent = bpLow.value;
  bpHighOut.textContent = bpHigh.value;
  refractoryOut.textContent = refractory.value;
  minSplitOut.textContent = minSplit.value;
  minConfOut.textContent = minConf.value;
  simRpsOut.textContent = simRps.value;
}
[thresholdMul,bpLow,bpHigh,refractory,minSplit,minConf,simRps].forEach(el => el.addEventListener('input', updateOutputs));
updateOutputs();

themeToggle.addEventListener('click', () => {
  document.body.classList.toggle('dark');
});

helpBtn.addEventListener('click', () => helpModal.showModal());

function showToast(msg, ms=2500) {
  toast.textContent = msg;
  toast.style.display = 'block';
  setTimeout(()=> toast.style.display = 'none', ms);
}

// ---------- Presets ----------
presetPistol.addEventListener('click', ()=>{
  bpLow.value = 1200; bpHigh.value = 6500; thresholdMul.value = 2.2; refractory.value = 55; minSplit.value = 70; minConf.value = 1.2;
  updateOutputs();
  applyFilterSettings();
});
presetRifle.addEventListener('click', ()=>{
  bpLow.value = 900; bpHigh.value = 5800; thresholdMul.value = 2.5; refractory.value = 45; minSplit.value = 55; minConf.value = 1.2;
  updateOutputs();
  applyFilterSettings();
});
presetHPA.addEventListener('click', ()=>{
  bpLow.value = 800; bpHigh.value = 7000; thresholdMul.value = 3.0; refractory.value = 35; minSplit.value = 40; minConf.value = 1.3;
  updateOutputs();
  applyFilterSettings();
});

// ---------- Calibration Wizard ----------
calibrateBtn.addEventListener('click', async () => {
  if (!audioCtx) await initAudio();
  showToast('Listening 3s to set threshold…', 1200);
  const endAt = now() + 3000;
  let maxRms = 0;
  while (now() < endAt) {
    await new Promise(r => setTimeout(r, 50));
    if (lastRms > maxRms) maxRms = lastRms;
  }
  const sugg = Math.max(1.4, Math.min(5, 0.08 / (maxRms + 1e-6)));
  thresholdMul.value = sugg.toFixed(1);
  updateOutputs();
  showToast(`Suggested Threshold × = ${thresholdMul.value}`);
});

// ---------- Audio init ----------
async function initAudio() {
  if (audioCtx) return;
  const userGesture = () => audioCtx.state !== 'running' ? audioCtx.resume() : null;
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  deviceSampleRate = audioCtx.sampleRate;

  const constraints = {
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: agcToggle.checked ? true : false,
      channelCount: 1
    }
  };
  try {
    micStream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (e) {
    console.error(e);
    showToast('Mic permission denied. Use Simulator in the meantime.');
    return;
  }

  const src = audioCtx.createMediaStreamSource(micStream);

  // Filters: High-pass then Low-pass for crude band-pass
  hp = audioCtx.createBiquadFilter();
  hp.type = 'highpass';
  hp.frequency.value = Number(bpLow.value);

  lp = audioCtx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = Number(bpHigh.value);

  meterGain = audioCtx.createGain();
  meterGain.gain.value = 1.0;

  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 2048;
  analyser.smoothingTimeConstant = 0.08;

  analyserFreq = audioCtx.createAnalyser();
  analyserFreq.fftSize = 2048;
  analyserFreq.smoothingTimeConstant = 0.6;

  // Graph: mic -> hp -> lp -> [analyser -> script/worklet], also -> analyserFreq
  src.connect(hp);
  hp.connect(lp);
  lp.connect(meterGain);
  meterGain.connect(analyser);
  meterGain.connect(analyserFreq);

  // Processing: AudioWorklet if available, fallback to ScriptProcessor
  if (audioCtx.audioWorklet && audioCtx.audioWorklet.addModule) {
    await audioCtx.audioWorklet.addModule(URL.createObjectURL(new Blob([`
      class ShotProcessor extends AudioWorkletProcessor {
        constructor() {
          super();
          this.lastRms = 0;
        }
        process(inputs, outputs, params) {
          const input = inputs[0][0];
          if (!input) return true;
          // rectified smoothed RMS
          let sum = 0;
          for (let i=0;i<input.length;i++) { const v = input[i]; sum += v*v; }
          const rms = Math.sqrt(sum / input.length);
          this.lastRms = rms;
          this.port.postMessage({t: currentTime * 1000.0, rms});
          return true;
        }
      }
      registerProcessor('shot-processor', ShotProcessor);
    `], {type:'application/javascript'})));
    workletNode = new AudioWorkletNode(audioCtx, 'shot-processor');
    workletNode.port.onmessage = onAudioFrame;
    meterGain.connect(workletNode);
    workletNode.connect(audioCtx.destination); // silent path; gain=0 preferred, but keep minimal to keep graph alive
    workletNode.connect(audioCtx.createGain()); // no-op
  } else {
    scriptNode = audioCtx.createScriptProcessor(1024, 1, 1);
    scriptNode.onaudioprocess = (e) => {
      const input = e.inputBuffer.getChannelData(0);
      let sum = 0;
      for (let i=0;i<input.length;i++) sum += input[i]*input[i];
      const rms = Math.sqrt(sum / input.length);
      onAudioFrame({data:{t: now(), rms}});
    };
    meterGain.connect(scriptNode);
    scriptNode.connect(audioCtx.destination);
  }

  // UI gesture resume for iOS
  ['click','touchstart'].forEach(evt => {
    window.addEventListener(evt, () => audioCtx.resume(), {once:true, passive:true});
  });

  drawLoop();
}

let lastRms = 0;

// Called from worklet/script audio thread messages
function onAudioFrame(ev) {
  const t = ev.data.t;
  const rms = ev.data.rms;
  lastRms = rms;

  // Track noise floor via rolling window over NOISE_WINDOW_MS using median-like EMA
  rmsHistory.push({t, rms});
  const cutoff = t - NOISE_WINDOW_MS;
  while (rmsHistory.length && rmsHistory[0].t < cutoff) rmsHistory.shift();

  // Compute noise floor as 60th percentile-ish via simple sort (small arrays)
  const vals = rmsHistory.map(o=>o.rms).sort((a,b)=>a-b);
  const idx = Math.min(vals.length-1, Math.floor(vals.length*0.6));
  noiseFloor = vals.length ? vals[idx] : noiseFloor;

  const thrMul = Number(thresholdMul.value);
  dynamicThreshold = noiseFloor * thrMul;

  // Simple peak-over-threshold detector with refractory + min split
  // We use rms as energy proxy; a more robust detector could use spectral flux.
  detectShots(t, rms);
}

function detectShots(t, energy) {
  // Level meters
  const micPct = Math.min(100, Math.sqrt(energy) * 800); // visually pleasing
  micBar.style.width = micPct + "%";

  const nfPct = Math.min(100, Math.sqrt(noiseFloor) * 800);
  noiseBar.style.width = nfPct + "%";

  const sugg = Math.max(1.2, Math.min(6.0, 0.06 / (noiseFloor + 1e-6)));
  suggestBar.style.width = Math.min(100, (sugg-1.0)/5.0*100) + "%";

  if (!isArmed) return;

  const refractoryMs = Number(refractory.value);
  const minSplitMs = Number(minSplit.value);

  // Trigger decision
  const over = energy > dynamicThreshold;
  const confidence = over ? (energy / (dynamicThreshold + 1e-9)) : 0;
  confEl.textContent = over ? fmt(confidence,2) : '–';

  if (over) {
    // Debounce using refractory + min split from last shot
    if (t - lastShotTime < refractoryMs) return;
    if (lastShotTime && (t - lastShotTime) < minSplitMs) return;

    // Accept shot
    const shotTime = t; // precise detect time from audio thread
    if (!startTime) startTime = shotTime;
    const split = lastShotTime ? (shotTime - lastShotTime) : 0;
    if (lastShotTime && confidence < Number(minConf.value)) {
      // low confidence: ignore
      return;
    }
    lastShotTime = shotTime;
    detectionCount++;

    if (split > 0) {
      splits.push(split);
      currentSplitEl.textContent = fmt(split,0);
      addSplitChip(split);
      updateStats();
    } else {
      currentSplitEl.textContent = '–';
    }
    shotCountEl.textContent = String(detectionCount);
  }

  const ttl = startTime ? (t - startTime) : 0;
  totalTimeEl.textContent = fmt(ttl,0);
}

function addSplitChip(ms) {
  const div = document.createElement('div');
  div.className = 'chip';
  div.textContent = `${Math.round(ms)} ms`;
  splitList.prepend(div);
  // keep last 100 chips
  while (splitList.children.length > 100) splitList.removeChild(splitList.lastChild);
}

function updateStats() {
  if (splits.length === 0) {
    rpsEl.textContent = '0.0';
    rpmEl.textContent = '0';
    mmmEl.textContent = '–';
    return;
  }
  const rps = 1000.0 / (splits.reduce((a,b)=>a+b,0) / splits.length);
  const rpm = Math.round(rps * 60);
  rpsEl.textContent = fmt(rps,1);
  rpmEl.textContent = String(rpm);

  const sorted = [...splits].sort((a,b)=>a-b);
  const min = sorted[0];
  const max = sorted[sorted.length-1];
  const med = sorted[Math.floor(sorted.length/2)];
  mmmEl.textContent = `${Math.round(min)}/${Math.round(med)}/${Math.round(max)}`;
}

// ---------- Visuals ----------
function drawLoop() {
  requestAnimationFrame(drawLoop);
  if (!analyser || !analyserFreq) return;
  // Oscilloscope
  const ctx = scope.getContext('2d');
  const W = scope.width, H = scope.height;
  ctx.clearRect(0,0,W,H);
  const td = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(td);
  ctx.beginPath();
  let mid = H/2;
  for (let i=0;i<td.length;i++) {
    const x = i / td.length * W;
    const y = mid + td[i]*mid*0.9;
    if (i===0) ctx.moveTo(x,y); else ctx.lineTo(x,y);
  }
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#7aa2f7';
  ctx.stroke();

  // Spectrum
  const fctx = spectrum.getContext('2d');
  const SW = spectrum.width, SH = spectrum.height;
  fctx.clearRect(0,0,SW,SH);
  const freq = new Uint8Array(analyserFreq.frequencyBinCount);
  analyserFreq.getByteFrequencyData(freq);
  const barW = SW / freq.length;
  fctx.beginPath();
  for (let i=0;i<freq.length;i++) {
    const v = freq[i];
    const h = (v/255)*SH;
    fctx.moveTo(i*barW, SH);
    fctx.lineTo(i*barW, SH-h);
  }
  fctx.lineWidth = 1;
  fctx.strokeStyle = '#4fd1c5';
  fctx.stroke();
}

// ---------- Controls ----------
function applyFilterSettings() {
  if (hp) hp.frequency.value = Number(bpLow.value);
  if (lp) lp.frequency.value = Number(bpHigh.value);
}
[bpLow,bpHigh].forEach(el => el.addEventListener('input', applyFilterSettings));

armBtn.addEventListener('click', async () => {
  await initAudio();
  if (!audioCtx) return;

  const delay = Math.max(0, Number(delaySec.value));
  const par = Math.max(0, Number(parSec.value));

  // Start tones
  playBeep(600, 0.09);
  if (delay > 0) {
    setTimeout(()=> playBeep(800, 0.12), 400);
  }

  isArmed = false;
  setTimeout(()=>{
    isArmed = true;
    startTime = 0;
    lastShotTime = 0;
    detectionCount = 0;
    splits = [];
    splitList.innerHTML = '';
    updateStats();
    showToast('Listening…');
    if (par > 0) setTimeout(()=> playBeep(900, 0.15), par*1000);
  }, delay*1000);
});

fab.addEventListener('click', () => armBtn.click());

stopBtn.addEventListener('click', () => {
  isArmed = false;
  showToast('Stopped.');
});

resetBtn.addEventListener('click', () => {
  isArmed = false;
  startTime = 0;
  lastShotTime = 0;
  detectionCount = 0;
  splits = [];
  splitList.innerHTML = '';
  currentSplitEl.textContent = '–';
  shotCountEl.textContent = '0';
  totalTimeEl.textContent = '0';
  updateStats();
});

saveBtn.addEventListener('click', () => {
  const data = {
    ts: new Date().toISOString(),
    settings: {
      thresholdMul: Number(thresholdMul.value),
      bpLow: Number(bpLow.value),
      bpHigh: Number(bpHigh.value),
      refractory: Number(refractory.value),
      minSplit: Number(minSplit.value),
      minConf: Number(minConf.value),
    },
    stats: {
      count: detectionCount,
      splits
    }
  };
  localStorage.setItem('airsoft-session-'+Date.now(), JSON.stringify(data));
  showToast('Session saved locally.');
});

exportCsvBtn.addEventListener('click', () => {
  const {csv, fn} = buildCsv();
  const blob = new Blob([csv], {type:'text/csv'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = fn;
  a.click();
  URL.revokeObjectURL(a.href);
});

copyCsvBtn.addEventListener('click', async () => {
  const {csv} = buildCsv();
  try {
    await navigator.clipboard.writeText(csv);
    showToast('CSV copied to clipboard.');
  } catch {
    showToast('Copy failed.');
  }
});

function buildCsv() {
  const ts = new Date().toISOString().replace(/[:.]/g,'-');
  const header = 'index,split_ms\n';
  const rows = splits.map((s,i)=> `${i+1},${Math.round(s)}`).join('\n');
  const csv = header + rows + '\n' + `avg_rps,${splits.length? (1000.0/(splits.reduce((a,b)=>a+b,0)/splits.length)).toFixed(3):0}\n`;
  return {csv, fn: `airsoft_splits_${ts}.csv`};
}

// ---------- Simulator ----------
simStart.addEventListener('click', async () => {
  await initAudio();
  if (simInterval) clearInterval(simInterval);
  const rps = Number(simRps.value);
  const period = 1000 / rps;
  isArmed = true;
  startTime = 0; lastShotTime = 0; splits = []; detectionCount = 0; splitList.innerHTML = ''; updateStats();
  simInterval = setInterval(()=> synthShot(), period);
  showToast(`Simulator running @ ${rps} RPS`);
});
simStop.addEventListener('click', () => { if (simInterval) clearInterval(simInterval); simInterval = null; isArmed = false; showToast('Simulator stopped.'); });

function synthShot() {
  // Generate a short click burst through the same filter chain (so detector sees it)
  if (!audioCtx) return;
  const dur = 0.004;
  const buffer = audioCtx.createBuffer(1, Math.ceil(dur*audioCtx.sampleRate), audioCtx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i=0;i<data.length;i++) {
    const t = i / audioCtx.sampleRate;
    // decaying click with partials around 2-6k
    data[i] = (Math.random()*2-1) * Math.exp(-t*1000);
  }
  const src = audioCtx.createBufferSource();
  src.buffer = buffer;
  src.connect(hp); // inject pre-filters
  src.start();

  // also directly bump detector
  onAudioFrame({data:{t: now(), rms: 0.05 + Math.random()*0.02}});
}

// ---------- Beeper ----------
function playBeep(freq=800, dur=0.12) {
  if (!audioCtx) return;
  const osc = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  osc.frequency.value = freq;
  g.gain.value = 0.0001;
  osc.connect(g).connect(audioCtx.destination);
  osc.start();
  g.gain.setTargetAtTime(0.15, audioCtx.currentTime, 0.01);
  g.gain.setTargetAtTime(0.0001, audioCtx.currentTime + dur, 0.02);
  osc.stop(audioCtx.currentTime + dur + 0.05);
}

// Handle AGC toggle requires mic restart
agcToggle.addEventListener('change', async () => {
  if (micStream) micStream.getTracks().forEach(t=>t.stop());
  audioCtx && audioCtx.close();
  audioCtx = null; micStream=null;
  await initAudio();
});

// Resize canvases to device pixel ratio
function resizeCanvases() {
  const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
  [scope, spectrum].forEach(c => {
    const rect = c.getBoundingClientRect();
    c.width = Math.floor(rect.width * dpr);
    c.height = Math.floor(160 * dpr);
    c.style.height = '160px';
  });
}
window.addEventListener('resize', resizeCanvases);
resizeCanvases();

// Mic permission guard
if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
  showToast('getUserMedia not supported. Use a modern browser.');
}
