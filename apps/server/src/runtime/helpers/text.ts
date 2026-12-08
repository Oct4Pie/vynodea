// SPDX-License-Identifier: Apache-2.0

// A lone surrogate is valid in JS strings but breaks strict JSON decoders on the client.
export function headChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const last = text.charCodeAt(maxChars - 1);
  const splitsPair = last >= 0xd800 && last <= 0xdbff;
  return text.slice(0, splitsPair ? maxChars - 1 : maxChars);
}

export function headBytes(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text);
  if (buffer.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && isContinuationByte(buffer[end])) end--;
  return buffer.subarray(0, end).toString("utf8");
}

// Decodes bytes read from the middle of a file, dropping a partial leading character.
export function decodeTail(buffer: Buffer): string {
  let start = 0;
  while (start < buffer.length && isContinuationByte(buffer[start])) start++;
  return buffer.subarray(start).toString("utf8");
}

function isContinuationByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}
