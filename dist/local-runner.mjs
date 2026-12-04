#!/usr/bin/env node

// src/local-runner.ts
import { execFileSync, spawn } from "node:child_process";
import fs8 from "node:fs";
import os3 from "node:os";
import path9 from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath as fileURLToPath2 } from "node:url";
import { stripVTControlCharacters as stripVTControlCharacters2 } from "node:util";

// src/env.ts
var HARD_GIT_BLOCK_RE = /^(?:GITLAB_TOKEN|GLAB_TOKEN|GH_TOKEN|GITHUB_TOKEN|CI_JOB_TOKEN|GIT_ASKPASS|GITLAB_PRIVATE_TOKEN|GL_TOKEN|GITHUB_PAT|GH_ENTERPRISE_TOKEN|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG_PARAMETERS|GIT_HTTP_EXTRAHEADER)$/i;
var HOST_NEST_RE = /^(?:CLAUDECODE|CLAUDE_CODE_(?!OAUTH_TOKEN$).*|CLAUDE_AGENT_SDK_.*|CODEX_(?!(?:HOME|API_KEY)$).*|ANTIGRAVITY_.*|AGENT_AUTOLOOP_.*|VSCODE_.*|CURSOR_(?!API_KEY$).*|GEMINI_CLI_IDE_.*|OPENCODE_(?:CLIENT|SESSION_ID|SERVER_.*)|HUFU_(?:RUNNER_.*|SPEC_ENV_JSON|SSH_HOSTS_JSON|SHARED_DEP_PATHS_JSON|WORKER|DISABLE_HOOKS))$/i;
var SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
function stripHostEnv(base = process.env, stripSshAuth = false) {
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === void 0 || HARD_GIT_BLOCK_RE.test(k) || HOST_NEST_RE.test(k) || stripSshAuth && /^SSH_AUTH_SOCK$/i.test(k) || /ASKPASS/i.test(k)) continue;
    env[k] = v;
  }
  return env;
}
function buildWorkerEnv(base = process.env, passthrough, extra) {
  const env = stripHostEnv(base, true);
  if (Array.isArray(passthrough)) {
    for (const rawKey of passthrough) {
      const k = rawKey.trim();
      if (SAFE_ENV_KEY_RE.test(k) && !HARD_GIT_BLOCK_RE.test(k) && !HOST_NEST_RE.test(k) && !/ASKPASS|^SSH_AUTH_SOCK$/i.test(k) && base[k] !== void 0) env[k] = base[k];
    }
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (SAFE_ENV_KEY_RE.test(k) && !HARD_GIT_BLOCK_RE.test(k) && !HOST_NEST_RE.test(k) && !/ASKPASS|^SSH_AUTH_SOCK$/i.test(k) && typeof v === "string") env[k] = v;
    }
  }
  Object.assign(env, { GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "false", ForwardAgent: "no", GIT_CONFIG_PARAMETERS: "'core.sshCommand=false' 'ssh.forwardAgent=false' 'credential.helper=' 'credential.interactive=never'", GCM_INTERACTIVE: "never", HUFU_WORKER: "1", HUFU_DISABLE_HOOKS: "1" });
  return env;
}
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
var redactCommandText = (text) => text.replace(SENSITIVE_ARG_TEXT_RE, "$1$2[REDACTED_SECRET]");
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

// src/win-shim.ts
import fs from "node:fs";
import path from "node:path";
var ENTRY_RE = /\.(?:cjs|mjs|js)$/i;
var NATIVE_RE = /\.(?:exe|com)$/i;
var UNSUPPORTED_RE = /\.(?:cmd|bat|dll)$/i;
var SET_RE = /^\s*(?:@?\s*)?SET\s+"?([A-Za-z_][A-Za-z0-9_]*)=(.*?)"?\s*$/i;
var NODE_RE = /^(?:node|node\.exe)$/i;
var isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};
function expand(raw, shimDir, vars) {
  const dp0 = shimDir.endsWith(path.sep) ? shimDir : `${shimDir}${path.sep}`;
  let s = raw.trim().replace(/%~?dp0%?/gi, dp0);
  for (let i = 0; i < 8 && /%[A-Za-z_][A-Za-z0-9_]*%/i.test(s); i += 1) {
    s = s.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/gi, (m, name) => vars.has(name.toUpperCase()) ? vars.get(name.toUpperCase()) : m);
  }
  return s.replace(/[\\/]/g, path.sep);
}
function resolveWinShim(cmdFile, args) {
  let text;
  try {
    text = fs.readFileSync(cmdFile, "utf8");
  } catch {
    return null;
  }
  const shimDir = path.dirname(path.resolve(cmdFile));
  const lines = text.split(/\r?\n/);
  const vars = /* @__PURE__ */ new Map();
  for (const line of lines) {
    const m = SET_RE.exec(line);
    if (!m) continue;
    const key = m[1].toUpperCase(), value = expand(m[2], shimDir, vars);
    const previous = vars.get(key);
    if (previous && (value.includes("%") || !isFile(path.resolve(shimDir, value))) && isFile(path.resolve(shimDir, previous))) continue;
    vars.set(key, value);
  }
  const invocations = lines.filter((l) => l.includes("%*"));
  for (const line of invocations.length ? invocations : lines) {
    for (const quoted of line.matchAll(/"([^"]+)"/g)) {
      const p = path.resolve(shimDir, expand(quoted[1], shimDir, vars));
      const name = path.basename(p);
      const native = NATIVE_RE.test(name);
      if (NODE_RE.test(name) || UNSUPPORTED_RE.test(name) || !native && !ENTRY_RE.test(name) && !line.includes("%*") || !isFile(p)) continue;
      if (native) return { bin: p, args };
      return { bin: process.execPath, args: [p, ...args] };
    }
  }
  return null;
}

