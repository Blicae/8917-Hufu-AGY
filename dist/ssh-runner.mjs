#!/usr/bin/env node

// src/ssh-runner.ts
import { spawn } from "node:child_process";
import fs8 from "node:fs";
import path9 from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// src/env.ts
var PEM_RE = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g;
var PLAIN_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/g;
var DASH_TOKEN_RE = /(?<![A-Za-z0-9_-])(?:glpat-[A-Za-z0-9\-_]{16,}|gldt-[A-Za-z0-9\-_]{16,}|glrt-[A-Za-z0-9\-_]{16,}|sk-[A-Za-z0-9\-_]{20,}|xox[baprs]-[A-Za-z0-9\-]{16,}|AIza[0-9A-Za-z\-_]{35})(?![A-Za-z0-9_-])/g;
var ciRe = (w) => [...w].map((c) => /[A-Z]/.test(c) ? `[${c}${c.toLowerCase()}]` : c).join("");
var BEARER_CI = ciRe("BEARER");
var KV_NAMES_CI = ["TOKEN", "SECRET", "PASSWORD", "API_KEY", "PRIVATE_KEY", "CREDENTIAL"].map(ciRe).join("|");
var NO_NEWLINE_RE = /(?:\\ No newline at end of file)/;
var CODE_KW_GUARD = "(?!(?:continue|abstract|debugger|function|interface|namespace|protected|implements|instanceof|arguments|package|private|default|extends|finally)(?=[ \\t]*(?:\\r?\\n|$)))";
var PURE_LINE_TOK = `${CODE_KW_GUARD}(?:[A-Za-z0-9._~/][A-Za-z0-9._~+/-]{7,}|(?<=[ \\t])[A-Za-z0-9._~+/-]{8,})={0,2}(?=[ \\t]*(?:\\r?\\n|$))`;
var KV_LINE_TOK = `${CODE_KW_GUARD}(?:[A-Za-z0-9._~/][^\\s'",}\\]\\\`\\\\=]*|(?<=[ \\t])[^\\s'",}\\]\\\`\\\\=]+)={0,2}(?=[ \\t]*(?:\\r?\\n|$))`;
var WRAP_CONT = `(?:\\\\[ \\t]*(?:\\r?\\n${NO_NEWLINE_RE.source})?\\r?\\n[+\\- ]?[ \\t]*[A-Za-z0-9._~+/-]+={0,2}|(?:\\r?\\n${NO_NEWLINE_RE.source})?\\r?\\n[+\\- ]?[ \\t]*${PURE_LINE_TOK})`;
var BEARER_HEAD = `(?:[ \\t]*\\\\[ \\t]*(?:\\r?\\n${NO_NEWLINE_RE.source})?\\r?\\n[+\\- ]?[ \\t]*|[ \\t]+)`;
var MULTILINE_BEARER_RE = new RegExp(`(?<![A-Za-z0-9_])(?<![^\\r\\n]-)${BEARER_CI}((?:${BEARER_HEAD}[A-Za-z0-9\\-._~+/]{24,}={0,2}|(?:\\r?\\n${NO_NEWLINE_RE.source})?\\r?\\n[+\\- ]?[ \\t]*[A-Za-z0-9\\-._~+/]{24,}={0,2}(?=[ \\t]*(?:\\r?\\n|$)))(?:${WRAP_CONT})*)(?![A-Za-z0-9\\-._~+/=])`, "g");
var INLINE_BEARER_RE = new RegExp(`(?<![A-Za-z0-9_])(?<![^\\r\\n]-)${BEARER_CI}((?:${BEARER_HEAD}[A-Za-z0-9\\-._~+/]{8,}={0,2}|(?:\\r?\\n${NO_NEWLINE_RE.source})?\\r?\\n[+\\- ]?[ \\t]*${PURE_LINE_TOK})(?:${WRAP_CONT})*)(?![A-Za-z0-9\\-._~+/=])`, "g");
var Q_LINE_VAL = `"(?:\\\\.|[^"\\\\\\r\\n])*"?|'(?:\\\\.|[^'\\\\\\r\\n])*'?`;
var KV_VAL_CORE = `${Q_LINE_VAL}|(?:\\[REDACTED_SECRET\\][^\\s'",}\\]\\\`\\\\]*|[^\\s'",}\\]\\\`\\\\]+)(?:\\\\(?![ \\t]*\\r?\\n)[^\\s'",}\\]\\\`\\\\]*)*(?:${WRAP_CONT})*`;
var KV_NEXT_LINE = `(?:\\\\[ \\t]*)?(?:\\r?\\n${NO_NEWLINE_RE.source})?\\r?\\n[+\\- ]?[ \\t]*(?:${Q_LINE_VAL}|${KV_LINE_TOK})(?:${WRAP_CONT})*`;
var INLINE_KV_RE = new RegExp(`(?<![A-Za-z0-9_])(["']?[A-Za-z0-9_]*(?:${KV_NAMES_CI})["']?[ \\t]*[:=][ \\t]*)(${KV_VAL_CORE}|${KV_NEXT_LINE})`, "g");
var SENSITIVE_ARG_NAME = "password|pass|passwd|pwd|token|secret|api[-_]?key|private[-_]?key|credential|auth(?:[-_]?token)?";
var SENSITIVE_ARG_FLAG_RE = new RegExp(`^--?(?:${SENSITIVE_ARG_NAME})$`, "i");
var SENSITIVE_ARG_TEXT_RE = new RegExp(`(^|\\s)(--?(?:${SENSITIVE_ARG_NAME})(?:=|\\s+))(?:${Q_LINE_VAL}|[^\\s]+)`, "gi");
var lineStartChar = (text, offset) => offset === 0 ? text[0] ?? "" : text[text.lastIndexOf("\n", offset - 1) + 1] ?? "";
var splitOppositeDiff = (val, startChar) => {
  const m = startChar === "-" ? /\r?\n\+/.exec(val) : startChar === "+" ? /\r?\n-/.exec(val) : null;
  return m ? { head: val.slice(0, m.index), tail: val.slice(m.index) } : { head: val, tail: "" };
};
function redactSecrets(text) {
  let redacted = false;
  const mark = () => {
    redacted = true;
    return "[REDACTED_SECRET]";
  };
  const out = text.replace(PEM_RE, mark).replace(MULTILINE_BEARER_RE, (full, body, offset, src) => {
    const { head, tail } = splitOppositeDiff(body, lineStartChar(src, offset));
    if (!head.trim()) return full;
    redacted = true;
    return `Bearer [REDACTED_SECRET]${tail}`;
  }).replace(PLAIN_TOKEN_RE, mark).replace(DASH_TOKEN_RE, mark);
  return { text: out, redacted };
}
function redactInlineDiff(text) {
  return text.replace(PEM_RE, "[REDACTED_SECRET]").replace(INLINE_BEARER_RE, (full, body, offset, src) => {
    const { head, tail } = splitOppositeDiff(body, lineStartChar(src, offset));
    return head.trim() ? `Bearer [REDACTED_SECRET]${tail}` : full;
  }).replace(INLINE_KV_RE, (full, prefix, val, offset, src) => {
    const { head, tail } = splitOppositeDiff(val, lineStartChar(src, offset));
    const trimmed = head.trim();
    if (!trimmed) return full;
    if (trimmed[0] === '"' || trimmed[0] === "'") {
      const closed = trimmed.length >= 2 && trimmed[trimmed.length - 1] === trimmed[0];
      return `${prefix}${trimmed[0]}[REDACTED_SECRET]${closed ? trimmed[0] : ""}${tail}`;
    }
    return `${prefix}[REDACTED_SECRET]${tail}`;
  }).replace(PLAIN_TOKEN_RE, "[REDACTED_SECRET]").replace(DASH_TOKEN_RE, "[REDACTED_SECRET]");
}

