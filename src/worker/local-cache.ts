/**
 * The worker host's own copy of Actions cache entries, on local disk in front of S3. A job's cache
 * restore then reads from the host it runs on instead of crossing the network to S3, the way
 * Actuated keeps a cache on each server. Least recently used entries go first when it is full.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { logEvent } from '../telemetry/index.js';

export class LocalCacheStore {
  private readonly partialDir: string;
  private warming = new Set<string>();

  constructor(readonly dir: string, readonly maxBytes: number) {
    this.partialDir = path.join(dir, '.partial');
  }

  /** Creates the directories. False (and the store stays unused) if the disk isn't writable. */
  async init(): Promise<boolean> {
    try {
      await fsp.mkdir(this.partialDir, { recursive: true });
      await fsp.access(this.dir, fs.constants.W_OK);
      // Leftovers from a crash are never completed.
      for (const f of await fsp.readdir(this.partialDir)) await fsp.rm(path.join(this.partialDir, f), { force: true });
      return true;
    } catch (err) {
      logEvent('cache-server', 'warn', `local cache disabled: ${this.dir} is not writable`, err);
      return false;
    }
  }

  /** File name for an entry: the S3 key's hash, so it can't escape the directory. */
  name(key: string): string {
    return path.basename(key).replace(/[^a-f0-9]/g, '').slice(0, 64);
  }

  filePath(name: string): string {
    return path.join(this.dir, name);
  }

  /** A path to write an upload to before it is complete. */
  partialPath(id: string): string {
    return path.join(this.partialDir, id.replace(/[^A-Za-z0-9-]/g, ''));
  }

  /** The entry's size if this host has it, marking it recently used. */
  async size(key: string): Promise<number | undefined> {
    const file = this.filePath(this.name(key));
    try {
      const st = await fsp.stat(file);
      const now = new Date();
      await fsp.utimes(file, now, now);
      return st.size;
    } catch {
      return undefined;
    }
  }

  /** Moves a finished file into the store, then makes room. */
  async adopt(key: string, file: string): Promise<void> {
    const st = await fsp.stat(file);
    if (st.size > this.maxBytes / 2) { await fsp.rm(file, { force: true }); return; }
    await fsp.rename(file, this.filePath(this.name(key)));
    await this.evict();
  }

  /** Copies an entry from S3 in the background, so the next job on this host reads it locally. */
  warm(key: string, size: number | undefined, open: () => Promise<Readable>): void {
    const name = this.name(key);
    if (this.warming.has(name) || (size !== undefined && size > this.maxBytes / 2)) return;
    this.warming.add(name);
    const tmp = this.partialPath(`warm-${name}`);
    void (async () => {
      try {
        await pipeline(await open(), fs.createWriteStream(tmp));
        await this.adopt(key, tmp);
      } catch (err) {
        await fsp.rm(tmp, { force: true });
        logEvent('cache-server', 'warn', `could not copy cache entry ${name} to local disk`, err);
      } finally {
        this.warming.delete(name);
      }
    })();
  }

  /** Deletes least recently used entries until the store is within maxBytes. */
  async evict(): Promise<void> {
    const entries = await Promise.all((await fsp.readdir(this.dir, { withFileTypes: true }))
      .filter(e => e.isFile())
      .map(async e => {
        const file = path.join(this.dir, e.name);
        const st = await fsp.stat(file).catch(() => undefined);
        return st ? { file, size: st.size, used: st.mtimeMs } : undefined;
      }));
    const live = entries.filter((e): e is NonNullable<typeof e> => !!e).sort((a, b) => a.used - b.used);
    let total = live.reduce((n, e) => n + e.size, 0);
    for (const e of live) {
      if (total <= this.maxBytes) break;
      await fsp.rm(e.file, { force: true });
      total -= e.size;
    }
  }
}
