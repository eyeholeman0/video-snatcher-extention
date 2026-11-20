import { test } from "node:test";
import assert from "node:assert/strict";
import { formatBytes, formatDuration, formatEta, jobStats } from "../../src/shared/util.ts";
import type { DownloadJob } from "../../src/shared/types.ts";

function job(partial: Partial<DownloadJob>): DownloadJob {
  return {
    id: "job_1",
    mediaId: "m1",
    variantId: "v1",
    tabId: 1,
    pageUrl: "https://x/",
    options: {},
    status: "downloading",
    progress: 0,
    startedAt: 0,
    ...partial,
  };
}

test("formatEta renders seconds, minutes, and hours", () => {
  assert.equal(formatEta(0), "0s");
  assert.equal(formatEta(45.2), "45s");
  assert.equal(formatEta(59.6), "1m 0s");
  assert.equal(formatEta(150), "2m 30s");
  assert.equal(formatEta(3599), "59m 59s");
  assert.equal(formatEta(3725), "1h 02m");
});

test("formatEta rejects unknown or negative values", () => {
  assert.equal(formatEta(undefined), "");
  assert.equal(formatEta(Number.NaN), "");
  assert.equal(formatEta(Number.POSITIVE_INFINITY), "");
  assert.equal(formatEta(-5), "");
});

test("formatBytes scales units", () => {
  assert.equal(formatBytes(undefined), "");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(12.3 * 1024 * 1024), "12.3 MB");
});

test("formatDuration renders m:ss / h:mm:ss", () => {
  assert.equal(formatDuration(undefined), "");
  assert.equal(formatDuration(42), "0:42");
  assert.equal(formatDuration(3725), "1:02:05");
});

test("jobStats shows size, speed, and ETA for a known total", () => {
  const stats = jobStats(
    job({ progress: 0.5, bytesDone: 512 * 1024, bytesTotal: 1024 * 1024, speedBps: 256 * 1024 }),
  );
  assert.equal(stats.join(" · "), "512 KB / 1.0 MB · 256 KB/s · ~2s left");
});

test("jobStats estimates the total from the fraction when undeclared", () => {
  const stats = jobStats(job({ progress: 0.25, bytesDone: 256 * 1024, speedBps: 128 * 1024 }));
  assert.equal(stats[0], "256 KB / ~1.0 MB");
});

test("jobStats drops unknown parts instead of guessing", () => {
  // No total yet (early tick): just the running byte count.
  assert.deepEqual(jobStats(job({ progress: 0.01, bytesDone: 1024, speedBps: 1024 })), [
    "1.0 KB",
    "1.0 KB/s",
  ]);
  // No bytes yet: nothing to say.
  assert.deepEqual(jobStats(job({ progress: 0 })), []);
  // Speed but no total: no ETA line.
  assert.equal(jobStats(job({ bytesDone: 1024, speedBps: 1024 })).length, 2);
});
