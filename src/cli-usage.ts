export type CliUsageFormat = 'claude' | 'codex' | 'gemini' | 'openai_compat' | 'generic' | 'unknown';
export interface CliUsageHint { cli?: string; family?: string }
export interface CliTokenUsage { input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null }
export interface CliUsageExtract { usage: CliTokenUsage | null; assistant_text: string | null; format: CliUsageFormat }

interface Slot { sum: number; seen: boolean }
interface Acc { input: Slot; output: Slot; cache: Slot }
interface Bucket { events: number; delta: Acc; snap: Acc | null; finalSnap: boolean; hasTurnUsage: boolean; primary: string[]; secondary: string[]; secondarySep: string }
type NamedFormat = Exclude<CliUsageFormat, 'unknown'>;
type Bags = Record<NamedFormat, Bucket>;
type UsageKind = 'claude' | 'codex' | 'sum';
interface ScanState { depth: number; inString: boolean; escape: boolean; broken: boolean }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const hasOwn = (obj: Record<string, unknown>, key: string): boolean => Object.hasOwn(obj, key);
const nonNegInt = (v: unknown): number | null => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  const n = Math.floor(v);
  return Number.isSafeInteger(n) ? n : null;
};
const newAcc = (): Acc => ({ input: { sum: 0, seen: false }, output: { sum: 0, seen: false }, cache: { sum: 0, seen: false } });
const addNum = (slot: Slot, n: number | null): void => {
  if (n !== null && Number.isSafeInteger(slot.sum + n)) { slot.seen = true; slot.sum += n; }
};
const addUsage = (acc: Acc, u: CliTokenUsage): void => { addNum(acc.input, u.input_tokens); addNum(acc.output, u.output_tokens); addNum(acc.cache, u.cache_read_tokens); };
const meaningful = (acc: Acc): boolean => acc.input.seen || acc.output.seen || acc.cache.seen;
const accToUsage = (acc: Acc): CliTokenUsage | null => meaningful(acc)
  ? { input_tokens: acc.input.seen ? acc.input.sum : null, output_tokens: acc.output.seen ? acc.output.sum : null, cache_read_tokens: acc.cache.seen ? acc.cache.sum : null }
  : null;
const accFromUsage = (u: CliTokenUsage): Acc => { const acc = newAcc(); addUsage(acc, u); return acc; };
const newBucket = (secondarySep: string): Bucket => ({ events: 0, delta: newAcc(), snap: null, finalSnap: false, hasTurnUsage: false, primary: [], secondary: [], secondarySep });
const pushPiece = (list: string[], text: string): void => { const t = text.trim(); if (t) list.push(t); };
const mkUsage = (input: number | null, output: number | null, cache: number | null): CliTokenUsage | null =>
  input === null && output === null && cache === null ? null : { input_tokens: input, output_tokens: output, cache_read_tokens: cache };

function textFromParts(content: unknown): string | null {
  if (typeof content === 'string') return content.trim() || null;
  if (!Array.isArray(content)) return null;
  let out = '', any = false;
  for (const part of content) {
    if (!isRecord(part) || (part.type !== undefined && part.type !== 'text' && part.type !== 'output_text') || typeof part.text !== 'string') continue;
    out += part.text; any = true;
  }
  return any ? (out.trim() || null) : null;
}

const joinText = (b: Bucket): string | null =>
  b.primary.length ? (b.primary.join('\n').trim() || null) : b.secondary.length ? (b.secondary.join(b.secondarySep).trim() || null) : null;
const isJsonStart = (t: string): boolean => Boolean(t) && (t.charCodeAt(0) === 123 || t.charCodeAt(0) === 91);

function feed(state: ScanState, chunk: string): void {
  for (let i = 0; i < chunk.length; i++) {
    const c = chunk.charCodeAt(i);
    if (state.inString) {
      if (state.escape) state.escape = false;
      else if (c === 92) state.escape = true;
      else if (c === 34) state.inString = false;
      continue;
    }
    if (c === 34) state.inString = true;
    else if (c === 123 || c === 91) state.depth++;
    else if (c === 125 || c === 93) { if (--state.depth < 0) state.broken = true; }
  }
}

function stitch(lines: string[], start: number): { closed: boolean; end: number; text: string } {
  const state: ScanState = { depth: 0, inString: false, escape: false, broken: false };
  let text = lines[start] ?? '';
  feed(state, text);
  if (!state.broken && !state.inString && state.depth === 0 && text.trim().length > 0) return { closed: true, end: start, text };
  for (let j = start + 1; j < lines.length; j++) {
    const piece = `\n${lines[j] ?? ''}`;
    text += piece; feed(state, piece);
    if (state.broken || state.depth < 0) return { closed: false, end: j, text };
    if (!state.inString && state.depth === 0) return { closed: true, end: j, text };
  }
  return { closed: false, end: Math.max(start, lines.length - 1), text };
}

