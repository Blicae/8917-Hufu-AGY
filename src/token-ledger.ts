/**
 * 5-CLI 结构化 Token / 正文提取，以及只追加的跨仓跨机 JSONL usage 账本。
 * 与 runner / verdict 解耦：只解析调用方给的文本、只追加调用方给的路径。
 * 无法确认的用量保持 null，绝不把“没上报”写成 0。
 * Grok 无头 json 的正文在 text（streaming-json 在 type:text 的 data），用量字段名与 Claude 相同，不能按 result 解析。
 */
import fs from 'node:fs';
import path from 'node:path';

export type CliUsageFormat = 'claude' | 'codex' | 'gemini' | 'openai_compat' | 'generic' | 'unknown';

export interface CliUsageHint {
  cli?: string;
  family?: string;
}

export interface CliTokenUsage {
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
}

export interface CliUsageExtract {
  usage: CliTokenUsage | null;
  assistant_text: string | null;
  format: CliUsageFormat;
}

export interface TokenLedgerEntry {
  ts: string;
  repo: string;
  host: string;
  ticket_id: string;
  dispatch_id: string;
  role: string;
  executor: string;
  family: string;
  model_version: string | null;
  thinking: string | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  state: string;
}

export interface LedgerFilter {
  sinceIso?: string;
  repo?: string;
  host?: string;
  executor?: string;
}

export interface LedgerTotals {
  runs: number;
  total_input_tokens: number | null;
  total_output_tokens: number | null;
  total_cache_read_tokens: number | null;
}

export interface LedgerSummary extends LedgerTotals {
  by_host: Record<string, LedgerTotals>;
  by_executor: Record<string, LedgerTotals>;
  by_repo: Record<string, LedgerTotals>;
}

interface Slot { sum: number; seen: boolean }
interface Acc { input: Slot; output: Slot; cache: Slot }
interface Bucket {
  events: number;
  delta: Acc;
  snap: Acc | null;
  /** Grok `end` / 单对象 json 的 usage 已是全程合计，不能再和中途 usage 行相加。 */
  finalSnap: boolean;
  hasTurnUsage: boolean;
  primary: string[];
  secondary: string[];
  secondarySep: string;
}
interface Bags {
  claude: Bucket;
  codex: Bucket;
  gemini: Bucket;
  openai_compat: Bucket;
  generic: Bucket;
}
type NamedFormat = Exclude<CliUsageFormat, 'unknown'>;
type UsageKind = 'claude' | 'codex' | 'sum';
interface ScanState { depth: number; inString: boolean; escape: boolean; broken: boolean }

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(obj, key);
}

/** 只接受有限、非负、安全整数。字符串、布尔、负数和缺失一律是未确认。 */
function nonNegInt(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  const n = Math.floor(v);
  return Number.isSafeInteger(n) ? n : null;
}

function newSlot(): Slot { return { sum: 0, seen: false }; }
function newAcc(): Acc { return { input: newSlot(), output: newSlot(), cache: newSlot() }; }

function addNum(slot: Slot, n: number | null): void {
  if (n === null) return;
  const next = slot.sum + n;
  if (!Number.isSafeInteger(next)) return;
  slot.seen = true;
  slot.sum = next;
}

function addUsage(acc: Acc, u: CliTokenUsage): void {
  addNum(acc.input, u.input_tokens);
  addNum(acc.output, u.output_tokens);
  addNum(acc.cache, u.cache_read_tokens);
}

function meaningful(acc: Acc): boolean {
  return acc.input.seen || acc.output.seen || acc.cache.seen;
}

function accToUsage(acc: Acc): CliTokenUsage | null {
  if (!meaningful(acc)) return null;
  return {
    input_tokens: acc.input.seen ? acc.input.sum : null,
    output_tokens: acc.output.seen ? acc.output.sum : null,
    cache_read_tokens: acc.cache.seen ? acc.cache.sum : null,
  };
}

function accFromUsage(u: CliTokenUsage): Acc {
  const acc = newAcc();
  addUsage(acc, u);
  return acc;
}

function newBucket(secondarySep: string): Bucket {
  return { events: 0, delta: newAcc(), snap: null, finalSnap: false, hasTurnUsage: false, primary: [], secondary: [], secondarySep };
}

function createBags(): Bags {
  return {
    claude: newBucket('\n'),
    codex: newBucket('\n'),
    gemini: newBucket('\n'),
    openai_compat: newBucket(''),
    generic: newBucket('\n'),
  };
}

