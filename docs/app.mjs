import {
  RINGIPC_CAPACITY,
  RINGIPC_MASK,
  RINGIPC_STATUS,
  ringipcInit,
  ringipcCount,
  ringipcArmDoorbell,
  ringipcTryPush,
  ringipcTryPop,
  ringipcHex32,
  runGoldenSequence,
} from './lib/ringipc-twin.mjs';

let ring = ringipcInit();
let seq = 0;
let lastPulseFired = false;

const el = {
  parityPill: document.getElementById('parityPill'),
  doorbellStatus: document.getElementById('doorbellStatus'),
  pulseFlash: document.getElementById('pulseFlash'),
  mOcc: document.getElementById('mOcc'),
  mSent: document.getElementById('mSent'),
  mCoal: document.getElementById('mCoal'),
  mDrop: document.getElementById('mDrop'),
  mCrc: document.getElementById('mCrc'),
  mGap: document.getElementById('mGap'),
  mProdHash: document.getElementById('mProdHash'),
  mConsHash: document.getElementById('mConsHash'),
  ptrReadout: document.getElementById('ptrReadout'),
  ringSvg: document.getElementById('ringSvg'),
  logBox: document.getElementById('logBox'),
  ciLat: document.getElementById('ciLat'),
  ciThru: document.getElementById('ciThru'),
  ciPulse: document.getElementById('ciPulse'),
};

function log(line) {
  const d = document.createElement('div');
  d.textContent = line;
  el.logBox.prepend(d);
  while (el.logBox.children.length > 60) el.logBox.removeChild(el.logBox.lastChild);
}

function renderRingSvg() {
  const cx = 190, cy = 160, r = 112;
  const headIdx = ring.head & RINGIPC_MASK;
  const tailIdx = ring.tail & RINGIPC_MASK;
  const count = ringipcCount(ring);
  let html = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#1e293b" stroke-width="26" />`;

  for (let i = 0; i < RINGIPC_CAPACITY; i++) {
    const angle = (-90 + (i * 360) / RINGIPC_CAPACITY) * (Math.PI / 180);
    const x = cx + r * Math.cos(angle);
    const y = cy + r * Math.sin(angle);
    const slot = ring.slots[i];
    const fill = slot.corrupted
      ? '#ef4444'
      : slot.occupied
        ? '#38bdf8'
        : '#1e293b';
    const stroke = i === headIdx && i === tailIdx
      ? '#f59e0b'
      : i === headIdx
        ? '#7dd3fc'
        : i === tailIdx
          ? '#34d399'
          : '#334155';
    const textCol = slot.occupied || slot.corrupted ? '#090d14' : '#94a3b8';

    html += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="15" fill="${fill}" stroke="${stroke}" stroke-width="2.5" />`;
    html += `<text x="${x.toFixed(1)}" y="${(y + 3.5).toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="700" font-family="monospace" fill="${textCol}">${slot.occupied ? '#' + (slot.seq % 100) : 's' + i}</text>`;
    if (i === headIdx || i === tailIdx) {
      const lx = cx + (r + 25) * Math.cos(angle);
      const ly = cy + (r + 25) * Math.sin(angle);
      const tag = i === headIdx && i === tailIdx ? 'H/T' : i === headIdx ? 'H' : 'T';
      const tagCol = i === headIdx && i === tailIdx ? '#f59e0b' : i === headIdx ? '#7dd3fc' : '#34d399';
      html += `<text x="${lx.toFixed(1)}" y="${(ly + 3.5).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="800" font-family="monospace" fill="${tagCol}">${tag}</text>`;
    }
  }

  html += `<text x="${cx}" y="${cy - 8}" text-anchor="middle" font-size="22" font-weight="800" font-family="monospace" fill="#e2e8f0">${count}/16</text>`;
  html += `<text x="${cx}" y="${cy + 12}" text-anchor="middle" font-size="11" font-family="monospace" fill="#94a3b8">H:${headIdx}  T:${tailIdx}</text>`;
  html += `<text x="${cx}" y="${cy + 30}" text-anchor="middle" font-size="10" font-family="monospace" fill="${ring.consumer_waiting ? '#fcd34d' : '#34d399'}">${ring.consumer_waiting ? 'DOORBELL ARMED' : 'LOCK-FREE READY'}</text>`;
  el.ringSvg.innerHTML = html;
}

