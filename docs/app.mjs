import {
  RINGIPC_CAPACITY as capacity, RINGIPC_MASK as mask, RINGIPC_STATUS as status,
  ringipcInit, ringipcCount, ringipcArmDoorbell, ringipcTryPush, ringipcTryPop,
  ringipcCrc32c, ringipcHex32 as hex, runGoldenSequence,
} from './lib/ringipc-twin.mjs';

const byId = id => document.getElementById(id);
const set = (id, value) => { byId(id).textContent = value; };
const pad = number => String(number).padStart(2, '0');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const golden = runGoldenSequence();
const history = [];
let ring, seq, selected = 0;
let mode = 'manual';
let replayStep = 0;
let draining = false;
let nextAction = 0;
let nextPaint = 0;
let animation = 0;
let pulseUntil = 0;

// Keep the twin and all controls independent of the presentation CDNs.
function loadEnhancements() {
  if (!navigator.onLine) return;
  const fonts = document.createElement('link');
  fonts.rel = 'stylesheet';
  fonts.href = 'https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap';
  fonts.onload = () => document.fonts.ready.then(() => drawScope());
  const script = document.createElement('script');
  script.src = 'https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/gsap.min.js';
  script.async = true;
  document.head.append(fonts, script);
}

function log(message, tone = '') {
  const box = byId('logBox');
  const row = document.createElement('div');
  const time = document.createElement('time');
  time.textContent = new Date().toTimeString().slice(0, 8);
  row.className = tone;
  row.append(time, message);
  box.prepend(row);
  if (box.childElementCount > 128) box.lastElementChild.remove();
  byId('latest').className = tone;
  set('latest', message);
}

const ns = 'http://www.w3.org/2000/svg';
function svg(parent, name, attributes, text) {
  const node = document.createElementNS(ns, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
}

const pitch = 360 / capacity;
function polar(degrees, radius) {
  const radians = degrees * Math.PI / 180;
  return [Math.sin(radians) * radius, -Math.cos(radians) * radius];
}

for (let i = 0; i < capacity * 8; i++) {
  svg(byId('ticks'), 'path', {
    d: 'M0 -105V-' + (i % 8 ? 110 : 115),
    transform: 'rotate(' + i * pitch / 8 + ')',
    stroke: i % 8 ? '#365063' : '#859db4',
    'stroke-width': i % 8 ? 1 : 2,
  });
}

// One persistent, keyboard-accessible target per slot. Only its state changes.
const slots = Array.from({ length: capacity }, (_, index) => {
  const angle = index * pitch;
  const slot = svg(byId('slots'), 'g', {
    transform: 'rotate(' + angle + ')', role: 'button', tabindex: 0, 'aria-haspopup': 'dialog',
  });
  svg(slot, 'path', {
    class: 'cell',
    d: 'M-30 -173 Q0 -178 30 -173 L32 -170 23 -122 20 -120 Q0 -123 -20 -120 L-23 -122 -32 -170Z',
  });
  svg(slot, 'path', { class: 'rim', d: 'M-22 -167Q0 -170 22 -167' });
  svg(slot, 'text', {
    transform: 'translate(0 -146) rotate(' + -angle + ')',
    'text-anchor': 'middle', y: 6,
  }, pad(index));
  slot.addEventListener('click', () => openSlot(index));
  slot.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openSlot(index);
    }
  });
  return slot;
});

function pointer(id, label) {
  const group = byId(id);
  const arrow = svg(group, 'path', { d: 'M0 -180 -7 -194 H7Z' });
  const text = svg(group, 'text', { 'text-anchor': 'middle' }, label);
  return (index, shift) => {
    const angle = pitch * index;
    const [x, y] = polar(angle, 209);
    const [dx, dy] = polar(angle + 90, shift);
    arrow.setAttribute('transform', 'rotate(' + (angle + shift / 7) + ')');
    text.setAttribute('x', x + dx);
    text.setAttribute('y', y + dy + 5);
  };
}
const showHead = pointer('headPointer', 'HEAD');
const showTail = pointer('tailPointer', 'TAIL');