function pushPiece(list: string[], text: string): void {
  const trimmed = text.trim();
  if (trimmed) list.push(trimmed);
}

function textFromParts(content: unknown): string | null {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return trimmed || null;
  }
  if (!Array.isArray(content)) return null;
  let out = '';
  let any = false;
  for (const part of content) {
    if (!isRecord(part)) continue;
    const typ = part.type;
    if (typ !== undefined && typ !== 'text' && typ !== 'output_text') continue;
    if (typeof part.text !== 'string') continue;
    out += part.text;
    any = true;
  }
  if (!any) return null;
  const trimmed = out.trim();
  return trimmed || null;
}

function joinText(bucket: Bucket): string | null {
  if (bucket.primary.length) {
    const text = bucket.primary.join('\n').trim();
    return text || null;
  }
  if (!bucket.secondary.length) return null;
  const text = bucket.secondary.join(bucket.secondarySep).trim();
  return text || null;
}

function trimWs(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b) {
    const c = s.charCodeAt(a);
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 0xfeff) a++;
    else break;
  }
  while (b > a) {
    const c = s.charCodeAt(b - 1);
    if (c === 32 || c === 9 || c === 10 || c === 13) b--;
    else break;
  }
  return a === 0 && b === s.length ? s : s.slice(a, b);
}

function isJsonStart(trim: string): boolean {
  if (!trim) return false;
  const c = trim.charCodeAt(0);
  return c === 123 || c === 91;
}

function splitLines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 10) continue;
    let end = i;
    if (end > start && text.charCodeAt(end - 1) === 13) end--;
    lines.push(text.slice(start, end));
    start = i + 1;
  }
  let end = text.length;
  if (end > start && text.charCodeAt(end - 1) === 13) end--;
  if (start < text.length || lines.length === 0) lines.push(text.slice(start, end));
  return lines;
}

function feed(state: ScanState, chunk: string): void {
  for (let i = 0; i < chunk.length; i++) {
    const c = chunk.charCodeAt(i);
    if (state.inString) {
      if (state.escape) { state.escape = false; continue; }
      if (c === 92) { state.escape = true; continue; }
      if (c === 34) state.inString = false;
      continue;
    }
    if (c === 34) { state.inString = true; continue; }
    if (c === 123 || c === 91) state.depth++;
    else if (c === 125 || c === 93) {
      state.depth--;
      if (state.depth < 0) state.broken = true;
    }
  }
}

function stitch(lines: string[], start: number): { closed: boolean; end: number; text: string } {
  const state: ScanState = { depth: 0, inString: false, escape: false, broken: false };
  let text = lines[start] ?? '';
  feed(state, text);
  if (!state.broken && !state.inString && state.depth === 0 && trimWs(text).length > 0) return { closed: true, end: start, text };
  for (let j = start + 1; j < lines.length; j++) {
    const piece = `\n${lines[j] ?? ''}`;
    text += piece;
    feed(state, piece);
    if (state.broken || state.depth < 0) return { closed: false, end: j, text };
    if (!state.inString && state.depth === 0) return { closed: true, end: j, text };
  }
  return { closed: false, end: Math.max(start, lines.length - 1), text };
}

/**
 * 先尝试整段 JSON（pretty-print 的单对象），失败再逐行。
 * 括号配对是单次线性扫描；某个 `{` 一直配不平就不再做跨行拼接，避免大日志上的二次扫描。
 * 不在原文上跑易回溯的正则。
 */
function collectJsonValues(text: string): unknown[] {
  const trimmed = trimWs(text);
  if (isJsonStart(trimmed)) {
    try { return [JSON.parse(trimmed)]; } catch { /* NDJSON、日志前缀或半截对象 */ }
  }
  const lines = splitLines(text);
  const values: unknown[] = [];
  let multiDisabled = false;
  for (let i = 0; i < lines.length;) {
    const trim = trimWs(lines[i] ?? '');
    if (!isJsonStart(trim)) { i++; continue; }
    try {
      values.push(JSON.parse(trim));
      i++;
      continue;
    } catch { /* 可能是跨行对象的第一行 */ }
    if (multiDisabled) { i++; continue; }
    const span = stitch(lines, i);
    if (!span.closed) { multiDisabled = true; i++; continue; }
    try {
      values.push(JSON.parse(span.text));
      i = span.end + 1;
    } catch {
      i++;
    }
  }
  return values;
}

