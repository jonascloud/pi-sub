import { idSequence } from "./ids.ts";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const REPORT_CACHE_BYTES = 16 * 1024 * 1024;
export const REPORT_READ_BYTES = 4096;

export interface ReportRef {
  id: string;
  bytes: number;
  file?: string;
}

type Buffered = { bytes: number; buffer: Buffer; pending: boolean };
type Entry = Buffered | { bytes: number; file: string; displaced?: true };

export class ReportStore {
  private readonly nextId = idSequence("r");
  private readonly entries = new Map<string, Entry>();
  // A result handed off in turn N can first be acted on in turn N+1.
  private handedOff = new Set<string>();
  private deciding = new Set<string>();
  private readonly released = new Map<string, string>();
  private memoryBytes = 0;
  private directory?: string;
  private disposed = false;

  private spill(id: string, buffer: Buffer): string {
    this.directory ??= mkdtempSync(join(tmpdir(), "pi-sub-reports-"));
    const file = join(this.directory, id);
    try {
      writeFileSync(file, buffer, { mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST")
        rmSync(file, { force: true });
      throw error;
    }
    return file;
  }

  /** A second observation cannot extend first-delivery protection. */
  releaseAfterDecision(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || this.deciding.has(id) || this.released.has(id)) return;
    if ("buffer" in entry ? entry.pending : entry.displaced)
      this.handedOff.add(id);
  }

  beginTurn(): void {
    for (const id of this.deciding) {
      const entry = this.entries.get(id);
      if (!entry) continue;
      if ("buffer" in entry) entry.pending = false;
      else if (entry.displaced) this.released.set(id, entry.file);
    }
    this.deciding = this.handedOff;
    this.handedOff = new Set();
  }

  put(
    text: string,
    {
      pending = false,
      references,
    }: {
      pending?: boolean;
      references?: ReadonlySet<string>;
    } = {},
  ): ReportRef {
    if (this.disposed) throw new Error("Report store disposed");
    // Advancing a turn alone must not break a multi-page read.
    for (const [oldId, file] of this.released) {
      if (references?.has(oldId)) continue;
      rmSync(file, { force: true });
      this.entries.delete(oldId);
      this.released.delete(oldId);
    }
    const buffer = Buffer.from(text, "utf8");
    const bytes = buffer.length;
    const id = this.nextId();
    let excess = this.memoryBytes + bytes - REPORT_CACHE_BYTES;
    const victims: [string, Buffered][] = [];
    if (bytes <= REPORT_CACHE_BYTES && excess > 0) {
      for (const [oldId, entry] of this.entries) {
        if (!("buffer" in entry)) continue;
        if (references?.has(oldId)) break; // Spill instead of breaking FIFO.
        victims.push([oldId, entry]);
        excess -= entry.bytes;
        if (excess <= 0) break;
      }
    }
    if (excess > 0) {
      const file = this.spill(id, buffer);
      // Only a genuinely over-budget report needs the file until teardown.
      this.entries.set(id, {
        bytes,
        file,
        displaced: bytes <= REPORT_CACHE_BYTES ? true : undefined,
      });
      return { id, bytes, file };
    }
    for (const [oldId, entry] of victims) {
      if (entry.pending) {
        const file = this.spill(oldId, entry.buffer);
        this.entries.set(oldId, { bytes: entry.bytes, file, displaced: true });
      } else this.entries.delete(oldId);
      this.memoryBytes -= entry.bytes;
    }
    this.entries.set(id, { bytes, buffer, pending });
    this.memoryBytes += bytes;
    return { id, bytes };
  }

  read(
    id: string,
    offset = 0,
    limit = REPORT_READ_BYTES,
  ): {
    id: string;
    bytes: number;
    offset: number;
    next?: number;
    text: string;
  } {
    const entry = this.entries.get(id);
    if (!entry) throw new Error("Report no longer available");
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > entry.bytes)
      throw new RangeError("Invalid report offset");
    if (!Number.isSafeInteger(limit) || limit < 4 || limit > REPORT_READ_BYTES)
      throw new RangeError("Invalid report limit");
    const length = Math.min(limit + 1, entry.bytes - offset);
    let chunk: Buffer;
    if ("buffer" in entry) {
      chunk = entry.buffer.subarray(offset, offset + length);
    } else {
      chunk = Buffer.alloc(length);
      const fd = openSync(entry.file, "r");
      try {
        let read = 0;
        while (read < length) {
          const n = readSync(fd, chunk, read, length - read, offset + read);
          if (n === 0) throw new Error("Report file truncated");
          read += n;
        }
      } finally {
        closeSync(fd);
      }
    }
    const continuation = (byte: number) => (byte & 0xc0) === 0x80;
    if (chunk.length && continuation(chunk[0]))
      throw new RangeError("Report offset is not a UTF-8 boundary");
    let end = Math.min(limit, chunk.length);
    while (end < chunk.length && continuation(chunk[end])) end--;
    const next = offset + end;
    return {
      id,
      bytes: entry.bytes,
      offset,
      ...(next < entry.bytes ? { next } : {}),
      text: chunk.toString("utf8", 0, end),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    if (this.directory)
      rmSync(this.directory, { recursive: true, force: true });
    this.entries.clear();
    this.handedOff.clear();
    this.deciding.clear();
    this.released.clear();
    this.memoryBytes = 0;
    this.disposed = true;
  }
}
