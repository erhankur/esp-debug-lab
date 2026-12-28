// Writes and reads zip files with what the browser has, so that any other program can open them
// too. Files of more than 4 GB and encrypted ones are left out on purpose.
'use strict';
const Zip = {};
{
  const table = Uint32Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; ++bit) value = value & 1 ? value >>> 1 ^ 0xedb88320 : value >>> 1;
    return value;
  });
  const checksum = (bytes) => {
    let value = 0xffffffff;
    for (const one of bytes) value = value >>> 8 ^ table[(value ^ one) & 255];
    return (value ^ 0xffffffff) >>> 0;
  };
  const marks = { local: 0x04034b50, central: 0x02014b50, end: 0x06054b50 };
  const utf8 = 0x0800; // The names are in UTF-8.

  const through = (bytes, stream) => new Blob([bytes]).stream().pipeThrough(stream);

  // Little endian fields, given as pairs of a size in bytes and a value.
  function fields(...pairs) {
    const view = new DataView(new ArrayBuffer(pairs.reduce((sum, [size]) => sum + size, 0)));
    let at = 0;
    for (const [size, value] of pairs) {
      if (size === 2) view.setUint16(at, value, true);
      else view.setUint32(at, value, true);
      at += size;
    }
    return new Uint8Array(view.buffer);
  }

  // Each file has a path and its content as text or bytes.
  Zip.write = async (files, date = new Date()) => {
    const day = [[2, date.getHours() << 11 | date.getMinutes() << 5 | date.getSeconds() >> 1], [2, date.getFullYear() - 1980 << 9 | date.getMonth() + 1 << 5 | date.getDate()]];
    const pieces = [];
    const central = [];
    let at = 0;
    const add = (...more) => { for (const one of more) { pieces.push(one); at += one.length; } };
    for (const { path, content } of files) {
      const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
      const packed = new Uint8Array(await new Response(through(bytes, new CompressionStream('deflate-raw'))).arrayBuffer());
      const name = new TextEncoder().encode(path);
      const about = [[2, 20], [2, utf8], [2, 8], ...day, [4, checksum(bytes)], [4, packed.length], [4, bytes.length], [2, name.length], [2, 0]];
      central.push(fields([4, marks.central], [2, 20], ...about, [2, 0], [2, 0], [2, 0], [4, 0], [4, at]), name);
      add(fields([4, marks.local], ...about), name, packed);
    }
    const start = at;
    add(...central);
    add(fields([4, marks.end], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, at - start], [4, start], [2, 0]));
    return new Blob(pieces, { type: 'application/zip' });
  };

  const need = (good) => { if (!good) throw new Error('The zip file is damaged or not complete.'); };

  // Gives a function that unpacks the file with a path, or gives null if there is none. All of
  // them together may not have more than `most` bytes, since a small file can hold very many.
  Zip.read = async (blob, most) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(bytes.buffer);
    let end = bytes.length - 22;
    // A comment can follow the last record.
    while (end >= 0 && end > bytes.length - 22 - 65536 && view.getUint32(end, true) !== marks.end) --end;
    need(end >= 0 && view.getUint32(end, true) === marks.end);
    const found = new Map();
    let at = view.getUint32(end + 16, true);
    for (let left = view.getUint16(end + 10, true); left > 0; --left) {
      need(at + 46 <= bytes.length && view.getUint32(at, true) === marks.central);
      const [name, extra, comment] = [28, 30, 32].map((place) => view.getUint16(at + place, true));
      found.set(new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + name)), {
        method: view.getUint16(at + 10, true), sum: view.getUint32(at + 16, true), packed: view.getUint32(at + 20, true), size: view.getUint32(at + 24, true), start: view.getUint32(at + 42, true),
      });
      at += 46 + name + extra + comment;
    }
    let room = most;
    return async (path) => {
      const file = found.get(path);
      if (!file) return null;
      const { method, sum, packed, size, start } = file;
      if (size > room) throw new Error('The files in this zip file are too large.');
      room -= size;
      need(start + 30 <= bytes.length && view.getUint32(start, true) === marks.local && (method === 0 || method === 8));
      const from = start + 30 + view.getUint16(start + 26, true) + view.getUint16(start + 28, true);
      need(from + packed <= bytes.length);
      const content = bytes.subarray(from, from + packed);
      const result = new Uint8Array(size);
      let length = 0;
      const put = (piece) => {
        need(length + piece.length <= size);
        result.set(piece, length);
        length += piece.length;
      };
      if (method === 0) put(content);
      else {
        try {
          const reader = through(content, new DecompressionStream('deflate-raw')).getReader();
          for (let { done, value } = await reader.read(); !done; { done, value } = await reader.read()) put(value);
        } catch {
          need(false);
        }
      }
      need(length === size && checksum(result) === sum);
      return result;
    };
  };

  // Whether a file is a zip file, by its first bytes.
  Zip.is = async (file) => {
    const start = new DataView(await file.slice(0, 4).arrayBuffer());
    return start.byteLength === 4 && start.getUint32(0, true) === marks.local;
  };
}
if (typeof module !== 'undefined') module.exports = Zip;