function packet(index, isPush) {
  if (reducedMotion.matches || document.hidden) return;
  const dot = svg(byId('packets'), 'circle', {
    r: 4, fill: isPush ? '#00e5ff' : '#43e2af', stroke: '#fff', 'stroke-width': 1,
  });
  const move = progress => {
    const t = isPush ? progress : 1 - progress;
    const [x, y] = polar((index - 1 + t) * pitch, 111 + 35 * t ** 3);
    dot.setAttribute('cx', x);
    dot.setAttribute('cy', y);
    dot.setAttribute('opacity', Math.sin(progress * Math.PI));
  };
  move(0);
  if (window.gsap) {
    const state = { progress: 0 };
    window.gsap.to(state, {
      progress: 1, duration: .32, ease: 'power1.inOut',
      onUpdate: () => move(state.progress), onComplete: () => dot.remove(),
    });
  } else {
    const start = performance.now();
    function frame(now) {
      if (!dot.isConnected || now - start >= 320) return dot.remove();
      move(Math.max(0, now - start) / 320);
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }
}

const canvas = byId('scope');
const ctx = canvas.getContext('2d');
const windowSize = 64;
const faults = () => ring.dropped_full_total + ring.crc_errors_total + ring.seq_gaps_total;
function sample() {
  const saved = ring.pulses_coalesced_total;
  const total = ring.pulses_sent_total + saved;
  const errors = faults();
  history.push({
    load: ringipcCount(ring) / capacity, ratio: total ? saved / total : null,
    errors, fault: errors > (history.at(-1)?.errors ?? 0),
  });
  if (history.length > windowSize + 1) history.shift();
}

function drawScope(phase = 1) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!ctx || !w || !h) return;
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  const width = Math.round(w * dpr), height = Math.round(h * dpr);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  ctx.setTransform(width / w, 0, 0, height / h, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const left = 39, right = w - 8, top = 10, bottom = h - 25;
  // Slide the old samples left by one division without interpolating their values.
  const x = op => right - (right - left) * Math.max(0, history.length - 2 - op + phase) / windowSize;
  const y = value => bottom - value * (bottom - top);
  ctx.font = '10px "JetBrains Mono", Consolas, monospace';
  ctx.fillStyle = '#8da4b9';
  ctx.textAlign = 'right';
  ctx.beginPath();
  for (let i = 0; i <= 4; i++) {
    const py = Math.round(y(i / 4)) + .5;
    ctx.fillText(i * 25 + '%', left - 8, py + 3);
    ctx.moveTo(left, py);
    ctx.lineTo(right, py);
  }
  for (let i = 0; i <= 16; i++) {
    const px = Math.round(left + (right - left) * i / 16) + .5;
    ctx.moveTo(px, top);
    ctx.lineTo(px, bottom);
    if (i % 4 === 0) {
      ctx.textAlign = i === 0 ? 'left' : i === 16 ? 'right' : 'center';
      ctx.fillText(i === 16 ? 'Now' : i === 0 ? '−64 ops' : '−' + (64 - i * 4), px, h - 5);
    }
  }
  ctx.lineWidth = 1;
  ctx.strokeStyle = '#223344';
  ctx.stroke();

  function plot(key, color) {
    ctx.beginPath();
    let prev = null;
    history.forEach((entry, i) => {
      const value = entry[key];
      if (value === null) return;
      if (prev === null) ctx.moveTo(x(i), y(value));
      else if (key === 'load') ctx.lineTo(x(i), y(prev));
      ctx.lineTo(x(i), y(value));
      prev = value;
    });
    if (prev === null) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.stroke();
    if (key === 'load') {
      ctx.lineTo(right, bottom);
      ctx.lineTo(x(0), bottom);
      const tint = ctx.createLinearGradient(0, top, 0, bottom);
      tint.addColorStop(0, '#00e5ff44');
      tint.addColorStop(1, '#00e5ff04');
      ctx.fillStyle = tint;
      ctx.fill();
    }
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(right, y(prev), 3, 0, Math.PI * 2);
    ctx.fill();
  }
  plot('load', '#00e5ff');
  plot('ratio', '#43e2af');
  history.forEach((entry, i) => {
    if (!entry.fault) return;
    const px = x(i);
    ctx.fillStyle = '#ef444473';
    ctx.fillRect(px - 1, top, 2, bottom - top);
    ctx.fillStyle = '#ff7373';
    ctx.beginPath();
    ctx.moveTo(px, top - 5);
    ctx.lineTo(px + 4, top);
    ctx.lineTo(px, top + 5);
    ctx.lineTo(px - 4, top);
    ctx.fill();
  });
}