// src/runner-shared.ts
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
var CODEX_REVIEW_ARGS_POSIX = ["exec", "--sandbox", "read-only", "--ephemeral", "-"];
var CODEX_REVIEW_ARGS_WINDOWS = ["exec", "--ephemeral", "-"];
var PRESETS = {
  claude: { command: "claude", args: ["-p", "--output-format", "text", "--dangerously-skip-permissions"], review_args: ["-p", "--output-format", "text", "--permission-mode", "plan"], family: "claude", prompt_mode: "stdin" },
  codex: { command: "codex", args: ["exec", "--dangerously-bypass-approvals-and-sandbox", "--ephemeral", "-"], review_args: [...CODEX_REVIEW_ARGS_POSIX], review_diff_mode: "inline", family: "openai", prompt_mode: "stdin" },
  gemini: { command: "gemini", args: ["--yolo"], review_args: [], review_diff_mode: "inline", family: "gemini", prompt_mode: "stdin" },
  grok: { command: "grok", args: ["--prompt-file", "{prompt_file}", "--cwd", "{worktree}", "--no-memory", "--no-subagents", "--disable-web-search", "--always-approve"], review_args: ["--prompt-file", "{prompt_file}", "--cwd", "{worktree}", "--no-memory", "--no-subagents", "--disable-web-search", "--tools", "Read,Grep,Glob", "--disallowed-tools", "Write,Edit,Bash", "--always-approve"], family: "grok", prompt_mode: "file" },
  pi: { command: "pi", args: ["-p", "--no-session", "--no-mcp", "--no-skills", "--no-approve", "@{prompt_file}"], review_args: ["-p", "--no-session", "--no-mcp", "--no-skills", "--no-approve", "--tools", "read,grep,find,ls", "@{prompt_file}"], family: "pi", prompt_mode: "file" }
};
var CODEX_PRESET_WINDOWS = { ...PRESETS.codex, review_args: [...CODEX_REVIEW_ARGS_WINDOWS] };
function executorPreset(executor, platform) {
  const name = executor.toLowerCase();
  if (!Object.hasOwn(PRESETS, name)) return null;
  return name === "codex" && platform === "win32" ? CODEX_PRESET_WINDOWS : PRESETS[name];
}
var QUOTA_RE = /\b429\b|rate[-_ ]?limit|quota exceeded|too many requests|usage limit/i;
var QUOTA_TAIL_CHARS = 2048;
var DIFF_LINE_RE = /^(?:diff --git\b|index [0-9a-f]{7,}|@@ |\\ No newline at end of file|--- |\+\+\+ |[+-]{3}\s|[+-])/;
var ASSERT_LINE_RE = /^(?:not ok\b|ok \d+\b|#|AssertionError\b|assert(?:ion)?(?:[.:\s]|$)|Expected\b|Received\b|actual:|expected:|operator:|Traceback\b|FAILED\b|pytest\b|vitest\b|jest\b)/i;
var CLI_HEAD_RE = /^(?:fatal|error|exception|api error|http error)\b|^(?:HTTP\/\d+(?:\.\d+)?\s+429\b|HTTP\s+429\b|429\b)|^(?:quota exceeded|too many requests|usage limit(?: reached)?|rate[-_ ]?limit(?: exceeded)?)[.!]?$/i;
function protocolQuota(line) {
  if (!line.startsWith("{") || !line.endsWith("}")) return false;
  try {
    const obj = JSON.parse(line);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
    const rec = obj, err = rec.error;
    const errObj = err && typeof err === "object" && !Array.isArray(err) ? err : null;
    const status = rec.status ?? rec.status_code ?? rec.code ?? errObj?.status ?? errObj?.code ?? errObj?.status_code;
    return Boolean(rec.type === "error" || rec.is_error === true || err != null || status === 429 || status === "429") && QUOTA_RE.test(line);
  } catch {
    return false;
  }
}
function quotaFromStderrTail(stderr) {
  if (!stderr) return false;
  let tail = stderr.length > QUOTA_TAIL_CHARS ? stderr.slice(-QUOTA_TAIL_CHARS) : stderr;
  if (stderr.length > QUOTA_TAIL_CHARS) {
    const nl = tail.indexOf("\n");
    if (nl >= 0) tail = tail.slice(nl + 1);
  }
  const kept = tail.split(/\r?\n/).filter((raw) => raw && raw[0] !== " " && raw[0] !== "	" && raw.trim() && !DIFF_LINE_RE.test(raw.trim()) && !ASSERT_LINE_RE.test(raw.trim())).map((r) => r.trim());
  for (let i = kept.length - 1; i >= 0; i--) {
    const ln = kept[i];
    if (ln.startsWith("{") && ln.endsWith("}")) {
      if (protocolQuota(ln)) return true;
      break;
    }
  }
  return kept.some((ln) => CLI_HEAD_RE.test(ln) && QUOTA_RE.test(ln));
}
var WRAPPED_REDACTION = /(["'])\[REDACTED_SECRET\](?:\r?\n(?![+-])[ \t]*[A-Za-z0-9._~+/-]+={0,2})+\1(?=[ \t]*(?:[,}\]\r\n]|$))/g;
function redactRunnerText(text) {
  const joined = redactInlineDiff(text).replace(WRAPPED_REDACTION, "$1[REDACTED_SECRET]$1");
  return redactSecrets(joined).text;
}
var compactRunnerSignatures = (text) => text.replace(/("(?:signature|thinkingSignature)"\s*:\s*)"[A-Za-z0-9+/_=-]{256,}"/g, '$1""');
var RUNNER_SUMMARY_MAX = 2400;
var RAW_TAIL_MAX = 1200;
function tailSummary(text, redact = redactRunnerText, maxChars = RAW_TAIL_MAX) {
  let slice = text.length > 8192 ? text.slice(-8192) : text;
  if (text.length > 8192) {
    const nl = slice.indexOf("\n");
    slice = nl >= 0 && nl < 4096 ? slice.slice(nl + 1) : text.slice(-4096);
  }
  const clean = redact(slice).trim();
  return clean.length > maxChars ? clean.slice(-maxChars) : clean;
}
function runnerResultSummary(cleanAssistantText, output, stderr, exitCode) {
  const fallback = exitCode !== 0 && stderr.trim() || output;
  return tailSummary(cleanAssistantText, redactRunnerText, RUNNER_SUMMARY_MAX) || tailSummary(compactRunnerSignatures(fallback)) || (exitCode === 0 ? "completed" : `exit ${exitCode ?? "error"}`);
}
var textField = (v) => typeof v === "string" ? v.trim() : "";
var resolvedThinking = (reqTh, specTh, hostTh) => textField(reqTh) || textField(specTh) || textField(hostTh);
function modelFromArgs(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--") break;
    if ((a === "--model" || a === "-m") && args[i + 1]) {
      const next = args[i + 1].trim();
      if (next && !next.startsWith("-") && !next.includes("{")) return next;
    }
    const inline = /^--model=(.*)$/.exec(a)?.[1]?.trim() ?? "";
    if (inline && !inline.includes("{")) return inline;
  }
  return "";
}
var hasModelFlag = (args) => {
  for (const a of args) {
    if (a === "--") break;
    if (a === "--model" || a === "-m" || a.startsWith("--model=")) return true;
  }
  return false;
};
var launchedModel = (args, raw, specModel) => modelFromArgs(args) || (specModel && raw.some((x) => x.includes("{model}")) ? specModel : "");
function thinkingFromArgs(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--") break;
    if ((a === "--effort" || a === "--reasoning-effort" || a === "--thinking") && args[i + 1]) {
      const next = args[i + 1].trim();
      if (next && !next.startsWith("-") && !next.includes("{")) return next;
    }
    const inline = /^--(?:effort|reasoning-effort|thinking)=(.*)$/.exec(a)?.[1]?.trim() ?? "";
    if (inline && !inline.includes("{")) return inline;
    if ((a === "-c" || a === "--config") && args[i + 1]) {
      const m = /^model_reasoning_effort\s*=\s*["']?([^"'\s]+)["']?$/i.exec(args[i + 1].trim());
      if (m?.[1] && !m[1].includes("{")) return m[1];
    }
  }
  return "";
}
function addModelFlag(args, raw, specModel) {
  if (specModel && !raw.some((x) => x.includes("{model}")) && !hasModelFlag(args)) {
    const pos = args.findIndex((a, i) => a === "--" || a === "-" && i === args.length - 1);
    args.splice(pos >= 0 ? pos : args.length, 0, "--model", specModel);
  }
}
var diffCap = (spec) => {
  const raw = Number(spec.review_diff_max_bytes);
  return Number.isFinite(raw) ? Math.min(524288, Math.max(1024, Math.floor(raw))) : 122880;
};
function formatInlinePrompt(prompt, stat, diff, range, capBytes, redact = redactInlineDiff) {
  const fence = "```", blocks = [], safeStat = redact(stat.trim());
  if (safeStat) blocks.push(`### diff --stat
${fence}text
${safeStat.slice(0, 4e3)}
${fence}`);
  let safeDiff = redact(diff);
  const buf = Buffer.from(safeDiff, "utf8");
  if (buf.length > capBytes) {
    let end = Math.min(capBytes, buf.length);
    while (end > 0 && end < buf.length && (buf[end] & 192) === 128) end -= 1;
    safeDiff = `${buf.subarray(0, end).toString("utf8")}
... [diff truncated at ${capBytes} bytes]`;
  }
  blocks.push(safeDiff.trim() ? `### diff
${fence}diff
${safeDiff.trim()}
${fence}` : `(empty diff for ${range})`);
  return `${redact(prompt).trimEnd()}

## Inline Diff (read-only reference)

${blocks.join("\n\n")}
`;
}
function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tmp, JSON.stringify(data), { encoding: "utf8", mode: 384 });
  try {
    fs.chmodSync(tmp, 384);
  } catch {
  }
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 384);
  } catch {
  }
}
var readJson = (file) => {
  try {
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  } catch {
    return null;
  }
};
var envJson = (key) => {
  const raw = process.env[key];
  if (!raw) return void 0;
  try {
    return JSON.parse(raw);
  } catch {
    return void 0;
  }
};
function parseVerdict(text) {
  const last = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1);
  if (!last) return { verdict: "ask", verdict_invalid: true };
  const m = last.match(/^VERDICT:\s*(PASS|FAIL|ASK)\s*$/i);
  if (m?.[1]) return { verdict: m[1].toLowerCase(), verdict_invalid: false };
  try {
    const obj = JSON.parse(last);
    if (obj && (obj.verdict === "pass" || obj.verdict === "fail" || obj.verdict === "ask")) return { verdict: obj.verdict, verdict_invalid: false };
  } catch {
  }
  return { verdict: "ask", verdict_invalid: true };
}