function claudeUsage(usage: unknown): CliTokenUsage | null {
  if (!isRecord(usage)) return null;
  const input = nonNegInt(usage.input_tokens);
  const output = nonNegInt(usage.output_tokens);
  const cache = nonNegInt(usage.cache_read_input_tokens) ?? nonNegInt(usage.cache_read_tokens);
  if (input === null && output === null && cache === null) return null;
  return { input_tokens: input, output_tokens: output, cache_read_tokens: cache };
}

function claudeModelUsage(modelUsage: unknown): CliTokenUsage | null {
  if (!isRecord(modelUsage)) return null;
  const acc = newAcc();
  for (const model of Object.values(modelUsage)) {
    if (!isRecord(model)) continue;
    addNum(acc.input, nonNegInt(model.inputTokens));
    addNum(acc.output, nonNegInt(model.outputTokens));
    addNum(acc.cache, nonNegInt(model.cacheReadInputTokens));
  }
  return accToUsage(acc);
}

function absorbClaude(o: Record<string, unknown>, bucket: Bucket): boolean {
  const isAssistant = o.type === 'assistant' && isRecord(o.message);
  const isResult = o.type === 'result';
  const hasClaudeUsage = isRecord(o.usage) && hasOwn(o.usage, 'cache_read_input_tokens');
  const hasModelUsage = isRecord(o.modelUsage) && Object.keys(o.modelUsage).length > 0;
  if (!isAssistant && !isResult && !hasClaudeUsage && !hasModelUsage) return false;
  bucket.events++;
  if (isAssistant && isRecord(o.message)) {
    const usage = claudeUsage(o.message.usage);
    if (usage) addUsage(bucket.delta, usage);
    const text = textFromParts(o.message.content);
    if (text) bucket.secondary.push(text);
    return true;
  }
  if (typeof o.result === 'string') pushPiece(bucket.primary, o.result);
  if (isRecord(o.usage)) {
    const usage = claudeUsage(o.usage);
    if (usage) bucket.snap = accFromUsage(usage);
  } else {
    const usage = claudeModelUsage(o.modelUsage);
    if (usage) bucket.snap = accFromUsage(usage);
  }
  return true;
}

function codexUsage(usage: unknown): CliTokenUsage | null {
  if (!isRecord(usage)) return null;
  const input = nonNegInt(usage.input_tokens);
  const output = nonNegInt(usage.output_tokens);
  const cache = nonNegInt(usage.cached_input_tokens);
  if (input === null && output === null && cache === null) return null;
  return { input_tokens: input, output_tokens: output, cache_read_tokens: cache };
}

function tokenCountUsage(o: Record<string, unknown>): CliTokenUsage | null {
  const carrier = isRecord(o.msg) ? o.msg : isRecord(o.payload) ? o.payload : null;
  if (!carrier || carrier.type !== 'token_count' || !isRecord(carrier.info)) return null;
  const total = carrier.info.total_token_usage;
  return isRecord(total) ? codexUsage(total) : null;
}

function absorbCodex(o: Record<string, unknown>, bucket: Bucket): boolean {
  const turn = o.type === 'turn.completed';
  const itemDone = o.type === 'item.completed' && isRecord(o.item);
  const total = tokenCountUsage(o);
  const bare = !turn && isRecord(o.usage) && hasOwn(o.usage, 'cached_input_tokens');
  if (!turn && !itemDone && !total && !bare) return false;
  bucket.events++;
  if (turn || bare) {
    const usage = codexUsage(o.usage);
    if (usage) {
      addUsage(bucket.delta, usage);
      bucket.hasTurnUsage = true;
    }
  }
  if (total) bucket.snap = accFromUsage(total);
  if (itemDone && isRecord(o.item) && o.item.type === 'agent_message') {
    const text = typeof o.item.text === 'string' ? trimWs(o.item.text) : textFromParts(o.item.content);
    if (text) bucket.primary.push(text);
  }
  return true;
}

function geminiModels(o: Record<string, unknown>): Record<string, unknown> | null {
  if (!isRecord(o.stats)) return null;
  return isRecord(o.stats.models) ? o.stats.models : null;
}

function sumGeminiModels(models: Record<string, unknown>): CliTokenUsage | null {
  const acc = newAcc();
  for (const model of Object.values(models)) {
    if (!isRecord(model) || !isRecord(model.tokens)) continue;
    addNum(acc.input, nonNegInt(model.tokens.prompt));
    addNum(acc.output, nonNegInt(model.tokens.candidates));
    addNum(acc.cache, nonNegInt(model.tokens.cached));
  }
  return accToUsage(acc);
}

