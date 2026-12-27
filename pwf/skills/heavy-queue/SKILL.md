---
name: heavy-queue
description: Understand advisory CPU/GPU heavy-job tickets and notices. Use when a heavy command is acquired or queued.
---

# Heavy queue

`wf-heavy` holds heavy commands in a machine-wide queue until a slot is acquired. A ticket follows the job's shell pid, or the background job pid when a background command is wrapped and tracked, and is reclaimed when that job ends; dead or recycled pids are pruned by pid and `/proc` start time. It never kills, pauses, or throttles running jobs, and there is no default timeout. Heavy queue notices reach the tool result; light commands do not wait.

GPU-lane tickets (clear GPU-heavy commands: blender, cuda/vulkan/rocm/nvcc, torchrun, nvidia-smi, GPU flags, or ffmpeg hwaccel/nvenc/vaapi) wait while the live DRM `gpu_busy_percent` reading is at or above `WORKFORCE_HEAVY_GPU_PERCENT` (default 80) or active GPU-lane tickets reach `WORKFORCE_HEAVY_GPU_JOBS` (default 1, clamped 1..64). The global `WORKFORCE_HEAVY_JOBS` limit still applies; CPU-lane jobs ignore GPU busy and the GPU-lane count. When no DRM busy reading exists, `gpuSource` is `unknown`, `gpuPercent` is null, and GPU-lane jobs proceed with a loud unknown-load notice instead of blocking. Acquire/status responses report `gpuPercent` and `gpuSource` (plus GPU lane counts/limits where useful).
