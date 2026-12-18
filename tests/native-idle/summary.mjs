import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The native collector emits a fixed unquoted CSV of numeric fields and role.
// Keep unix_ns as text: nanosecond wall timestamps exceed Number.MAX_SAFE_INTEGER.
export function summarize(dir) {
  const read = (file) => readFileSync(join(dir, file), "utf8");
  const { pid, duration, windowBefore, windowAfter } = JSON.parse(read("run.json"));
  const [, numer, denom] = read("sampling.log").match(/timebase (\d+)\/(\d+) ns\/tick/);
  const tick = Number(numer) / Number(denom) / 1e9;
  const [header, ...raw] = read("data.csv").trim().split("\n");
  const keys = header.split(",");
  const series = Array.from({ length: duration + 1 }, () => new Map());
  const processes = {};
  for (const line of raw) {
    const cells = line.split(",");
    assert.equal(cells.length, keys.length);
    const r = Object.fromEntries(
      keys.map((k, i) => [k, ["unix_ns", "role"].includes(k) ? cells[i] : Number(cells[i])]),
    );
    assert(Math.abs(r.wall_elapsed - r.elapsed) < 0.2, "Sleep or clock discontinuity during trial");
    assert(Math.abs((r.user_ticks + r.system_ticks) * tick - r.cpu_sec) < 1e-8);
    const p = (processes[r.pid] ??= {
      role: r.role,
      start: r.start,
      first_sample: r.sample,
      last_sample: r.sample - 1,
    });
    assert(
      r.start === p.start && p.role === r.role && r.sample === p.last_sample + 1,
      "PID reuse or missing sample",
    );
    p.last_sample = r.sample;
    series[r.sample].set(r.pid, r);
  }
  assert(series.every((group) => group.get(pid)?.role === "main"));
  const { tracked, remaining, appExit } = JSON.parse(read("cleanup.json"));
  assert.equal(appExit, 0);
  assert.equal(remaining.length, 0);
  assert.deepEqual(new Set(tracked), new Set(Object.keys(processes).map(Number)));

  function period(start) {
    let seconds = 0,
      footprint = 0,
      rss = 0;
    const counters = {
      user_ticks: 0,
      system_ticks: 0,
      energy_nj: 0,
      interrupt: 0,
      pkg: 0,
      read: 0,
      write: 0,
    };
    for (let i = start + 1; i <= duration; i++) {
      const before = series[i - 1],
        after = series[i];
      const dt = after.get(pid).elapsed - before.get(pid).elapsed;
      assert(dt > 0.7 && dt < 1.3, "Sampling deadline missed");
      seconds += dt;
      for (const [id, row] of after) {
        footprint += row.footprint * dt;
        rss += row.rss * dt;
        // The unsampled tail just before a helper exits is unknowable.
        const prev = before.get(id);
        if (!prev) continue;
        for (const key of Object.keys(counters)) {
          const delta = row[key] - prev[key];
          assert(Number.isSafeInteger(delta) && delta >= 0, "Invalid " + key + " delta");
          counters[key] += delta;
        }
      }
    }
    const cpu = (counters.user_ticks + counters.system_ticks) * tick;
    return {
      start,
      end: duration,
      duration_s: seconds,
      footprint_MiB: footprint / seconds / 2 ** 20,
      rss_MiB: rss / seconds / 2 ** 20,
      cpu_seconds: cpu,
      cpu_pct_of_one_core: (cpu / seconds) * 100,
      cpu_energy_mJ: counters.energy_nj / 1e6,
      cpu_power_mW: counters.energy_nj / 1e6 / seconds,
      interrupt_wakeups: counters.interrupt,
      package_idle_wakeups: counters.pkg,
      disk_read_bytes: counters.read,
      disk_write_bytes: counters.write,
    };
  }
  return {
    samples: series.length,
    processes,
    frontend_status_reads_during_measurement: windowAfter.frontendReads - windowBefore.frontendReads,
    full: period(0),
    steady: period(60),
    late: period(120),
  };
}
