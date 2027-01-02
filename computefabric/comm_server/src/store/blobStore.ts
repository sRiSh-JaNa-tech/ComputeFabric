import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';

const SHA256_RE = /^[0-9a-f]{64}$/;

export interface BlobMeta {
  sha256: string;
  sizeBytes: number;
  name: string;
  mimeType: string;
  createdAt: number;
}

export class LocalBlobStore {
  private readonly rootDir: string;
  private readonly maxBlobBytes: number;
  private readonly maxStoreBytes: number;

  constructor(baseDir: string) {
    const envDir = (process.env.CF_BLOB_DIR || '').trim();
    this.rootDir = envDir ? path.resolve(envDir) : path.join(baseDir, 'blobs');
    this.maxBlobBytes = Math.max(
      1024 * 1024,
      Number(process.env.CF_MAX_BLOB_BYTES || 256 * 1024 * 1024)
    );
    const maxGb = Number(process.env.CF_BLOB_MAX_GB || 0);
    const envStoreBytes =
      Number(process.env.CF_MAX_BLOB_STORE_BYTES || 0) ||
      (Number.isFinite(maxGb) && maxGb > 0 ? Math.floor(maxGb * 1024 * 1024 * 1024) : 4 * 1024 * 1024 * 1024);
    this.maxStoreBytes = Math.max(this.maxBlobBytes, envStoreBytes);
    fs.mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
  }

  isValidSha256(sha: string): boolean {
    return SHA256_RE.test(String(sha || '').trim().toLowerCase());
  }

  private blobPath(sha: string): string {
    const clean = String(sha || '').trim().toLowerCase();
    if (!this.isValidSha256(clean)) {
      throw new Error('Invalid blob SHA-256 identifier');
    }
    return path.join(this.rootDir, clean);
  }

  private metaPath(sha: string): string {
    return `${this.blobPath(sha)}.meta.json`;
  }

  getBlobPath(sha: string): string | null {
    const clean = String(sha || '').trim().toLowerCase();
    if (!this.isValidSha256(clean)) return null;
    const p = this.blobPath(clean);
    return fs.existsSync(p) ? p : null;
  }

