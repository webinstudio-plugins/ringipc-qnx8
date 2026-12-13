// RingIPC-QNX 8.0 — Bit-Exact JavaScript Twin of src/ringipc_core.c

export const RINGIPC_CAPACITY = 16;
export const RINGIPC_MASK = RINGIPC_CAPACITY - 1;
export const RINGIPC_AUDIT_FNV_INIT = 0x811c9dc5;

export const RINGIPC_STATUS = {
  OK: 0,
  ERR_FULL: 1,
  ERR_EMPTY: 2,
  ERR_CRC: 3,
  ERR_SEQ_GAP: 4,
  ERR_INVALID: 5,
};

function crc32cFeedU32(crc, v) {
  let c = crc >>> 0;
  const u = v >>> 0;
  for (let b = 0; b < 4; b++) {
    c = (c ^ ((u >>> (b * 8)) & 0xff)) >>> 0;
    for (let bit = 0; bit < 8; bit++) {
      c = (c & 1) !== 0 ? ((c >>> 1) ^ 0x82f63b78) >>> 0 : (c >>> 1) >>> 0;
    }
  }
  return c >>> 0;
}

export function ringipcCrc32c(slot) {
  let crc = 0xffffffff;
  crc = crc32cFeedU32(crc, slot.seq);
  crc = crc32cFeedU32(crc, slot.topic_id);
  crc = crc32cFeedU32(crc, slot.timestamp_us);
  for (let i = 0; i < 4; i++) {
    crc = crc32cFeedU32(crc, slot.payload[i]);
  }
  return (~crc) >>> 0;
}

function fnv1aFeedU32(h, v) {
  let out = h >>> 0;
  const u = v >>> 0;
  for (let i = 0; i < 4; i++) {
    out = (out ^ ((u >>> (i * 8)) & 0xff)) >>> 0;
    out = Math.imul(out, 0x01000193) >>> 0;
  }
  return out;
}

export function ringipcHex32(u) {
  return '0x' + (u >>> 0).toString(16).padStart(8, '0');
}

export function ringipcInit() {
  return {
    head: 0,
    tail: 0,
    consumer_waiting: 0,
    produced_total: 0,
    dropped_full_total: 0,
    pulses_sent_total: 0,
    pulses_coalesced_total: 0,
    consumed_total: 0,
    crc_errors_total: 0,
    seq_gaps_total: 0,
    last_seq: 0,
    has_last_seq: 0,
    producer_audit_hash: RINGIPC_AUDIT_FNV_INIT,
    consumer_audit_hash: RINGIPC_AUDIT_FNV_INIT,
    slots: Array.from({ length: RINGIPC_CAPACITY }, () => ({
      seq: 0,
      topic_id: 0,
      timestamp_us: 0,
      payload: [0, 0, 0, 0],
      crc32c: 0,
      occupied: false,
      corrupted: false,
    })),
  };
}

export function ringipcCount(ring) {
  return (ring.head - ring.tail) >>> 0;
}

export function ringipcArmDoorbell(ring) {
  ring.consumer_waiting = 1;
}

export function ringipcDisarmDoorbell(ring) {
  ring.consumer_waiting = 0;
}

export function ringipcTryPush(ring, seq, topicId, timestampUs, payload) {
  const used = ringipcCount(ring);
  if (used >= RINGIPC_CAPACITY) {
    ring.dropped_full_total = (ring.dropped_full_total + 1) >>> 0;
    ring.producer_audit_hash = fnv1aFeedU32(ring.producer_audit_hash, 0xffff0001);
    ring.producer_audit_hash = fnv1aFeedU32(ring.producer_audit_hash, seq);
    return { status: RINGIPC_STATUS.ERR_FULL, fired_pulse: 0, crc32c: 0 };
  }

  const idx = ring.head & RINGIPC_MASK;
  const slot = ring.slots[idx];
  slot.seq = seq >>> 0;
  slot.topic_id = topicId >>> 0;
  slot.timestamp_us = timestampUs >>> 0;
  slot.payload = [payload[0] >>> 0, payload[1] >>> 0, payload[2] >>> 0, payload[3] >>> 0];
  slot.crc32c = ringipcCrc32c(slot);
  slot.occupied = true;
  slot.corrupted = false;

  ring.head = (ring.head + 1) >>> 0;
  ring.produced_total = (ring.produced_total + 1) >>> 0;

  let firedPulse = 0;
  if (ring.consumer_waiting !== 0) {
    ring.consumer_waiting = 0;
    ring.pulses_sent_total = (ring.pulses_sent_total + 1) >>> 0;
    firedPulse = 1;
  } else {
    ring.pulses_coalesced_total = (ring.pulses_coalesced_total + 1) >>> 0;
  }

  let h = ring.producer_audit_hash;
  h = fnv1aFeedU32(h, seq);
  h = fnv1aFeedU32(h, slot.crc32c);
  h = fnv1aFeedU32(h, firedPulse);
  ring.producer_audit_hash = h;

  return { status: RINGIPC_STATUS.OK, fired_pulse: firedPulse, crc32c: slot.crc32c };
}

