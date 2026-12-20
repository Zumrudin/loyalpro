'use strict';

const {
  inflateRawSync
} = require('zlib');
// Validate the archive and bound actual decompressed bytes before ExcelJS sees
// XML. Central directory declarations alone cannot protect against ZIP bombs.
const MAX_COMPRESSED = 5 * 1024 * 1024,
  MAX_EXPANDED = 24 * 1024 * 1024,
  MAX_ENTRIES = 256;
function validateXlsx(buffer) {
  const bad = () => {
    throw new Error('invalid_xlsx_bounds');
  };
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer.length > MAX_COMPRESSED) bad();
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) if (buffer.readUInt32LE(i) === 0x06054b50) {
    end = i;
    break;
  }
  if (end < 0 || buffer.readUInt16LE(end + 4) || buffer.readUInt16LE(end + 6)) bad();
  const count = buffer.readUInt16LE(end + 10),
    size = buffer.readUInt32LE(end + 12),
    offset = buffer.readUInt32LE(end + 16);
  if (!count || count > MAX_ENTRIES || offset + size > end || buffer.readUInt16LE(end + 8) !== count) bad();
  let cursor = offset,
    total = 0;
  const names = new Set();
  for (let n = 0; n < count; n++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) bad();
    const flags = buffer.readUInt16LE(cursor + 8),
      method = buffer.readUInt16LE(cursor + 10),
      compressed = buffer.readUInt32LE(cursor + 20),
      expanded = buffer.readUInt32LE(cursor + 24),
      nameLength = buffer.readUInt16LE(cursor + 28),
      extra = buffer.readUInt16LE(cursor + 30),
      comment = buffer.readUInt16LE(cursor + 32),
      local = buffer.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLength + extra + comment > offset + size || flags & 1 || ![0, 8].includes(method) || compressed === 0xffffffff || expanded === 0xffffffff || local === 0xffffffff || expanded > MAX_EXPANDED - total) bad();
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    if (names.has(name) || name.includes('..') || name.startsWith('/') || name.includes('\\')) bad();
    names.add(name);
    if (local + 30 > offset || buffer.readUInt32LE(local) !== 0x04034b50) bad();
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    if (start + compressed > offset) bad();
    const source = buffer.subarray(start, start + compressed);
    let content;
    try {
      content = method === 0 ? source : inflateRawSync(source, {
        maxOutputLength: Math.max(1, MAX_EXPANDED - total)
      });
    } catch (_) {
      bad();
    }
    if (content.length !== expanded) bad();
    total += content.length;
    if (total > MAX_EXPANDED) bad();
    if (name.endsWith('.xml')) {
      const xml = content.toString('utf8');
      if (/<!DOCTYPE|<!ENTITY/i.test(xml)) bad();
      // XLSX import is at most 1000 operations, 30 data columns. Keep a little
      // room for the header/instructions; reject sparse giant row addresses too.
      if (/^xl\/worksheets\/sheet\d+\.xml$/.test(name)) {
        if ((xml.match(/<row\b/g) || []).length > 1100 || (xml.match(/<c\b/g) || []).length > 40000) bad();
        for (const m of xml.matchAll(/<row\b[^>]*\br="(\d+)"/g)) if (Number(m[1]) > 1100) bad();
      }
    }
    cursor += 46 + nameLength + extra + comment;
  }
  if (cursor !== offset + size || !names.has('xl/workbook.xml') || !names.has('[Content_Types].xml')) bad();
  return {
    entries: count,
    expandedBytes: total
  };
}
module.exports = {
  validateXlsx,
  MAX_COMPRESSED,
  MAX_EXPANDED,
  MAX_ENTRIES
};