function geminiMetaUsage(meta: unknown): CliTokenUsage | null {
  if (!isRecord(meta)) return null;
  const input = nonNegInt(meta.promptTokenCount);
  const output = nonNegInt(meta.candidatesTokenCount);
  const cache = nonNegInt(meta.cachedContentTokenCount);
  if (input === null && output === null && cache === null) return null;
  return { input_tokens: input, output_tokens: output, cache_read_tokens: cache };
}

function geminiCandidateText(o: Record<string, unknown>): string | null {
  if (!Array.isArray(o.candidates)) return null;
  const bits: string[] = [];
  for (const candidate of o.candidates) {
    if (!isRecord(candidate) || !isRecord(candidate.content)) continue;
    const text = textFromParts(candidate.content.parts);
    if (text) bits.push(text);
  }
  return bits.length ? bits.join('\n') : null;
}

function absorbGemini(o: Record<string, unknown>, bucket: Bucket): boolean {
  const models = geminiModels(o);
  const meta = isRecord(o.usageMetadata);
  const stream = o.type === 'message' && (o.role === 'assistant' || o.role === 'model') && typeof o.content === 'string' && !isRecord(o.message);
  if (!models && !meta && !stream) return false;
  bucket.events++;
  if (models) {
    const usage = sumGeminiModels(models);
    if (usage) addUsage(bucket.delta, usage);
  } else if (meta) {
    const usage = geminiMetaUsage(o.usageMetadata);
    if (usage) addUsage(bucket.delta, usage);
  }
  if (typeof o.response === 'string') pushPiece(bucket.primary, o.response);
  else {
    const candidateText = geminiCandidateText(o);
    if (candidateText) bucket.primary.push(candidateText);
    else if (stream && typeof o.content === 'string') pushPiece(bucket.secondary, o.content);
  }
  return true;
}

function detailCached(v: unknown): number | null {
  return isRecord(v) ? nonNegInt(v.cached_tokens) : null;
}

function isOpenAI(o: Record<string, unknown>): boolean {
  if (o.object === 'chat.completion' || o.object === 'chat.completion.chunk' || o.object === 'response') return true;
  if (Array.isArray(o.choices)) return true;
  if (Array.isArray(o.output) && (isRecord(o.usage) || o.object === 'response')) return true;
  if (!isRecord(o.usage)) return false;
  return hasOwn(o.usage, 'prompt_tokens') || hasOwn(o.usage, 'completion_tokens') || hasOwn(o.usage, 'prompt_tokens_details') || hasOwn(o.usage, 'input_tokens_details');
}

function openAIUsage(usage: unknown): CliTokenUsage | null {
  if (!isRecord(usage)) return null;
  const input = nonNegInt(usage.prompt_tokens) ?? nonNegInt(usage.input_tokens);
  const output = nonNegInt(usage.completion_tokens) ?? nonNegInt(usage.output_tokens);
  const cache = nonNegInt(usage.cache_read_tokens) ?? detailCached(usage.prompt_tokens_details) ?? detailCached(usage.input_tokens_details) ?? nonNegInt(usage.cached_tokens);
  if (input === null && output === null && cache === null) return null;
  return { input_tokens: input, output_tokens: output, cache_read_tokens: cache };
}

function openAITexts(o: Record<string, unknown>): { finals: string[]; deltas: string[] } {
  const finals: string[] = [];
  const deltas: string[] = [];
  if (Array.isArray(o.output)) {
    for (const item of o.output) {
      if (!isRecord(item)) continue;
      const text = textFromParts(item.content) ?? (typeof item.text === 'string' ? trimWs(item.text) : null);
      if (text) finals.push(text);
    }
  }
  if (!finals.length && Array.isArray(o.choices)) {
    for (const choice of o.choices) {
      if (!isRecord(choice)) continue;
      if (isRecord(choice.message)) {
        const text = textFromParts(choice.message.content);
        if (text) finals.push(text);
      } else if (typeof choice.text === 'string') pushPiece(finals, choice.text);
      if (isRecord(choice.delta) && typeof choice.delta.content === 'string' && choice.delta.content.length > 0) deltas.push(choice.delta.content);
    }
  }
  if (!finals.length && typeof o.output_text === 'string') pushPiece(finals, o.output_text);
  if (!finals.length && typeof o.response === 'string') pushPiece(finals, o.response);
  return { finals, deltas };
}

