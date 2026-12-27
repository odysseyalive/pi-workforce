---
name: heavy-queue
description: Understand advisory CPU/GPU heavy-job tickets and notices. Use when a heavy command is acquired or queued.
---

# Heavy queue

`wf-heavy` holds heavy commands in a machine-wide queue until a slot is acquired. Detection is shell-aware: heavy commands match only at command positions, so quoted text, comments, heredoc bodies, and arguments that merely mention tools like ffmpeg or blender stay light. A ticket follows the job's shell pid, or the background/wrapper pid when a background command is tracked, and is reclaimed when that job ends; dead or recycled pids are pruned by pid and `/proc` start time. It never kills, pauses, or throttles running jobs, and there is no default timeout. Heavy queue notices reach the tool result; light commands do not wait.

Script test commands (for example `pytest`, `python -m pytest`, `npm test`, `npm run test`, `node --test`, `cargo test`, `go test`, `jest`, `vitest`, `make test`, `ctest`) auto-background unless `PI_WORKFORCE_BG=off`. Their output goes to a log file under `WORKFORCE_BG_DIR/logs` (or tempdir `workforce-bg/logs`) and the tool result reports the background pid and log path. Heavy test commands run through `wf-heavy run` inside that background wrapper, so the parent turn keeps working while the wrapper waits for its queue/GPU slot, then releases its ticket when the test exits.

GPU-lane tickets (clear GPU-heavy commands: blender, cuda/vulkan/rocm/nvcc, torchrun, nvidia-smi, GPU flags, or ffmpeg hwaccel/nvenc/vaapi) wait while the live DRM `gpu_busy_percent` reading is at or above `WORKFORCE_HEAVY_GPU_PERCENT` (default 80) or active GPU-lane tickets reach `WORKFORCE_HEAVY_GPU_JOBS` (default 1, clamped 1..64). The global `WORKFORCE_HEAVY_JOBS` limit still applies; CPU-lane jobs ignore GPU busy and the GPU-lane count. When no DRM busy reading exists, `gpuSource` is `unknown`, `gpuPercent` is null, and GPU-lane jobs proceed with a loud unknown-load notice instead of blocking. Acquire/status responses report `gpuPercent` and `gpuSource` (plus GPU lane counts/limits where useful).

CPU jobs wait while load per thread is at or above `WORKFORCE_HEAVY_CPU_LOAD` (default 0.9); GPU jobs wait on the DRM busy reading and GPU lane cap. Optional `WORKFORCE_HEAVY_WAIT_TIMEOUT_MS` bounds the wait (foreground guards block with `P03_HEAVY_WAIT_TIMEOUT`, `wf-heavy run` exits 75); Esc cancels with `P03_HEAVY_ABORTED`. Missing readings allow the job with a loud unknown note. Waiting polls back off to 1-2 s and emit one notice per wait.