function collectJsonValues(text: string): unknown[] {
  const trimmed = text.trim();
  if (isJsonStart(trimmed)) { try { return [JSON.parse(trimmed)]; } catch {} }
  const lines = text.split(/\r?\n/), values: unknown[] = [];
  let multiDisabled = false;
  for (let i = 0; i < lines.length;) {
    const trim = (lines[i] ?? '').trim();
    if (!isJsonStart(trim)) { i++; continue; }
    try { values.push(JSON.parse(trim)); i++; continue; } catch {}
    if (multiDisabled) { i++; continue; }
    const span = stitch(lines, i);
    if (!span.closed) { multiDisabled = true; i++; continue; }
    try { values.push(JSON.parse(span.text)); i = span.end + 1; } catch { i++; }
  }
  return values;
}

const claudeUsage = (u: unknown): CliTokenUsage | null => isRecord(u)
  ? mkUsage(nonNegInt(u.input_tokens), nonNegInt(u.output_tokens), nonNegInt(u.cache_read_input_tokens) ?? nonNegInt(u.cache_read_tokens)) : null;

function claudeModelUsage(modelUsage: unknown): CliTokenUsage | null {
  if (!isRecord(modelUsage)) return null;
  const acc = newAcc();
  for (const m of Object.values(modelUsage)) {
    if (isRecord(m)) { addNum(acc.input, nonNegInt(m.inputTokens)); addNum(acc.output, nonNegInt(m.outputTokens)); addNum(acc.cache, nonNegInt(m.cacheReadInputTokens)); }
  }
  return accToUsage(acc);
}

function absorbClaude(o: Record<string, unknown>, bucket: Bucket): boolean {
  const isAssistant = o.type === 'assistant' && isRecord(o.message), isResult = o.type === 'result';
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
  const usage = isRecord(o.usage) ? claudeUsage(o.usage) : claudeModelUsage(o.modelUsage);
  if (usage) bucket.snap = accFromUsage(usage);
  return true;
}

const codexUsage = (u: unknown): CliTokenUsage | null => isRecord(u)
  ? mkUsage(nonNegInt(u.input_tokens), nonNegInt(u.output_tokens), nonNegInt(u.cached_input_tokens)) : null;

function absorbCodex(o: Record<string, unknown>, bucket: Bucket): boolean {
  const turn = o.type === 'turn.completed', itemDone = o.type === 'item.completed' && isRecord(o.item);
  const carrier = isRecord(o.msg) ? o.msg : isRecord(o.payload) ? o.payload : null;
  const total = carrier && carrier.type === 'token_count' && isRecord(carrier.info) && isRecord(carrier.info.total_token_usage) ? codexUsage(carrier.info.total_token_usage) : null;
  const bare = !turn && isRecord(o.usage) && hasOwn(o.usage, 'cached_input_tokens');
  if (!turn && !itemDone && !total && !bare) return false;
  bucket.events++;
  if (turn || bare) { const u = codexUsage(o.usage); if (u) { addUsage(bucket.delta, u); bucket.hasTurnUsage = true; } }
  if (total) bucket.snap = accFromUsage(total);
  if (itemDone && isRecord(o.item) && o.item.type === 'agent_message') {
    const text = typeof o.item.text === 'string' ? o.item.text.trim() : textFromParts(o.item.content);
    if (text) bucket.primary.push(text);
  }
  return true;
}

function absorbGemini(o: Record<string, unknown>, bucket: Bucket): boolean {
  const models = isRecord(o.stats) && isRecord(o.stats.models) ? o.stats.models : null;
  const meta = isRecord(o.usageMetadata);
  const stream = o.type === 'message' && (o.role === 'assistant' || o.role === 'model') && typeof o.content === 'string' && !isRecord(o.message);
  if (!models && !meta && !stream) return false;
  bucket.events++;
  if (models) {
    const acc = newAcc();
    for (const m of Object.values(models)) if (isRecord(m) && isRecord(m.tokens)) { addNum(acc.input, nonNegInt(m.tokens.prompt)); addNum(acc.output, nonNegInt(m.tokens.candidates)); addNum(acc.cache, nonNegInt(m.tokens.cached)); }
    const u = accToUsage(acc); if (u) addUsage(bucket.delta, u);
  } else if (meta && isRecord(o.usageMetadata)) {
    const u = mkUsage(nonNegInt(o.usageMetadata.promptTokenCount), nonNegInt(o.usageMetadata.candidatesTokenCount), nonNegInt(o.usageMetadata.cachedContentTokenCount));
    if (u) addUsage(bucket.delta, u);
  }
  if (typeof o.response === 'string') pushPiece(bucket.primary, o.response);
  else if (Array.isArray(o.candidates)) {
    const bits = o.candidates.map((c) => isRecord(c) && isRecord(c.content) ? textFromParts(c.content.parts) : null).filter((x): x is string => Boolean(x));
    if (bits.length) bucket.primary.push(bits.join('\n'));
    else if (stream && typeof o.content === 'string') pushPiece(bucket.secondary, o.content);
  } else if (stream && typeof o.content === 'string') pushPiece(bucket.secondary, o.content);
  return true;
}

