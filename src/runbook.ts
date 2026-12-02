import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clipUtf8 } from './workspace.ts';

export const DEFAULT_DISPLAY_TERMS = {
  autopilot: '夜巡', bulletin: '战报', capsules: '兵书残页',
  sparks: '灵感匣', counsel: '虎符参谋', runbook: '值守手册',
} as const;

const prefsPath = () => path.join(os.homedir(), '.hufu', 'counsel-prefs.jsonl');

function readTail(file: string): string {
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

function takeawayOf(line: string): string | null {
  try {
    const row = JSON.parse(line) as { ts?: unknown; kind?: unknown; scene?: unknown; takeaway?: unknown };
    if (typeof row?.ts !== 'string' || !row.ts || (row.kind !== 'resonance' && row.kind !== 'friction')) return null;
    if (typeof row.scene !== 'string' || !row.scene.trim() || typeof row.takeaway !== 'string') return null;
    return row.takeaway.replace(/\s+/g, ' ').trim() || null;
  } catch { return null; }
}

export function readCounselTakeaways(file = prefsPath(), maxBytes = 300): string {
  const latest = readTail(file).split(/\r?\n/).map(takeawayOf).filter((x): x is string => Boolean(x)).slice(-3).reverse();
  const picked: string[] = [];
  let left = Math.max(0, maxBytes);
  for (const text of latest) {
    const overhead = picked.length ? 3 : 2;
    if (left <= overhead) break;
    const clipped = clipUtf8(Buffer.from(text), left - overhead, true, '');
    if (!clipped) break;
    picked.push(clipped);
    left -= Buffer.byteLength(clipped, 'utf8') + overhead;
    if (clipped !== text) break;
  }
  return picked.reverse().map((x) => `- ${x}`).join('\n');
}

export function counselAnchor(
  display: { counsel_active: boolean; terms: Record<string, string> },
  reanchor: boolean, turns: number, newTurn: boolean, file?: string,
): string {
  if (!display.counsel_active || (!reanchor && (turns < 12 || !newTurn))) return '';
  const notes = readCounselTakeaways(file);
  const label = display.terms.counsel || DEFAULT_DISPLAY_TERMS.counsel;
  return `【${label} · 心流陪伴】延续当前目标与协作节奏；先保心流，需要裁决时再展开。${notes ? `\n【默契观察】\n${notes}` : ''}`;
}