function render() {
  const head = ring.head & mask, tail = ring.tail & mask;
  showHead(head, head === tail ? -24 : 0);
  showTail(tail, head === tail ? 24 : 0);
  slots.forEach((node, i) => {
    const slot = ring.slots[i];
    const state = slot.corrupted ? 'tampered' : slot.occupied ? 'occupied' : 'free';
    node.setAttribute('class', 'slot' + (slot.corrupted ? ' bad' : slot.occupied ? ' occupied' : ''));
    node.setAttribute('aria-label', `Inspect slot ${i}, ${state}${head === i ? ', head' : ''}${tail === i ? ', tail' : ''}`);
  });
  set('headValue', 'S' + pad(head));
  set('tailValue', 'S' + pad(tail));
  set('headRaw', ring.head);
  set('tailRaw', ring.tail);
  set('waiting', ring.consumer_waiting);
  renderBell();
  const last = history.at(-1);
  set('mOcc', ringipcCount(ring));
  set('loadPct', last.load * 100 + '%');
  set('savePct', last.ratio === null ? '—' : (last.ratio * 100).toFixed(1) + '%');
  set('faultCount', last.errors);
  set('mSent', ring.pulses_sent_total);
  set('mCoal', ring.pulses_coalesced_total);
  for (const [id, value] of [['mDrop', ring.dropped_full_total], ['mCrc', ring.crc_errors_total], ['mGap', ring.seq_gaps_total]]) {
    set(id, value);
    byId(id).classList.toggle('alert', value > 0);
  }
  set('mProdHash', hex(ring.producer_audit_hash));
  set('mConsHash', hex(ring.consumer_audit_hash));
  if (byId('inspector').open) inspect();
  drawScope(mode === 'manual' || reducedMotion.matches ? 1 : 0);
}

function renderBell() {
  const fired = performance.now() < pulseUntil;
  const armed = ring.consumer_waiting === 1;
  set('doorbellStatus', armed ? 'Armed' : fired ? 'Pulse sent' : 'Disarmed');
  byId('pulseFlash').setAttribute('class', armed ? 'armed' : fired ? 'fired' : '');
}

// The slot is eight consecutive uint32_t words. CRC covers the first seven.
const fields = ['seq', 'topic_id', 'timestamp_us', 'payload[0]', 'payload[1]', 'payload[2]', 'payload[3]', 'crc32c'];
const byteCells = fields.map((field, i) => {
  const row = byId('hexRows').insertRow();
  row.insertCell().textContent = '+0x' + (4 * i).toString(16).padStart(2, '0');
  row.insertCell().textContent = field;
  return row.insertCell();
});

function inspect() {
  const slot = ring.slots[selected];
  const data = [slot.seq, slot.topic_id, slot.timestamp_us, ...slot.payload, slot.crc32c];
  const computed = ringipcCrc32c(slot);
  const bad = slot.occupied && computed !== slot.crc32c;
  set('slotTitle', 'Slot memory · S' + pad(selected));
  set('slotState', (slot.occupied ? 'Occupied' : 'Free') + ' · +' + (192 + selected * 32) + ' B');
  data.forEach((word, i) => {
    const cell = byteCells[i];
    cell.textContent = hex(word).slice(2).match(/../g).reverse().join(' ').toUpperCase();
    cell.title = hex(word) + ' / ' + word;
    cell.className = bad && (i === 3 || i === 7) ? 'error' : '';
  });
  set('stored', hex(slot.crc32c));
  set('computed', hex(computed));
  set('crcState', !slot.occupied ? 'Inactive' : bad ? 'Mismatch' : 'Match');
  byId('crcState').classList.toggle('error', bad);
  set('slotNote', !slot.occupied ? 'Free slots may retain old bytes. No frame is queued here.'
    : bad ? 'One payload bit changed. Pop this frame to record the CRC error.'
    : 'The checksum covers the first 28 bytes in little-endian order.');
}
function openSlot(index) {
  selected = index;
  inspect();
  byId('inspector').showModal();
}
byId('nextSlot').onclick = () => { selected = (selected + 1) & mask; inspect(); };
byId('prevSlot').onclick = () => { selected = (selected - 1) & mask; inspect(); };
byId('btnLog').onclick = () => byId('events').showModal();
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.querySelector('.close').onclick = () => dialog.close();
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  });
}


function reset() {
  ring = ringipcInit();
  seq = 0;
  pulseUntil = 0;
  history.length = 0;
  byId('packets').replaceChildren();
  ringipcArmDoorbell(ring);
  sample();
}