const detailCached = (v: unknown): number | null => isRecord(v) ? nonNegInt(v.cached_tokens) : null;
const openAIUsage = (u: unknown): CliTokenUsage | null => isRecord(u)
  ? mkUsage(nonNegInt(u.prompt_tokens) ?? nonNegInt(u.input_tokens), nonNegInt(u.completion_tokens) ?? nonNegInt(u.output_tokens), nonNegInt(u.cache_read_tokens) ?? detailCached(u.prompt_tokens_details) ?? detailCached(u.input_tokens_details) ?? nonNegInt(u.cached_tokens)) : null;

const hasGrokSpend = (o: Record<string, unknown>): boolean => isRecord(o.usage)
  && ['cache_read_input_tokens', 'cache_creation_input_tokens', 'reasoning_tokens', 'input_tokens', 'output_tokens'].some((k) => hasOwn(o.usage as Record<string, unknown>, k));

function isGrokNative(o: Record<string, unknown>): boolean {
  if (typeof o.type === 'string' || Array.isArray(o.choices) || Array.isArray(o.output)) return false;
  if (o.object === 'chat.completion' || o.object === 'chat.completion.chunk' || o.object === 'response') return false;
  const hasId = typeof o.sessionId === 'string' || typeof o.requestId === 'string', hasStop = typeof o.stopReason === 'string';
  const incomplete = o.usage_is_incomplete === true, hasText = typeof o.text === 'string', spend = hasGrokSpend(o) || isRecord(o.modelUsage);
  return (hasText && (spend || hasStop || hasId || incomplete)) || ((hasId || hasStop) && (spend || incomplete || (hasId && hasStop))) || (incomplete && (hasText || spend || hasId || hasStop));
}

function applyGrokFinal(bucket: Bucket, o: Record<string, unknown>): void {
  const chosen = isRecord(o.usage) ? (claudeUsage(o.usage) ?? openAIUsage(o.usage)) : claudeModelUsage(o.modelUsage);
  if (!chosen) return;
  if (!bucket.snap) bucket.snap = accFromUsage(chosen); else addUsage(bucket.snap, chosen);
  bucket.finalSnap = true;
}

function absorbGrok(o: Record<string, unknown>, bucket: Bucket): boolean {
  if (o.type === 'text' && typeof o.data === 'string' && !isRecord(o.message)) { bucket.events++; if (o.data.length > 0) bucket.secondary.push(o.data); return true; }
  if (o.type === 'thought' && typeof o.data === 'string') { bucket.events++; return true; }
  if (o.type === 'usage' && isRecord(o.usage) && (hasOwn(o.usage, 'cache_read_input_tokens') || hasOwn(o.usage, 'reasoning_tokens') || typeof o.messageId === 'string' || typeof o.signature === 'string')) {
    bucket.events++; const u = claudeUsage(o.usage) ?? openAIUsage(o.usage); if (u) addUsage(bucket.delta, u); return true;
  }
  if (o.type === 'end' && (typeof o.sessionId === 'string' || typeof o.requestId === 'string' || typeof o.stopReason === 'string' || isRecord(o.modelUsage) || hasGrokSpend(o))) {
    bucket.events++; applyGrokFinal(bucket, o); return true;
  }
  if ((o.type === 'error' && (typeof o.text === 'string' || hasGrokSpend(o) || isRecord(o.modelUsage))) || isGrokNative(o)) {
    bucket.events++; if (typeof o.text === 'string') pushPiece(bucket.primary, o.text); applyGrokFinal(bucket, o); return true;
  }
  return false;
}