function hasGrokSpend(o: Record<string, unknown>): boolean {
  if (!isRecord(o.usage)) return false;
  return hasOwn(o.usage, 'cache_read_input_tokens') || hasOwn(o.usage, 'cache_creation_input_tokens')
    || hasOwn(o.usage, 'reasoning_tokens') || hasOwn(o.usage, 'input_tokens') || hasOwn(o.usage, 'output_tokens');
}

/**
 * `grok --output-format json` 没有 `type: "result"`。正文在 `text`，用量字段名却与 Claude 相同。
 * 必须先于 Claude 认领，否则 `cache_read_input_tokens` / `modelUsage` 会把 VERDICT 正文丢掉。
 */
function isGrokNative(o: Record<string, unknown>): boolean {
  if (typeof o.type === 'string') return false;
  if (Array.isArray(o.choices) || Array.isArray(o.output)) return false;
  if (o.object === 'chat.completion' || o.object === 'chat.completion.chunk' || o.object === 'response') return false;
  const hasId = typeof o.sessionId === 'string' || typeof o.requestId === 'string';
  const hasStop = typeof o.stopReason === 'string';
  const incomplete = o.usage_is_incomplete === true;
  const hasText = typeof o.text === 'string';
  const spend = hasGrokSpend(o) || isRecord(o.modelUsage);
  if (hasText && (spend || hasStop || hasId || incomplete)) return true;
  if ((hasId || hasStop) && (spend || incomplete || (hasId && hasStop))) return true;
  return incomplete && (hasText || spend || hasId || hasStop);
}

function isGrokUsageEvent(o: Record<string, unknown>): boolean {
  if (o.type !== 'usage' || !isRecord(o.usage)) return false;
  return hasOwn(o.usage, 'cache_read_input_tokens') || hasOwn(o.usage, 'reasoning_tokens')
    || typeof o.messageId === 'string' || typeof o.signature === 'string';
}

function isGrokEnd(o: Record<string, unknown>): boolean {
  if (o.type !== 'end') return false;
  return typeof o.sessionId === 'string' || typeof o.requestId === 'string' || typeof o.stopReason === 'string'
    || isRecord(o.modelUsage) || hasGrokSpend(o);
}

/** 有 usage 对象时以它为准，不用 modelUsage 再加一遍。cache 创建与 reasoning 不并进三个账本字段。 */
function applyGrokFinal(bucket: Bucket, o: Record<string, unknown>): void {
  let chosen: CliTokenUsage | null = null;
  if (isRecord(o.usage)) chosen = claudeUsage(o.usage) ?? openAIUsage(o.usage);
  else chosen = claudeModelUsage(o.modelUsage);
  if (!chosen) return;
  if (!bucket.snap) bucket.snap = accFromUsage(chosen);
  else addUsage(bucket.snap, chosen);
  bucket.finalSnap = true;
}

function absorbGrok(o: Record<string, unknown>, bucket: Bucket): boolean {
  if (o.type === 'text' && typeof o.data === 'string' && !isRecord(o.message)) {
    bucket.events++;
    if (o.data.length > 0) bucket.secondary.push(o.data);
    return true;
  }
  if (o.type === 'thought' && typeof o.data === 'string') {
    bucket.events++;
    return true;
  }
  if (isGrokUsageEvent(o) && isRecord(o.usage)) {
    bucket.events++;
    const usage = claudeUsage(o.usage) ?? openAIUsage(o.usage);
    if (usage) addUsage(bucket.delta, usage);
    return true;
  }
  if (isGrokEnd(o)) {
    bucket.events++;
    applyGrokFinal(bucket, o);
    return true;
  }
  if (o.type === 'error' && (typeof o.text === 'string' || hasGrokSpend(o) || isRecord(o.modelUsage))) {
    bucket.events++;
    if (typeof o.text === 'string') pushPiece(bucket.primary, o.text);
    applyGrokFinal(bucket, o);
    return true;
  }
  if (isGrokNative(o)) {
    bucket.events++;
    if (typeof o.text === 'string') pushPiece(bucket.primary, o.text);
    applyGrokFinal(bucket, o);
    return true;
  }
  return false;
}

