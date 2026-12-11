// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";

export type KeptEnd = "head" | "tail" | "both";

export type Truncation = {
  truncated: true;
  kept: KeptEnd;
  originalBytes: number;
  keptBytes: number;
  keptChars: number;
  savedTo?: string;
};

export interface ClippedText {
  text: string;
  truncation?: Truncation;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Cutting inside a grapheme cluster leaves half an emoji or a lone surrogate, which
// strict JSON decoders on the client reject.
function boundaryAtOrBefore(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return Math.max(0, Math.min(index, text.length));
  return graphemes.segment(text).containing(index)?.index ?? index;
}

function boundaryAtOrAfter(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return Math.max(0, Math.min(index, text.length));
  const segment = graphemes.segment(text).containing(index);
  if (!segment || segment.index === index) return index;
  return segment.index + segment.segment.length;
}

export function headChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, boundaryAtOrBefore(text, maxChars));
}

export function tailChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(boundaryAtOrAfter(text, text.length - maxChars));
}

export function headBytes(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text);
  if (buffer.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && isContinuationByte(buffer[end])) end--;
  const head = buffer.subarray(0, end).toString("utf8");
  return text.slice(0, boundaryAtOrBefore(text, head.length));
}

export function tailBytes(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text);
  if (buffer.length <= maxBytes) return text;
  const tail = decodeTail(buffer.subarray(buffer.length - maxBytes));
  return text.slice(boundaryAtOrAfter(text, text.length - tail.length));
}

const CUT_MARKER = "[... cut ...]\n";

export function clipText(text: string, limits: { maxBytes?: number; maxChars?: number; keep: KeptEnd }): ClippedText {
  const { maxBytes, maxChars, keep } = limits;
  if (keep === "both") return clipBothEnds(text, maxBytes, maxChars);
  let kept = text;
  if (maxChars !== undefined) kept = keep === "head" ? headChars(kept, maxChars) : tailChars(kept, maxChars);
  if (maxBytes !== undefined) kept = keep === "head" ? headBytes(kept, maxBytes) : tailBytes(kept, maxBytes);
  if (kept.length === text.length) return { text };
  kept = wholeLines(text, kept, keep);
  return { text: kept, truncation: truncation(kept, Buffer.byteLength(text), keep) };
}

// Keeps the start and the end, which for command output hold the first errors and the summary.
// Small caps keep just the start, since two halves of them would say little.
function clipBothEnds(text: string, maxBytes?: number, maxChars?: number): ClippedText {
  if (Math.min(maxBytes ?? Infinity, maxChars ?? Infinity) < 200) return clipText(text, { maxBytes, maxChars, keep: "head" });
  const half = (limit: number | undefined, marker: number) => (limit === undefined ? undefined : Math.max(1, Math.floor((limit - marker) / 2)));
  // One extra for the line break added when the head stops mid-line.
  const limits = { maxBytes: half(maxBytes, Buffer.byteLength(CUT_MARKER) + 1), maxChars: half(maxChars, CUT_MARKER.length + 1) };
  if (!clipText(text, { maxBytes, maxChars, keep: "head" }).truncation) return { text };
  const head = clipText(text, { ...limits, keep: "head" }).text;
  const tail = clipText(text, { ...limits, keep: "tail" }).text;
  const kept = `${head}${head.endsWith("\n") ? "" : "\n"}${CUT_MARKER}${tail}`;
  return { text: kept, truncation: truncation(kept, Buffer.byteLength(text), "both") };
}

// Ends a cut on a line break when one is near, so no half line is returned.
function wholeLines(text: string, kept: string, keep: KeptEnd): string {
  if (keep === "head") {
    if (kept.endsWith("\n") || text[kept.length] === "\n") return kept;
    const end = kept.lastIndexOf("\n");
    return end >= kept.length / 2 ? kept.slice(0, end + 1) : kept;
  }
  if (text[text.length - kept.length - 1] === "\n") return kept;
  const start = kept.indexOf("\n");
  return start !== -1 && start < kept.length / 2 ? kept.slice(start + 1) : kept;
}

export function truncation(kept: string, originalBytes: number, keep: KeptEnd, savedTo?: string): Truncation {
  return { truncated: true, kept: keep, originalBytes, keptBytes: Buffer.byteLength(kept), keptChars: kept.length, ...(savedTo ? { savedTo } : {}) };
}

// Reads at most maxBytes from the end of a file. A little extra is read so the cut can
// move forward to a whole character and grapheme.
export async function readFileTail(filePath: string, maxBytes: number): Promise<ClippedText> {
  const handle = await fs.open(filePath, "r");
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes + 64);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const window = length < size ? decodeTail(buffer) : buffer.toString("utf8");
    const text = tailBytes(window, maxBytes);
    return size > Buffer.byteLength(text) ? { text, truncation: truncation(text, size, "tail") } : { text };
  } finally {
    await handle.close();
  }
}

export async function readFileHead(filePath: string, maxBytes: number): Promise<{ buffer: Buffer; size: number }> {
  const handle = await fs.open(filePath, "r");
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(size, maxBytes + 64));
    await handle.read(buffer, 0, buffer.length, 0);
    return { buffer, size };
  } finally {
    await handle.close();
  }
}

function decodeTail(buffer: Buffer): string {
  let start = 0;
  while (start < buffer.length && isContinuationByte(buffer[start])) start++;
  return buffer.subarray(start).toString("utf8");
}

function isContinuationByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}