  getMeta(sha: string): BlobMeta | null {
    const clean = String(sha || '').trim().toLowerCase();
    if (!this.isValidSha256(clean)) return null;
    const p = this.blobPath(clean);
    if (!fs.existsSync(p)) return null;
    const st = fs.statSync(p);
    const mp = this.metaPath(clean);
    if (fs.existsSync(mp)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(mp, 'utf8'));
        return {
          sha256: clean,
          sizeBytes: st.size,
          name: String(parsed.name || clean),
          mimeType: String(parsed.mimeType || 'application/octet-stream'),
          createdAt: Number(parsed.createdAt || st.mtimeMs),
        };
      } catch {
        // fallback below
      }
    }
    return {
      sha256: clean,
      sizeBytes: st.size,
      name: clean,
      mimeType: 'application/octet-stream',
      createdAt: Math.trunc(st.mtimeMs),
    };
  }

  putBuffer(buf: Buffer, opts?: { expectedSha256?: string; name?: string; mimeType?: string }): BlobMeta {
    if (buf.length > this.maxBlobBytes) {
      throw new Error(`Blob exceeds maximum size limit (${this.maxBlobBytes} bytes)`);
    }
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    if (opts?.expectedSha256) {
      const exp = String(opts.expectedSha256).trim().toLowerCase();
      if (!this.isValidSha256(exp) || exp !== sha) {
        throw new Error(`Blob SHA-256 mismatch (expected ${exp.slice(0, 12)}, got ${sha.slice(0, 12)})`);
      }
    }
    const dest = this.blobPath(sha);
    if (!fs.existsSync(dest)) {
      const tmp = `${dest}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, buf, { mode: 0o600 });
      fs.renameSync(tmp, dest);
      try {
        fs.chmodSync(dest, 0o600);
      } catch {
        // Windows ACLs
      }
    }
    const meta: BlobMeta = {
      sha256: sha,
      sizeBytes: buf.length,
      name: String(opts?.name || sha),
      mimeType: String(opts?.mimeType || 'application/octet-stream'),
      createdAt: Date.now(),
    };
    fs.writeFileSync(this.metaPath(sha), JSON.stringify(meta), { mode: 0o600 });
    this.enforceQuota(sha);
    return meta;
  }

  async putStream(
    stream: Readable,
    opts?: { expectedSha256?: string; name?: string; mimeType?: string }
  ): Promise<BlobMeta> {
    const tmp = path.join(this.rootDir, `.upload-${crypto.randomBytes(8).toString('hex')}.tmp`);
    const hash = crypto.createHash('sha256');
    let total = 0;

    try {
      if ((stream as any).readableEnded) {
        throw new Error('Request stream already consumed before blob upload');
      }
      await new Promise<void>((resolve, reject) => {
        const ws = fs.createWriteStream(tmp, { mode: 0o600 });
        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          ws.destroy();
          reject(err);
        };
        stream.on('data', (chunk: Buffer) => {
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += b.length;
          if (total > this.maxBlobBytes) {
            stream.destroy();
            fail(new Error(`Blob exceeds maximum size limit (${this.maxBlobBytes} bytes)`));
            return;
          }
          hash.update(b);
          if (!ws.write(b)) {
            stream.pause();
            ws.once('drain', () => stream.resume());
          }
        });
        stream.on('error', fail);
        ws.on('error', fail);
        stream.on('end', () => {
          if (settled) return;
          ws.end(() => {
            if (!settled) {
              settled = true;
              resolve();
            }
          });
        });
      });

      const sha = hash.digest('hex');
      if (opts?.expectedSha256) {
        const exp = String(opts.expectedSha256).trim().toLowerCase();
        if (!this.isValidSha256(exp) || exp !== sha) {
          throw new Error(`Blob SHA-256 mismatch (expected ${exp.slice(0, 12)}, got ${sha.slice(0, 12)})`);
        }
      }
      const dest = this.blobPath(sha);
      if (fs.existsSync(dest)) {
        fs.unlinkSync(tmp);
      } else {
        fs.renameSync(tmp, dest);
        try {
          fs.chmodSync(dest, 0o600);
        } catch {
          // ignore on Windows
        }
      }
      const meta: BlobMeta = {
        sha256: sha,
        sizeBytes: total,
        name: String(opts?.name || sha),
        mimeType: String(opts?.mimeType || 'application/octet-stream'),
        createdAt: Date.now(),
      };
      fs.writeFileSync(this.metaPath(sha), JSON.stringify(meta), { mode: 0o600 });
      this.enforceQuota(sha);
      return meta;
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
      throw err;
    }
  }

  readBlobBuffer(sha: string, maxBytes = 16 * 1024 * 1024): Buffer | null {
    const p = this.getBlobPath(sha);
    if (!p) return null;
    const st = fs.statSync(p);
    if (st.size > maxBytes) {
      throw new Error(`Blob (${st.size} bytes) exceeds inline RPC transfer limit (${maxBytes} bytes)`);
    }
    return fs.readFileSync(p);
  }

  listBlobs(): { totalBytes: number; blobs: BlobMeta[] } {
    const blobs: BlobMeta[] = [];
    let totalBytes = 0;
    try {
      for (const fn of fs.readdirSync(this.rootDir)) {
        if (!this.isValidSha256(fn)) continue;
        const m = this.getMeta(fn);
        if (m) {
          blobs.push(m);
          totalBytes += m.sizeBytes;
        }
      }
    } catch {
      // ignore
    }
    blobs.sort((a, b) => b.createdAt - a.createdAt);
    return { totalBytes, blobs };
  }

  /**
   * Blob files on disk with no readable metadata sidecar, i.e. uploads that
   * died between the file landing and the metadata being written. These are
   * invisible to listBlobs() and would otherwise never be collected.
   */
  listUnindexedBlobs(): Array<{ sha256: string; sizeBytes: number }> {
    const out: Array<{ sha256: string; sizeBytes: number }> = [];
    try {
      for (const fn of fs.readdirSync(this.rootDir)) {
        if (!this.isValidSha256(fn)) continue;
        if (this.getMeta(fn)) continue;
        try {
          const st = fs.statSync(path.join(this.rootDir, fn));
          if (st.isFile()) out.push({ sha256: fn, sizeBytes: st.size });
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    return out;
  }

  deleteBlob(sha: string): boolean {
    const p = this.getBlobPath(sha);
    if (!p) return false;
    try {
      fs.unlinkSync(p);
    } catch {
      return false;
    }
    try {
      const mp = this.metaPath(sha);
      if (fs.existsSync(mp)) fs.unlinkSync(mp);
    } catch {
      // ignore
    }
    return true;
  }

  private enforceQuota(keepSha?: string): void {
    const { totalBytes, blobs } = this.listBlobs();
    if (totalBytes <= this.maxStoreBytes) return;
    let remaining = totalBytes;
    // Evict oldest blobs first
    const byOldest = [...blobs].sort((a, b) => a.createdAt - b.createdAt);
    for (const b of byOldest) {
      if (remaining <= this.maxStoreBytes) break;
      if (b.sha256 === keepSha) continue;
      if (this.deleteBlob(b.sha256)) {
        remaining -= b.sizeBytes;
      }
    }
  }
}