function push({ delta = 1, burstIndex, traceIndex, overflow = false, animate = true } = {}) {
  seq = (seq + delta) >>> 0;
  const tracing = traceIndex !== undefined;
  const secondBatch = tracing && traceIndex >= 34;
  let payload;
  if (overflow) payload = [seq, seq + 1, seq + 2, seq + 3];
  else if (secondBatch) payload = [Math.imul(seq, 7), seq + 99, seq ^ 0x13579bdf, traceIndex];
  else payload = [Math.imul(seq, 11), Math.imul(seq, 17), seq ^ 0x5a5a5a5a, traceIndex ?? burstIndex ?? seq];
  const index = ring.head & mask;
  const result = ringipcTryPush(ring, seq, secondBatch ? 200 : 100, (traceIndex ?? seq) * 50, payload);
  sample();
  if (animate && result.status === status.OK) {
    packet(index, true);
    if (result.fired_pulse) {
      pulseUntil = performance.now() + 650;
      setTimeout(renderBell, 675);
    }
  }
  return result;
}

function pop(animate = true) {
  const index = ring.tail & mask;
  const result = ringipcTryPop(ring);
  sample();
  if (animate && result.slot) packet(index, false);
  return result;
}

function flipBit() {
  const index = ring.tail & mask;
  const slot = ring.slots[index];
  slot.payload[0] = (slot.payload[0] ^ 1) >>> 0;
  slot.corrupted = ringipcCrc32c(slot) !== slot.crc32c;
  return index;
}

function pushOne(delta = 1) {
  // The first valid pop establishes the reference sequence for the gap check.
  if (delta === 3 && !ring.has_last_seq && !ringipcCount(ring)) {
    push();
    pop();
    log('Established sequence baseline for gap injection.');
  }
  const result = push({ delta });
  if (result.status === status.ERR_FULL) return log(`Backpressure · seq ${seq} dropped. Pop a frame to free space.`, 'warn');
  if (delta === 3) return log(`Seq ${seq} queued (+3). Pop through it or drain to check the gap.`, 'warn');
  log(`Push · seq ${seq} · CRC ${hex(result.crc32c)} · ${result.fired_pulse ? 'MsgSendPulse sent' : 'pulse coalesced'}`);
}

function burst(size) {
  if (!ringipcCount(ring) && size === 8) ringipcArmDoorbell(ring);
  const before = ring.pulses_sent_total;
  const saved = ring.pulses_coalesced_total;
  for (let i = 0; i < size; i++) push({ burstIndex: i, overflow: size > capacity });
  const sent = ring.pulses_sent_total - before;
  const coalesced = ring.pulses_coalesced_total - saved;
  const dropped = size - sent - coalesced;
  log(`Burst +${size} · ${sent} sent · ${coalesced} saved · ${dropped} dropped`, dropped ? 'warn' : '');
}

function popOne() {
  const { status: code, slot } = pop();
  if (code === status.ERR_EMPTY) return log('Ring empty. Push a frame to begin.', 'warn');
  if (code === status.ERR_CRC) return log(`Pop · seq ${slot.seq} rejected · CRC-32C mismatch`, 'error');
  if (code === status.ERR_SEQ_GAP) return log(`Pop · sequence gap detected at seq ${slot.seq}`, 'error');
  log(`Pop · seq ${slot.seq} · CRC ${hex(slot.crc32c)} verified`);
}

function drain() {
  const count = ringipcCount(ring);
  const crc = ring.crc_errors_total, gaps = ring.seq_gaps_total;
  while (ringipcCount(ring)) pop();
  ringipcArmDoorbell(ring);
  const errors = ring.crc_errors_total - crc, jumps = ring.seq_gaps_total - gaps;
  log(`Drained ${count} · ${errors} CRC errors · ${jumps} gaps · doorbell armed`, errors || jumps ? 'error' : '');
}

function tamper() {
  if (!ringipcCount(ring)) push();
  const slot = flipBit();
  if (ring.slots[slot].corrupted) log(`S${pad(slot)} · 1 bit flipped. Pop to detect the CRC-32C error.`, 'error');
  else log(`S${pad(slot)} · original bit restored. CRC-32C matches.`);
}

function setMode(value) {
  cancelAnimationFrame(animation);
  mode = value;
  const replaying = mode === 'replay';
  byId('btnStream').setAttribute('aria-checked', String(mode === 'stream'));
  byId('btnGolden').setAttribute('aria-pressed', String(replaying));
  set('goldenLabel', replaying ? 'Stop replay' : 'Replay 64-step golden trace');
  set('mode', replaying ? 'Trace replay' : mode === 'stream' ? 'Streaming' : 'JS twin');
  byId('latest').setAttribute('aria-live', mode === 'manual' ? 'polite' : 'off');
  if (mode === 'manual') drawScope();
  else {
    nextAction = 0;
    animation = requestAnimationFrame(tick);
  }
}

