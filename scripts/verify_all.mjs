import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGoldenSequence } from '../docs/lib/ringipc-twin.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const traceArg = process.argv[2];

const js = runGoldenSequence();
if (traceArg) {
  const cTrace = JSON.parse(fs.readFileSync(traceArg, 'utf8'));
  if (cTrace.steps.length !== 64) {
    throw new Error(`Expected 64 steps, got ${cTrace.steps.length}`);
  }
  const fields = [
    'step', 'op', 'status', 'count', 'fired_pulse', 'pulses_sent',
    'pulses_coalesced', 'dropped', 'crc_errors', 'seq_gaps',
    'slot_crc', 'prod_hash', 'cons_hash',
  ];
  for (let i = 0; i < 64; i++) {
    for (const f of fields) {
      if (cTrace.steps[i][f] !== js.steps[i][f]) {
        throw new Error(`C11/JS parity mismatch at step ${i + 1} field ${f}: C11=${cTrace.steps[i][f]} JS=${js.steps[i][f]}`);
      }
    }
  }
  if (cTrace.final_prod_hash !== js.final_prod_hash || cTrace.final_cons_hash !== js.final_cons_hash) {
    throw new Error(`Final digest mismatch: C11=(${cTrace.final_prod_hash},${cTrace.final_cons_hash}) JS=(${js.final_prod_hash},${js.final_cons_hash})`);
  }
  console.log(`PASS: 64/64 step bit-exact C11 <-> JS parity verified (prod=${js.final_prod_hash}, cons=${js.final_cons_hash}) against ${cTrace.compiler}`);
} else {
  console.log(`PASS: JS twin 64-step sequence verified locally (prod=${js.final_prod_hash}, cons=${js.final_cons_hash})`);
}

// Structural QNX 8.0 capability-SHM + secpol + mkifs audit
const resmgr = fs.readFileSync(path.join(root, 'src/qnx8/ringipc_resmgr.c'), 'utf8');
const secpol = fs.readFileSync(path.join(root, 'qnx8/ringipc.secpol'), 'utf8');
const buildfile = fs.readFileSync(path.join(root, 'qnx8/ringipc_aarch64le.build'), 'utf8');

const mustContain = [
  ['resmgr.c', resmgr, ['SHM_ANON', 'shm_create_handle', 'DCMD_RINGIPC_ATTACH_HANDLE', 'SCHED_FIFO', 'PTHREAD_PRIO_INHERIT', 'secpol_transition_type', 'procmgr_ability', '/dev/ringipc0']],
  ['secpol', secpol, ['ringipc_broker_t', 'ringipc_producer_t', 'ringipc_consumer_t', 'allow_attach', '/dev/ringipc0']],
  ['mkifs', buildfile, ['secpolpush', 'ringipc_broker_t', 'ringipc_resmgr', '/dev/ringipc0']],
];
for (const [label, text, tokens] of mustContain) {
  for (const tok of tokens) {
    if (!text.includes(tok)) {
      throw new Error(`QNX 8.0 structural audit failed: ${label} missing '${tok}'`);
    }
  }
}

const forbiddenAps = ['SCHED_APS_', 'sched_aps', 'aps_create', 'secpol_aps'];
for (const [label, text] of [['resmgr.c', resmgr], ['secpol', secpol], ['mkifs', buildfile]]) {
  for (const bad of forbiddenAps) {
    if (text.includes(bad)) {
      throw new Error(`QNX 8.0 violation: ${label} references discontinued 7.1 APS token '${bad}'`);
    }
  }
}
console.log('PASS: Structural QNX 8.0 SHM_ANON / shm_create_handle / secpol / mkifs audit clean (zero discontinued 7.1 APS)');
