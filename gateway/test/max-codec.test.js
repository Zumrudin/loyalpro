'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { encode, ExtData } = require('@msgpack/msgpack');
const { encodeFrame, decodeFrame, unpackLz4, MAX_FRAME_BYTES } = require('../lib/max/codec');

function wire(body, multiplier = 0) {
  const header = Buffer.from('0a010007000600000000', 'hex');
  header[6] = multiplier; header.writeUIntBE(body.length, 7, 3);
  return Buffer.concat([header, body]);
}

test('golden binary QR request and PING, independent MessagePack bytes', () => {
  assert.equal(encodeFrame({ cmd: 0, seq: 2, opcode: 288 }).toString('hex'), '0a000002012000000000');
  const ping = Buffer.from('0a00000300010000000e81ab696e746572616374697665c3', 'hex');
  assert.deepEqual(encodeFrame({ cmd: 0, seq: 3, opcode: 1, payload: { interactive: true } }), ping);
  assert.deepEqual(decodeFrame(ping), { ver: 11, cmd: 0, seq: 3, opcode: 1, payload: { interactive: true } });
});

test('compressed literal MessagePack and overlapping LZ4 match', () => {
  assert.deepEqual(decodeFrame(wire(Buffer.from('4081a17801', 'hex'), 1)).payload, { x: 1 });
  assert.equal(unpackLz4(Buffer.from('1561010000', 'hex'), 10).toString(), 'aaaaaaaaaa');
  const long = Buffer.concat([Buffer.from([0xf0, 5]), Buffer.alloc(20, 97)]);
  assert.equal(unpackLz4(long, 20).length, 20);
});

test('extension integer and plain int64 preserve exact large identifiers', () => {
  for (const n of [123n, -123n, 9223372036854775807n, -9223372036854775808n]) {
    const expected = n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER) ? String(n) : Number(n);
    const ext = new ExtData(1, encode(n, { useBigInt64: true }));
    assert.equal(decodeFrame(wire(Buffer.from(encode({ id: ext })))).payload.id, expected);
    assert.equal(decodeFrame(wire(Buffer.from(encode({ id: n }, { useBigInt64: true })))).payload.id, expected);
    assert.equal(decodeFrame(encodeFrame({ cmd: 1, seq: 1, opcode: 128, payload: { id: n } })).payload.id, expected);
  }
});

test('binary error payload, omitted payload, numeric map keys', () => {
  const frame = { ver: 11, cmd: 3, seq: 7, opcode: 19, payload: { error: 'login.token' } };
  assert.deepEqual(decodeFrame(encodeFrame(frame)), frame);
  assert.deepEqual(decodeFrame(wire(Buffer.from('810701', 'hex'))).payload, { 7: 1 });
  assert.equal(decodeFrame(encodeFrame({ cmd: 0, seq: 1, opcode: 288 })).payload, undefined);
});

test('stored ID strings become int64 extensions; text and tokens stay strings', () => {
  const frame = encodeFrame({ cmd: 0, seq: 1, opcode: 88, payload: {
    fileId: '9223372036854775807', messageId: '123', text: '123', token: '123',
    message: { link: { messageId: '9223372036854775806' } },
  } });
  assert.deepEqual(decodeFrame(frame).payload, {
    fileId: '9223372036854775807', messageId: 123, text: '123', token: '123',
    message: { link: { messageId: '9223372036854775806' } },
  });
  assert.throws(() => encodeFrame({ cmd: 0, seq: 1, opcode: 88, payload: { fileId: '9223372036854775808' } }));
});

test('reject malformed headers, lengths, payloads and excessive allocations', () => {
  for (const b of [Buffer.alloc(0), Buffer.alloc(10), Buffer.from('0a000000000000000001', 'hex'), wire(Buffer.from([0xc1])), wire(Buffer.from([0]), 255)]) {
    assert.throws(() => decodeFrame(b));
  }
  assert.throws(() => decodeFrame(wire(Buffer.alloc(40000), 255)), /too large/);
  assert.throws(() => decodeFrame(Buffer.alloc(MAX_FRAME_BYTES + 1)));
  assert.throws(() => encodeFrame({ cmd: 0, seq: 32768, opcode: 1 }));
  assert.throws(() => decodeFrame(wire(Buffer.from(encode(new ExtData(1, encode('invalid')))))));
});

test('reject LZ4 truncation, invalid backreferences and output overflow', () => {
  for (const hex of ['f0', '40aa', '0000', '000000', '000100', '10610100']) {
    assert.throws(() => unpackLz4(Buffer.from(hex, 'hex'), 2));
  }
});