const commands = {
  btnPush1: () => pushOne(),
  btnBurst8: () => burst(8),
  btnPop1: popOne,
  btnDrain: drain,
  btnBackpressure: () => burst(20),
  btnCorrupt: tamper,
  btnGap: () => pushOne(3),
  btnReset: () => { reset(); log('Ring reset · doorbell armed for the next push.'); },
};
for (const [id, command] of Object.entries(commands)) {
  byId(id).onclick = () => {
    if (mode !== 'manual') setMode('manual');
    command();
    render();
  };
}

function streamStep() {
  const count = ringipcCount(ring);
  if (count === capacity || (count >= 7 && Math.random() < .25)) draining = true;
  if (!count) {
    draining = false;
    ringipcArmDoorbell(ring);
  }
  if (draining || (count > 2 && Math.random() < .20)) {
    popOne();
    if (!ringipcCount(ring)) ringipcArmDoorbell(ring);
  } else pushOne();
}

const matchesStep = (expected, actual) =>
  Object.keys(expected).every(field => expected[field] === actual?.[field]);

// Feed the golden inputs through the unmodified twin so the bytes, pointers,
// counters and audit state remain usable after the last step or an interruption.
function replayOne() {
  const i = replayStep++;
  const expected = golden.steps[i];
  if (i === 24 || i === 34) ringipcArmDoorbell(ring);
  if (i === 22) flipBit();
  const result = expected.op === 'PUSH' ? push({ delta: i === 40 ? 3 : 1, traceIndex: i }) : pop();
  const actual = {
    step: replayStep, op: result.slot === undefined ? 'PUSH' : 'POP',
    count: ringipcCount(ring), status: result.status, fired_pulse: result.fired_pulse ?? 0,
    pulses_sent: ring.pulses_sent_total, pulses_coalesced: ring.pulses_coalesced_total,
    dropped: ring.dropped_full_total, crc_errors: ring.crc_errors_total, seq_gaps: ring.seq_gaps_total,
    slot_crc: hex(result.crc32c ?? result.slot?.crc32c ?? 0),
    prod_hash: hex(ring.producer_audit_hash), cons_hash: hex(ring.consumer_audit_hash),
  };
  if (!matchesStep(expected, actual)) {
    setMode('manual');
    return log(`Replay stopped · twin mismatch at step ${replayStep}`, 'error');
  }
  const message = ['OK', 'full', 'empty', 'CRC error', 'sequence gap'][result.status];
  log(`Trace ${pad(replayStep)}/64 · ${expected.op} · ${message} · CRC ${actual.slot_crc}`, result.status ? 'warn' : '');
  if (replayStep === golden.steps.length) {
    setMode('manual');
    log(`64/64 replayed · prod ${actual.prod_hash} · cons ${actual.cons_hash}`);
  }
}

function tick(now) {
  // Target 60 fps for scope motion. Pace ring operations independently.
  const interval = mode === 'replay' ? 105 : 155;
  const frame = 1000 / 60;
  if (now >= nextAction) {
    nextAction = now + interval;
    nextPaint = now + frame;
    if (mode === 'replay') replayOne();
    else streamStep();
    render();
  } else if (!reducedMotion.matches && now >= nextPaint - .5) {
    drawScope(1 - (nextAction - now) / interval);
    nextPaint += frame;
  }
  if (mode !== 'manual') animation = requestAnimationFrame(tick);
}

byId('btnStream').onclick = () => {
  draining = false;
  setMode(mode === 'stream' ? 'manual' : 'stream');
  log(mode === 'stream' ? 'Auto-stream started.' : 'Auto-stream paused.');
};
byId('btnGolden').onclick = () => {
  if (mode === 'replay') {
    setMode('manual');
    return log(`Stopped at step ${replayStep}/64.`);
  }
  reset();
  replayStep = 0;
  setMode('replay');
  render();
};