function absorbOpenAI(o: Record<string, unknown>, bucket: Bucket): boolean {
  if (!isOpenAI(o)) return false;
  bucket.events++;
  const usage = openAIUsage(o.usage);
  if (usage) addUsage(bucket.delta, usage);
  const texts = openAITexts(o);
  for (const text of texts.finals) bucket.primary.push(text);
  for (const text of texts.deltas) bucket.secondary.push(text);
  return true;
}

function genericTokenUsage(src: Record<string, unknown>): CliTokenUsage | null {
  const piShaped = hasOwn(src, 'cacheRead') || hasOwn(src, 'cacheWrite') || hasOwn(src, 'totalTokens');
  const input = nonNegInt(src.input_tokens) ?? nonNegInt(src.inputTokens) ?? (piShaped ? nonNegInt(src.input) : null);
  const output = nonNegInt(src.output_tokens) ?? nonNegInt(src.outputTokens) ?? (piShaped ? nonNegInt(src.output) : null);
  const cache = nonNegInt(src.cache_read_tokens) ?? nonNegInt(src.cacheReadTokens) ?? nonNegInt(src.cache_read_input_tokens) ?? nonNegInt(src.cached_tokens) ?? (piShaped ? nonNegInt(src.cacheRead) : null);
  if (input === null && output === null && cache === null) return null;
  return { input_tokens: input, output_tokens: output, cache_read_tokens: cache };
}

function hasGenericTokenKey(src: Record<string, unknown>): boolean {
  return hasOwn(src, 'input_tokens') || hasOwn(src, 'output_tokens') || hasOwn(src, 'cache_read_tokens')
    || hasOwn(src, 'inputTokens') || hasOwn(src, 'outputTokens') || hasOwn(src, 'cacheReadTokens')
    || hasOwn(src, 'cached_tokens') || hasOwn(src, 'cacheRead') || hasOwn(src, 'cacheWrite') || hasOwn(src, 'totalTokens');
}

function absorbGeneric(o: Record<string, unknown>, bucket: Bucket): boolean {
  if (o.type === 'message' && isRecord(o.message)) {
    bucket.events++;
    if (o.message.role === 'assistant') {
      const usage = isRecord(o.message.usage) ? genericTokenUsage(o.message.usage) : null;
      if (usage) addUsage(bucket.delta, usage);
      const text = textFromParts(o.message.content);
      if (text) bucket.primary.push(text);
    }
    return true;
  }
  if (o.type === 'session' && (typeof o.id === 'string' || typeof o.version === 'number')) {
    bucket.events++;
    return true;
  }
  const src = isRecord(o.usage) ? o.usage : o;
  if (!isRecord(o.usage) && !hasGenericTokenKey(o)) return false;
  bucket.events++;
  if (hasGenericTokenKey(src)) {
    const usage = genericTokenUsage(src);
    if (usage) addUsage(bucket.delta, usage);
  }
  return true;
}

function absorb(o: Record<string, unknown>, bags: Bags): void {
  if (absorbCodex(o, bags.codex)) return;
  if (absorbGemini(o, bags.gemini)) return;
  if (absorbGrok(o, bags.openai_compat)) return;
  if (absorbClaude(o, bags.claude)) return;
  if (absorbOpenAI(o, bags.openai_compat)) return;
  absorbGeneric(o, bags.generic);
}

function hintFormat(hint?: CliUsageHint): NamedFormat | null {
  if (!hint) return null;
  const raw = `${hint.cli ?? ''} ${hint.family ?? ''}`;
  const words: string[] = [];
  let cur = '';
  const flush = () => { if (cur) { words.push(cur); cur = ''; } };
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    const lower = c >= 65 && c <= 90 ? c + 32 : c;
    const ok = (lower >= 97 && lower <= 122) || (lower >= 48 && lower <= 57) || lower === 95 || lower === 43;
    if (ok) cur += String.fromCharCode(lower);
    else flush();
  }
  flush();
  for (const word of words) {
    if (word === 'claude' || word.startsWith('claude') || word === 'anthropic') return 'claude';
    if (word === 'codex' || word.startsWith('codex')) return 'codex';
    if (word === 'gemini' || word.startsWith('gemini') || word === 'google') return 'gemini';
    if (word === 'grok' || word.startsWith('grok') || word === 'xai' || word === 'openai' || word === 'openai_compat' || word === 'gpt' || word.startsWith('gpt')) return 'openai_compat';
    if (word === 'pi' || word === 'generic') return 'generic';
  }
  return null;
}