// src/remote-finalize.ts
import fs4 from "node:fs";
import path4 from "node:path";

// src/token-ledger.ts
import fs3 from "node:fs";
import path3 from "node:path";

// src/cli-usage.ts
var isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var hasOwn = (obj, key) => Object.hasOwn(obj, key);
var nonNegInt = (v) => {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
  const n = Math.floor(v);
  return Number.isSafeInteger(n) ? n : null;
};
var newAcc = () => ({ input: { sum: 0, seen: false }, output: { sum: 0, seen: false }, cache: { sum: 0, seen: false } });
var addNum = (slot, n) => {
  if (n !== null && Number.isSafeInteger(slot.sum + n)) {
    slot.seen = true;
    slot.sum += n;
  }
};
var addUsage = (acc, u) => {
  addNum(acc.input, u.input_tokens);
  addNum(acc.output, u.output_tokens);
  addNum(acc.cache, u.cache_read_tokens);
};
var meaningful = (acc) => acc.input.seen || acc.output.seen || acc.cache.seen;
var accToUsage = (acc) => meaningful(acc) ? { input_tokens: acc.input.seen ? acc.input.sum : null, output_tokens: acc.output.seen ? acc.output.sum : null, cache_read_tokens: acc.cache.seen ? acc.cache.sum : null } : null;
var accFromUsage = (u) => {
  const acc = newAcc();
  addUsage(acc, u);
  return acc;
};
var newBucket = (secondarySep) => ({ events: 0, delta: newAcc(), snap: null, finalSnap: false, hasTurnUsage: false, primary: [], secondary: [], secondarySep });
var pushPiece = (list, text) => {
  const t = text.trim();
  if (t) list.push(t);
};
var mkUsage = (input, output, cache) => input === null && output === null && cache === null ? null : { input_tokens: input, output_tokens: output, cache_read_tokens: cache };
function textFromParts(content) {
  if (typeof content === "string") return content.trim() || null;
  if (!Array.isArray(content)) return null;
  let out = "", any = false;
  for (const part of content) {
    if (!isRecord(part) || part.type !== void 0 && part.type !== "text" && part.type !== "output_text" || typeof part.text !== "string") continue;
    out += part.text;
    any = true;
  }
  return any ? out.trim() || null : null;
}
var joinText = (b) => b.primary.length ? b.primary.join("\n").trim() || null : b.secondary.length ? b.secondary.join(b.secondarySep).trim() || null : null;
var isJsonStart = (t) => Boolean(t) && (t.charCodeAt(0) === 123 || t.charCodeAt(0) === 91);
function feed(state, chunk) {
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
    else if (c === 125 || c === 93) {
      if (--state.depth < 0) state.broken = true;
    }
  }
}
function stitch(lines, start) {
  const state = { depth: 0, inString: false, escape: false, broken: false };
  let text = lines[start] ?? "";
  feed(state, text);
  if (!state.broken && !state.inString && state.depth === 0 && text.trim().length > 0) return { closed: true, end: start, text };
  for (let j = start + 1; j < lines.length; j++) {
    const piece = `
${lines[j] ?? ""}`;
    text += piece;
    feed(state, piece);
    if (state.broken || state.depth < 0) return { closed: false, end: j, text };
    if (!state.inString && state.depth === 0) return { closed: true, end: j, text };
  }
  return { closed: false, end: Math.max(start, lines.length - 1), text };
}
function collectJsonValues(text) {
  const trimmed = text.trim();
  if (isJsonStart(trimmed)) {
    try {
      return [JSON.parse(trimmed)];
    } catch {
    }
  }
  const lines = text.split(/\r?\n/), values = [];
  let multiDisabled = false;
  for (let i = 0; i < lines.length; ) {
    const trim = (lines[i] ?? "").trim();
    if (!isJsonStart(trim)) {
      i++;
      continue;
    }
    try {
      values.push(JSON.parse(trim));
      i++;
      continue;
    } catch {
    }
    if (multiDisabled) {
      i++;
      continue;
    }
    const span = stitch(lines, i);
    if (!span.closed) {
      multiDisabled = true;
      i++;
      continue;
    }
    try {
      values.push(JSON.parse(span.text));
      i = span.end + 1;
    } catch {
      i++;
    }
  }
  return values;
}
var claudeUsage = (u) => isRecord(u) ? mkUsage(nonNegInt(u.input_tokens), nonNegInt(u.output_tokens), nonNegInt(u.cache_read_input_tokens) ?? nonNegInt(u.cache_read_tokens)) : null;
function claudeModelUsage(modelUsage) {
  if (!isRecord(modelUsage)) return null;
  const acc = newAcc();
  for (const m of Object.values(modelUsage)) {
    if (isRecord(m)) {
      addNum(acc.input, nonNegInt(m.inputTokens));
      addNum(acc.output, nonNegInt(m.outputTokens));
      addNum(acc.cache, nonNegInt(m.cacheReadInputTokens));
    }
  }
  return accToUsage(acc);
}
function absorbClaude(o, bucket) {
  const isAssistant = o.type === "assistant" && isRecord(o.message), isResult = o.type === "result";
  const hasClaudeUsage = isRecord(o.usage) && hasOwn(o.usage, "cache_read_input_tokens");
  const hasModelUsage = isRecord(o.modelUsage) && Object.keys(o.modelUsage).length > 0;
  if (!isAssistant && !isResult && !hasClaudeUsage && !hasModelUsage) return false;
  bucket.events++;
  if (isAssistant && isRecord(o.message)) {
    const usage2 = claudeUsage(o.message.usage);
    if (usage2) addUsage(bucket.delta, usage2);
    const text = textFromParts(o.message.content);
    if (text) bucket.secondary.push(text);
    return true;
  }
  if (typeof o.result === "string") pushPiece(bucket.primary, o.result);
  const usage = isRecord(o.usage) ? claudeUsage(o.usage) : claudeModelUsage(o.modelUsage);
  if (usage) bucket.snap = accFromUsage(usage);
  return true;
}
var codexUsage = (u) => isRecord(u) ? mkUsage(nonNegInt(u.input_tokens), nonNegInt(u.output_tokens), nonNegInt(u.cached_input_tokens)) : null;
function absorbCodex(o, bucket) {
  const turn = o.type === "turn.completed", itemDone = o.type === "item.completed" && isRecord(o.item);
  const carrier = isRecord(o.msg) ? o.msg : isRecord(o.payload) ? o.payload : null;
  const total = carrier && carrier.type === "token_count" && isRecord(carrier.info) && isRecord(carrier.info.total_token_usage) ? codexUsage(carrier.info.total_token_usage) : null;
  const bare = !turn && isRecord(o.usage) && hasOwn(o.usage, "cached_input_tokens");
  if (!turn && !itemDone && !total && !bare) return false;
  bucket.events++;
  if (turn || bare) {
    const u = codexUsage(o.usage);
    if (u) {
      addUsage(bucket.delta, u);
      bucket.hasTurnUsage = true;
    }
  }
  if (total) bucket.snap = accFromUsage(total);
  if (itemDone && isRecord(o.item) && o.item.type === "agent_message") {
    const text = typeof o.item.text === "string" ? o.item.text.trim() : textFromParts(o.item.content);
    if (text) bucket.primary.push(text);
  }
  return true;
}
function absorbGemini(o, bucket) {
  const models = isRecord(o.stats) && isRecord(o.stats.models) ? o.stats.models : null;
  const meta = isRecord(o.usageMetadata);
  const stream = o.type === "message" && (o.role === "assistant" || o.role === "model") && typeof o.content === "string" && !isRecord(o.message);
  if (!models && !meta && !stream) return false;
  bucket.events++;
  if (models) {
    const acc = newAcc();
    for (const m of Object.values(models)) if (isRecord(m) && isRecord(m.tokens)) {
      addNum(acc.input, nonNegInt(m.tokens.prompt));
      addNum(acc.output, nonNegInt(m.tokens.candidates));
      addNum(acc.cache, nonNegInt(m.tokens.cached));
    }
    const u = accToUsage(acc);
    if (u) addUsage(bucket.delta, u);
  } else if (meta && isRecord(o.usageMetadata)) {
    const u = mkUsage(nonNegInt(o.usageMetadata.promptTokenCount), nonNegInt(o.usageMetadata.candidatesTokenCount), nonNegInt(o.usageMetadata.cachedContentTokenCount));
    if (u) addUsage(bucket.delta, u);
  }
  if (typeof o.response === "string") pushPiece(bucket.primary, o.response);
  else if (Array.isArray(o.candidates)) {
    const bits = o.candidates.map((c) => isRecord(c) && isRecord(c.content) ? textFromParts(c.content.parts) : null).filter((x) => Boolean(x));
    if (bits.length) bucket.primary.push(bits.join("\n"));
    else if (stream && typeof o.content === "string") pushPiece(bucket.secondary, o.content);
  } else if (stream && typeof o.content === "string") pushPiece(bucket.secondary, o.content);
  return true;
}
var detailCached = (v) => isRecord(v) ? nonNegInt(v.cached_tokens) : null;
var openAIUsage = (u) => isRecord(u) ? mkUsage(nonNegInt(u.prompt_tokens) ?? nonNegInt(u.input_tokens), nonNegInt(u.completion_tokens) ?? nonNegInt(u.output_tokens), nonNegInt(u.cache_read_tokens) ?? detailCached(u.prompt_tokens_details) ?? detailCached(u.input_tokens_details) ?? nonNegInt(u.cached_tokens)) : null;
var hasGrokSpend = (o) => isRecord(o.usage) && ["cache_read_input_tokens", "cache_creation_input_tokens", "reasoning_tokens", "input_tokens", "output_tokens"].some((k) => hasOwn(o.usage, k));
function isGrokNative(o) {
  if (typeof o.type === "string" || Array.isArray(o.choices) || Array.isArray(o.output)) return false;
  if (o.object === "chat.completion" || o.object === "chat.completion.chunk" || o.object === "response") return false;
  const hasId = typeof o.sessionId === "string" || typeof o.requestId === "string", hasStop = typeof o.stopReason === "string";
  const incomplete = o.usage_is_incomplete === true, hasText = typeof o.text === "string", spend = hasGrokSpend(o) || isRecord(o.modelUsage);
  return hasText && (spend || hasStop || hasId || incomplete) || (hasId || hasStop) && (spend || incomplete || hasId && hasStop) || incomplete && (hasText || spend || hasId || hasStop);
}
function applyGrokFinal(bucket, o) {
  const chosen = isRecord(o.usage) ? claudeUsage(o.usage) ?? openAIUsage(o.usage) : claudeModelUsage(o.modelUsage);
  if (!chosen) return;
  if (!bucket.snap) bucket.snap = accFromUsage(chosen);
  else addUsage(bucket.snap, chosen);
  bucket.finalSnap = true;
}
function absorbGrok(o, bucket) {
  if (o.type === "text" && typeof o.data === "string" && !isRecord(o.message)) {
    bucket.events++;
    if (o.data.length > 0) bucket.secondary.push(o.data);
    return true;
  }
  if (o.type === "thought" && typeof o.data === "string") {
    bucket.events++;
    return true;
  }
  if (o.type === "usage" && isRecord(o.usage) && (hasOwn(o.usage, "cache_read_input_tokens") || hasOwn(o.usage, "reasoning_tokens") || typeof o.messageId === "string" || typeof o.signature === "string")) {
    bucket.events++;
    const u = claudeUsage(o.usage) ?? openAIUsage(o.usage);
    if (u) addUsage(bucket.delta, u);
    return true;
  }
  if (o.type === "end" && (typeof o.sessionId === "string" || typeof o.requestId === "string" || typeof o.stopReason === "string" || isRecord(o.modelUsage) || hasGrokSpend(o))) {
    bucket.events++;
    applyGrokFinal(bucket, o);
    return true;
  }
  if (o.type === "error" && (typeof o.text === "string" || hasGrokSpend(o) || isRecord(o.modelUsage)) || isGrokNative(o)) {
    bucket.events++;
    if (typeof o.text === "string") pushPiece(bucket.primary, o.text);
    applyGrokFinal(bucket, o);
    return true;
  }
  return false;
}
function absorbOpenAI(o, bucket) {
  const ok = o.object === "chat.completion" || o.object === "chat.completion.chunk" || o.object === "response" || Array.isArray(o.choices) || Array.isArray(o.output) && (isRecord(o.usage) || o.object === "response") || isRecord(o.usage) && ["prompt_tokens", "completion_tokens", "prompt_tokens_details", "input_tokens_details"].some((k) => hasOwn(o.usage, k));
  if (!ok) return false;
  bucket.events++;
  const u = openAIUsage(o.usage);
  if (u) addUsage(bucket.delta, u);
  const finals = [], deltas = [];
  if (Array.isArray(o.output)) {
    for (const item of o.output) if (isRecord(item)) {
      const t = textFromParts(item.content) ?? (typeof item.text === "string" ? item.text.trim() : null);
      if (t) finals.push(t);
    }
  }
  if (!finals.length && Array.isArray(o.choices)) {
    for (const c of o.choices) if (isRecord(c)) {
      if (isRecord(c.message)) {
        const t = textFromParts(c.message.content);
        if (t) finals.push(t);
      } else if (typeof c.text === "string") pushPiece(finals, c.text);
      if (isRecord(c.delta) && typeof c.delta.content === "string" && c.delta.content.length > 0) deltas.push(c.delta.content);
    }
  }
  if (!finals.length && typeof o.output_text === "string") pushPiece(finals, o.output_text);
  if (!finals.length && typeof o.response === "string") pushPiece(finals, o.response);
  bucket.primary.push(...finals);
  bucket.secondary.push(...deltas);
  return true;
}
var GEN_KEYS = ["input_tokens", "output_tokens", "cache_read_tokens", "inputTokens", "outputTokens", "cacheReadTokens", "cached_tokens", "cacheRead", "cacheWrite", "totalTokens"];
function genericTokenUsage(src) {
  const pi = hasOwn(src, "cacheRead") || hasOwn(src, "cacheWrite") || hasOwn(src, "totalTokens");
  return mkUsage(
    nonNegInt(src.input_tokens) ?? nonNegInt(src.inputTokens) ?? (pi ? nonNegInt(src.input) : null),
    nonNegInt(src.output_tokens) ?? nonNegInt(src.outputTokens) ?? (pi ? nonNegInt(src.output) : null),
    nonNegInt(src.cache_read_tokens) ?? nonNegInt(src.cacheReadTokens) ?? nonNegInt(src.cache_read_input_tokens) ?? nonNegInt(src.cached_tokens) ?? (pi ? nonNegInt(src.cacheRead) : null)
  );
}
var ASSISTANT_ROLES = /* @__PURE__ */ new Set(["assistant", "model"]);
var NON_ASSISTANT_ROLES = /* @__PURE__ */ new Set(["user", "system", "tool", "function", "developer"]);
var TOOL_CALL_KEYS = ["tool_call_id", "tool_use_id", "toolCallId", "call_id"];
function typelessAssistant(o) {
  const msg = isRecord(o.message) ? o.message : o;
  const role = msg.role;
  if (typeof role !== "string" || !ASSISTANT_ROLES.has(role)) return null;
  if (TOOL_CALL_KEYS.some((k) => hasOwn(o, k) || hasOwn(msg, k))) return null;
  return { body: msg, text: textFromParts(msg.content) };
}
function absorbGeneric(o, bucket) {
  if (o.type === "message" && isRecord(o.message)) {
    bucket.events++;
    if (o.message.role === "assistant") {
      const u = isRecord(o.message.usage) ? genericTokenUsage(o.message.usage) : null;
      if (u) addUsage(bucket.delta, u);
      const t = textFromParts(o.message.content);
      if (t) bucket.primary.push(t);
    }
    return true;
  }
  if (o.type === "session" && (typeof o.id === "string" || typeof o.version === "number")) {
    bucket.events++;
    return true;
  }
  if (o.type === void 0) {
    const body = typeof o.output === "string" ? o.output : typeof o.response === "string" ? o.response : null;
    const assistant = typelessAssistant(o);
    if (assistant) {
      bucket.events++;
      const u = isRecord(assistant.body.usage) ? genericTokenUsage(assistant.body.usage) : null;
      if (u) addUsage(bucket.delta, u);
      const t = assistant.text ?? (assistant.body === o ? body : null);
      if (t) pushPiece(bucket.primary, t);
      return true;
    }
    if (body !== null && !isRecord(o.message) && !(typeof o.role === "string" && NON_ASSISTANT_ROLES.has(o.role)) && !TOOL_CALL_KEYS.some((k) => hasOwn(o, k))) {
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
  if (GEN_KEYS.some((k) => hasOwn(src, k))) {
    const u = genericTokenUsage(src);
    if (u) addUsage(bucket.delta, u);
  }
  return true;
}
function hintFormat(hint) {
  if (!hint) return null;
  for (const word of `${hint.cli ?? ""} ${hint.family ?? ""}`.toLowerCase().split(/[^a-z0-9_+]+/).filter(Boolean)) {
    if (word.startsWith("claude") || word === "anthropic") return "claude";
    if (word.startsWith("codex")) return "codex";
    if (word.startsWith("gemini") || word === "google") return "gemini";
    if (word.startsWith("grok") || word === "xai" || word === "openai" || word === "openai_compat" || word.startsWith("gpt")) return "openai_compat";
    if (word === "pi" || word === "generic") return "generic";
  }
  return null;
}
function extractCliUsage(rawText, hint) {
  if (typeof rawText !== "string" || rawText.length === 0) return { usage: null, assistant_text: null, format: "unknown" };
  const bags = { claude: newBucket("\n"), codex: newBucket("\n"), gemini: newBucket("\n"), openai_compat: newBucket(""), generic: newBucket("\n") };
  const absorb = (o) => {
    if (!(absorbCodex(o, bags.codex) || absorbGemini(o, bags.gemini) || absorbGrok(o, bags.openai_compat) || absorbClaude(o, bags.claude) || absorbOpenAI(o, bags.openai_compat))) absorbGeneric(o, bags.generic);
  };
  for (const v of collectJsonValues(rawText)) {
    if (Array.isArray(v)) {
      for (const item of v) if (isRecord(item)) absorb(item);
    } else if (isRecord(v)) absorb(v);
  }
  const order = [{ name: "claude", kind: "claude" }, { name: "codex", kind: "codex" }, { name: "gemini", kind: "sum" }, { name: "openai_compat", kind: "sum" }, { name: "generic", kind: "sum" }];
  let best = order[0], bestN = 0;
  for (const item of order) {
    const n = bags[item.name].events;
    if (n > bestN) {
      best = item;
      bestN = n;
    }
  }
  if (bestN === 0) return { usage: null, assistant_text: null, format: "unknown" };
  const hinted = hintFormat(hint);
  let picked = best, bucket = bags[best.name];
  if (best.name === "generic" && hinted && hinted !== "generic") return { usage: meaningful(bucket.delta) ? accToUsage(bucket.delta) : bucket.snap ? accToUsage(bucket.snap) : null, assistant_text: joinText(bucket), format: hinted };
  if (hinted && hinted !== best.name && bags[hinted].events === bestN) {
    const hit = order.find((x) => x.name === hinted);
    if (hit) {
      picked = hit;
      bucket = bags[hit.name];
    }
  }
  const usage = bucket.finalSnap && bucket.snap && meaningful(bucket.snap) ? accToUsage(bucket.snap) : picked.kind === "codex" ? bucket.hasTurnUsage ? accToUsage(bucket.delta) : bucket.snap ? accToUsage(bucket.snap) : null : picked.kind === "claude" ? bucket.snap && meaningful(bucket.snap) ? accToUsage(bucket.snap) : accToUsage(bucket.delta) : meaningful(bucket.delta) ? accToUsage(bucket.delta) : bucket.snap ? accToUsage(bucket.snap) : null;
  return { usage, assistant_text: joinText(bucket), format: picked.name };
}

// src/ledger-tiering.ts
import fs2 from "node:fs";
import path2 from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

// src/token-ledger.ts
var isRecord2 = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var nonNegInt2 = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && Number.isSafeInteger(Math.floor(v)) ? Math.floor(v) : null;
function jsonObjects(raw) {
  const values = [];
  let start = -1, depth = 0, quoted = false, escaped = false, lineStart = true;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (start < 0) {
      if ((c === "{" || c === "[") && lineStart) {
        start = i;
        depth = 1;
        quoted = false;
        escaped = false;
      } else if (c === "\n") lineStart = true;
      else if (c !== " " && c !== "	" && c !== "\r") lineStart = false;
      continue;
    }
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') {
      quoted = true;
      continue;
    }
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
    if (depth !== 0) continue;
    try {
      values.push(JSON.parse(raw.slice(start, i + 1)));
    } catch {
    }
    start = -1;
  }
  return values.flatMap((v) => Array.isArray(v) ? v : [v]).filter(isRecord2);
}
function reasoningOf(u) {
  if (!isRecord2(u)) return null;
  const details = isRecord2(u.completion_tokens_details) ? u.completion_tokens_details : null;
  return nonNegInt2(u.reasoning_output_tokens) ?? nonNegInt2(u.reasoning_tokens) ?? nonNegInt2(u.thinking_tokens) ?? nonNegInt2(details?.reasoning_tokens);
}
function sumReasoning(rows) {
  let sum = 0, seen = false;
  for (const row of rows) {
    const n = reasoningOf(row.u);
    if (n !== null && Number.isSafeInteger(sum + n)) {
      seen = true;
      sum += n;
    }
  }
  return seen ? sum : null;
}
function reasoningTokens(raw, format) {
  const rows = jsonObjects(raw).flatMap((o) => {
    const msg = isRecord2(o.message) ? o.message : null;
    const carrier = isRecord2(o.msg) ? o.msg : isRecord2(o.payload) ? o.payload : null;
    const info = carrier && isRecord2(carrier.info) ? carrier.info : null;
    if (info && isRecord2(info.total_token_usage)) return [{ o, u: info.total_token_usage, snapshot: true }];
    if (isRecord2(o.usage)) return [{ o, u: o.usage, snapshot: false }];
    if (msg && isRecord2(msg.usage)) return [{ o, u: msg.usage, snapshot: false }];
    return [];
  });
  if (!rows.length) return null;
  if (format === "codex") {
    const turns = rows.filter((r) => r.o.type === "turn.completed");
    if (turns.length) return sumReasoning(turns);
    const snapshots = rows.filter((r) => r.snapshot);
    return snapshots.length ? reasoningOf(snapshots.at(-1)?.u) : sumReasoning(rows);
  }
  if (format === "claude") {
    const results = rows.filter((r) => r.o.type === "result");
    return results.length ? reasoningOf(results.at(-1)?.u) : sumReasoning(rows);
  }
  if (format === "openai_compat") {
    const finals = rows.filter((r) => r.o.type === "end" || r.o.type === "error" || r.o.type === void 0 && r.o.object === void 0 && (typeof r.o.text === "string" || typeof r.o.stopReason === "string"));
    if (finals.length) return reasoningOf(finals.at(-1)?.u);
  }
  return sumReasoning(rows);
}
function extractCliUsage2(rawText, hint) {
  const got = extractCliUsage(rawText, hint), reasoning_tokens = reasoningTokens(rawText, got.format);
  if (reasoning_tokens === null) return got;
  return { ...got, usage: { input_tokens: got.usage?.input_tokens ?? null, output_tokens: got.usage?.output_tokens ?? null, cache_read_tokens: got.usage?.cache_read_tokens ?? null, reasoning_tokens } };
}