export function ringipcTryPop(ring) {
  if (ring.tail === ring.head) {
    return { status: RINGIPC_STATUS.ERR_EMPTY, slot: null };
  }

  const idx = ring.tail & RINGIPC_MASK;
  const src = ring.slots[idx];
  const copy = {
    seq: src.seq,
    topic_id: src.topic_id,
    timestamp_us: src.timestamp_us,
    payload: [...src.payload],
    crc32c: src.crc32c,
  };
  src.occupied = false;
  src.corrupted = false;
  ring.tail = (ring.tail + 1) >>> 0;

  const expected = ringipcCrc32c(copy);
  if (expected !== copy.crc32c) {
    ring.crc_errors_total = (ring.crc_errors_total + 1) >>> 0;
    ring.consumer_audit_hash = fnv1aFeedU32(ring.consumer_audit_hash, 0xffff0003);
    ring.consumer_audit_hash = fnv1aFeedU32(ring.consumer_audit_hash, copy.seq);
    return { status: RINGIPC_STATUS.ERR_CRC, slot: copy };
  }

  let st = RINGIPC_STATUS.OK;
  if (ring.has_last_seq && copy.seq !== ((ring.last_seq + 1) >>> 0)) {
    ring.seq_gaps_total = (ring.seq_gaps_total + 1) >>> 0;
    st = RINGIPC_STATUS.ERR_SEQ_GAP;
  }
  ring.last_seq = copy.seq;
  ring.has_last_seq = 1;
  ring.consumed_total = (ring.consumed_total + 1) >>> 0;

  let h = ring.consumer_audit_hash;
  h = fnv1aFeedU32(h, copy.seq);
  h = fnv1aFeedU32(h, copy.crc32c);
  h = fnv1aFeedU32(h, st);
  ring.consumer_audit_hash = h;

  return { status: st, slot: copy };
}

export function runGoldenSequence() {
  const ring = ringipcInit();
  const steps = [];
  let seq = 0;

  for (let step = 0; step < 64; step++) {
    let op = 'PUSH';
    let status = RINGIPC_STATUS.OK;
    let firedPulse = 0;
    let slotCrc = 0;

    if (step === 0 || step === 24) ringipcArmDoorbell(ring);

    if (step < 18) {
      seq = (seq + 1) >>> 0;
      const pl = [Math.imul(seq, 11) >>> 0, Math.imul(seq, 17) >>> 0, (seq ^ 0x5a5a5a5a) >>> 0, step >>> 0];
      const r = ringipcTryPush(ring, seq, 100, step * 50, pl);
      status = r.status;
      firedPulse = r.fired_pulse;
      slotCrc = r.crc32c;
    } else if (step < 34) {
      op = 'POP';
      if (step === 22) {
        const idx = ring.tail & RINGIPC_MASK;
        ring.slots[idx].payload[0] = (ring.slots[idx].payload[0] ^ 1) >>> 0;
      }
      const r = ringipcTryPop(ring);
      status = r.status;
      slotCrc = r.slot ? r.slot.crc32c : 0;
    } else if (step < 50) {
      if (step === 34) ringipcArmDoorbell(ring);
      seq = (seq + (step === 40 ? 3 : 1)) >>> 0;
      const pl = [Math.imul(seq, 7) >>> 0, (seq + 99) >>> 0, (seq ^ 0x13579bdf) >>> 0, step >>> 0];
      const r = ringipcTryPush(ring, seq, 200, step * 50, pl);
      status = r.status;
      firedPulse = r.fired_pulse;
      slotCrc = r.crc32c;
    } else {
      op = 'POP';
      const r = ringipcTryPop(ring);
      status = r.status;
      slotCrc = r.slot ? r.slot.crc32c : 0;
    }

    steps.push({
      step: step + 1,
      op,
      status,
      count: ringipcCount(ring),
      fired_pulse: firedPulse,
      pulses_sent: ring.pulses_sent_total,
      pulses_coalesced: ring.pulses_coalesced_total,
      dropped: ring.dropped_full_total,
      crc_errors: ring.crc_errors_total,
      seq_gaps: ring.seq_gaps_total,
      slot_crc: ringipcHex32(slotCrc),
      prod_hash: ringipcHex32(ring.producer_audit_hash),
      cons_hash: ringipcHex32(ring.consumer_audit_hash),
    });
  }

  return {
    steps,
    final_prod_hash: ringipcHex32(ring.producer_audit_hash),
    final_cons_hash: ringipcHex32(ring.consumer_audit_hash),
  };
}
