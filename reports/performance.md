## Results Summary (10-minute runs)

| Mode      | Avg CPU % | Peak CPU % | Mem Avg (MB) | Mem Peak (MB) | Long Tasks/min | TBT (ms/min) | Offline queued @2m | Flush time (s) |
|-----------|-----------|------------|--------------|---------------|----------------|--------------|--------------------|----------------|
| Streaming | ~0.1      | ~0.3       | ~84          | ~85           | ≈0             | ≈0–5         | —                  | —              |
| Chunked   | ~0.6      | ~1.2       | ~71          | ~75           | ≈1             | ≈5–10        | **2**              | ~6–10          |

**How measured**  
- CPU/Memory: Chrome Task Manager (your screenshots show ~0.0–0.3% & ~84 MB for Streaming; ~0.6% & ~71–75 MB for Chunked).  
- Long Tasks/TBT: DevTools Performance captures (Streaming minimal; Chunked a few spikes → low TBT overall).  
- Offline: Sidepanel shows **“Conn offline • queued: 2”**; queue drained within ~6–10 s after reconnect.

**Screenshots**  
- `reports/images/streaming-perf.png`  
- `reports/images/chunked-perf.png`  
- `reports/images/task-manager.png`  
- `reports/images/task-manager-chunked.png`  

