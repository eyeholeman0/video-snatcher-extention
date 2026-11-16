/**
 * OPFS (Origin Private File System) helpers shared by the engine worker
 * (writes) and the service worker (final read + cleanup).
 *
 * Layout: video-snatcher/jobs/<jobId>/<filename>
 *
 * Never buffer whole media files in JS memory: everything streams through
 * OPFS, and the final hand-off to chrome.downloads uses a blob URL backed
 * by an OPFS File (lazy, disk-backed).
 */

const ROOT_DIR = "video-snatcher";
const JOBS_DIR = "jobs";

async function jobsRoot(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  const vs = await root.getDirectoryHandle(ROOT_DIR, { create: true });
  return vs.getDirectoryHandle(JOBS_DIR, { create: true });
}

export async function jobDir(jobId: string): Promise<FileSystemDirectoryHandle> {
  const jobs = await jobsRoot();
  return jobs.getDirectoryHandle(jobId, { create: true });
}

/** Streaming writer for one output file inside a job directory. */
export interface OpfsWriter {
  readonly path: string;
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  /** Abort and discard the partial file. */
  abort(): Promise<void>;
}

export async function createWriter(jobId: string, filename: string): Promise<OpfsWriter> {
  const dir = await jobDir(jobId);
  const handle = await dir.getFileHandle(filename, { create: true });
  const writable = await handle.createWritable();
  let closed = false;
  return {
    path: `${jobId}/${filename}`,
    async write(chunk: Uint8Array) {
      if (closed) throw new Error(`writer already closed: ${filename}`);
      // TS 5.7 types FileSystemWritableFileStream.write as ArrayBufferView<ArrayBuffer>;
      // fetch chunks are Uint8Array<ArrayBufferLike>. Runtime-compatible.
      await writable.write(chunk as unknown as ArrayBufferView<ArrayBuffer>);
    },
    async close() {
      if (!closed) {
        closed = true;
        await writable.close();
      }
    },
    async abort() {
      if (!closed) {
        closed = true;
        await writable.abort().catch(() => undefined);
      }
      await dir.removeEntry(filename).catch(() => undefined);
    },
  };
}

/** Open a finished file (disk-backed File object, cheap to createObjectURL). */
export async function openFile(jobId: string, filename: string): Promise<File> {
  const dir = await jobDir(jobId);
  const handle = await dir.getFileHandle(filename);
  return handle.getFile();
}

export async function fileSize(jobId: string, filename: string): Promise<number> {
  const file = await openFile(jobId, filename);
  return file.size;
}

/** Delete a job directory and everything in it. */
export async function removeJob(jobId: string): Promise<void> {
  const jobs = await jobsRoot();
  await jobs.removeEntry(jobId, { recursive: true }).catch(() => undefined);
}

/** List job ids currently on disk (for cleaning orphans after a crash). */
export async function listJobs(): Promise<string[]> {
  const jobs = await jobsRoot();
  const ids: string[] = [];
  // for-await over the async iterator of a directory handle
  for await (const [name, handle] of jobs as unknown as AsyncIterable<
    [string, FileSystemHandle]
  >) {
    if (handle.kind === "directory") ids.push(name);
  }
  return ids;
}
