# RingIPC-QNX 8.0

[![RingIPC-QNX 8.0 Lock-Free C11 Kernel, TSan & Workbench CI](https://github.com/webinstudio-plugins/ringipc-qnx8/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/webinstudio-plugins/ringipc-qnx8/actions/workflows/ci.yml)

**Lock-Free Cache-Line-Aligned `SHM_ANON` Capability Ring & Edge-Triggered QNX 8.0 Pulse Coalescer**

Built for the **QNX Global Hackathon 2026 — Track 3: Low-level Software** (and **Best Use of QNX-specific Technologies**).

- **Interactive Live Workbench (GitHub Pages):** https://webinstudio-plugins.github.io/ringipc-qnx8/
- **1080p Live Demo Video (YouTube):** https://youtu.be/Q_Dl84dSID0
- **Repository:** https://github.com/webinstudio-plugins/ringipc-qnx8
- **Pinned 3-Job CI Run (`GCC 15` Zero-Heap + `Clang 21 ASan/UBSan` + `Clang 21 ThreadSanitizer`):** https://github.com/webinstudio-plugins/ringipc-qnx8/actions/runs/49187156545

## Screenshots (`1440×900` Live Workbench & Verified CI)

| Live Workbench & Cache-Line Ring | Edge-Triggered Pulse Coalescing (+16 Burst) |
| :---: | :---: |
| ![Live Workbench](assets/01_ringipc_live_workbench.png) | ![Pulse Coalescing](assets/02_burst_pulse_coalescing.png) |
| **CRC-32C Tamper, Seq Gap & 64/64 Golden Chain** | **3-Job CI Proof (4.042M msg/s, 411ns p50, 0 TSan Races)** |
| ![CRC-32C & Golden Trace](assets/03_crc32c_tamper_seq_gap.png) | ![3-Job CI Benchmarks](assets/04_tsan_ci_benchmarks_qnx8.png) |

## Verified 3-Job CI Benchmarks (Run `49187156545` — Ubuntu Linux `x86_64`)

| CI Job / Toolchain | Heap Calls (`-Wl,--wrap=malloc`) | Push+Pop `p50` / `p99` (`100k` samples) | `1,000,000`-Frame 2-Thread SPSC | Pulse Coalescing Reduction | Bit-Exact Parity (`64/64`) |
| --- | ---: | ---: | ---: | ---: | :---: |
| **`GCC 15`** (`-O2 -Wall -Wextra -Werror -Wpedantic`) | **`0`** | **`411 ns` / `441 ns`** (`p99.9 = 651 ns`) | **`4.042 M msg/s`** (`247.39 ms`) | **`97.76%`** (`977,590` coalesced / `22,410` sent) | `prod=0xe76bafd0` `cons=0x052718c4` |
| **`Clang 21.1.8` (`ASan + UBSan`)** | `0` leaks / `0` UB | `596 ns` / `874 ns` | **`2.501 M msg/s`** (`399.91 ms`) | **`98.78%`** (`987,821` coalesced / `12,179` sent) | `prod=0xe76bafd0` `cons=0x052718c4` |
| **`Clang 21.1.8` (`ThreadSanitizer`)** | **`0` data races** across `200,000` concurrent lock-free frames | Verified under `TSAN_OPTIONS=halt_on_error=1` | PASS (`14s`) | PASS | PASS |

## Why RingIPC-QNX 8.0

QNX Neutrino's synchronous `MsgSend`/`MsgReceive` provides strong microkernel isolation, but streaming high-rate lidar, IMU, or telemetry frames (`100k–4M+ msg/s`) through per-frame kernel message copies bottlenecks CPU budgets. **RingIPC-QNX 8.0** combines four flagship low-level QNX 8.0 mechanisms into a zero-heap, data-race-free C11 data plane:

1. **QNX-Specific Capability-Scoped Anonymous Shared Memory (`SHM_ANON` + `shm_create_handle` + `shm_open_handle`):**
   - [`src/qnx8/ringipc_resmgr.c`](src/qnx8/ringipc_resmgr.c) allocates anonymous memory via `shm_open(SHM_ANON, O_RDWR | O_CREAT, 0600)` — completely invisible under `/dev/shmem` — and issues single-use, PID-scoped capability handles via `devctl(DCMD_RINGIPC_ATTACH_HANDLE)` using `shm_create_handle(g_shm_fd, ctp->info.pid, O_RDWR, &handle, 0)`.
   - [`src/qnx8/ringipc_client_example.c`](src/qnx8/ringipc_client_example.c) shows the complete client-side attach (`devctl` -> `shm_open_handle` -> `mmap`) and Dekker-style `ringipc_arm_doorbell()` + re-check + `MsgReceivePulse()` loop.
2. **Cache-Line-Isolated C11 `<stdatomic.h>` Lock-Free SPSC Ring (`alignas(64)`):**
   - Compile-time `_Static_assert` in [`include/ringipc_core.h`](include/ringipc_core.h) guarantees producer `head` and consumer `tail` + `consumer_waiting` occupy distinct 64-byte cache lines (zero false sharing), synchronized solely with `memory_order_acquire` / `memory_order_release` / `memory_order_seq_cst` and **0 dynamic heap allocations**.
3. **Edge-Triggered QNX Pulse Doorbell Coalescing:**
   - Fires `MsgSendPulse()` **only** on the empty→non-empty transition when the consumer has atomically armed `consumer_waiting = 1`, eliminating **`97.76%–98.78%`** of kernel pulse calls under 1M-frame burst load with zero missed wakeups.
4. **Per-Slot Castagnoli CRC-32C + Sequence Continuity + FNV-1a Audit Chain:**
   - Detects single-bit shared-memory corruption (`RINGIPC_ERR_CRC`) and dropped sequence numbers (`RINGIPC_ERR_SEQ_GAP`) immediately, verified bit-for-bit across 64 protocol steps between C11 and the live browser visualizer ([`docs/lib/ringipc-twin.mjs`](docs/lib/ringipc-twin.mjs)).
5. **Strict QNX 8.0 Security Policy & Boot Image (Zero Discontinued 7.1 APS):**
   - Uses `SCHED_FIFO`, `PTHREAD_PRIO_INHERIT`, `secpol_transition_type()`, `procmgr_ability()`, [`qnx8/ringipc.secpol`](qnx8/ringipc.secpol), [`qnx8/ringipc_aarch64le.build`](qnx8/ringipc_aarch64le.build), and [`qnx8/Makefile`](qnx8/Makefile).

## Build & Verify Locally

```bash
# C11 Lock-Free Kernel + Zero-Heap Linker Trap (Linux / POSIX host)
CC=gcc cmake -S . -B build-gcc -DCMAKE_BUILD_TYPE=Release -DRINGIPC_ENABLE_HEAP_WRAP=ON
cmake --build build-gcc --parallel 2
ctest --test-dir build-gcc --output-on-failure --verbose
./build-gcc/bench_and_trace benchmarks/ci_gcc_results.json benchmarks/golden_trace.json "GCC"

# Bit-Exact C11 <-> Browser JS Parity + Structural QNX 8.0 Audit
node scripts/verify_all.mjs benchmarks/golden_trace.json
```

## Honest Verification Scope

- **Executed & Proven in 3-Job GitHub Actions CI (Run `49187156545`):** GCC 15 zero-heap trap (`0` calls), Clang 21.1.8 ASan+UBSan (`0` leaks/UB errors), **Clang 21.1.8 ThreadSanitizer (`0` data races across 200,000 concurrent lock-free cross-thread frames)**, real 1,000,000-frame `pthread` throughput benchmark (`4.042 M msg/s`, `97.76%` pulse coalescing), and 64/64 bit-exact C11 ↔ JS parity (`prod=0xe76bafd0, cons=0x052718c4`) ran on Ubuntu Linux `x86_64` runners.
- **Static QNX 8.0 Target Deliverables:** `src/qnx8/ringipc_resmgr.c`, `src/qnx8/ringipc_client_example.c`, `qnx8/ringipc.secpol`, `qnx8/ringipc_aarch64le.build`, and `qnx8/Makefile` are structurally audited against QNX SDP 8.0 APIs (zero discontinued QNX 7.1 APS) without claiming execution on physical QNX hardware.