// src/remote-finalize.ts
function finalizeRawResult(raw, writeReviewSummary = (file, text) => {
  fs4.writeFileSync(file, text, { encoding: "utf8", mode: 384 });
}) {
  const did = String(raw.dispatch_id ?? "");
  const combined = raw.combined || "", stderr = raw.stderr || "";
  const output = combined || stderr || raw.stdout || "";
  const hint = { cli: textField(raw.executor), family: textField(raw.family) };
  const combinedStdout = !stderr ? combined : combined.endsWith(stderr) ? combined.slice(0, -stderr.length) : "";
  const stdout = raw.stdout_full || raw.stdout?.trim() || combinedStdout;
  const extracted = extractCliUsage2(stdout, hint);
  const recovered = !extracted.assistant_text?.trim() && combinedStdout && combinedStdout !== stdout ? extractCliUsage2(combinedStdout, hint) : null;
  const assistantText = extracted.assistant_text?.trim() || recovered?.assistant_text?.trim();
  const cleanText = assistantText ? redactRunnerText(assistantText) : "";
  const summary = runnerResultSummary(cleanText, output, stderr, raw.exit_code);
  const usage = extracted.usage ?? recovered?.usage ?? extractCliUsage2(stderr, hint).usage ?? void 0;
  const base = { schema_version: 1, dispatch_id: did, remote: "dead" };
  let obs;
  if (raw.spawn_error) obs = { ...base, kind: "error", error_code: "SPAWN_FAIL", summary: `CLI spawn failed: ${raw.command || "cli"} (${raw.spawn_error})` };
  else if (raw.cancelled) obs = { ...base, kind: "error", summary: "cancelled" };
  else if (raw.timed_out) obs = { ...base, remote: raw.still_alive ? "unknown" : "dead", kind: "error", error_code: "INFRA_TIMEOUT", summary: `worker timeout after ${Math.trunc(Number(raw.timeout_s) || 0)}s` };
  else if (raw.exit_code !== 0) {
    const quota = quotaFromStderrTail(raw.stderr || "");
    obs = { ...base, kind: "error", exit_code: raw.exit_code, ...quota ? { error_code: "QUOTA_FREEZE", retry_after_sec: 120 } : {}, ...usage ? { usage } : {}, summary };
  } else if (raw.role === "review") {
    const summaryPath = raw.run_dir ? path4.join(raw.run_dir, "review-summary.md") : "";
    if (summaryPath) {
      try {
        writeReviewSummary(summaryPath, cleanText || redactRunnerText(compactRunnerSignatures(raw.stdout || output)) || "empty review output");
      } catch {
      }
    }
    const real = typeof raw.head_sha === "string" && /^[0-9a-f]{40}$/i.test(raw.head_sha) ? raw.head_sha.toLowerCase() : "";
    const want = typeof raw.want_head === "string" ? raw.want_head : "";
    if (want && real && want !== real) obs = { ...base, kind: "error", exit_code: 0, summary: "worktree HEAD changed during review" };
    else {
      const parsed = parseVerdict(assistantText || raw.stdout || "");
      const passOk = parsed.verdict !== "pass" || Boolean(real && real === (want || real));
      obs = real && passOk ? { ...base, kind: "done", exit_code: 0, ...usage ? { usage } : {}, summary, review: { family: textField(raw.family), head_sha: real, verdict: parsed.verdict, verdict_invalid: parsed.verdict_invalid, summary_path: summaryPath } } : { ...base, kind: "error", exit_code: 0, summary: "missing 40-char head_sha for review" };
    }
  } else {
    const head = typeof raw.head_sha === "string" && /^[0-9a-f]{40}$/i.test(raw.head_sha) ? raw.head_sha : "";
    obs = { ...base, kind: "done", exit_code: 0, ...head ? { head_sha: head } : {}, ...usage ? { usage } : {}, summary };
  }
  if (textField(raw.model_version)) obs.model_version = textField(raw.model_version);
  if (textField(raw.thinking)) obs.thinking = textField(raw.thinking);
  if (typeof raw.worker_duration_ms === "number" && Number.isFinite(raw.worker_duration_ms)) obs.worker_duration_ms = Math.max(0, Math.trunc(raw.worker_duration_ms));
  return obs;
}