function absorbOpenAI(o: Record<string, unknown>, bucket: Bucket): boolean {
  const ok = o.object === 'chat.completion' || o.object === 'chat.completion.chunk' || o.object === 'response' || Array.isArray(o.choices)
    || (Array.isArray(o.output) && (isRecord(o.usage) || o.object === 'response'))
    || (isRecord(o.usage) && ['prompt_tokens', 'completion_tokens', 'prompt_tokens_details', 'input_tokens_details'].some((k) => hasOwn(o.usage as Record<string, unknown>, k)));
  if (!ok) return false;
  bucket.events++;
  const u = openAIUsage(o.usage); if (u) addUsage(bucket.delta, u);
  const finals: string[] = [], deltas: string[] = [];
  if (Array.isArray(o.output)) {
    for (const item of o.output) if (isRecord(item)) { const t = textFromParts(item.content) ?? (typeof item.text === 'string' ? item.text.trim() : null); if (t) finals.push(t); }
  }
  if (!finals.length && Array.isArray(o.choices)) {
    for (const c of o.choices) if (isRecord(c)) {
      if (isRecord(c.message)) { const t = textFromParts(c.message.content); if (t) finals.push(t); }
      else if (typeof c.text === 'string') pushPiece(finals, c.text);
      if (isRecord(c.delta) && typeof c.delta.content === 'string' && c.delta.content.length > 0) deltas.push(c.delta.content);
    }
  }
  if (!finals.length && typeof o.output_text === 'string') pushPiece(finals, o.output_text);
  if (!finals.length && typeof o.response === 'string') pushPiece(finals, o.response);
  bucket.primary.push(...finals); bucket.secondary.push(...deltas);
  return true;
}

const GEN_KEYS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cached_tokens', 'cacheRead', 'cacheWrite', 'totalTokens'];
function genericTokenUsage(src: Record<string, unknown>): CliTokenUsage | null {
  const pi = hasOwn(src, 'cacheRead') || hasOwn(src, 'cacheWrite') || hasOwn(src, 'totalTokens');
  return mkUsage(
    nonNegInt(src.input_tokens) ?? nonNegInt(src.inputTokens) ?? (pi ? nonNegInt(src.input) : null),
    nonNegInt(src.output_tokens) ?? nonNegInt(src.outputTokens) ?? (pi ? nonNegInt(src.output) : null),
    nonNegInt(src.cache_read_tokens) ?? nonNegInt(src.cacheReadTokens) ?? nonNegInt(src.cache_read_input_tokens) ?? nonNegInt(src.cached_tokens) ?? (pi ? nonNegInt(src.cacheRead) : null),
  );
}

const ASSISTANT_ROLES = new Set(['assistant', 'model']);
/** Rows tagged with one of these carry tool output or another speaker: never assistant prose. */
const NON_ASSISTANT_ROLES = new Set(['user', 'system', 'tool', 'function', 'developer']);
const TOOL_CALL_KEYS = ['tool_call_id', 'tool_use_id', 'toolCallId', 'call_id'];

/** Type-less assistant envelope: `message.role` (or a top-level `role`) must name the assistant. */
function typelessAssistant(o: Record<string, unknown>): { body: Record<string, unknown>; text: string | null } | null {
  const msg = isRecord(o.message) ? o.message : o;
  const role = msg.role;
  if (typeof role !== 'string' || !ASSISTANT_ROLES.has(role)) return null;
  if (TOOL_CALL_KEYS.some((k) => hasOwn(o, k) || hasOwn(msg, k))) return null;
  return { body: msg, text: textFromParts(msg.content) };
}

function absorbGeneric(o: Record<string, unknown>, bucket: Bucket): boolean {
  if (o.type === 'message' && isRecord(o.message)) {
    bucket.events++;
    if (o.message.role === 'assistant') {
      const u = isRecord(o.message.usage) ? genericTokenUsage(o.message.usage) : null;
      if (u) addUsage(bucket.delta, u);
      const t = textFromParts(o.message.content); if (t) bucket.primary.push(t);
    }
    return true;
  }
  if (o.type === 'session' && (typeof o.id === 'string' || typeof o.version === 'number')) { bucket.events++; return true; }
  if (o.type === undefined) {
    const body = typeof o.output === 'string' ? o.output : typeof o.response === 'string' ? o.response : null;
    // Type-less assistant message (`{ message: { role: "assistant", content } }` or `{ role: "assistant", content }`).
    const assistant = typelessAssistant(o);
    if (assistant) {
      bucket.events++;
      const u = isRecord(assistant.body.usage) ? genericTokenUsage(assistant.body.usage) : null;
      if (u) addUsage(bucket.delta, u);
      // A flat assistant row without content parts reads its top-level `output` / `response` string.
      const t = assistant.text ?? (assistant.body === o ? body : null);
      if (t) pushPiece(bucket.primary, t);
      return true;
    }
    // Bare envelope `{ output | response: "<assistant text>" }`. Tool rows and other speakers are skipped
    // (and never count as events) so they cannot tip format detection or leak into assistant_text.
    if (body !== null && !isRecord(o.message) && !(typeof o.role === 'string' && NON_ASSISTANT_ROLES.has(o.role)) && !TOOL_CALL_KEYS.some((k) => hasOwn(o, k))) {
      bucket.events++;
      const u = isRecord(o.usage) ? genericTokenUsage(o.usage) : null;
      if (u) addUsage(bucket.delta, u);
      pushPiece(bucket.primary, body);
      return true;
    }
  }
  const src = isRecord(o.usage) ? o.usage : o;
  if (!isRecord(o.usage) && !GEN_KEYS.some((k) => hasOwn(o, k))) return false;
  bucket.events++;
  if (GEN_KEYS.some((k) => hasOwn(src, k))) { const u = genericTokenUsage(src); if (u) addUsage(bucket.delta, u); }
  return true;
}

