/// <reference types="node" />
/**
 * Unit tests for MediaRegistry lifetime rules (src/background/registry.ts).
 * Runs natively on Node 26 via type stripping: npm test.
 *
 * The registry's only dependency is chrome.storage.session; a Map stands in.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { MediaRegistry } from "../../src/background/registry.ts";
import type { MediaRecord } from "../../src/shared/types.ts";

const store = new Map<string, unknown>();
(globalThis as Record<string, unknown>).chrome = {
  storage: {
    session: {
      get: async (key: string) => ({ [key]: store.get(key) }),
      set: async (obj: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(obj)) store.set(k, v);
      },
    },
  },
};

function record(id: string, tabId = 1): MediaRecord {
  return {
    id,
    kind: "progressive",
    masterUrl: `https://x/${id}.mp4`,
    tabId,
    pageUrl: "https://x/",
    title: id,
    variants: [],
    subtitles: [],
    hasDrm: false,
    detectedAt: Date.now(),
  };
}

test("clearTab keeps records a job still needs", async () => {
  const registry = new MediaRegistry();
  await registry.add(record("kept"), 0);
  await registry.add(record("gone"), 0);
  registry.protect("kept");

  await registry.clearTab(1);

  // A queued download outlives its tab and still needs its source record.
  assert.ok(await registry.get(1, "kept"), "protected record must survive the tab");
  assert.equal(await registry.get(1, "gone"), undefined);
});

test("remove() refuses media a job still needs", async () => {
  const registry = new MediaRegistry();
  await registry.add(record("kept"), 0);
  registry.protect("kept");

  await registry.remove(1, "kept");
  assert.ok(await registry.get(1, "kept"), "protected record must not be removable");

  registry.unprotect("kept");
  await registry.remove(1, "kept");
  assert.equal(await registry.get(1, "kept"), undefined);
});

test("evicts least-recently-seen first: re-seen media survives ad noise", async () => {
  const registry = new MediaRegistry();
  const realNow = Date.now;
  let t = 1_000_000_000;
  Date.now = () => t;
  try {
    await registry.add(record("video", 42), 0);
    for (let i = 0; i < 12; i++) {
      t += 30_000;
      // The sniffer re-sees a playing video on every network round-trip…
      await registry.add(record("video", 42), 0);
      // …while ad clips are one-shot detections.
      await registry.add(record(`ad${i}`, 42), 0);
    }
  } finally {
    Date.now = realNow;
  }
  const ids = (await registry.forTab(42)).map((r) => r.id);
  assert.ok(ids.includes("video"), "actively re-seen media must survive the cap");
  assert.equal(ids.length, 12, "cap holds");
  assert.ok(!ids.includes("ad0"), "least-recently-seen ad must be evicted first");
});