// src/shared-deps.ts
import fs5 from "node:fs";
import path5 from "node:path";
function normalizeSharedDepRel(raw) {
  if (typeof raw !== "string") return null;
  const rel = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return null;
  const parts = rel.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".." || part === ".git" || part.includes("\0"))) return null;
  return parts.join("/");
}
function normalizeSharedDepList(v) {
  if (!Array.isArray(v)) return void 0;
  const out = [], seen = /* @__PURE__ */ new Set();
  for (const item of v) {
    const rel = normalizeSharedDepRel(item);
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
  }
  return out.length ? out : void 0;
}

// src/types.ts
import path8 from "node:path";

// src/config.ts
import { spawnSync as spawnSync2 } from "node:child_process";
import fs7 from "node:fs";
import os2 from "node:os";
import path7 from "node:path";

// src/workspace.ts
import crypto from "node:crypto";
import fs6 from "node:fs";
import os from "node:os";
import path6 from "node:path";
import { fileURLToPath } from "node:url";
function nearestReal(p) {
  const parts = [];
  for (let cur = path6.resolve(p), prev = ""; cur !== prev; prev = cur, cur = path6.dirname(cur)) {
    try {
      return path6.join(fs6.realpathSync.native(cur), ...parts);
    } catch {
      parts.unshift(path6.basename(cur));
    }
  }
  return path6.resolve(p);
}
function normFsPath(p) {
  const real = nearestReal(p), trimmed = real.length > 3 ? real.replace(/[\\/]+$/, "") : real;
  return process.platform === "win32" ? trimmed.replace(/^[a-z]:/, (m) => m.toUpperCase()) : trimmed;
}
var PLUGIN_SELF_ROOT = (() => {
  try {
    const here = path6.dirname(fileURLToPath(import.meta.url));
    return normFsPath(path6.basename(here) === "dist" || path6.basename(here) === "src" ? path6.dirname(here) : here);
  } catch {
    return "";
  }
})();