const steps = [...document.querySelectorAll('.steps button')];
const details = [
  byId('stepInfo').textContent,
  'During the attach request, the broker binds a one-time handle to the requesting PID from ctp->info.pid.',
  'The broker returns that handle in the DCMD_RINGIPC_ATTACH_HANDLE reply on /dev/ringipc0. The ring stays in shared memory.',
  'The client redeems the PID-scoped handle for a shared memory descriptor with shm_open_handle().',
  'The client maps the ring with MAP_SHARED. The producer sends MsgSendPulse only when it clears an armed consumer_waiting flag.',
];
function chooseStep(index) {
  steps.forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
  set('stepInfo', details[index]);
  byId('btnNext').firstChild.textContent = index === steps.length - 1 ? 'Start over' : 'Next step';
  byId('btnNext').onclick = () => chooseStep((index + 1) % steps.length);
}
steps.forEach((button, i) => { button.onclick = () => chooseStep(i); });
chooseStep(0);

async function artifact(name) {
  const response = await fetch('./benchmarks/' + name);
  if (!response.ok) throw new Error('Unavailable artifact');
  return response.json();
}
function verifyTrace(trace) {
  const match = trace.steps?.length === golden.steps.length &&
    golden.steps.every((step, i) => matchesStep(step, trace.steps[i])) &&
    trace.final_prod_hash === golden.final_prod_hash && trace.final_cons_hash === golden.final_cons_hash;
  if (!match) {
    set('parityPill', 'C11 ↔ JS mismatch');
    set('traceCheck', 'Golden trace verification failed');
    return;
  }
  set('parityPill', 'C11 ↔ JS · 64/64 bit-exact');
  set('traceCheck', 'Golden trace · 64/64 steps matched');
  for (const id of ['parityPill', 'traceCheck']) byId(id).classList.add('ok');
  set('proofProd', 'prod=' + trace.final_prod_hash);
  set('proofCons', 'cons=' + trace.final_cons_hash);
}

function showBenchmark(id, job, maxRate) {
  const mt = job.mt_1m_frames, lat = job.roundtrip_push_pop_ns;
  const rate = mt.throughput_mmsg_s;
  const reading = document.createElement('p');
  reading.className = 'reading';
  const number = document.createElement('strong');
  number.textContent = rate.toFixed(3);
  reading.append(number, ' M msg/s');
  const bar = document.createElement('div');
  bar.className = 'track';
  const fill = document.createElement('i');
  fill.style.width = 100 * rate / maxRate + '%';
  bar.append(fill);
  const latency = document.createElement('p');
  latency.textContent = `p50 ${lat.p50} ns · p99 ${lat.p99} ns`;
  latency.title = job.samples.toLocaleString('en-US') + ' push + pop samples';
  const reduction = document.createElement('p');
  reduction.textContent = `${mt.pulse_reduction_pct.toFixed(2)}% coalesced · ${mt.pulses_sent.toLocaleString('en-US')} sent`;
  reduction.title = mt.frames.toLocaleString('en-US') + ' frames in ' + mt.elapsed_ms + ' ms';
  byId(id).replaceChildren(reading, bar, latency, reduction);
}

async function loadBenchmarks() {
  const jobs = await Promise.allSettled([
    artifact('ci_gcc_results.json'), artifact('ci_clang_asan_results.json'),
  ]);
  const valid = jobs.map(({ value }) => {
    const mt = value?.mt_1m_frames, lat = value?.roundtrip_push_pop_ns;
    if (value?.golden_prod_hash !== golden.final_prod_hash || value?.golden_cons_hash !== golden.final_cons_hash ||
        ![mt?.throughput_mmsg_s, mt?.pulse_reduction_pct, mt?.pulses_sent, mt?.frames, value?.samples,
          lat?.p50, lat?.p99].every(Number.isFinite)) return null;
    return value;
  });
  const maxRate = Math.max(...valid.map(job => job?.mt_1m_frames.throughput_mmsg_s ?? 0));
  ['gcc', 'asan'].forEach((id, i) => {
    if (valid[i]) showBenchmark(id, valid[i], maxRate);
    else set(id, 'Benchmark unavailable. See the pinned Actions run.');
  });
}

// A reproducible demo capture, generated from real twin operations, never CI data.
reset();
for (const count of [4, 7, 3, 8, 6]) {
  for (let i = 0; i < count; i++) push({ burstIndex: i, animate: false });
  while (ringipcCount(ring)) pop(false);
  ringipcArmDoorbell(ring);
}
for (let i = 0; i < 8; i++) push({ burstIndex: i, animate: false });
log('Demo loaded · 64 operations. Reset to start with an empty ring.');
render();
new ResizeObserver(() => drawScope()).observe(canvas);
loadEnhancements();
loadBenchmarks();
artifact('golden_trace.json').then(verifyTrace).catch(() => {
  set('parityPill', 'C11 ↔ JS unverified');
  set('traceCheck', 'Golden trace unavailable');
});
