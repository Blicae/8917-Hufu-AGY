import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clipUtf8 } from './workspace.ts';

export const DEFAULT_DISPLAY_TERMS = {
  autopilot: '夜巡', bulletin: '战报', capsules: '兵书残页',
  sparks: '灵感匣', counsel: '虎符参谋', runbook: '值守手册',
} as const;

type CounselNote = { kind: 'resonance' | 'friction'; takeaway: string };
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

function noteOf(line: string): CounselNote | null {
  try {
    const row = JSON.parse(line) as { ts?: unknown; kind?: unknown; scene?: unknown; takeaway?: unknown };
    if (typeof row?.ts !== 'string' || !row.ts || (row.kind !== 'resonance' && row.kind !== 'friction')) return null;
    if (typeof row.scene !== 'string' || !row.scene.trim() || typeof row.takeaway !== 'string') return null;
    const takeaway = row.takeaway.replace(/\s+/g, ' ').trim();
    return takeaway ? { kind: row.kind, takeaway } : null;
  } catch { return null; }
}

function readCounselNotes(file: string, maxBytes: number): CounselNote[] {
  const latest = readTail(file).split(/\r?\n/).map(noteOf).filter((x): x is CounselNote => Boolean(x)).slice(-3).reverse();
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

export function readCounselTakeaways(file = prefsPath(), maxBytes = 300): string {
  return readCounselNotes(file, maxBytes).map((note) => `- ${note.takeaway}`).join('\n');
}

export function counselAnchor(
  display: { counsel_active: boolean; terms: Record<string, string> },
  reanchor: boolean, turns: number, newTurn: boolean, escalationRounds: 0 | 1 | 2 = 1, file = prefsPath(),
): string {
  if (!display.counsel_active || (!reanchor && (turns < 12 || !newTurn))) return '';
  const notes = readCounselNotes(file, 300);
  const cues = [
    notes.some((note) => note.kind === 'resonance') ? '延续已验证的顺畅节奏' : '',
    notes.some((note) => note.kind === 'friction') ? '减少已确认的打断与重复' : '',
  ].filter(Boolean);
  const label = display.terms.counsel || DEFAULT_DISPLAY_TERMS.counsel;
  const escalation = escalationRounds === 0 ? '，不主动建议异族专家急诊或会审仲裁' : '，仅在确有需要时引导异族专家急诊或会审仲裁';
  return `【${label} · 心流陪伴】延续当前目标与协作节奏；先保心流，需要裁决时再展开。${cues.length ? `\n【默契提示】${cues.join('；')}；观察原文仅保留在本机。` : ''}\n【专家轮次】建议追加上限 ${escalationRounds} 轮${escalation}。`;
}