// src/types.ts
function normalizeFamilyName(raw) {
  if (!raw) return "";
  const e = raw.trim().toLowerCase();
  if (!e) return "";
  if (e.startsWith("claude") || e.startsWith("anthropic")) return "claude";
  if (e.startsWith("gemini") || e.startsWith("google")) return "gemini";
  if (e.startsWith("deepseek")) return "deepseek";
  if (e.startsWith("qwen")) return "qwen";
  if (e.startsWith("opencode")) return "opencode";
  if (e.startsWith("aider")) return "aider";
  if (e.startsWith("cursor-grok") || e.startsWith("grok") || e.startsWith("xai")) return "grok";
  if (e.startsWith("codex") || e.startsWith("gpt") || e.startsWith("openai")) return "openai";
  if (e.startsWith("kimi")) return "kimi";
  if (e.includes("minimax") || e === "mcode" || e.startsWith("mcode-") || e.startsWith("mcode_") || e === "mmx" || e.startsWith("mmx-") || e.startsWith("mmx_")) return "minimax";
  if (e.startsWith("glm") || e.includes("-glm") || e.startsWith("zhipu") || e === "zcode" || e.startsWith("zcode-") || e.startsWith("zcode_")) return "zhipu";
  if (e === "pi" || e.startsWith("pi-") || e.startsWith("pi_")) return "pi";
  return "";
}
function resolveExecutorFamily(executor, opts = {}) {
  if (!executor) return "";
  const trimmed = executor.trim();
  if (!trimmed) return "";
  const normVal = (v) => normalizeFamilyName(v) || v.trim().toLowerCase();
  const hostSpec = opts.host && opts.host !== "local" ? opts.sshHosts?.[opts.host]?.executors?.[trimmed] : void 0;
  if (hostSpec) {
    if (hostSpec.family?.trim()) return normVal(hostSpec.family);
    if (hostSpec.command?.trim()) {
      const cmdBase = path8.basename(hostSpec.command).replace(/\.(?:exe|cmd|bat|mjs|cjs|js)$/i, "");
      const fromHostCmd = normalizeFamilyName(cmdBase);
      if (fromHostCmd) return fromHostCmd;
    }
  }
  const famHit = opts.families?.[trimmed] ?? opts.families?.[trimmed.toLowerCase()];
  if (typeof famHit === "string" && famHit.trim()) return normVal(famHit);
  const spec = opts.executors?.[trimmed];
  if (spec?.family?.trim()) return normVal(spec.family);
  if (spec?.command) {
    const cmdBase = path8.basename(spec.command).replace(/\.(?:exe|cmd|bat|mjs|cjs|js)$/i, "");
    const fromCmd = normalizeFamilyName(cmdBase);
    if (fromCmd) return fromCmd;
  }
  return normalizeFamilyName(trimmed);
}