function choose(bags: Bags, hint?: CliUsageHint): { format: CliUsageFormat; bucket: Bucket; kind: UsageKind } {
  const order: Array<{ name: NamedFormat; kind: UsageKind }> = [
    { name: 'claude', kind: 'claude' },
    { name: 'codex', kind: 'codex' },
    { name: 'gemini', kind: 'sum' },
    { name: 'openai_compat', kind: 'sum' },
    { name: 'generic', kind: 'sum' },
  ];
  let best = order[0]!;
  let bestN = 0;
  for (const item of order) {
    const n = bags[item.name].events;
    if (n > bestN) { best = item; bestN = n; }
  }
  if (bestN === 0) return { format: 'unknown', bucket: bags.generic, kind: 'sum' };
  const hinted = hintFormat(hint);
  if (best.name === 'generic' && hinted && hinted !== 'generic') return { format: hinted, bucket: bags.generic, kind: 'sum' };
  if (hinted && hinted !== best.name && bags[hinted].events === bestN) {
    const hit = order.find((item) => item.name === hinted);
    if (hit) return { format: hit.name, bucket: bags[hit.name], kind: hit.kind };
  }
  return { format: best.name, bucket: bags[best.name], kind: best.kind };
}

/**
 * Claude 的 result.usage / Codex 的 token_count 总量是快照，只保留最后一次。
 * Codex 的 turn.completed、各家按次上报的 usage 是增量，只累加非空字段。
 * 同一轮里快照和增量不同时相加，避免把会话总量和中途消息再加一遍。
 */
function bucketUsage(kind: UsageKind, bucket: Bucket): CliTokenUsage | null {
  if (bucket.finalSnap && bucket.snap && meaningful(bucket.snap)) return accToUsage(bucket.snap);
  if (kind === 'codex') {
    if (bucket.hasTurnUsage) return accToUsage(bucket.delta);
    return bucket.snap ? accToUsage(bucket.snap) : null;
  }
  if (kind === 'claude') {
    if (bucket.snap && meaningful(bucket.snap)) return accToUsage(bucket.snap);
    return accToUsage(bucket.delta);
  }
  if (meaningful(bucket.delta)) return accToUsage(bucket.delta);
  return bucket.snap ? accToUsage(bucket.snap) : null;
}

export function extractCliUsage(rawText: string, hint?: CliUsageHint): CliUsageExtract {
  if (typeof rawText !== 'string' || rawText.length === 0) return { usage: null, assistant_text: null, format: 'unknown' };
  const bags = createBags();
  for (const value of collectJsonValues(rawText)) {
    if (Array.isArray(value)) {
      for (const item of value) if (isRecord(item)) absorb(item, bags);
    } else if (isRecord(value)) absorb(value, bags);
  }
  const picked = choose(bags, hint);
  if (picked.format === 'unknown') return { usage: null, assistant_text: null, format: 'unknown' };
  return { usage: bucketUsage(picked.kind, picked.bucket), assistant_text: joinText(picked.bucket), format: picked.format };
}

