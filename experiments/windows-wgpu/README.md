# Direct wgpu workload for Windows

Run this experiment to establish the GPU cost of a fixed workload before comparing a native Loop host. It has no Loop, window, or guest dependencies and is not part of the Loop workspace or release artifacts.

On Windows x64 with Rust 1.98.0, MSVC and a Vulkan-capable hardware driver:

```powershell
cargo run --locked --release --manifest-path experiments/windows-wgpu/Cargo.toml
```

Once Cargo dependencies are prepared, add `--offline` to repeat without downloading dependencies.

The 1920×1080 offscreen workload updates a 192×192 vertex grid on the GPU, draws 72,962 indexed triangles, then draws a marker against the first pass's depth. The geometry, index and uniform buffers and both attachments stay resident across frames. Each frame uploads a 16-byte time value. A final color readback checks that the background, terrain and marker were rendered; it is outside the timing interval.

The runner discards 60 warm-up frames and samples 600 frames in batches of three. It reports p50, p95, p99 and worst for CPU encode/submit, the GPU interval from compute start through marker end (if the adapter supports timestamps), and completed batch wall time amortized over the three frames. The latter is a throughput estimate, not per-frame latency. Requested resource bytes exclude driver allocations, pipeline memory and measurement buffers. Window acquisition, present, vsync, resize, input, and loss or restart are not measured here. An offscreen result below 8.33 ms does not qualify Windows frame pacing.

## Local receipt — 2026-12-11

Windows x64, RTX 3060, NVIDIA 617.42, Vulkan, optimized build with the locked dependencies:

| Interval (ms) | p50 | p95 | p99 | Worst |
| --- | ---: | ---: | ---: | ---: |
| CPU encode/submit | 0.087 | 0.143 | 0.160 | 0.296 |
| GPU compute through marker | 0.074 | 0.075 | 0.076 | 0.076 |
| Completed batches, amortized | 0.133 | 0.175 | 0.217 | 0.256 |

Requested workload resources: 18,644,008 bytes. The initial index upload was 875,544 bytes; frame updates uploaded 16 bytes each. The final readback contained 693,210 terrain pixels and 17,624 marker pixels. Without depth rejection the projected marker would cover about 32,660 pixels. These are single-run measurements, not promises about pacing or driver memory.

The next comparison should use this same workload in both paths with matching presentation, resolution, frame count and queue depth. Compare host overhead separately from timing imposed by the display.
