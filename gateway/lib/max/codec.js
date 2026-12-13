'use strict';
// web.max.ru, 27.11.2026: 10-byte BE header, MessagePack, optional raw LZ4.
// Keep the client-facing frame shape (ver:11); the binary wire version is 10.
const { encode, decode, ExtensionCodec } = require('@msgpack/msgpack');
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
// Existing JSON client stores message/file IDs as strings. The binary schema
// declares these fields int64; convert only these fields, never text or tokens.
const INTEGER_FIELDS = new Set(['chatId', 'messageId', 'fileId', 'videoId', 'photoId', 'postId', 'cid']);
function wirePayload(value, key, depth = 0) {
  if (depth > 100) throw new Error('MAX payload too deep');
  if (INTEGER_FIELDS.has(key) && typeof value === 'string' && /^-?\d+$/.test(value)) {
    const n = BigInt(value);
    if (n < -(1n << 63n) || n >= (1n << 63n)) throw new Error('MAX integer out of range');
    return n;
  }
  if (Array.isArray(value)) return value.map(v => wirePayload(v, '', depth + 1));
  if (value && typeof value === 'object' && !(value instanceof Uint8Array)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, wirePayload(v, k, depth + 1)]));
  }
  return value;
}
const extensionCodec = new ExtensionCodec();
const integerValue = (n) => typeof n === 'bigint'
  ? (n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : String(n)) : n;
extensionCodec.register({
  type: 1,
  encode: (n) => typeof n === 'bigint' ? encode(n, { useBigInt64: true }) : null,
  decode: (bytes) => {
    const n = decode(bytes, { useBigInt64: true });
    if (typeof n !== 'bigint' && !Number.isSafeInteger(n)) throw new Error('invalid MAX integer');
    return integerValue(n);
  },
});

function unpackLz4(input, capacity) {
  if (!capacity || capacity > MAX_FRAME_BYTES) throw new Error('MAX frame too large');
  const out = Buffer.alloc(capacity);
  let i = 0, o = 0;
  function length(n) {
    if (n === 15) {
      let b;
      do {
        if (i >= input.length) throw new Error('truncated LZ4 length');
        b = input[i++]; n += b;
        if (n > capacity) throw new Error('LZ4 length exceeds limit');
      } while (b === 255);
    }
    return n;
  }
  while (i < input.length) {
    const token = input[i++];
    const literals = length(token >>> 4);
    if (i + literals > input.length || o + literals > capacity) throw new Error('invalid LZ4 literals');
    input.copy(out, o, i, i + literals); i += literals; o += literals;
    if (i === input.length) break;
    if (i + 2 > input.length) throw new Error('truncated LZ4 offset');
    const offset = input.readUInt16LE(i); i += 2;
    if (!offset || offset > o) throw new Error('invalid LZ4 offset');
    const count = length(token & 15) + 4;
    if (o + count > capacity) throw new Error('LZ4 output exceeds limit');
    for (let j = 0; j < count; j++) { out[o] = out[o - offset]; o++; }
  }
  return out.subarray(0, o);
}

function encodeFrame(frame) {
  const { cmd, seq, opcode, payload } = frame;
  if (![0, 1, 2, 3].includes(cmd) || !Number.isInteger(seq) || seq < 0 || seq > 32767 ||
      !Number.isInteger(opcode) || opcode < 0 || opcode > 32767) throw new Error('invalid MAX header');
  const body = payload == null ? Buffer.alloc(0) : Buffer.from(encode(wirePayload(payload), { extensionCodec, ignoreUndefined: true }));
  if (body.length > MAX_FRAME_BYTES - 10) throw new Error('MAX frame too large');
  const header = Buffer.alloc(10);
  header[0] = 10; header[1] = cmd;
  header.writeUInt16BE(seq, 2); header.writeUInt16BE(opcode, 4);
  header.writeUIntBE(body.length, 7, 3);
  return Buffer.concat([header, body]);
}

function normalize(value) {
  if (typeof value === 'bigint') return integerValue(value);
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object' && !(value instanceof Uint8Array)) {
    for (const key of Object.keys(value)) value[key] = normalize(value[key]);
  }
  return value;
}

function decodeFrame(data) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (bytes.length < 10 || bytes.length > MAX_FRAME_BYTES || bytes[0] !== 10 || bytes[1] > 3) throw new Error('invalid MAX frame');
  const size = bytes.readUIntBE(7, 3);
  if (size !== bytes.length - 10) throw new Error('invalid MAX frame length');
  let body = bytes.subarray(10);
  if (bytes[6]) body = unpackLz4(body, size * bytes[6]);
  const frame = { ver: 11, cmd: bytes[1], seq: bytes.readUInt16BE(2), opcode: bytes.readUInt16BE(4) };
  if (size) frame.payload = normalize(decode(body, {
    extensionCodec, useBigInt64: true,
    maxStrLength: MAX_FRAME_BYTES, maxBinLength: MAX_FRAME_BYTES,
    maxArrayLength: 100000, maxMapLength: 100000, maxExtLength: MAX_FRAME_BYTES,
    mapKeyConverter: (key) => {
      if (['string', 'number', 'bigint'].includes(typeof key)) return String(key);
      throw new Error('invalid MAX map key');
    },
  }));
  return frame;
}

module.exports = { encodeFrame, decodeFrame, unpackLz4, MAX_FRAME_BYTES };
