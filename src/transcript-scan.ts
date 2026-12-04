import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clipUtf8 } from './workspace.ts';

const MAX_SCAN_TAIL = 262144, MAX_SCAN_DELTA = 4 * 1024 * 1024;
const finiteToken = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1e9 ? Math.floor(v) : null);

export type LongJsonState = {
  t?: string; sub?: string; src?: string; inp?: number; cache?: number;
  key?: string; inVal?: boolean; num?: string; inStr?: boolean; esc?: boolean; depth: number; buf?: number[]; drop?: boolean;
};
type ScanPrev = {
  tx_bytes?: number; scan_offset?: number; long_state?: LongJsonState; context_tokens?: number | null;
};

type CounselNote = { kind: 'resonance' | 'friction'; takeaway: string };
function readCounselTail(file: string): string {
  let fd: number | undefined;
  try {
    if (!fs.lstatSync(file).isFile()) return '';
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return '';
    const size = Math.min(st.size, 65536), buf = Buffer.allocUnsafe(size);
    const n = fs.readSync(fd, buf, 0, size, st.size - size);
    return buf.subarray(0, n).toString('utf8');
  } catch { return ''; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}
function counselNote(line: string): CounselNote | null {
  try {
    const row = JSON.parse(line) as { ts?: unknown; kind?: unknown; scene?: unknown; takeaway?: unknown };
    if (typeof row?.ts !== 'string' || !row.ts || (row.kind !== 'resonance' && row.kind !== 'friction')) return null;
    if (typeof row.scene !== 'string' || !row.scene.trim() || typeof row.takeaway !== 'string') return null;
    const takeaway = row.takeaway.replace(/\s+/g, ' ').trim();
    return takeaway ? { kind: row.kind, takeaway } : null;
  } catch { return null; }
}
export function readCounselNotes(file: string, maxBytes: number): CounselNote[] {
  const latest = readCounselTail(file).split(/\r?\n/).map(counselNote).filter((x): x is CounselNote => Boolean(x)).slice(-3).reverse();
  const picked: CounselNote[] = [];
  let left = Math.max(0, maxBytes);
  for (const note of latest) {
    const overhead = picked.length ? 3 : 2;
    if (left <= overhead) break;
    const takeaway = clipUtf8(Buffer.from(note.takeaway), left - overhead, true, '');
    if (!takeaway) break;
    picked.push({ kind: note.kind, takeaway });
    left -= Buffer.byteLength(takeaway, 'utf8') + overhead;
    if (takeaway !== note.takeaway) break;
  }
  return picked.reverse();
}
export function readCounselTakeaways(file = path.join(os.homedir(), '.hufu', 'counsel-prefs.jsonl'), maxBytes = 300): string {
  return readCounselNotes(file, maxBytes).map((note) => `- ${note.takeaway}`).join('\n');
}

const KEEP_KEYS = ['type', 'subtype', 'source', 'input_tokens', 'cache_read_tokens'] as const;
const KEEP_VALS = ['CHECKPOINT', 'SYSTEM', 'compact_boundary', 'USER_INPUT', 'USER_EXPLICIT', 'PLANNER_RESPONSE'] as const;
const KEEP_KEY_SET = new Set<string>(KEEP_KEYS), KEEP_VAL_SET = new Set<string>(KEEP_VALS);
function hasPrefix(list: readonly string[], s: string): boolean { return list.some((x) => x.startsWith(s)); }
function commitLongNum(st: LongJsonState): void {
  if (st.inVal && st.num && (st.key === 'input_tokens' || st.key === 'cache_read_tokens')) {
    const val = Number(st.num);
    if (Number.isFinite(val) && val >= 0) { if (st.key === 'input_tokens') st.inp = val; else st.cache = val; }
  }
  st.num = '';
}
function feedCompactJson(st: LongJsonState, buf: Buffer): void {
  const sb = st.buf ?? (st.buf = []);
  for (let i = 0; i < buf.length; i++) {
    const c = buf[i]!;
    if (!st.inStr) {
      if (st.depth >= 2) {
        if (c === 0x22) { st.inStr = true; st.esc = false; st.drop = true; }
        else if (c === 0x7b || c === 0x5b) st.depth += 1;
        else if (c === 0x7d || c === 0x5d) st.depth -= 1;
        continue;
      }
      if (c === 0x3a) { st.inVal = true; st.num = ''; continue; }
      if (c === 0x2c) { commitLongNum(st); st.inVal = false; st.key = ''; continue; }
      if (c === 0x7b || c === 0x5b) { st.depth += 1; continue; }
      if (c === 0x7d || c === 0x5d) { commitLongNum(st); st.inVal = false; st.key = ''; if (st.depth > 0) st.depth -= 1; continue; }
      if (c === 0x22) { st.inStr = true; st.esc = false; st.drop = st.depth !== 1 || (Boolean(st.inVal) && !st.key); sb.length = 0; continue; }
      if (st.depth === 1 && st.inVal && st.key) {
        if (st.key === 'input_tokens' || st.key === 'cache_read_tokens') {
          if ((c >= 0x30 && c <= 0x39) || c === 0x2e || c === 0x65 || c === 0x45 || c === 0x2b || c === 0x2d) {
            st.num = st.num === 'NaN' || (st.num?.length ?? 0) >= 24 ? 'NaN' : (st.num ?? '') + String.fromCharCode(c);
          }
        } else if (c === 0x6e || c === 0x74 || c === 0x66) {
          if (st.key === 'type') st.t = '_other';
          else if (st.key === 'subtype') st.sub = '_other';
          else if (st.key === 'source') st.src = '_other';
        }
      }
      continue;
    }
    if (st.esc) { st.esc = false; st.drop = true; sb.length = 0; continue; }
    if (c === 0x5c) { st.esc = true; continue; }
    if (c === 0x22) {
      if (!st.drop && st.depth === 1) {
        const s = Buffer.from(sb).toString('utf8');
        if (!st.inVal) st.key = KEEP_KEY_SET.has(s) ? s : '';
        else if (st.key === 'type') st.t = KEEP_VAL_SET.has(s) ? s : '_other';
        else if (st.key === 'subtype') st.sub = KEEP_VAL_SET.has(s) ? s : '_other';
        else if (st.key === 'source') st.src = KEEP_VAL_SET.has(s) ? s : '_other';
      }
      st.inStr = false; st.drop = false; sb.length = 0;
      continue;
    }
    if (!st.drop) {
      if (sb.length < 24) {
        sb.push(c);
        const pfx = Buffer.from(sb).toString('utf8');
        if (!hasPrefix(st.inVal ? KEEP_VALS : KEEP_KEYS, pfx)) {
          if (st.inVal && st.key) {
            if (st.key === 'type') st.t = '_other';
            else if (st.key === 'subtype') st.sub = '_other';
            else if (st.key === 'source') st.src = '_other';
          }
          st.drop = true; sb.length = 0;
        }
      } else { st.drop = true; sb.length = 0; }
    }
  }
}

export function scanTranscript(transcriptPath?: string, prev?: ScanPrev | null): {
  bytes: number; scanOffset: number; scanLag: boolean; longState?: LongJsonState; shrunk: boolean;
  checkpoints: number; userTurns: number; contextTokens: number | null; preCompactSamples: number[]; resetContext: boolean;
} | null {
  if (!transcriptPath) return null;
  let fd: number | undefined;
  try {
    const st = fs.statSync(transcriptPath);
    if (!st.isFile()) return null;
    const bytes = st.size, prevBytes = prev?.tx_bytes ?? 0;
    const shrunk = prevBytes > 8192 && bytes < prevBytes * 0.75;
    const idle = { preCompactSamples: [] as number[], resetContext: false };
    if (bytes === 0) return { bytes: 0, scanOffset: 0, scanLag: false, shrunk, checkpoints: 0, userTurns: 0, contextTokens: null, ...idle };
    const start = shrunk
      ? Math.max(0, bytes - MAX_SCAN_TAIL)
      : (prev && typeof prev.scan_offset === 'number' && prev.scan_offset <= bytes)
        ? prev.scan_offset
        : Math.max(0, bytes - MAX_SCAN_TAIL);
    if (start >= bytes) return { bytes, scanOffset: bytes, scanLag: false, ...(!shrunk && prev?.long_state ? { longState: prev.long_state } : {}), shrunk: false, checkpoints: 0, userTurns: 0, contextTokens: null, ...idle };
    const limit = Math.min(bytes, start + MAX_SCAN_DELTA);
    fd = fs.openSync(transcriptPath, 'r');
    const chunk = Buffer.allocUnsafe(65536);
    let pos = start, carry: Buffer = Buffer.alloc(0), lastNewlinePos = start;
    let longSt: LongJsonState | null = !shrunk && prev?.long_state ? { ...prev.long_state } : null;
    let checkpoints = 0, userTurns = 0, contextTokens: number | null = null;
    let lastTokens = finiteToken(prev?.context_tokens);
    let sawCheckpoint = false, afterTokens: number | null = null;
    const samples: number[] = [];
    const realCompact = (rec: { type?: unknown; subtype?: unknown; source?: unknown }): boolean =>
      (rec.type === 'CHECKPOINT' && (rec.source === 'SYSTEM' || rec.source === undefined)) || rec.type === 'compact_boundary' || rec.subtype === 'compact_boundary';
    const recordParsed = (rec: { type?: unknown; subtype?: unknown; source?: unknown; input_tokens?: unknown; cache_read_tokens?: unknown }) => {
      if (realCompact(rec)) {
        const before = finiteToken(lastTokens);
        if (before) samples.push(before);
        lastTokens = null;
        afterTokens = null;
        sawCheckpoint = true;
        checkpoints += 1;
      } else if (rec.type === 'USER_INPUT' && (rec.source === 'USER_EXPLICIT' || rec.source === undefined)) userTurns += 1;
      else if (rec.type === 'PLANNER_RESPONSE') {
        const inp = typeof rec.input_tokens === 'number' ? rec.input_tokens : 0;
        const cache = typeof rec.cache_read_tokens === 'number' ? rec.cache_read_tokens : 0;
        const sum = finiteToken(inp + cache);
        if (sum) {
          lastTokens = sum;
          contextTokens = sum;
          if (sawCheckpoint) afterTokens = sum;
        }
      }
    };
    const parseLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('{')) return;
      if (!line.includes('"CHECKPOINT"') && !line.includes('"compact_boundary"') && !line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) return;
      try { recordParsed(JSON.parse(line) as { type?: unknown; subtype?: unknown; source?: unknown; input_tokens?: unknown; cache_read_tokens?: unknown }); }
      catch { /* 忽略非完整或异常 JSON 行 */ }
    };
    while (pos < limit) {
      const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, limit - pos), pos);
      if (n <= 0) break;
      const slice = chunk.subarray(0, n);
      const nl = slice.lastIndexOf(0x0a);
      if (nl >= 0) lastNewlinePos = pos + nl + 1;
      let lineStart = 0;
      for (let i = slice.indexOf(0x0a, lineStart); i >= 0; i = slice.indexOf(0x0a, lineStart)) {
        const part = slice.subarray(lineStart, i);
        if (longSt) {
          feedCompactJson(longSt, part);
          recordParsed({ type: longSt.t, subtype: longSt.sub, source: longSt.src, input_tokens: longSt.inp, cache_read_tokens: longSt.cache });
          longSt = null; carry = Buffer.alloc(0);
        } else {
          const rawBuf = carry.length ? Buffer.concat([carry, part]) : part;
          carry = Buffer.alloc(0);
          parseLine(rawBuf.toString('utf8'));
        }
        lineStart = i + 1;
      }
      const rem = slice.subarray(lineStart);
      if (longSt) {
        if (rem.length > 0) feedCompactJson(longSt, rem);
      } else if (rem.length > 0) {
        if (carry.length + rem.length > 131072) {
          longSt = { depth: 0 };
          if (carry.length > 0) feedCompactJson(longSt, carry);
          feedCompactJson(longSt, rem);
          carry = Buffer.alloc(0);
        } else {
          carry = Buffer.concat([carry, rem]);
        }
      }
      pos += n;
    }
    const isInitial = prev === null;
    const keepLong = Boolean(longSt);
    const scanOffset = keepLong ? pos : (lastNewlinePos > start ? lastNewlinePos : (limit < bytes ? limit : (shrunk ? bytes : start)));
    return {
      bytes, scanOffset, scanLag: pos < bytes, ...(keepLong && longSt ? { longState: longSt } : {}),
      shrunk, checkpoints: isInitial ? 0 : checkpoints, userTurns,
      contextTokens: sawCheckpoint ? afterTokens : contextTokens,
      preCompactSamples: isInitial ? [] : samples.slice(-8),
      resetContext: !isInitial && sawCheckpoint,
    };
  } catch { return null; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}