// src/ssh-runner.ts
var VALID_OPS = /* @__PURE__ */ new Set(["start", "status", "cancel", "inspect", "merge-base", "is-ancestor", "merge-local", "gc", "host-probe", "resolve-ref", "ensure-worktree", "diff-overlap", "publish-branch", "verify-patch"]);
var INLINE_DIFF_SSH_TIMEOUT_MS = 26e3;
var VERIFY_PATCH_SSH_TIMEOUT_MS = 108e4;
var REMOTE_BOOT = `node --input-type=module -e "let s='';process.stdin.setEncoding('utf8').on('data',c=>s+=c).on('end',()=>{const p=JSON.parse(s);globalThis.__HUFU_PAYLOAD__=p;import('data:text/javascript;base64,'+Buffer.from(p.script||'','utf8').toString('base64')).catch(e=>{process.stdout.write(JSON.stringify({error:String((e&&e.message)||e).slice(0,300)}));process.exitCode=1})})"`;
var workerSource;
var readFirst = (paths) => {
  for (const f of paths) if (fs8.existsSync(f)) return fs8.readFileSync(f, "utf8");
  return void 0;
};
function loadRemoteWorkerSource() {
  if (workerSource !== void 0) return workerSource;
  const here = path9.dirname(fileURLToPath2(import.meta.url));
  const text = readFirst([path9.join(here, "remote-worker.mjs"), path9.join(here, "..", "dist", "remote-worker.mjs")]);
  if (text === void 0) throw new Error("missing remote-worker.mjs (run npm run build)");
  return workerSource = text;
}
var resolveSpec = (executor, hostCfg, runnerEnv) => (hostCfg.executors?.[executor]?.command ? hostCfg.executors[executor] : null) ?? (runnerEnv.executors?.[executor]?.command ? runnerEnv.executors[executor] : null) ?? executorPreset(executor);
function expandArgs(raw, req, spec, hostThinking) {
  const model = textField(spec.model), thinking = resolvedThinking(req.thinking, spec.thinking, hostThinking);
  const map = {
    "{prompt_file}": "{prompt_file}",
    "{worktree}": String(req.worktree ?? ""),
    "{branch}": String(req.branch ?? ""),
    "{role}": String(req.role ?? "impl"),
    "{ticket_id}": String(req.ticket_id ?? ""),
    "{dispatch_id}": String(req.dispatch_id ?? ""),
    "{model}": model,
    "{thinking}": thinking
  };
  const out = raw.map((a) => Object.entries(map).reduce((s, [k, v]) => s.split(k).join(v), a));
  addModelFlag(out, raw, model);
  return out;
}
function buildLaunch(req, spec, hostThinking, family) {
  const raw = req.role === "review" && Array.isArray(spec.review_args) ? spec.review_args : spec.args ?? [];
  const mode = spec.prompt_mode === "file" ? "file" : "stdin", args = expandArgs(raw, req, spec, hostThinking);
  if (mode === "file" && !raw.some((x) => x.includes("{prompt_file}"))) args.push("{prompt_file}");
  const modelVersion = launchedModel(args, raw, textField(spec.model));
  const thinkingTier = thinkingFromArgs(args) || resolvedThinking(req.thinking, spec.thinking, raw.some((x) => x.includes("{thinking}")) ? hostThinking : void 0);
  const timeoutMs = [req.timeout_ms, spec.timeout_ms].find((v) => typeof v === "number" && Number.isFinite(v));
  return {
    argv: [spec.command, ...args],
    prompt_mode: mode,
    family,
    ...typeof timeoutMs === "number" ? { timeout_ms: timeoutMs } : {},
    ...modelVersion ? { model_version: modelVersion } : {},
    ...thinkingTier ? { thinking: thinkingTier } : {}
  };
}
var buildInlinePrompt = (prompt, stat, diff, range, capBytes) => formatInlinePrompt(prompt, stat, diff, range, capBytes, (text) => redactInlineDiff(text).replaceAll("[REDACTED_SECRET]", "[REDACTED]"));
function defaultSshExec(bin, args, opts) {
  return new Promise((resolve) => {
    let stdout = "", stderr = "", done = false;
    const outDec = new StringDecoder("utf8"), errDec = new StringDecoder("utf8");
    const finish = (r) => {
      if (!done) {
        done = true;
        resolve({ ...r, stdout: r.stdout + outDec.end(), stderr: r.stderr + errDec.end() });
      }
    };
    const child = spawn(bin, args, { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const timer = opts.timeoutMs ? setTimeout(() => {
      try {
        child.kill();
      } catch {
      }
      finish({ code: null, stdout, stderr, timedOut: true });
    }, opts.timeoutMs) : void 0;
    child.stdout?.on("data", (c) => {
      stdout += typeof c === "string" ? c : outDec.write(c);
    });
    child.stderr?.on("data", (c) => {
      stderr += typeof c === "string" ? c : errDec.write(c);
    });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      finish({ code: null, stdout, stderr: stderr + err.message, errCode: err.code });
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      finish({ code, stdout, stderr });
    });
    child.stdin?.on("error", () => {
    });
    if (opts.stdinText !== void 0) child.stdin?.write(opts.stdinText);
    child.stdin?.end();
  });
}
function parseOut(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    for (const ln of trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).reverse()) {
      try {
        return JSON.parse(ln);
      } catch {
      }
    }
    return null;
  }
}
function sshArgsFor(hostCfg, sshTarget) {
  const hostPath = hostCfg.env?.PATH;
  const prefix = typeof hostPath === "string" && hostPath && !/[\p{Cc}\u2028\u2029]/u.test(hostPath) ? `PATH='${hostPath.replaceAll("'", "'\\''")}' ` : "";
  return ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10", ...hostCfg.ssh_args ?? [], "--", sshTarget, prefix + REMOTE_BOOT];
}
var deadObs = (dispatchId, errorCode, summary) => ({ schema_version: 1, dispatch_id: dispatchId, remote: "dead", kind: "error", error_code: errorCode, summary });
async function runSshOp(op, req, runnerEnv = {}, execFn = defaultSshExec) {
  if (!VALID_OPS.has(op)) return { code: 1, out: { error: `unsupported op: ${op}` } };
  const hostKey = String(req.host ?? "").trim(), dispatchId = String(req.dispatch_id ?? "");
  const unavailable = (summary, errorCode = "SPAWN_FAIL") => {
    if (op === "status" || op === "cancel") return { code: 0, out: { schema_version: 1, dispatch_id: dispatchId, remote: "unknown", summary } };
    return { code: 1, out: op === "start" ? deadObs(dispatchId, errorCode, summary) : { error: summary } };
  };
  if (!hostKey || hostKey === "local") return unavailable(`ssh-runner requires remote host (got ${hostKey || "empty"})`, "UNSUPPORTED");
  const hosts = runnerEnv.sshHosts;
  if (!hosts || !Object.hasOwn(hosts, hostKey)) return unavailable(`unregistered ssh host: ${hostKey}`);
  const hostCfg = hosts[hostKey] ?? {}, sshTarget = hostCfg.ssh_host || hostKey;
  if (typeof sshTarget !== "string" || /^-|[\s\x00-\x1f\x7f]/.test(sshTarget)) return unavailable("invalid ssh target");
  let script = "";
  try {
    script = loadRemoteWorkerSource();
  } catch (e) {
    return unavailable(e.message);
  }
  let promptText = "", contextText = "";
  const failBeforeStart = (summary) => {
    const err = deadObs(dispatchId, "SPAWN_FAIL", summary);
    if (req.receipt_path) writeJsonAtomic(String(req.receipt_path), err);
    return { code: 0, out: err };
  };
  if (op === "start") {
    const pPath = String(req.prompt_path ?? "");
    if (req.slot_port !== void 0 && !(Number.isInteger(req.slot_port) && req.slot_port > 0 && req.slot_port <= 65535)) delete req.slot_port;
    try {
      promptText = pPath ? fs8.readFileSync(pPath, "utf8") : "";
    } catch (e) {
      return failBeforeStart(`failed to read prompt: ${e.message}`);
    }
    const cPath = String(req.context_path ?? "");
    if (cPath) {
      try {
        contextText = fs8.readFileSync(cPath, "utf8");
      } catch (e) {
        return failBeforeStart(`failed to read context: ${e.message}`);
      }
    }
  }
  const depOp = op === "ensure-worktree" || op === "verify-patch";
  const sharedDeps = depOp ? normalizeSharedDepList([...runnerEnv.sharedDepPaths ?? [], ...hostCfg.shared_dep_paths ?? []]) : void 0;
  const minHostCfg = {
    ...hostCfg.runs_dir ? { runs_dir: hostCfg.runs_dir } : {},
    ...hostCfg.repo_dir ? { repo_dir: hostCfg.repo_dir } : {},
    ...typeof hostCfg.timeout_ms === "number" ? { timeout_ms: hostCfg.timeout_ms } : {},
    ...depOp && hostCfg.worktrees_root ? { worktrees_root: hostCfg.worktrees_root } : {},
    ...sharedDeps ? { shared_dep_paths: sharedDeps } : {},
    ...op === "verify-patch" && hostCfg.env && Object.keys(hostCfg.env).length ? { env: hostCfg.env } : {}
  };
  const call = (payload2, timeoutMs) => execFn("ssh", sshArgsFor(hostCfg, sshTarget), { stdinText: JSON.stringify(payload2), timeoutMs });
  let startExecutors, startFamilies, launch, inlineReady = false;
  if (op === "start") {
    if (hostCfg.thinking) minHostCfg.thinking = hostCfg.thinking;
    if (hostCfg.env_passthrough) minHostCfg.env_passthrough = hostCfg.env_passthrough;
    if (hostCfg.env && Object.keys(hostCfg.env).length) minHostCfg.env = hostCfg.env;
    const exName = String(req.executor ?? ""), spec = exName ? resolveSpec(exName, hostCfg, runnerEnv) : null;
    if (exName && spec) startExecutors = { [exName]: spec };
    const family = exName ? resolveExecutorFamily(exName, { host: hostKey, executors: { ...runnerEnv.executors ?? {}, ...spec ? { [exName]: spec } : {} }, families: runnerEnv.families, sshHosts: runnerEnv.sshHosts }) : "";
    if (exName && family) startFamilies = { [exName]: family };
    if (spec && req.role === "review" && spec.review_diff_mode === "inline") {
      const diffRes = await call({ script, op: "start", phase: "diff", req, host_cfg: minHostCfg }, INLINE_DIFF_SSH_TIMEOUT_MS);
      if (diffRes.timedOut || diffRes.code === null || diffRes.code !== 0) {
        return failBeforeStart(diffRes.timedOut ? "inline review diff prefetch timed out before start" : `inline review diff prefetch failed before start (${diffRes.errCode ?? diffRes.code ?? "disconnect"})`);
      }
      const diff = parseOut(diffRes.stdout);
      const stat = typeof diff?.stat === "string" ? diff.stat : null, patch = typeof diff?.diff === "string" ? diff.diff : null, range = typeof diff?.range === "string" ? diff.range : "";
      if (diff?.ok === true && stat !== null && patch !== null) {
        promptText = buildInlinePrompt(promptText, stat, patch, range, diffCap(spec));
        inlineReady = true;
      } else if (!diff || Object.hasOwn(diff, "ok") || diff.error_code) return failBeforeStart(String(diff?.summary ?? "inline review git diff failed"));
    }
    if (spec) launch = buildLaunch(req, spec, textField(hostCfg.thinking), family);
  }
  const payload = {
    script,
    op,
    req,
    host_cfg: minHostCfg,
    ...op === "start" ? { executors: startExecutors ?? {}, families: startFamilies ?? {}, prompt_text: promptText, ...launch ? { launch } : {}, ...inlineReady ? { inline_ready: true } : {}, ...String(req.context_path ?? "") ? { context_text: contextText } : {} } : {}
  };
  const reqBudgetMs = typeof req.timeout_ms === "number" && req.timeout_ms > 0 ? req.timeout_ms : Infinity;
  const res = await call(payload, op === "verify-patch" ? Math.min(VERIFY_PATCH_SSH_TIMEOUT_MS, reqBudgetMs) : op === "publish-branch" ? 13e4 : op === "start" ? 4e4 : 2e4);
  if (res.timedOut || res.code === null || res.code !== 0) {
    const msg = (res.stderr || res.stdout || (res.timedOut ? `ssh ${op} timeout` : `ssh ${op} failed (${res.errCode ?? res.code})`)).trim().slice(0, 500);
    if (op === "start" || op === "status") {
      const obs = { schema_version: 1, dispatch_id: dispatchId, remote: "unknown", kind: "error", ...res.errCode === "ENOENT" ? { error_code: "SPAWN_FAIL" } : {}, summary: msg };
      if (op === "start" && req.receipt_path) writeJsonAtomic(String(req.receipt_path), obs);
      return { code: 0, out: obs };
    }
    if (op === "cancel") return { code: 0, out: { schema_version: 1, dispatch_id: dispatchId, remote: "unknown" } };
    return { code: 1, out: { error: msg } };
  }
  const parsed = parseOut(res.stdout);
  if (!parsed) return op === "start" || op === "status" ? { code: 0, out: { schema_version: 1, dispatch_id: dispatchId, remote: "unknown", kind: "error", summary: "invalid json from ssh runner" } } : { code: 1, out: { error: "invalid json from ssh runner" } };
  let out = parsed;
  if (parsed.hufu_raw_result === true) {
    let reviewText = "";
    const obs = finalizeRawResult(parsed, (_file, text) => {
      reviewText = text;
    });
    if (op === "status" && obs.dispatch_id === dispatchId && obs.review && reviewText) {
      obs.review.summary_path = "";
      try {
        const saved = await call({ script, op: "commit-receipt", req, host_cfg: minHostCfg, obs, review_text: reviewText }, 5e3);
        const receipt = saved.code === 0 ? parseOut(saved.stdout) : null;
        if (receipt?.dispatch_id === dispatchId && typeof receipt.review?.summary_path === "string") obs.review.summary_path = receipt.review.summary_path;
      } catch {
      }
    }
    out = obs;
  }
  if ((op === "start" || op === "status") && req.receipt_path) {
    const obs = out;
    if (obs.remote === "dead" || obs.remote === "unknown" || op === "start") writeJsonAtomic(String(req.receipt_path), obs);
  } else if (op === "cancel" && req.receipt_path && parsed.remote === "dead") {
    const cur = readJson(String(req.receipt_path));
    if (!cur || cur.remote !== "dead" && cur.remote !== "unknown") writeJsonAtomic(String(req.receipt_path), { schema_version: 1, dispatch_id: dispatchId, remote: "dead", kind: "error", summary: "cancelled" });
  }
  return { code: 0, out };
}
var isMain = Boolean(process.argv[1] && path9.resolve(process.argv[1]).toLowerCase() === path9.resolve(fileURLToPath2(import.meta.url)).toLowerCase());
if (isMain || process.argv[1]?.endsWith("ssh-runner.mjs") || process.argv[1]?.endsWith("ssh-runner.ts")) {
  const argv = process.argv.slice(2), op = argv[0] ?? "", idx = argv.indexOf("--request");
  const req = idx >= 0 && argv[idx + 1] ? readJson(argv[idx + 1]) : null;
  if (!op || !req) {
    process.stderr.write("usage: ssh-runner <op> --request <file>\n");
    process.exitCode = 1;
  } else {
    const envCfg = { executors: envJson("HUFU_RUNNER_EXECUTORS_JSON"), families: envJson("HUFU_RUNNER_FAMILIES_JSON"), sshHosts: envJson("HUFU_SSH_HOSTS_JSON"), sharedDepPaths: envJson("HUFU_SHARED_DEP_PATHS_JSON") };
    void runSshOp(op, req, envCfg).then(({ code, out }) => {
      process.stdout.write(JSON.stringify(out));
      process.exitCode = code;
    });
  }
}
export {
  REMOTE_BOOT,
  buildInlinePrompt,
  buildLaunch,
  defaultSshExec,
  finalizeRawResult,
  loadRemoteWorkerSource,
  quotaFromStderrTail,
  runSshOp
};