function render() {
  const count = ringipcCount(ring);
  const totalPush = ring.pulses_sent_total + ring.pulses_coalesced_total;
  const pct = totalPush > 0 ? ((ring.pulses_coalesced_total / totalPush) * 100).toFixed(1) : '0.0';

  el.mOcc.textContent = `${count} / ${RINGIPC_CAPACITY}`;
  el.mSent.textContent = String(ring.pulses_sent_total);
  el.mCoal.textContent = `${ring.pulses_coalesced_total} (${pct}%)`;
  el.mDrop.textContent = String(ring.dropped_full_total);
  el.mCrc.textContent = String(ring.crc_errors_total);
  el.mGap.textContent = String(ring.seq_gaps_total);
  el.mProdHash.textContent = ringipcHex32(ring.producer_audit_hash);
  el.mConsHash.textContent = ringipcHex32(ring.consumer_audit_hash);
  el.ptrReadout.textContent = `head=${ring.head} (slot ${ring.head & RINGIPC_MASK}) · tail=${ring.tail} (slot ${ring.tail & RINGIPC_MASK})`;

  if (lastPulseFired) {
    el.doorbellStatus.textContent = 'MsgSendPulse() FIRED ON EMPTY → NON-EMPTY EDGE';
    el.pulseFlash.textContent = 'PULSE!';
    el.pulseFlash.className = 'pulse-led fired';
  } else if (ring.consumer_waiting) {
    el.doorbellStatus.textContent = 'ARMED (Consumer asleep in MsgReceivePulse)';
    el.pulseFlash.textContent = 'ARMED';
    el.pulseFlash.className = 'pulse-led armed';
  } else {
    el.doorbellStatus.textContent = 'DISARMED (Burst writes coalesced — 0 syscalls)';
    el.pulseFlash.textContent = 'COALESCED';
    el.pulseFlash.className = 'pulse-led';
  }
  renderRingSvg();
}

function doPush(seqDelta = 1) {
  seq = (seq + seqDelta) >>> 0;
  const pl = [Math.imul(seq, 11) >>> 0, Math.imul(seq, 17) >>> 0, (seq ^ 0x5a5a5a5a) >>> 0, seq];
  const r = ringipcTryPush(ring, seq, 100, seq * 50, pl);
  lastPulseFired = r.fired_pulse === 1;
  if (r.status === RINGIPC_STATUS.ERR_FULL) {
    log(`[PUSH] seq=${seq} → RINGIPC_ERR_FULL (backpressure drop #${ring.dropped_full_total})`);
  } else {
    log(`[PUSH] seq=${seq} crc=${ringipcHex32(r.crc32c)} pulse=${r.fired_pulse ? 'FIRED' : 'COALESCED'}`);
  }
  render();
}

function doPop() {
  lastPulseFired = false;
  const r = ringipcTryPop(ring);
  if (r.status === RINGIPC_STATUS.ERR_EMPTY) {
    log('[POP] RINGIPC_ERR_EMPTY');
  } else if (r.status === RINGIPC_STATUS.ERR_CRC) {
    log(`[POP] seq=${r.slot.seq} → RINGIPC_ERR_CRC (CRC-32C bit-flip caught!)`);
  } else if (r.status === RINGIPC_STATUS.ERR_SEQ_GAP) {
    log(`[POP] seq=${r.slot.seq} → RINGIPC_ERR_SEQ_GAP (sequence gap caught!)`);
  } else {
    log(`[POP] seq=${r.slot.seq} crc=${ringipcHex32(r.slot.crc32c)} OK`);
  }
  render();
}

