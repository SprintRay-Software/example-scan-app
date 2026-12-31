// A zip writer on Node's own zlib: DEFLATE, no zip64, no encryption — all a log bundle needs
// (at most 200 files and 50 MiB).
//
// Files are compressed one by one before anything is laid out, because the size rules of §9.3 are
// about the compressed total: dropping a file from the list must not mean compressing the rest again.

import { promisify } from 'node:util';
import { deflateRaw } from 'node:zlib';

const deflate = promisify(deflateRaw);

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Compress one file.
 * @returns {Promise<{ path: string, name: Buffer, crc: number, size: number, data: Buffer, modified: Date }>}
 */
export async function zipEntry(path, bytes, modified = new Date()) {
  return { path, name: Buffer.from(path, 'utf8'), crc: crc32(bytes), size: bytes.length, data: await deflate(bytes), modified };
}

const LOCAL_HEADER = 30;
const CENTRAL_HEADER = 46;
const END_RECORD = 22;

/** The exact size of the zip these entries make. */
export function zipSize(entries) {
  return entries.reduce((sum, e) => sum + LOCAL_HEADER + CENTRAL_HEADER + 2 * e.name.length + e.data.length, END_RECORD);
}

function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

/** Lay the entries out as one zip file. */
export function buildZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;

  for (const e of entries) {
    const { time, date } = dosDateTime(e.modified);
    // The fields both headers share, from "version needed" to "extra length".
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); // version needed: 2.0, DEFLATE
    common.writeUInt16LE(0x0800, 2); // the name is UTF-8
    common.writeUInt16LE(8, 4); // DEFLATE
    common.writeUInt16LE(time, 6);
    common.writeUInt16LE(date, 8);
    common.writeUInt32LE(e.crc, 10);
    common.writeUInt32LE(e.data.length, 14);
    common.writeUInt32LE(e.size, 18);
    common.writeUInt16LE(e.name.length, 22);
    common.writeUInt16LE(0, 24);

    const local = Buffer.alloc(4);
    local.writeUInt32LE(0x04034b50, 0);
    parts.push(local, common, e.name, e.data);

    const head = Buffer.alloc(6);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4); // version made by
    const tail = Buffer.alloc(14); // comment length, disk, attributes: all zero
    tail.writeUInt32LE(offset, 10);
    central.push(head, common, tail, e.name);

    offset += LOCAL_HEADER + e.name.length + e.data.length;
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(END_RECORD);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}