function hintFormat(hint?: CliUsageHint): NamedFormat | null {
  if (!hint) return null;
  for (const word of `${hint.cli ?? ''} ${hint.family ?? ''}`.toLowerCase().split(/[^a-z0-9_+]+/).filter(Boolean)) {
    if (word.startsWith('claude') || word === 'anthropic') return 'claude';
    if (word.startsWith('codex')) return 'codex';
    if (word.startsWith('gemini') || word === 'google') return 'gemini';
    if (word.startsWith('grok') || word === 'xai' || word === 'openai' || word === 'openai_compat' || word.startsWith('gpt')) return 'openai_compat';
    if (word === 'pi' || word === 'generic') return 'generic';
  }
  return null;
}

export function extractCliUsage(rawText: string, hint?: CliUsageHint): CliUsageExtract {
  if (typeof rawText !== 'string' || rawText.length === 0) return { usage: null, assistant_text: null, format: 'unknown' };
  const bags: Bags = { claude: newBucket('\n'), codex: newBucket('\n'), gemini: newBucket('\n'), openai_compat: newBucket(''), generic: newBucket('\n') };
  const absorb = (o: Record<string, unknown>) => {
    if (!(absorbCodex(o, bags.codex) || absorbGemini(o, bags.gemini) || absorbGrok(o, bags.openai_compat) || absorbClaude(o, bags.claude) || absorbOpenAI(o, bags.openai_compat))) absorbGeneric(o, bags.generic);
  };
  for (const v of collectJsonValues(rawText)) {
    if (Array.isArray(v)) { for (const item of v) if (isRecord(item)) absorb(item); }
    else if (isRecord(v)) absorb(v);
  }
  const order: Array<{ name: NamedFormat; kind: UsageKind }> = [{ name: 'claude', kind: 'claude' }, { name: 'codex', kind: 'codex' }, { name: 'gemini', kind: 'sum' }, { name: 'openai_compat', kind: 'sum' }, { name: 'generic', kind: 'sum' }];
  let best = order[0]!, bestN = 0;
  for (const item of order) { const n = bags[item.name].events; if (n > bestN) { best = item; bestN = n; } }
  if (bestN === 0) return { usage: null, assistant_text: null, format: 'unknown' };
  const hinted = hintFormat(hint);
  let picked = best, bucket = bags[best.name];
  if (best.name === 'generic' && hinted && hinted !== 'generic') return { usage: meaningful(bucket.delta) ? accToUsage(bucket.delta) : (bucket.snap ? accToUsage(bucket.snap) : null), assistant_text: joinText(bucket), format: hinted };
  if (hinted && hinted !== best.name && bags[hinted].events === bestN) { const hit = order.find((x) => x.name === hinted); if (hit) { picked = hit; bucket = bags[hit.name]; } }
  const usage = bucket.finalSnap && bucket.snap && meaningful(bucket.snap) ? accToUsage(bucket.snap)
    : picked.kind === 'codex' ? (bucket.hasTurnUsage ? accToUsage(bucket.delta) : (bucket.snap ? accToUsage(bucket.snap) : null))
    : picked.kind === 'claude' ? (bucket.snap && meaningful(bucket.snap) ? accToUsage(bucket.snap) : accToUsage(bucket.delta))
    : meaningful(bucket.delta) ? accToUsage(bucket.delta) : (bucket.snap ? accToUsage(bucket.snap) : null);
  return { usage, assistant_text: joinText(bucket), format: picked.name };
}