// src/runner-shared.ts
import { spawnSync } from "node:child_process";
import fs2 from "node:fs";
import path2 from "node:path";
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
var SPINNER_RE = /^[\s\u2800-\u28ff\u2580-\u259f|/\\.·…*#=<>◐◓◑◒\[\]+-]*$/u;
var PROGRESS_BAR_RE = /^[\s\u2800-\u28ff\u2580-\u259f#=<>.\[\]+-]*\d{1,3}%[\s\u2580-\u259f#=<>.\[\]+-]*$/u;
var WAIT_RE = /^waiting(?:\s+for)?\s+(?:\d+(?:\.\d+)?\s*(?:ms|s|m|h)\s*)+(?:\/\s*\d+(?:\.\d+)?\s*(?:ms|s|m|h))?[.!…]*$/i;
var STATUS_RE = /^(?:reconnecting|retrying|rate[-_ ]limit(?:ed| exceeded| reached)?|back[- ]?off|heart[- ]?beat|keep[- ]?alive)(?=$|[\s:.!…])[\s:.!…]*/i;
var STATUS_DETAIL_RE = /^(?:(?:(?:in |after |attempt |reset in )?\d[\d.:/]*(?:\s*(?:ms|s|m|h))?|alive)\s*)?(?:\([^()]+\))?[.!…]*$/i;
var NON_PROGRESS_TYPES = /^(?:heartbeat|ping|keepalive|usage|available_commands|session|signature)$/i;
function isProgressText(line) {
  const text = line.trim().replace(/^[\u2800-\u28ff◐◓◑◒]+\s*/u, "");
  if (SPINNER_RE.test(text) || PROGRESS_BAR_RE.test(text) || WAIT_RE.test(text) || /^skipped\s*\(not-due\)[.!…]*$/i.test(text)) return false;
  const status = STATUS_RE.exec(text);
  return !status || !STATUS_DETAIL_RE.test(text.slice(status[0].length));
}
function isSubstantiveProgressLine(line) {
  const text = stripVTControlCharacters(line).trim();
  if (text.startsWith("{") && text.endsWith("}")) {
    try {
      const frame = JSON.parse(text);
      const type = textField(frame.type);
      if (NON_PROGRESS_TYPES.test(type)) return false;
      const message = textField(frame.message) || textField(frame.error?.message);
      if (/^(?:error|status)$/i.test(type) && message) return isProgressText(stripVTControlCharacters(message));
      return true;
    } catch {
    }
  }
  return text.split("\r").some(isProgressText);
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
var readPidFile = (file) => {
  try {
    const n = Number(fs2.readFileSync(file, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
};
var dispatchCommandMark = (dispatchId) => `hufu-dispatch:${dispatchId.replace(/[^A-Za-z0-9._-]/g, "_")}`;
function readProcessCommand(pid) {
  try {
    if (process.platform === "win32") {
      const run2 = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`], { shell: false, windowsHide: true, encoding: "utf8", timeout: 4e3 });
      return run2.error || run2.status !== 0 ? null : (run2.stdout || "").replace(/\r/g, "").trim() || null;
    }
    if (fs2.existsSync(`/proc/${pid}/cmdline`)) return fs2.readFileSync(`/proc/${pid}/cmdline`).toString("utf8").replace(/\0/g, " ").trim() || null;
    const run = spawnSync("ps", ["-p", String(pid), "-o", "command="], { shell: false, windowsHide: true, encoding: "utf8", timeout: 4e3 });
    return run.error || run.status !== 0 ? null : (run.stdout || "").trim() || null;
  } catch {
    return null;
  }
}
function hasDispatchMark(command, marks) {
  const norm = (s) => s.replace(/\\/g, "/").toLowerCase(), hay = norm(command);
  return marks.map(norm).filter(Boolean).some((m) => hay.includes(m));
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
  fs2.mkdirSync(path2.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  fs2.writeFileSync(tmp, JSON.stringify(data), { encoding: "utf8", mode: 384 });
  try {
    fs2.chmodSync(tmp, 384);
  } catch {
  }
  fs2.renameSync(tmp, file);
  try {
    fs2.chmodSync(file, 384);
  } catch {
  }
}
var readJson = (file) => {
  try {
    return fs2.existsSync(file) ? JSON.parse(fs2.readFileSync(file, "utf8")) : null;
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

// src/token-ledger.ts
import fs4 from "node:fs";
import path4 from "node:path";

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
import fs3 from "node:fs";
import path3 from "node:path";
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

// src/types.ts
import path8 from "node:path";

// src/config.ts
import { spawnSync as spawnSync2 } from "node:child_process";
import fs7 from "node:fs";
import os2 from "node:os";
import path7 from "node:path";

// src/shared-deps.ts
import fs5 from "node:fs";
import path5 from "node:path";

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
var SHA40_RE = /^[0-9a-f]{40}$/;
var isSha40 = (v) => typeof v === "string" && SHA40_RE.test(v);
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

// src/local-runner.ts
var slotPortEnv = (port) => Number.isInteger(port) && Number(port) > 0 && Number(port) <= 65535 ? { HUFU_SLOT_PORT: String(port) } : {};
var MAX_MEM = 262144;
var SILENCE_DEFAULT_MS = 15 * 60 * 1e3;
var TAIL_GRACE_DEFAULT_MS = 3e4;
var SAFETY_CAP_MS = 6 * 60 * 60 * 1e3;
var MAX_DISK_LOG = 8 * 1024 * 1024;
var MAX_JSON_LOG = 4 * 1024 * 1024;
var STEP_KEEP = 8;
var STEP_MAX = 160;
var ACTIVITY_MAX = 120;
var LIVE_CONTEXT_LINES = 8;
var DANGLING_KV_RE = /(?:^|[^A-Za-z0-9_])["']?[A-Za-z0-9_]*(?:token|secret|password|api_key|private_key|credential)["']?[ \t]*[:=][ \t]*["']?$/i;
var DANGLING_BEARER_RE = /(?:^|[^A-Za-z0-9_])bearer[ \t]*$/i;
var capTail = (cur, add, limit = MAX_MEM) => {
  const next = cur + add;
  return next.length > limit ? next.slice(-limit) : next;
};
var sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
  }
};
var killPosix = (pid, sig) => {
  try {
    process.kill(-pid, sig);
  } catch {
  }
  try {
    process.kill(pid, sig);
  } catch {
  }
};
function isAlive(pid, group = false) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  if (group && process.platform !== "win32") {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (e) {
      if (e.code === "EPERM") return true;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}
function killPid(pid, group = false) {
  if (!isAlive(pid, group) || !pid) return;
  try {
    if (process.platform === "win32") {
      try {
        execFileSync("taskkill", ["/T", "/PID", String(pid)], { shell: false, windowsHide: true, stdio: "ignore" });
      } catch {
      }
      const softUntil2 = Date.now() + 800;
      while (isAlive(pid) && Date.now() < softUntil2) sleepSync(50);
      if (isAlive(pid)) {
        try {
          execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], { shell: false, windowsHide: true, stdio: "ignore" });
        } catch {
        }
        const hardUntil = Date.now() + 400;
        while (isAlive(pid) && Date.now() < hardUntil) sleepSync(50);
      }
      return;
    }
    if (group) killPosix(pid, "SIGTERM");
    else try {
      process.kill(pid, "SIGTERM");
    } catch {
    }
    const softUntil = Date.now() + 800;
    while (isAlive(pid, group) && Date.now() < softUntil) sleepSync(50);
    if (isAlive(pid, group)) {
      if (group) killPosix(pid, "SIGKILL");
      else try {
        process.kill(pid, "SIGKILL");
      } catch {
      }
      const hardUntil = Date.now() + 400;
      while (isAlive(pid, group) && Date.now() < hardUntil) sleepSync(50);
    }
  } catch {
  }
}
var resolveSpec = (executor) => {
  const custom = envJson("HUFU_RUNNER_EXECUTORS_JSON");
  return (custom?.[executor]?.command ? custom[executor] : null) ?? executorPreset(executor, process.platform);
};
function familyOfSpec(executor, spec) {
  const fams = envJson("HUFU_RUNNER_FAMILIES_JSON"), apply = (s) => normalizeFamilyName(s) || s.trim().toLowerCase();
  const exact = fams?.[executor] ?? fams?.[executor.toLowerCase()];
  if (exact) return apply(exact);
  if (spec.family) return apply(spec.family);
  const cmdBase = path9.basename(spec.command).replace(/\.(?:exe|cmd|bat|mjs|cjs|js)$/i, "");
  return normalizeFamilyName(executor) || normalizeFamilyName(cmdBase) || "";
}
function expandArgs(rawArgs, req, model, thinking) {
  const map = {
    "{prompt_file}": req.prompt_path,
    "{worktree}": req.worktree,
    "{branch}": req.branch,
    "{role}": req.role,
    "{ticket_id}": req.ticket_id,
    "{dispatch_id}": req.dispatch_id,
    ...model ? { "{model}": model } : {},
    ...thinking ? { "{thinking}": thinking } : {}
  };
  return rawArgs.map((a) => Object.entries(map).reduce((s, [k, v]) => s.split(k).join(v), a));
}
function resolveBin(cmd2, args) {
  if (/\.(?:mjs|cjs|js)$/i.test(cmd2)) return { bin: process.execPath, args: [cmd2, ...args] };
  if (process.platform !== "win32" || /\.(?:exe|com)$/i.test(cmd2)) return { bin: cmd2, args };
  const dirs = (process.env.PATH ?? "").split(path9.delimiter).filter(Boolean);
  const direct = (p) => {
    try {
      return fs8.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (path9.isAbsolute(cmd2)) {
    if (direct(cmd2) && !/\.(?:cmd|bat)$/i.test(cmd2)) return { bin: cmd2, args };
  } else {
    for (const d of dirs) {
      const exe = path9.join(d, `${cmd2}.exe`);
      if (direct(exe)) return { bin: exe, args };
    }
    if (cmd2.toLowerCase() === "claude") {
      const localExe = path9.join(os3.homedir(), ".local", "bin", "claude.exe");
      if (direct(localExe)) return { bin: localExe, args };
    }
  }
  const cmdFile = path9.isAbsolute(cmd2) ? /\.(?:cmd|bat)$/i.test(cmd2) && direct(cmd2) ? cmd2 : "" : dirs.flatMap((d) => [path9.join(d, `${cmd2}.cmd`), path9.join(d, `${cmd2}.bat`)]).find(direct);
  const shim = cmdFile ? resolveWinShim(cmdFile, args) : null;
  if (shim) return shim;
  return { bin: cmd2, args };
}
var gitHead = (worktree) => {
  try {
    const sha = execFileSync("git", ["-C", worktree, "rev-parse", "HEAD"], { encoding: "utf8", shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return isSha40(sha) ? sha : null;
  } catch {
    return null;
  }
};
function cmdSpawn(spec, req, promptText) {
  const raw = req.role === "review" && Array.isArray(spec.review_args) ? spec.review_args : spec.args ?? [];
  const specModel = textField(spec.model), templateThinking = resolvedThinking(req.thinking, spec.thinking);
  const args = expandArgs(raw, req, specModel, templateThinking);
  addModelFlag(args, raw, specModel);
  const modelVersion = launchedModel(args, raw, specModel), thinkingTier = thinkingFromArgs(args) || templateThinking;
  const mode = spec.prompt_mode === "file" ? "file" : "stdin";
  if (mode === "file" && !raw.some((x) => x.includes("{prompt_file}"))) args.push(req.prompt_path);
  return { ...resolveBin(spec.command, args), stdinText: mode === "file" ? null : promptText, modelVersion, thinkingTier };
}
var configuredMs = (v, min, max) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) && Math.floor(n) >= min && Math.floor(n) <= max ? Math.floor(n) : null;
};
var firstMs = (min, max, ...vals) => {
  for (const v of vals) {
    const ms = configuredMs(v, min, max);
    if (ms !== null) return ms;
  }
  return null;
};
var isBase64Chunk = (line) => {
  const s = line.trim();
  return Boolean(s) && !/\s/.test(s) && /^[A-Za-z0-9+/_-]{64,}={0,2}$/.test(s);
};
var isBase64Tail = (line) => {
  const s = line.trim();
  return Boolean(s) && !/\s/.test(s) && /^[A-Za-z0-9+/]{8,}={0,2}$/.test(s);
};
var isGarbageLine = (line, prevWasBase64 = false) => {
  const s = line.trim();
  return !s || !/\s/.test(s) && s.length >= 180 || isBase64Chunk(s) || prevWasBase64 && isBase64Tail(s) || /[A-Za-z0-9+/]{100,}={0,2}/.test(s);
};
var redactLive = (text) => redactInlineDiff(redactSecrets(redactCommandText(text)).text);
var redactLiveLine = (text) => redactLive(text).replace(/\s+/g, " ").trim();
var record = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : void 0;
function jsonLiveText(value) {
  const text = redactCommandText(stripVTControlCharacters2(textField(value)));
  return !isGarbageLine(text) && isSubstantiveProgressLine(text) ? redactLiveLine(text) : "";
}
function jsonLiveTool(frame) {
  const input = record(frame.input) ?? record(frame.arguments) ?? record(frame.parameters);
  const rawCommand = frame.command ?? frame.cmd ?? input?.command ?? input?.cmd;
  const command = typeof rawCommand === "string" ? jsonLiveText(rawCommand) : "";
  if (command) return `[cmd] ${command}`;
  const name = jsonLiveText(frame.toolName ?? frame.tool_name ?? frame.name ?? frame.tool);
  const target = jsonLiveText(input?.file_path ?? input?.path ?? frame.file_path ?? frame.path);
  return name ? `[tool] ${name}${target ? ` ${target}` : ""}` : "";
}
function jsonLiveStep(line) {
  let frame;
  try {
    frame = record(JSON.parse(line));
  } catch {
    return "";
  }
  if (!frame) return "";
  if (frame.type === "item.started" || frame.type === "item.completed") frame = record(frame.item);
  if (!frame) return "";
  if (frame.type === "tool_call" || frame.type === "tool_use" || frame.type === "command_execution" || frame.type === "mcp_tool_call") return jsonLiveTool(frame);
  if (!/^(?:assistant|message|agent_message|text|output_text|thinking|reasoning)$/.test(textField(frame.type))) return "";
  const message = record(frame.message) ?? frame;
  if (message.role && message.role !== "assistant" && message.role !== "model") return "";
  const text = jsonLiveText(message.text ?? message.data ?? message.thinking ?? message.content ?? frame.message);
  if (text || !Array.isArray(message.content)) return text;
  for (const part of message.content) {
    const block = record(part);
    if (!block) continue;
    const step = block.type === "tool_use" || block.type === "tool_call" ? jsonLiveTool(block) : block.type === "text" || block.type === "output_text" || block.type === "thinking" ? jsonLiveText(block.text ?? block.thinking) : "";
    if (step) return step;
  }
  return "";
}
function liveStep(line, prior, prevWasBase64 = false) {
  const physical = stripVTControlCharacters2(line).trimEnd(), raw = physical.trim();
  if (!raw) return { step: "", keep: "", base64: false };
  if (raw.startsWith("{") && raw.endsWith("}")) return { step: jsonLiveStep(raw).slice(0, STEP_MAX), keep: "", base64: false };
  if (raw.startsWith("[") && raw.endsWith("]")) return { step: "", keep: "", base64: false };
  if (isGarbageLine(raw, prevWasBase64)) return { step: "", keep: "", base64: isBase64Chunk(raw) || prevWasBase64 && isBase64Tail(raw) };
  const redactedLines = redactLive([...prior, physical].slice(-LIVE_CONTEXT_LINES).join("\n")).split(/\r?\n/).map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
  const last = redactedLines.at(-1) ?? "";
  if (!last) return { step: "", keep: physical, base64: false };
  if (isGarbageLine(last, prevWasBase64)) return { step: "", keep: physical, base64: false };
  const prev = prior.at(-1) ?? "";
  if ((DANGLING_KV_RE.test(prev) || DANGLING_BEARER_RE.test(prev)) && !/\s/.test(raw) && raw.length >= 8 && (last.includes(raw) || raw === last)) return { step: "", keep: physical, base64: false };
  return { step: last.length > STEP_MAX ? last.slice(0, STEP_MAX) : last, keep: physical, base64: false };
}
function seesEndMarker(line, role) {
  const s = line.trim();
  if (!s) return false;
  if (role === "review" && /^VERDICT:\s*(?:PASS|FAIL|ASK)\b/i.test(s)) return true;
  if (!s.startsWith("{") || !s.endsWith("}")) return false;
  try {
    const obj = JSON.parse(s);
    return obj?.type === "result" || obj?.type === "turn.completed" || obj?.type === "end" || obj?.type === "exec.result";
  } catch {
    return false;
  }
}
function seesProtocolError(line) {
  const s = line.trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return false;
  try {
    const obj = JSON.parse(s);
    const message = typeof obj.message === "string" ? obj.message : typeof obj.error?.message === "string" ? obj.error.message : "";
    if (/\b(?:reconnecting|retrying)\b/i.test(message)) return false;
    return Boolean(obj && typeof obj === "object" && (obj.is_error === true || obj.type === "error" || obj.type === "result" && obj.subtype === "error"));
  } catch {
    return false;
  }
}
function treeStamp(dir) {
  let max = 0, seen = 0;
  const walk = (current, depth) => {
    if (seen > 2e3 || depth < 0) return;
    let entries;
    try {
      entries = fs8.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (seen++ > 2e3) return;
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      const full = path9.join(current, ent.name);
      try {
        const st = fs8.statSync(full);
        if (st.mtimeMs > max) max = st.mtimeMs;
      } catch {
        continue;
      }
      if (ent.isDirectory()) walk(full, depth - 1);
    }
  };
  walk(dir, 1);
  return max;
}
function handleStart(reqFile) {
  const req = readJson(reqFile);
  if (!req?.dispatch_id || !req.receipt_path || !req.worktree || !req.prompt_path || !req.executor) {
    process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req?.dispatch_id ?? "", remote: "dead", kind: "error", error_code: "SPAWN_FAIL", summary: "invalid dispatch request" }));
    return 1;
  }
  if (req.host && req.host !== "local") {
    const err = { schema_version: 1, dispatch_id: req.dispatch_id, remote: "dead", kind: "error", error_code: "UNSUPPORTED", summary: `builtin local-runner supports host=local only (got ${req.host})` };
    writeJsonAtomic(req.receipt_path, err);
    process.stdout.write(JSON.stringify(err));
    return 0;
  }
  const spec = resolveSpec(req.executor);
  if (!spec) {
    const err = { schema_version: 1, dispatch_id: req.dispatch_id, remote: "dead", kind: "error", error_code: "UNSUPPORTED", summary: `unknown executor: ${req.executor} (configure runner.executors)` };
    writeJsonAtomic(req.receipt_path, err);
    process.stdout.write(JSON.stringify(err));
    return 0;
  }
  const runDir = path9.dirname(req.receipt_path), statePath = path9.join(runDir, "state.json"), diskSpec = { ...spec };
  delete diskSpec.env;
  const started = { schema_version: 1, dispatch_id: req.dispatch_id, remote: "alive", kind: "started" };
  writeJsonAtomic(statePath, { req, spec: diskSpec, started_at: (/* @__PURE__ */ new Date()).toISOString() });
  writeJsonAtomic(req.receipt_path, started);
  const workerEnv = { ...process.env };
  if (spec.env && Object.keys(spec.env).length) workerEnv.HUFU_SPEC_ENV_JSON = JSON.stringify(spec.env);
  Object.assign(workerEnv, slotPortEnv(req.slot_port));
  const worker = spawn(process.execPath, [fileURLToPath2(import.meta.url), "worker", "--state", statePath, "--mark", dispatchCommandMark(req.dispatch_id)], { detached: true, stdio: "ignore", windowsHide: true, shell: false, env: workerEnv });
  if (worker.pid) fs8.writeFileSync(path9.join(runDir, "worker.pid"), String(worker.pid), "utf8");
  worker.unref();
  process.stdout.write(JSON.stringify(started));
  return 0;
}
function handleStatus(reqFile) {
  const req = readJson(reqFile), id = req?.dispatch_id ?? "", rPath = req?.receipt_path ?? "";
  const runDir = rPath ? path9.dirname(rPath) : "";
  const state = runDir ? readJson(path9.join(runDir, "state.json")) : null;
  if (state?.req?.host && state.req.host !== "local") {
    process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote: "unknown" }));
    return 0;
  }
  const receipt = rPath ? readJson(rPath) : null;
  if (receipt && (receipt.remote === "dead" || receipt.remote === "unknown")) {
    process.stdout.write(JSON.stringify(receipt));
    return 0;
  }
  const workerPidPath = runDir ? path9.join(runDir, "worker.pid") : "";
  if (state && state.req?.dispatch_id === id && (isAlive(workerPidPath ? readPidFile(workerPidPath) : null) || isAlive(runDir ? readPidFile(path9.join(runDir, "child.pid")) : null) || workerPidPath && !fs8.existsSync(workerPidPath) && Date.now() - Date.parse(state.started_at || "") < 15e3)) {
    const live = runDir ? readJson(path9.join(runDir, "live.json")) : null;
    const activity = (typeof live?.activity === "string" ? redactLiveLine(live.activity).slice(0, ACTIVITY_MAX) : "") || void 0;
    process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote: "alive", kind: "started", ...activity ? { activity } : {} }));
    return 0;
  }
  const latest = rPath ? readJson(rPath) : null;
  if (latest && (latest.remote === "dead" || latest.remote === "unknown")) {
    process.stdout.write(JSON.stringify(latest));
    return 0;
  }
  if (!state) {
    process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote: "unknown" }));
    return 0;
  }
  const dead = { schema_version: 1, dispatch_id: id, remote: "dead", kind: "error", summary: "worker exited without receipt" };
  if (rPath) writeJsonAtomic(rPath, dead);
  process.stdout.write(JSON.stringify(dead));
  return 0;
}
function handleCancel(reqFile) {
  const req = readJson(reqFile), id = req?.dispatch_id ?? "", rPath = req?.receipt_path ?? "";
  const runDir = rPath ? path9.dirname(rPath) : "", state = runDir ? readJson(path9.join(runDir, "state.json")) : null;
  if (state?.req?.host && state.req.host !== "local") {
    process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote: "unknown" }));
    return 0;
  }
  const receipt = rPath ? readJson(rPath) : null;
  if (receipt?.remote === "dead") {
    process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote: "dead" }));
    return 0;
  }
  if (!state || state.req?.dispatch_id !== id) {
    process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote: "unknown" }));
    return 0;
  }
  const workerPid = runDir ? readPidFile(path9.join(runDir, "worker.pid")) : null, childPid = runDir ? readPidFile(path9.join(runDir, "child.pid")) : null;
  if (runDir) writeJsonAtomic(path9.join(runDir, "cancel.flag"), { cancelled_at: (/* @__PURE__ */ new Date()).toISOString() });
  const marks = [dispatchCommandMark(id), path9.join(runDir, "state.json")];
  let remote = "dead";
  if (isAlive(workerPid)) {
    const cmd2 = readProcessCommand(workerPid);
    if (cmd2 === null) remote = "unknown";
    else if (!hasDispatchMark(cmd2, marks)) remote = isAlive(childPid, true) ? "unknown" : "dead";
    else {
      killPid(childPid, true);
      killPid(workerPid, true);
      const childPidAfter = runDir ? readPidFile(path9.join(runDir, "child.pid")) : null;
      if (childPidAfter && childPidAfter !== childPid) killPid(childPidAfter, true);
      remote = !isAlive(childPid, true) && !isAlive(childPidAfter, true) && !isAlive(workerPid, true) ? "dead" : "unknown";
    }
  } else {
    killPid(childPid, true);
    const childPidAfter = runDir ? readPidFile(path9.join(runDir, "child.pid")) : null;
    if (childPidAfter && childPidAfter !== childPid) killPid(childPidAfter, true);
    remote = !isAlive(childPid, true) && !isAlive(childPidAfter, true) ? "dead" : "unknown";
  }
  if (remote === "dead" && rPath && !receipt?.remote?.match(/^(?:dead|unknown)$/)) {
    writeJsonAtomic(rPath, { schema_version: 1, dispatch_id: id, remote: "dead", kind: "error", summary: "cancelled" });
  }
  process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote }));
  return 0;
}
async function handleWorker(statePath) {
  const state = readJson(statePath);
  if (!state) return 1;
  const injected = envJson("HUFU_SPEC_ENV_JSON");
  delete process.env.HUFU_SPEC_ENV_JSON;
  const spec = injected ? { ...state.spec, env: injected } : state.spec;
  const { req } = state, runDir = path9.dirname(req.receipt_path), childPidFile = path9.join(runDir, "child.pid"), workerPidFile = path9.join(runDir, "worker.pid"), livePath = path9.join(runDir, "live.json");
  if (fs8.existsSync(path9.join(runDir, "cancel.flag"))) {
    writeJsonAtomic(req.receipt_path, { schema_version: 1, dispatch_id: req.dispatch_id, remote: "dead", kind: "error", summary: "cancelled before spawn" });
    return 0;
  }
  let promptText = "";
  try {
    promptText = fs8.readFileSync(req.prompt_path, "utf8");
  } catch (e) {
    writeJsonAtomic(req.receipt_path, { schema_version: 1, dispatch_id: req.dispatch_id, remote: "dead", kind: "error", error_code: "SPAWN_FAIL", summary: `failed to read prompt: ${e.message}` });
    return 0;
  }
  let spawnReq = req;
  if (req.role === "review" && spec.review_diff_mode === "inline") {
    if (!isSha40(req.base_sha) || !isSha40(req.head_sha)) {
      writeJsonAtomic(req.receipt_path, { schema_version: 1, dispatch_id: req.dispatch_id, remote: "dead", kind: "error", error_code: "SPAWN_FAIL", summary: "inline review requires valid 40-char base_sha and head_sha" });
      return 0;
    }
    const diffRange = `${req.base_sha}..${req.head_sha}`;
    const gitDiffSync = (gArgs) => execFileSync("git", ["-C", req.worktree, ...gArgs], { encoding: "utf8", shell: false, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
    try {
      promptText = formatInlinePrompt(promptText, gitDiffSync(["diff", "--stat", diffRange]), gitDiffSync(["diff", diffRange]), diffRange, diffCap(spec));
    } catch (e) {
      const err = e;
      const msg = (typeof err.stderr === "string" ? err.stderr : err.message || "git diff failed").trim().slice(0, 200);
      writeJsonAtomic(req.receipt_path, { schema_version: 1, dispatch_id: req.dispatch_id, remote: "dead", kind: "error", error_code: "SPAWN_FAIL", summary: `inline review git diff failed: ${msg}` });
      return 0;
    }
    if (spec.prompt_mode === "file") {
      const inlinePath = path9.join(runDir, "prompt-inline.md");
      fs8.writeFileSync(inlinePath, promptText, "utf8");
      spawnReq = { ...req, prompt_path: inlinePath };
    }
  }
  const { bin, args, stdinText, modelVersion, thinkingTier } = cmdSpawn(spec, spawnReq, promptText);
  const limits = req, specLimits = spec;
  const explicitTimeoutMs = firstMs(200, SAFETY_CAP_MS, req.timeout_ms, spec.timeout_ms, process.env.HUFU_WORKER_TIMEOUT_MS);
  const hardTimeoutMs = firstMs(200, SAFETY_CAP_MS, limits.hard_timeout_ms, specLimits.hard_timeout_ms, process.env.HUFU_HARD_TIMEOUT_MS) ?? (explicitTimeoutMs === null ? null : Math.min(explicitTimeoutMs * 2, explicitTimeoutMs + 9e5));
  const silenceMs = firstMs(200, SAFETY_CAP_MS, limits.silence_ms, specLimits.silence_ms, process.env.HUFU_SILENCE_MS) ?? SILENCE_DEFAULT_MS;
  const tailGraceMs = firstMs(200, 12e4, limits.tail_grace_ms, specLimits.tail_grace_ms, process.env.HUFU_TAIL_GRACE_MS) ?? TAIL_GRACE_DEFAULT_MS;
  const safetyCapMs = configuredMs(process.env.HUFU_SAFETY_CAP_MS, 6e4, 24 * 60 * 60 * 1e3) ?? SAFETY_CAP_MS;
  const graceMs = explicitTimeoutMs !== null ? Math.min(12e4, Math.max(200, Math.floor(explicitTimeoutMs / 2))) : 0;
  const checkMs = Math.min(1e3, Math.max(50, Math.floor(Math.min(explicitTimeoutMs ?? SAFETY_CAP_MS, hardTimeoutMs ?? SAFETY_CAP_MS, silenceMs, tailGraceMs) / 4)));
  const initialHead = req.role === "impl" || explicitTimeoutMs !== null ? gitHead(req.worktree) : null, commitBase = req.base_sha ?? initialHead;
  let spawnedPid, childStartedMs = null, childFinishedMs = null, firedLimit = hardTimeoutMs ?? explicitTimeoutMs ?? safetyCapMs, watcher = null, prevHead = initialHead, firstCommitMs = null;
  const startedAt = performance.now(), logPath = path9.join(runDir, "output.log");
  let stdoutJsonLogTruncated = false;
  const asyncTaskkill = (pid, force) => {
    try {
      spawn("taskkill", [...force ? ["/F"] : [], "/T", "/PID", String(pid)], { shell: false, windowsHide: true, stdio: "ignore" }).on("error", () => {
      });
    } catch {
    }
  };
  const res = await new Promise((resolve) => {
    let stdout = "", stderr = "", stdoutJsonLog = "", stderrJsonLog = "", done = false, stdinErr = "", killReason = null;
    let lastAct = "", lastProgressAt = startedAt, lastFsAt = 0, lastLiveWriteAt = 0, liveWritten = false, stalled = false, markerArmed = false, sawProtocolError = false, logBytes = 0, liveQueued = false, prevStamp = 0;
    const slotEnv = slotPortEnv(req.slot_port);
    const recentSteps = [], env = { ...buildWorkerEnv(process.env, spec.env_passthrough, spec.env), ...slotEnv };
    if (!slotEnv.HUFU_SLOT_PORT) delete env.HUFU_SLOT_PORT;
    let lastOutputIso = (/* @__PURE__ */ new Date()).toISOString();
    let timer, hardTimer, giveUpTimer, settleTimer;
    const clearAllTimers = () => {
      if (timer) clearInterval(timer);
      if (hardTimer) clearTimeout(hardTimer);
      if (giveUpTimer) clearTimeout(giveUpTimer);
      if (settleTimer) clearTimeout(settleTimer);
      try {
        watcher?.close();
      } catch {
      }
      watcher = null;
    };
    const flushLive = () => {
      const steps = recentSteps.slice(-STEP_KEEP).map((step) => redactLiveLine(step).slice(0, STEP_MAX)).filter(Boolean);
      const activity = lastAct ? redactLiveLine(lastAct).slice(0, ACTIVITY_MAX) : "";
      try {
        writeJsonAtomic(livePath, { recent_steps: steps, last_output_at: lastOutputIso, stalled, updated_at: (/* @__PURE__ */ new Date()).toISOString(), ...activity ? { activity } : {} });
        liveWritten = true;
        lastLiveWriteAt = performance.now();
      } catch {
      }
    };
    const scheduleLive = () => {
      if (!liveQueued) {
        liveQueued = true;
        queueMicrotask(() => {
          liveQueued = false;
          if (!done) flushLive();
        });
      }
    };
    const markOutput = () => {
      lastOutputIso = (/* @__PURE__ */ new Date()).toISOString();
      if (!liveWritten || performance.now() - lastLiveWriteAt >= 500) scheduleLive();
    };
    const appendLog = (text) => {
      if (!text || logBytes >= MAX_DISK_LOG) return;
      const piece = text.slice(0, MAX_DISK_LOG - logBytes);
      try {
        fs8.appendFileSync(logPath, piece, "utf8");
        logBytes += Buffer.byteLength(piece, "utf8");
      } catch {
      }
    };
    const settle = (extra) => {
      if (done) return;
      done = true;
      childFinishedMs = Date.now();
      flushLive();
      clearAllTimers();
      resolve({
        code: killReason === "cancel" || killReason === "timeout" ? null : extra.code,
        stdout,
        stderr,
        stdoutJsonLog,
        stderrJsonLog,
        logWrittenBytes: logBytes,
        ...extra.errCode ? { errCode: extra.errCode } : {},
        ...killReason === "timeout" ? { timedOut: true } : {},
        ...killReason === "cancel" ? { cancelled: true } : {},
        ...killReason === "settle" ? { settled: true } : {},
        ...sawProtocolError ? { sawProtocolError: true } : {},
        reaped: extra.reaped,
        stdinErr
      });
    };
    const finishKill = (why) => {
      if (done || killReason) return;
      killReason = why;
      if (timer) clearInterval(timer);
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = void 0;
      }
      const pid = child.pid;
      if (!pid) {
        settle({ code: null, reaped: true });
        return;
      }
      if (process.platform === "win32") asyncTaskkill(pid, false);
      else killPosix(pid, "SIGTERM");
      hardTimer = setTimeout(() => {
        if (!done) {
          if (process.platform === "win32") asyncTaskkill(pid, true);
          else killPosix(pid, "SIGKILL");
          try {
            child.kill("SIGKILL");
          } catch {
          }
        }
      }, 800);
      giveUpTimer = setTimeout(() => {
        settle({ code: null, reaped: false });
      }, 2800);
    };
    const bindStream = (stream, sink, onJsonLine) => {
      const dec = new StringDecoder("utf8"), rawWindow = [];
      let pending = "", ended = false, prevBase64 = false;
      const onLine = (line) => {
        if (isSubstantiveProgressLine(line)) {
          lastProgressAt = performance.now();
          if (stalled) {
            stalled = false;
            scheduleLive();
          }
        }
        const trimmed = line.trim();
        const endMarker = seesEndMarker(trimmed, req.role), protocolError = seesProtocolError(trimmed);
        if (endMarker && !protocolError) sawProtocolError = false;
        if (endMarker && !markerArmed && !done && !killReason) {
          markerArmed = true;
          settleTimer = setTimeout(() => finishKill("settle"), tailGraceMs);
        }
        if (protocolError) sawProtocolError = true;
        if (trimmed.startsWith("{") && trimmed.endsWith("}")) onJsonLine(compactRunnerSignatures(trimmed));
        const { step, keep, base64 } = liveStep(line, rawWindow, prevBase64);
        prevBase64 = base64;
        if (keep) {
          rawWindow.push(keep);
          if (rawWindow.length > LIVE_CONTEXT_LINES) rawWindow.splice(0, rawWindow.length - LIVE_CONTEXT_LINES);
        }
        if (!step || recentSteps.at(-1) === step) return;
        recentSteps.push(step);
        if (recentSteps.length > STEP_KEEP) recentSteps.splice(0, recentSteps.length - STEP_KEEP);
        lastAct = step;
        scheduleLive();
      };
      const take = (text, final) => {
        if (text) sink(text);
        pending += text;
        for (; ; ) {
          const nl = pending.indexOf("\n");
          if (nl < 0) break;
          let line = pending.slice(0, nl);
          pending = pending.slice(nl + 1);
          if (line.endsWith("\r")) line = line.slice(0, -1);
          onLine(line);
        }
        if (pending.length > MAX_MEM) {
          onLine(pending);
          pending = "";
        }
        if (final && pending) {
          const line = pending.endsWith("\r") ? pending.slice(0, -1) : pending;
          pending = "";
          if (line) onLine(line);
        }
      };
      stream?.on("data", (chunk) => {
        if (!ended) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (buf.length) markOutput();
          take(dec.write(buf), false);
        }
      });
      stream?.on("end", () => {
        if (!ended) {
          ended = true;
          take(dec.end(), true);
        }
      });
    };
    childStartedMs = Date.now();
    prevStamp = treeStamp(req.worktree);
    const child = spawn(bin, args, { cwd: req.worktree, shell: false, windowsHide: true, env, stdio: ["pipe", "pipe", "pipe"], ...process.platform !== "win32" ? { detached: true } : {} });
    spawnedPid = child.pid;
    if (child.pid) try {
      fs8.writeFileSync(childPidFile, String(child.pid), "utf8");
    } catch {
    }
    try {
      watcher = fs8.watch(req.worktree, { recursive: true }, (_ev, filename) => {
        const name = filename == null ? "" : String(filename);
        if (name && name !== ".git" && !name.startsWith(".git/") && !name.startsWith(".git\\")) lastFsAt = performance.now();
      });
      watcher.on("error", () => {
      });
    } catch {
      watcher = null;
    }
    bindStream(child.stdout, (text) => {
      stdout = capTail(stdout, text);
      appendLog(text);
    }, (jl) => {
      if (stdoutJsonLog.length + jl.length + 1 <= MAX_JSON_LOG) stdoutJsonLog += `${jl}
`;
      else stdoutJsonLogTruncated = true;
    });
    bindStream(child.stderr, (text) => {
      stderr = capTail(stderr, text);
      appendLog(text);
    }, (jl) => {
      if (stderrJsonLog.length + jl.length + 1 <= MAX_JSON_LOG) stderrJsonLog += `${jl}
`;
    });
    child.stdin?.on("error", (e) => {
      stdinErr = e.message || "stdin error";
    });
    child.on("error", (e) => {
      stderr = capTail(stderr, e.message);
      settle({ code: null, errCode: e.code, reaped: true });
    });
    child.on("close", (code) => {
      settle({ code, reaped: true });
    });
    if (fs8.existsSync(path9.join(runDir, "cancel.flag"))) {
      finishKill("cancel");
      return;
    }
    timer = setInterval(() => {
      if (done || killReason) return;
      if (fs8.existsSync(path9.join(runDir, "cancel.flag"))) {
        finishKill("cancel");
        return;
      }
      const stamp = treeStamp(req.worktree);
      if (stamp > prevStamp) lastFsAt = performance.now();
      prevStamp = stamp;
      const monoNow = performance.now(), elapsed = monoNow - startedAt;
      const nearTimeout = explicitTimeoutMs !== null && prevHead !== null && elapsed + graceMs >= explicitTimeoutMs;
      const head = req.role === "impl" || nearTimeout ? gitHead(req.worktree) : prevHead;
      if (req.role === "impl" && firstCommitMs === null && head && commitBase && head !== commitBase) firstCommitMs = Date.now();
      if (head && head !== prevHead) {
        prevHead = head;
        lastProgressAt = monoNow;
      }
      lastProgressAt = Math.max(lastProgressAt, lastFsAt);
      const nowStalled = monoNow - lastProgressAt >= silenceMs;
      if (nowStalled !== stalled) {
        stalled = nowStalled;
        flushLive();
      }
      if (hardTimeoutMs !== null && elapsed >= hardTimeoutMs) {
        firedLimit = hardTimeoutMs;
        finishKill("timeout");
        return;
      }
      if (elapsed >= safetyCapMs) {
        firedLimit = safetyCapMs;
        finishKill("timeout");
        return;
      }
      if (explicitTimeoutMs === null || markerArmed || elapsed < explicitTimeoutMs) return;
      if (monoNow - lastProgressAt < graceMs) return;
      firedLimit = explicitTimeoutMs;
      finishKill("timeout");
    }, checkMs);
    if (stdinText !== null) child.stdin?.write(stdinText);
    child.stdin?.end();
  });
  try {
    fs8.unlinkSync(livePath);
  } catch {
  }
  const combined = capTail([res.stdout, res.stderr].filter(Boolean).join("\n"), "", MAX_DISK_LOG);
  if (res.logWrittenBytes === 0 && !fs8.existsSync(logPath) && combined) {
    try {
      fs8.writeFileSync(logPath, combined, "utf8");
    } catch {
    }
  }
  const afterHead = gitHead(req.worktree), settleOk = Boolean(res.settled && res.reaped && !res.sawProtocolError);
  const exitCode = res.settled ? settleOk ? 0 : typeof res.code === "number" && res.code !== 0 ? res.code : 1 : res.code;
  const fam = familyOfSpec(req.executor, spec);
  const hint = { cli: req.executor, family: fam };
  const stdoutUsageExt = extractCliUsage2(res.stdoutJsonLog || res.stdout, hint);
  const bufferedText = stdoutUsageExt.assistant_text?.trim();
  const assistantText = res.stdout.length >= MAX_MEM && !stdoutJsonLogTruncated && bufferedText ? bufferedText : extractCliUsage2(res.stdout, hint).assistant_text?.trim() || bufferedText;
  const cleanText = assistantText ? redactRunnerText(assistantText) : "";
  const summary = runnerResultSummary(cleanText, combined, res.stderr, exitCode);
  const usage = stdoutUsageExt.usage ?? extractCliUsage2(res.stderrJsonLog || res.stderr, { cli: req.executor, family: fam }).usage ?? void 0;
  let obs;
  if (res.cancelled || res.timedOut) {
    const stillAlive = !res.reaped && isAlive(spawnedPid, true);
    if (!stillAlive) try {
      fs8.unlinkSync(childPidFile);
    } catch {
    }
    obs = res.cancelled ? { schema_version: 1, dispatch_id: req.dispatch_id, remote: stillAlive ? "unknown" : "dead", kind: "error", summary: "cancelled" } : { schema_version: 1, dispatch_id: req.dispatch_id, remote: stillAlive ? "unknown" : "dead", kind: "error", error_code: "INFRA_TIMEOUT", summary: `worker timeout after ${firedLimit}ms` };
  } else {
    try {
      fs8.unlinkSync(childPidFile);
    } catch {
    }
    if (res.stdinErr && stdinText) obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: "dead", kind: "error", error_code: "SPAWN_FAIL", summary: `failed to deliver prompt via stdin: ${res.stdinErr}` };
    else if (exitCode !== 0 || res.sawProtocolError) {
      const spawnErr = res.errCode === "ENOENT" || res.errCode === "EINVAL" || res.errCode === "EACCES";
      const error_code = spawnErr ? "SPAWN_FAIL" : quotaFromStderrTail(res.stderr) ? "QUOTA_FREEZE" : void 0;
      obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: "dead", kind: "error", ...exitCode !== null ? { exit_code: exitCode } : {}, ...error_code ? { error_code } : {}, ...error_code === "QUOTA_FREEZE" ? { retry_after_sec: 120 } : {}, ...usage ? { usage } : {}, summary: spawnErr ? `CLI spawn failed (${res.errCode}): ${spec.command}` : summary };
    } else if (req.role === "review") {
      const sumPath = path9.join(runDir, "review-summary.md");
      fs8.writeFileSync(sumPath, cleanText || redactRunnerText(compactRunnerSignatures(res.stdout || combined)) || "empty review output", { encoding: "utf8", mode: 384 });
      const realHead = afterHead && /^[0-9a-f]{40}$/i.test(afterHead) ? afterHead.toLowerCase() : "";
      if (req.head_sha && realHead && req.head_sha !== realHead) obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: "dead", kind: "error", exit_code: 0, summary: "worktree HEAD changed during review" };
      else {
        const parsed = parseVerdict(assistantText || res.stdout), passOk = parsed.verdict !== "pass" || Boolean(realHead && realHead === (req.head_sha || realHead));
        obs = !(realHead && passOk) ? { schema_version: 1, dispatch_id: req.dispatch_id, remote: "dead", kind: "error", exit_code: 0, summary: "missing 40-char head_sha for review" } : { schema_version: 1, dispatch_id: req.dispatch_id, remote: "dead", kind: "done", exit_code: 0, review: { family: fam, head_sha: realHead, verdict: parsed.verdict, verdict_invalid: parsed.verdict_invalid, summary_path: sumPath }, ...usage ? { usage } : {}, summary };
      }
    } else obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: "dead", kind: "done", exit_code: 0, ...afterHead ? { head_sha: afterHead } : {}, ...usage ? { usage } : {}, summary };
  }
  if (modelVersion) obs.model_version = modelVersion;
  if (thinkingTier) obs.thinking = thinkingTier;
  if (childStartedMs !== null) obs.worker_duration_ms = Math.max(0, (childFinishedMs ?? Date.now()) - childStartedMs);
  if (req.role === "impl") {
    if (firstCommitMs === null && afterHead && commitBase && afterHead !== commitBase) firstCommitMs = childFinishedMs ?? Date.now();
    obs.post_commit_linger_ms = firstCommitMs === null ? null : Math.max(0, (childFinishedMs ?? Date.now()) - firstCommitMs);
  }
  writeJsonAtomic(req.receipt_path, obs);
  try {
    fs8.unlinkSync(workerPidFile);
  } catch {
  }
  return 0;
}
var argv = process.argv.slice(2);
var cmd = argv[0];
var argAfter = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] ?? "" : "";
};
if (cmd === "start") process.exitCode = handleStart(argAfter("--request"));
else if (cmd === "status") process.exitCode = handleStatus(argAfter("--request"));
else if (cmd === "cancel") process.exitCode = handleCancel(argAfter("--request"));
else if (cmd === "worker") void handleWorker(argAfter("--state")).then((c) => {
  process.exitCode = c;
});
else {
  process.stderr.write("usage: local-runner <start|status|cancel|worker>\n");
  process.exitCode = 1;
}
