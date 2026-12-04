export function clientFrame(data: string | Buffer, { opcode = 1, fin = true, mask = Buffer.from([3, 29, 71, 193]) } = {}) {
  const payload = Buffer.from(data);
  const extended = payload.length < 126 ? 0 : payload.length <= 65535 ? 2 : 8;
  const header = Buffer.alloc(6 + extended);
  header[0] = (fin ? 128 : 0) | opcode;
  header[1] = 128 | (extended === 0 ? payload.length : extended === 2 ? 126 : 127);
  if (extended === 2) header.writeUInt16BE(payload.length, 2);
  if (extended === 8) header.writeBigUInt64BE(BigInt(payload.length), 2);
  mask.copy(header, 2 + extended);
  for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index % 4]!;
  return Buffer.concat([header, payload]);
}
