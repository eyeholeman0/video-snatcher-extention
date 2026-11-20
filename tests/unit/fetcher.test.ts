/// <reference types="node" />
/**
 * Unit tests for the streaming fetcher's retry behaviour (src/engine/fetcher.ts).
 * Runs natively on Node 26 via type stripping: npm test.
 *
 * The writer is a fake that records chunks; fetch() is stubbed to fail part
 * way through a body. A retry must never re-append bytes already written.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchAppend, type FetchToWriterOptions } from "../../src/engine/fetcher.ts";
import type { OpfsWriter } from "../../src/shared/opfs.ts";

const encoder = new TextEncoder();

interface FakeWriter extends OpfsWriter {
  chunks: Uint8Array[];
  text(): string;
}

function fakeWriter(): FakeWriter {
  const chunks: Uint8Array[] = [];
  return {
    path: "job/file.bin",
    chunks,
    text: () => Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8"),
    async write(chunk: Uint8Array) {
      chunks.push(chunk);
    },
    async close() {},
    async abort() {},
  };
}

/** A body that yields strings and then errors on the given item. */
function bodyFrom(items: (string | Error)[]): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const item = items[i++];
      if (item === undefined) {
        controller.close();
        return;
      }
      if (item instanceof Error) {
        controller.error(item);
        return;
      }
      controller.enqueue(encoder.encode(item));
    },
  });
}

function stubFetch(impl: () => Promise<Response>): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = impl as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

function opts(extra: Partial<FetchToWriterOptions> = {}): FetchToWriterOptions {
  return {
    headers: {},
    signal: new AbortController().signal,
    bytesBefore: 0,
    ...extra,
  };
}

test("a retry after a partial write must not re-append the body", async () => {
  const writer = fakeWriter();
  let calls = 0;
  const restore = stubFetch(async () => {
    calls++;
    // First attempt dies after 3 bytes; the retry is not allowed to run.
    return new Response(bodyFrom(["hel", new Error("connection reset")]), { status: 200 });
  });
  try {
    await assert.rejects(
      () => fetchAppend("https://x/f", writer, opts()),
      /connection reset/,
    );
  } finally {
    restore();
  }
  assert.equal(calls, 1, "no retry once bytes landed on the writer");
  assert.equal(writer.text(), "hel");
});

test("a retry re-fetches when nothing was written yet", async () => {
  const writer = fakeWriter();
  let calls = 0;
  const restore = stubFetch(async () => {
    calls++;
    if (calls === 1) return new Response(bodyFrom([new Error("boom")]), { status: 200 });
    return new Response(bodyFrom(["hello"]), { status: 200 });
  });
  try {
    const written = await fetchAppend("https://x/f", writer, opts({ retries: 1 }));
    assert.equal(written, 5);
  } finally {
    restore();
  }
  assert.equal(calls, 2);
  assert.equal(writer.text(), "hello");
});

test("gives up after the retry budget", async () => {
  const writer = fakeWriter();
  let calls = 0;
  const restore = stubFetch(async () => {
    calls++;
    return new Response(bodyFrom([new Error("still down")]), { status: 200 });
  });
  try {
    await assert.rejects(() => fetchAppend("https://x/f", writer, opts({ retries: 1 })), /still down/);
  } finally {
    restore();
  }
  assert.equal(calls, 2, "one attempt + one retry");
  assert.equal(writer.text(), "");
});

// ── page transport ──────────────────────────────────────────────────────

import { appendPageStream, ChunkPipe, PageFetchUnavailable } from "../../src/engine/fetcher.ts";

function streamOpts(): FetchToWriterOptions {
  return { headers: {}, signal: new AbortController().signal, bytesBefore: 0 };
}

test("ChunkPipe delivers chunks in order and reports end", async () => {
  const pipe = new ChunkPipe();
  pipe.meta(4);
  pipe.push(new Uint8Array([1, 2]));
  pipe.push(new Uint8Array([3, 4]));
  pipe.end();
  assert.equal(pipe.total, 4);
  assert.deepEqual(await pipe.next(), new Uint8Array([1, 2]));
  assert.deepEqual(await pipe.next(), new Uint8Array([3, 4]));
  assert.equal(await pipe.next(), null);
});

test("ChunkPipe wakes a parked waiter on failure", async () => {
  const pipe = new ChunkPipe();
  const waiting = pipe.next();
  pipe.fail("frame gone");
  await assert.rejects(waiting, /frame gone/);
});

test("appendPageStream writes chunks and reports byte progress", async () => {
  const pipe = new ChunkPipe();
  pipe.meta(4);
  pipe.push(new Uint8Array([1, 2]));
  pipe.push(new Uint8Array([3, 4]));
  pipe.end();
  const writer = fakeWriter();
  const seen: number[] = [];
  const written = await appendPageStream(writer, {
    ...streamOpts(),
    onProgress: (p) => seen.push(p.bytesDone),
  }, pipe);
  assert.equal(written, 4);
  assert.equal(writer.chunks.length, 2);
  assert.deepEqual(seen, [2, 4]);
});

test("appendPageStream signals fallback when the stream dies empty", async () => {
  const dead = new ChunkPipe();
  dead.fail("CORS refused");
  await assert.rejects(appendPageStream(fakeWriter(), streamOpts(), dead), PageFetchUnavailable);

  const empty = new ChunkPipe();
  empty.end();
  await assert.rejects(appendPageStream(fakeWriter(), streamOpts(), empty), PageFetchUnavailable);
});

test("appendPageStream does not fall back after the first byte", async () => {
  const pipe = new ChunkPipe();
  pipe.push(new Uint8Array([1]));
  pipe.fail("mid-stream death");
  await assert.rejects(appendPageStream(fakeWriter(), streamOpts(), pipe), /mid-stream death/);
});