function asText(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function asNullableString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function asDuration(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  return v;
}

function canonicalize(entry: TokenLedgerEntry): TokenLedgerEntry {
  return {
    ts: asText(entry.ts),
    repo: asText(entry.repo),
    host: asText(entry.host),
    ticket_id: asText(entry.ticket_id),
    dispatch_id: asText(entry.dispatch_id),
    role: asText(entry.role),
    executor: asText(entry.executor),
    family: asText(entry.family),
    model_version: asNullableString(entry.model_version),
    thinking: asNullableString(entry.thinking),
    duration_ms: asDuration(entry.duration_ms),
    input_tokens: nonNegInt(entry.input_tokens),
    output_tokens: nonNegInt(entry.output_tokens),
    cache_read_tokens: nonNegInt(entry.cache_read_tokens),
    state: asText(entry.state),
  };
}

const LEDGER_STRINGS = ['ts', 'repo', 'host', 'ticket_id', 'dispatch_id', 'role', 'executor', 'family', 'state'] as const;

function parseLedgerLine(line: string): TokenLedgerEntry | null {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  if (!isRecord(value)) return null;
  for (const key of LEDGER_STRINGS) if (typeof value[key] !== 'string') return null;
  return {
    ts: value.ts as string,
    repo: value.repo as string,
    host: value.host as string,
    ticket_id: value.ticket_id as string,
    dispatch_id: value.dispatch_id as string,
    role: value.role as string,
    executor: value.executor as string,
    family: value.family as string,
    model_version: asNullableString(value.model_version),
    thinking: asNullableString(value.thinking),
    duration_ms: asDuration(value.duration_ms),
    input_tokens: nonNegInt(value.input_tokens),
    output_tokens: nonNegInt(value.output_tokens),
    cache_read_tokens: nonNegInt(value.cache_read_tokens),
    state: value.state as string,
  };
}

/** 父目录不存在时递归创建。每次只追加一行，不回读、不改写已有行。路径由调用方传入。 */
export function appendLedgerEntry(filePath: string, entry: TokenLedgerEntry): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let needLeadingNl = false;
  try {
    const st = fs.statSync(filePath);
    if (st.size > 0) {
      const fd = fs.openSync(filePath, 'r');
      try {
        const tail = Buffer.allocUnsafe(1);
        if (fs.readSync(fd, tail, 0, 1, st.size - 1) === 1 && tail[0] !== 0x0a) needLeadingNl = true;
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const line = `${needLeadingNl ? '\n' : ''}${JSON.stringify(canonicalize(entry))}\n`;
  fs.appendFileSync(filePath, line, { encoding: 'utf8', flag: 'a' });
}

/** 文件不存在时返回空数组。空行、半截行和无法识别的 JSON 跳过，不抛错。 */
export function readLedgerEntries(filePath: string): TokenLedgerEntry[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const out: TokenLedgerEntry[] = [];
  for (const line of splitLines(raw)) {
    const trimmed = trimWs(line);
    if (!trimmed) continue;
    const entry = parseLedgerLine(trimmed);
    if (entry) out.push(entry);
  }
  return out;
}

interface MutableTotals { runs: number; input: Slot; output: Slot; cache: Slot }

function newMutable(): MutableTotals {
  return { runs: 0, input: newSlot(), output: newSlot(), cache: newSlot() };
}

function bump(totals: MutableTotals, entry: TokenLedgerEntry): void {
  totals.runs++;
  addNum(totals.input, nonNegInt(entry.input_tokens));
  addNum(totals.output, nonNegInt(entry.output_tokens));
  addNum(totals.cache, nonNegInt(entry.cache_read_tokens));
}

function freeze(totals: MutableTotals): LedgerTotals {
  return {
    runs: totals.runs,
    total_input_tokens: totals.input.seen ? totals.input.sum : null,
    total_output_tokens: totals.output.seen ? totals.output.sum : null,
    total_cache_read_tokens: totals.cache.seen ? totals.cache.sum : null,
  };
}

function take(map: Map<string, MutableTotals>, key: string): MutableTotals {
  let cur = map.get(key);
  if (!cur) { cur = newMutable(); map.set(key, cur); }
  return cur;
}

function matches(entry: TokenLedgerEntry, filter?: LedgerFilter): boolean {
  if (!filter) return true;
  if (filter.repo !== undefined && entry.repo !== filter.repo) return false;
  if (filter.host !== undefined && entry.host !== filter.host) return false;
  if (filter.executor !== undefined && entry.executor !== filter.executor) return false;
  if (filter.sinceIso !== undefined && filter.sinceIso !== '') {
    const since = Date.parse(filter.sinceIso);
    const ts = Date.parse(entry.ts);
    if (Number.isNaN(since) || Number.isNaN(ts) || ts < since) return false;
  }
  return true;
}

export function summarizeLedger(entries: readonly TokenLedgerEntry[], filter?: LedgerFilter): LedgerSummary {
  const all = newMutable();
  const byHost = new Map<string, MutableTotals>();
  const byExecutor = new Map<string, MutableTotals>();
  const byRepo = new Map<string, MutableTotals>();
  for (const entry of entries) {
    if (!matches(entry, filter)) continue;
    bump(all, entry);
    bump(take(byHost, entry.host), entry);
    bump(take(byExecutor, entry.executor), entry);
    bump(take(byRepo, entry.repo), entry);
  }
  const freezeMap = (map: Map<string, MutableTotals>): Record<string, LedgerTotals> => {
    const out: Record<string, LedgerTotals> = {};
    for (const [key, totals] of map) out[key] = freeze(totals);
    return out;
  };
  return { ...freeze(all), by_host: freezeMap(byHost), by_executor: freezeMap(byExecutor), by_repo: freezeMap(byRepo) };
}