document.getElementById('btnPush1').addEventListener('click', () => doPush(1));
document.getElementById('btnBurst8').addEventListener('click', () => {
  if (ringipcCount(ring) === 0) ringipcArmDoorbell(ring);
  let fired = 0;
  for (let i = 0; i < 8; i++) {
    seq = (seq + 1) >>> 0;
    const pl = [seq * 11, seq * 17, (seq ^ 0x5a5a5a5a) >>> 0, i];
    const r = ringipcTryPush(ring, seq, 100, seq * 50, pl);
    if (r.fired_pulse) fired++;
  }
  lastPulseFired = fired > 0;
  log(`[BURST +8] Sent ${fired} QNX pulse, coalesced ${8 - fired} kernel calls`);
  render();
});
document.getElementById('btnPop1').addEventListener('click', doPop);
document.getElementById('btnDrain').addEventListener('click', () => {
  let n = 0;
  while (ringipcCount(ring) > 0) { ringipcTryPop(ring); n++; }
  ringipcArmDoorbell(ring);
  lastPulseFired = false;
  log(`[DRAIN] Popped ${n} frames and armed QNX Pulse doorbell`);
  render();
});
document.getElementById('btnBackpressure').addEventListener('click', () => {
  let ok = 0, dropped = 0;
  for (let i = 0; i < 20; i++) {
    seq = (seq + 1) >>> 0;
    const r = ringipcTryPush(ring, seq, 100, seq * 50, [seq, seq + 1, seq + 2, seq + 3]);
    if (r.status === RINGIPC_STATUS.OK) ok++; else dropped++;
  }
  lastPulseFired = false;
  log(`[OVERFLOW +20] Accepted ${ok}, backpressure-dropped ${dropped}`);
  render();
});
document.getElementById('btnCorrupt').addEventListener('click', () => {
  if (ringipcCount(ring) === 0) doPush(1);
  const idx = ring.tail & RINGIPC_MASK;
  ring.slots[idx].payload[0] = (ring.slots[idx].payload[0] ^ 1) >>> 0;
  ring.slots[idx].corrupted = true;
  log(`[TAMPER] Flipped 1 bit in SHM slot ${idx} (seq=${ring.slots[idx].seq}) — press Pop to verify CRC-32C catch`);
  render();
});
document.getElementById('btnGap').addEventListener('click', () => doPush(3));
document.getElementById('btnReset').addEventListener('click', () => {
  ring = ringipcInit();
  seq = 0;
  ringipcArmDoorbell(ring);
  lastPulseFired = false;
  log('[RESET] Ring initialized, doorbell armed');
  render();
});
document.getElementById('btnGolden').addEventListener('click', () => {
  const g = runGoldenSequence();
  ring = ringipcInit();
  ring.producer_audit_hash = parseInt(g.final_prod_hash, 16) >>> 0;
  ring.consumer_audit_hash = parseInt(g.final_cons_hash, 16) >>> 0;
  const last = g.steps[63];
  ring.pulses_sent_total = last.pulses_sent;
  ring.pulses_coalesced_total = last.pulses_coalesced;
  ring.dropped_full_total = last.dropped;
  ring.crc_errors_total = last.crc_errors;
  ring.seq_gaps_total = last.seq_gaps;
  log(`[GOLDEN 64/64] Replayed C11 protocol trace → prod=${g.final_prod_hash} cons=${g.final_cons_hash}`);
  render();
});

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    document.querySelectorAll('.tab-body').forEach((b) => b.classList.remove('active'));
    tab.classList.add('active');
    document.getElementById(`tab-${tab.dataset.tab}`).classList.add('active');
  });
});

async function verifyAndLoadCi() {
  const g = runGoldenSequence();
  el.parityPill.textContent = `C11 ↔ JS 64/64 (${g.final_prod_hash})`;
  try {
    const [gccRes, traceRes] = await Promise.all([
      fetch('./benchmarks/ci_gcc_results.json'),
      fetch('./benchmarks/golden_trace.json'),
    ]);
    if (traceRes.ok) {
      const tr = await traceRes.json();
      if (tr.final_prod_hash === g.final_prod_hash && tr.final_cons_hash === g.final_cons_hash) {
        el.parityPill.textContent = `C11 ↔ JS 64/64 BIT-EXACT (${g.final_prod_hash})`;
      }
    }
    if (gccRes.ok) {
      const gcc = await gccRes.json();
      el.ciLat.textContent = `p50 ${gcc.roundtrip_push_pop_ns.p50} ns · p99 ${gcc.roundtrip_push_pop_ns.p99} ns`;
      el.ciThru.textContent = `${gcc.mt_1m_frames.throughput_mmsg_s.toFixed(2)} M msg/s (${gcc.mt_1m_frames.elapsed_ms.toFixed(1)} ms)`;
      el.ciPulse.textContent = `${gcc.mt_1m_frames.pulse_reduction_pct.toFixed(2)}% saved (${gcc.mt_1m_frames.pulses_sent} sent)`;
    }
  } catch {
    // Offline fallback
  }
}

ringipcArmDoorbell(ring);
render();
verifyAndLoadCi();
