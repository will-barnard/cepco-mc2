'use strict';

/**
 * Minimal ZIP reader for the Instagram export (services/instagramImport.js).
 * The reading half of zipStream.js, written by hand for the same reason:
 * the format is small, and this repo keeps its dependency list short.
 *
 * Works from a file on disk: the central directory is read once, then each
 * entry is pulled out on its own (stored or deflated), so memory holds one
 * file at a time, never the archive. ZIP64 is supported -- a full Instagram
 * export with high-quality media passes 4 GB easily.
 *
 *   const zip = await open('/tmp/export.zip');
 *   for (const e of zip.entries) { const buf = await zip.read(e); }
 *   await zip.close();
 */

const fsp = require('fs/promises');
const zlib = require('zlib');
const { promisify } = require('util');

const inflateRaw = promisify(zlib.inflateRaw);

const SIG_EOCD = 0x06054b50;
const SIG_Z64_LOCATOR = 0x07064b50;
const SIG_Z64_EOCD = 0x06064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const MAX_COMMENT = 0xffff;

async function readAt(fh, position, length) {
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    // eslint-disable-next-line no-await-in-loop
    const { bytesRead } = await fh.read(buf, got, length - got, position + got);
    if (!bytesRead) break;
    got += bytesRead;
  }
  return got === length ? buf : buf.subarray(0, got);
}

async function readEntry(fh, entry) {
  if (entry.encrypted) throw new Error(`${entry.name} is password-protected`);
  const head = await readAt(fh, entry.offset, 30);
  if (head.length < 30 || head.readUInt32LE(0) !== SIG_LOCAL) throw new Error(`Zip entry ${entry.name} is damaged`);
  const start = entry.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  const data = await readAt(fh, start, entry.compressedSize);
  if (data.length < entry.compressedSize) throw new Error(`Zip entry ${entry.name} is cut short — was the upload interrupted?`);
  if (entry.method === 0) return data;
  if (entry.method === 8) return inflateRaw(data);
  throw new Error(`${entry.name}: unsupported compression (method ${entry.method})`);
}

/** Open a zip on disk -> { entries, read(entry), close() }. Directories are left out. */
async function open(filePath) {
  const fh = await fsp.open(filePath, 'r');
  try {
    const { size } = await fh.stat();
    const tailLength = Math.min(size, 22 + MAX_COMMENT + 20);
    const tail = await readAt(fh, size - tailLength, tailLength);

    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === SIG_EOCD) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('That isn’t a zip file (or it was cut off while uploading)');

    let count = tail.readUInt16LE(eocd + 10);
    let dirSize = tail.readUInt32LE(eocd + 12);
    let dirOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) {
      const loc = eocd - 20;
      if (loc < 0 || tail.readUInt32LE(loc) !== SIG_Z64_LOCATOR) throw new Error('Zip64 directory locator missing');
      const z64 = await readAt(fh, Number(tail.readBigUInt64LE(loc + 8)), 56);
      if (z64.length < 56 || z64.readUInt32LE(0) !== SIG_Z64_EOCD) throw new Error('Zip64 directory is damaged');
      count = Number(z64.readBigUInt64LE(32));
      dirSize = Number(z64.readBigUInt64LE(40));
      dirOffset = Number(z64.readBigUInt64LE(48));
    }

    const dir = await readAt(fh, dirOffset, dirSize);
    const entries = [];
    let p = 0;
    for (let n = 0; n < count; n += 1) {
      if (p + 46 > dir.length || dir.readUInt32LE(p) !== SIG_CENTRAL) throw new Error('Zip directory is damaged');
      const flags = dir.readUInt16LE(p + 8);
      const method = dir.readUInt16LE(p + 10);
      let compressedSize = dir.readUInt32LE(p + 20);
      let uncompressedSize = dir.readUInt32LE(p + 24);
      const nameLength = dir.readUInt16LE(p + 28);
      const extraLength = dir.readUInt16LE(p + 30);
      const commentLength = dir.readUInt16LE(p + 32);
      let offset = dir.readUInt32LE(p + 42);
      const name = dir.toString('utf8', p + 46, p + 46 + nameLength);

      // ZIP64 extended info: only the fields that overflowed are present, in this order.
      let x = p + 46 + nameLength;
      const extraEnd = x + extraLength;
      while (x + 4 <= extraEnd) {
        const id = dir.readUInt16LE(x);
        const len = dir.readUInt16LE(x + 2);
        if (id === 0x0001) {
          let q = x + 4;
          if (uncompressedSize === 0xffffffff) { uncompressedSize = Number(dir.readBigUInt64LE(q)); q += 8; }
          if (compressedSize === 0xffffffff) { compressedSize = Number(dir.readBigUInt64LE(q)); q += 8; }
          if (offset === 0xffffffff) { offset = Number(dir.readBigUInt64LE(q)); }
        }
        x += 4 + len;
      }
      p = extraEnd + commentLength;
      if (name.endsWith('/')) continue;
      entries.push({
        name, method, compressedSize, size: uncompressedSize, offset, encrypted: !!(flags & 1),
      });
    }

    return {
      entries,
      read: (entry) => readEntry(fh, entry),
      close: () => fh.close(),
    };
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
}

module.exports = { open };
