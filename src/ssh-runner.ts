import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { envJson, readJson, writeJsonAtomic } from './runner-io.ts';
import { resolveExecutorFamily, type DispatchObservation, type DispatchRequest, type ExecutorSpec, type SshHostSpec } from './types.ts';

export type SshExecFn = (
  bin: string,
  args: string[],
  opts: { stdinText?: string; timeoutMs?: number },
) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean; errCode?: string }>;

export interface SshRunnerEnv {
  executors?: Record<string, ExecutorSpec>;
  families?: Record<string, string>;
  sshHosts?: Record<string, SshHostSpec>;
}

const VALID_OPS = new Set(['start', 'status', 'cancel', 'inspect', 'merge-base', 'is-ancestor', 'merge-local', 'gc', 'host-probe', 'resolve-ref', 'ensure-worktree']);

const REMOTE_PY = String.raw`
import hashlib, json, os, re, shutil, signal, subprocess, sys, threading, time
from pathlib import Path

DISPATCH_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$")
SHA40_RE = re.compile(r"^[0-9a-f]{40}$")
QUOTA_RE = re.compile(r"\b429\b|rate[-_ ]?limit|quota exceeded|too many requests|usage limit", re.I)
ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
HARD_GIT_BLOCK = re.compile(r"^(?:GITLAB_TOKEN|GLAB_TOKEN|GH_TOKEN|GITHUB_TOKEN|CI_JOB_TOKEN|GIT_ASKPASS|GITLAB_PRIVATE_TOKEN|GL_TOKEN|GITHUB_PAT|GH_ENTERPRISE_TOKEN|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG_PARAMETERS)$", re.I)
HOST_NEST = re.compile(r"^(?:CLAUDECODE|CLAUDE_CODE_(?!OAUTH_TOKEN$).*|CODEX_(?!HOME$).*|ANTIGRAVITY_.*|AGENT_AUTOLOOP_.*|HUFU_RUNNER_.*)$", re.I)

PRESETS = {
    "claude": {"command": "claude", "args": ["-p", "--output-format", "text", "--dangerously-skip-permissions"], "review_args": ["-p", "--output-format", "text", "--permission-mode", "plan"], "family": "claude", "prompt_mode": "stdin"},
    "codex": {"command": "codex", "args": ["exec", "--dangerously-bypass-approvals-and-sandbox", "--ephemeral", "-"], "review_args": ["exec", "--sandbox", "read-only", "--ephemeral", "-"], "review_diff_mode": "inline", "family": "openai", "prompt_mode": "stdin"},
    "gemini": {"command": "gemini", "args": ["--yolo"], "review_args": [], "review_diff_mode": "inline", "family": "gemini", "prompt_mode": "stdin"},
    "grok": {"command": "grok", "args": ["--prompt-file", "{prompt_file}", "--cwd", "{worktree}", "--no-memory", "--no-subagents", "--disable-web-search", "--always-approve"], "review_args": ["--prompt-file", "{prompt_file}", "--cwd", "{worktree}", "--no-memory", "--no-subagents", "--disable-web-search", "--tools", "Read,Grep,Glob", "--disallowed-tools", "Write", "--always-approve"], "family": "grok", "prompt_mode": "file"},
    "pi": {"command": "pi", "args": ["-p", "--no-session", "--no-mcp", "--no-skills", "--no-approve", "@{prompt_file}"], "review_args": ["-p", "--no-session", "--no-mcp", "--no-skills", "--no-approve", "--tools", "read,grep,find,ls", "@{prompt_file}"], "family": "pi", "prompt_mode": "file"},
}

def _ci_pat(w: str) -> str:
    return "".join(f"[{c}{c.lower()}]" if "A" <= c <= "Z" else c for c in w)

INLINE_PEM_RE = re.compile(r"-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)")
_BEARER_CI = _ci_pat("BEARER")
_KV_NAMES_CI = "|".join(_ci_pat(k) for k in ("TOKEN", "SECRET", "PASSWORD", "API_KEY", "PRIVATE_KEY", "CREDENTIAL"))
_CODE_KW_GUARD = r"(?!(?:continue|abstract|debugger|function|interface|namespace|protected|implements|instanceof|arguments|package|private|default|extends|finally)(?=[ \t]*(?:\r?\n|$)))"
_PURE_LINE_TOK = rf"{_CODE_KW_GUARD}(?:[A-Za-z0-9._~/][A-Za-z0-9._~+/-]{{7,}}|(?<=[ \t])[A-Za-z0-9._~+/-]{{8,}})={{0,2}}(?=[ \t]*(?:\r?\n|$))"
_KV_LINE_TOK = rf"{_CODE_KW_GUARD}(?:[A-Za-z0-9._~/][^\s'\",}}\]\x60\\=]*|(?<=[ \t])[^\s'\",}}\]\x60\\=]+)={{0,2}}(?=[ \t]*(?:\r?\n|$))"
_WRAP_CONT = rf"(?:\\[ \t]*(?:\r?\n\\ No newline at end of file)?\r?\n[+\- ]?[ \t]*[A-Za-z0-9._~+/-]+={{0,2}}|(?:\r?\n\\ No newline at end of file)?\r?\n[+\- ]?[ \t]*{_PURE_LINE_TOK})"
_BEARER_HEAD = r"(?:[ \t]*\\[ \t]*(?:\r?\n\\ No newline at end of file)?\r?\n[+\- ]?[ \t]*|[ \t]+)"
INLINE_BEARER_RE = re.compile(rf"(?<![A-Za-z0-9_])(?<![^\r\n]-){_BEARER_CI}((?:{_BEARER_HEAD}[A-Za-z0-9._~+/-]{{8,}}={{0,2}}|(?:\r?\n\\ No newline at end of file)?\r?\n[+\- ]?[ \t]*{_PURE_LINE_TOK})(?:{_WRAP_CONT})*)(?![A-Za-z0-9._~+/=-])")
_Q_LINE_VAL = r"\"(?:\\.|[^\"\\\r\n])*\"?|'(?:\\.|[^'\\\r\n])*'?"
_KV_VAL_CORE = rf"{_Q_LINE_VAL}|[^\s'\",}}\]\x60\\]+(?:\\(?![ \t]*\r?\n)[^\s'\",}}\]\x60\\]*)*(?:{_WRAP_CONT})*"
_KV_NEXT_LINE = rf"(?:\\[ \t]*)?(?:\r?\n\\ No newline at end of file)?\r?\n[+\- ]?[ \t]*(?:{_Q_LINE_VAL}|{_KV_LINE_TOK})(?:{_WRAP_CONT})*"
INLINE_KV_RE = re.compile(rf"(?<![A-Za-z0-9_])([\"']?[A-Za-z0-9_]*(?:{_KV_NAMES_CI})[\"']?[ \t]*[:=][ \t]*)({_KV_VAL_CORE}|{_KV_NEXT_LINE})")
INLINE_TOKEN_RE = re.compile(r"(?:\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{10,}|gldt-[A-Za-z0-9_-]{10,}|glrt-[A-Za-z0-9_-]{10,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,})\b|(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-]))")

def _line_start_char(text: str, pos: int) -> str:
    return text[0] if pos <= 0 and text else (text[text.rfind("\n", 0, pos) + 1] if pos > 0 else "")

def _split_opposite_diff(val: str, start_char: str):
    pat = r"\r?\n\+" if start_char == "-" else (r"\r?\n-" if start_char == "+" else None)
    if not pat:
        return val, ""
    mm = re.search(pat, val)
    return (val[:mm.start()], val[mm.start():]) if mm else (val, "")

def redact_inline(text: str) -> str:
    src = text or ""
    out = INLINE_PEM_RE.sub("[REDACTED]", src)
    def _sub_bearer(m):
        head, tail = _split_opposite_diff(m.group(1), _line_start_char(m.string, m.start()))
        return f"Bearer [REDACTED]{tail}" if head.strip() else m.group(0)
    out = INLINE_BEARER_RE.sub(_sub_bearer, out)
    def _sub_kv(m):
        head, tail = _split_opposite_diff(m.group(2), _line_start_char(m.string, m.start()))
        val = head.strip()
        if not val:
            return m.group(0)
        if val[0] in ("'", '"'):
            closed = len(val) >= 2 and val[-1] == val[0]
            return f"{m.group(1)}{val[0]}[REDACTED]{val[0] if closed else ''}{tail}"
        return f"{m.group(1)}[REDACTED]{tail}"
    out = INLINE_KV_RE.sub(_sub_kv, out)
    return INLINE_TOKEN_RE.sub("[REDACTED]", out)

def _mode(p: Path, mode: int) -> None:
    try:
        os.chmod(p, mode)
    except OSError:
        pass

def atomic_write(p: Path, obj) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(f"{p.name}.tmp.{os.getpid()}.{int(time.time() * 1000)}")
    tmp.write_text(json.dumps(obj, ensure_ascii=False), encoding="utf-8")
    _mode(tmp, 0o600)
    os.replace(tmp, p)
    _mode(p, 0o600)

def read_json(p: Path):
    try:
        return json.loads(p.read_text(encoding="utf-8")) if p.is_file() else None
    except Exception:
        return None

def read_pid(p: Path):
    try:
        v = int(p.read_text(encoding="utf-8").strip())
        return v if v > 0 else None
    except Exception:
        return None

def is_alive(pid) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False

def is_pg_alive(pgid) -> bool:
    if not isinstance(pgid, int) or pgid <= 0:
        return False
    try:
        os.killpg(pgid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False

def kill_tree(pid) -> None:
    if not is_alive(pid) and not is_pg_alive(pid):
        return
    try:
        os.killpg(pid, signal.SIGTERM)
    except Exception:
        try:
            os.kill(pid, signal.SIGTERM)
        except Exception:
            pass
    for _ in range(10):
        if not is_alive(pid) and not is_pg_alive(pid):
            return
        time.sleep(0.1)
    try:
        os.killpg(pid, signal.SIGKILL)
    except Exception:
        try:
            os.kill(pid, signal.SIGKILL)
        except Exception:
            pass

def runs_root(host_cfg: dict) -> Path:
    raw = str(host_cfg.get("runs_dir") or "~/.hufu/runs")
    expanded = Path(os.path.expanduser(raw))
    if expanded.is_symlink():
        raise ValueError("unsafe runs_root symlink")
    root = expanded.resolve()
    root.mkdir(parents=True, exist_ok=True)
    _mode(root, 0o700)
    return root

def validate_id(did: str) -> Path:
    if not isinstance(did, str) or not DISPATCH_RE.fullmatch(did):
        raise ValueError(f"invalid dispatch_id: {did!r}")
    return Path(did)

def run_dir_for(host_cfg: dict, did: str, fallback_legacy: bool = False) -> Path:
    validate_id(did)
    root = runs_root(host_cfg)
    prefix = (re.sub(r"[^A-Za-z0-9._-]", "_", did).strip("._") or "dispatch")[:64]
    digest = hashlib.sha256(did.encode("utf-8")).hexdigest()[:16]
    cand = root / f"{prefix}_{digest}"
    if cand.is_symlink():
        raise ValueError(f"unsafe symlink run_dir for dispatch_id: {did!r}")
    target = cand.resolve()
    if target.parent != root:
        raise ValueError(f"unsafe run_dir for dispatch_id: {did!r}")
    if fallback_legacy and not (target / "state.json").is_file() and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", did):
        leg = root / did
        if not leg.is_symlink() and leg.resolve().parent == root and (leg / "state.json").is_file():
            st = read_json(leg / "state.json")
            if isinstance(st, dict) and isinstance(st.get("req"), dict) and st["req"].get("dispatch_id") == did:
                return leg.resolve()
    return target

def norm_family(val: str) -> str:
    lo = val.lower()
    if lo.startswith(("claude", "anthropic")):
        return "claude"
    if lo.startswith(("gemini", "google")):
        return "gemini"
    if lo.startswith("deepseek"):
        return "deepseek"
    if lo.startswith("qwen"):
        return "qwen"
    if lo.startswith("opencode"):
        return "opencode"
    if lo.startswith("aider"):
        return "aider"
    if lo.startswith(("cursor-grok", "grok", "xai")):
        return "grok"
    if lo.startswith(("codex", "gpt", "openai")):
        return "openai"
    if lo.startswith("kimi"):
        return "kimi"
    if "minimax" in lo:
        return "minimax"
    if lo.startswith("glm") or "-glm" in lo or lo.startswith("zhipu"):
        return "zhipu"
    return ""

def resolve_family(executor: str, spec: dict, families: dict) -> str:
    if isinstance(families, dict):
        f = families.get(executor) or families.get(executor.lower())
        if isinstance(f, str) and f.strip():
            return norm_family(f.strip()) or f.strip().lower()
    if isinstance(spec.get("family"), str) and spec["family"].strip():
        return norm_family(spec["family"].strip()) or spec["family"].strip().lower()
    base = Path(str(spec.get("command") or executor)).stem
    return norm_family(executor) or norm_family(base)

def _env_blocked(k: str) -> bool:
    ku = k.upper()
    return bool(HARD_GIT_BLOCK.match(k) or HOST_NEST.match(k) or ku == "SSH_AUTH_SOCK" or "ASKPASS" in ku)

def build_worker_env(spec: dict, host_cfg: dict) -> dict:
    env = {}
    for k, v in os.environ.items():
        if not _env_blocked(k):
            env[k] = v
    layers = []
    if isinstance(host_cfg, dict):
        layers.append(host_cfg.get("env"))
    if isinstance(spec, dict):
        layers.append(spec.get("env"))
    for src in layers:
        if isinstance(src, dict):
            for k, v in src.items():
                if isinstance(k, str) and isinstance(v, str) and not _env_blocked(k):
                    env[k] = v
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_SSH_COMMAND"] = "false"
    env["GIT_CONFIG_PARAMETERS"] = "'core.sshCommand=false' 'ssh.forwardAgent=false'"
    env["HUFU_WORKER"] = "1"
    env["HUFU_DISABLE_HOOKS"] = "1"
    return env

def _git(args, **kwargs):
    env = os.environ.copy()
    extra = kwargs.pop("env", None)
    if isinstance(extra, dict):
        env.update({str(k): str(v) for k, v in extra.items()})
    env["GIT_TERMINAL_PROMPT"] = "0"
    return subprocess.run(args, env=env, **kwargs)

def _text(v) -> str:
    return v.strip() if isinstance(v, str) else ""

def resolved_thinking(req: dict, spec: dict, host_cfg: dict) -> str:
    host = host_cfg if isinstance(host_cfg, dict) else {}
    for src in (req.get("thinking"), spec.get("thinking"), host.get("thinking")):
        s = _text(src)
        if s:
            return s
    return ""

def model_from_argv(args: list) -> str:
    for i, item in enumerate(args):
        s = str(item)
        if s == "--":
            break
        if s in ("--model", "-m") and i + 1 < len(args):
            nxt = str(args[i + 1]).strip()
            if nxt and not nxt.startswith("-") and "{" not in nxt:
                return nxt
        if s.startswith("--model="):
            nxt = s.split("=", 1)[1].strip()
            if nxt and "{" not in nxt:
                return nxt
    return ""

def _has_model_flag(args: list) -> bool:
    for a in args:
        s = str(a)
        if s == "--":
            break
        if s == "--model" or s == "-m" or s.startswith("--model="):
            return True
    return False

def launched_model(args: list, raw_args: list, spec: dict) -> str:
    flagged = model_from_argv(args)
    if flagged:
        return flagged
    model = _text(spec.get("model"))
    if model and any("{model}" in str(x) for x in raw_args):
        return model
    return ""

def thinking_from_argv(args: list) -> str:
    for i, item in enumerate(args):
        s = str(item)
        if s == "--":
            break
        if s in ("--effort", "--reasoning-effort", "--thinking") and i + 1 < len(args):
            nxt = str(args[i + 1]).strip()
            if nxt and not nxt.startswith("-") and "{" not in nxt:
                return nxt
        m_eq = re.match(r"^--(?:effort|reasoning-effort|thinking)=(.+)$", s)
        if m_eq:
            val = m_eq.group(1).strip()
            if val and "{" not in val:
                return val
        if s in ("-c", "--config") and i + 1 < len(args):
            m_cfg = re.match(r'^model_reasoning_effort\s*=\s*["\']?([^"\'\s]+)["\']?$', str(args[i + 1]).strip(), re.I)
            if m_cfg and "{" not in m_cfg.group(1):
                return m_cfg.group(1)
    return ""

def launched_thinking(args: list, raw_args: list, req: dict, spec: dict, host_cfg: dict) -> str:
    flagged = thinking_from_argv(args)
    if flagged:
        return flagged
    if any("{thinking}" in str(x) for x in raw_args):
        return resolved_thinking(req, spec, host_cfg)
    for src in (req.get("thinking"), spec.get("thinking")):
        s = _text(src)
        if s:
            return s
    return ""

def expand_args(raw_args: list, req: dict, spec: dict, prompt_file: Path, host_cfg: dict) -> list:
    model = _text(spec.get("model"))
    thinking = resolved_thinking(req, spec, host_cfg)
    rep = {
        "{prompt_file}": str(prompt_file),
        "{worktree}": str(req.get("worktree") or ""),
        "{branch}": str(req.get("branch") or ""),
        "{role}": str(req.get("role") or "impl"),
        "{ticket_id}": str(req.get("ticket_id") or ""),
        "{dispatch_id}": str(req.get("dispatch_id") or ""),
        "{model}": model,
        "{thinking}": thinking,
    }
    out = []
    for a in raw_args:
        s = str(a)
        for k, v in rep.items():
            if k in s:
                s = s.replace(k, v)
        out.append(s)
    if model and not any("{model}" in str(x) for x in raw_args) and not _has_model_flag(out):
        pos = next((i for i, a in enumerate(out) if a == "--" or (a == "-" and i == len(out) - 1)), len(out))
        out[pos:pos] = ["--model", model]
    return out

def git_head(wt: str):
    r = _git(["git", "-C", wt, "rev-parse", "HEAD"], capture_output=True, text=True)
    s = r.stdout.strip() if r.returncode == 0 else ""
    return s if SHA40_RE.fullmatch(s) else None

_DIFF_LINE_RE = re.compile(r"^(?:diff --git\b|index [0-9a-f]{7,}|@@ |\\ No newline at end of file|--- |\+\+\+ |[+-]{3}\s|[+-])")
_ASSERT_LINE_RE = re.compile(r"^(?:not ok\b|ok \d+\b|#|AssertionError\b|assert(?:ion)?(?:[.:\s]|$)|Expected\b|Received\b|actual:|expected:|operator:|Traceback\b|FAILED\b|pytest\b|vitest\b|jest\b)", re.I)
_CLI_HEAD_RE = re.compile(r"^(?:fatal|error|exception|api error|http error)\b|^(?:HTTP/\d+(?:\.\d+)?\s+429\b|HTTP\s+429\b|429\b)|^(?:quota exceeded|too many requests|usage limit(?: reached)?|rate[-_ ]?limit(?: exceeded)?)[.!]?$", re.I)

def _quota_noise(raw: str) -> bool:
    if not raw or raw[0] in (" ", "\t"):
        return True
    s = raw.strip()
    return (not s) or bool(_DIFF_LINE_RE.match(s) or _ASSERT_LINE_RE.match(s))

def _protocol_quota(line: str) -> bool:
    if not (line.startswith("{") and line.endswith("}")):
        return False
    try:
        obj = json.loads(line)
    except Exception:
        return False
    if not isinstance(obj, dict):
        return False
    err = obj.get("error")
    err_obj = err if isinstance(err, dict) else {}
    status = obj.get("status", obj.get("status_code", obj.get("code", err_obj.get("status", err_obj.get("code", err_obj.get("status_code"))))))
    is_err = obj.get("type") == "error" or obj.get("is_error") is True or err is not None or status in (429, "429")
    return bool(is_err and QUOTA_RE.search(line))

def quota_from_stderr(stderr: str) -> bool:
    if not stderr:
        return False
    tail = stderr[-2048:]
    if len(stderr) > 2048:
        nl = tail.find("\n")
        if nl >= 0:
            tail = tail[nl + 1:]
    kept = []
    for raw in tail.splitlines():
        if not raw.strip() or _quota_noise(raw):
            continue
        kept.append(raw.strip())
    for ln in reversed(kept):
        if ln.startswith("{") and ln.endswith("}"):
            if _protocol_quota(ln):
                return True
            break
    return any(_CLI_HEAD_RE.match(ln) and QUOTA_RE.search(ln) for ln in kept)

def parse_verdict(text: str):
    lines = [ln.strip() for ln in (text or "").splitlines() if ln.strip()]
    if not lines:
        return "ask", True
    last = lines[-1]
    m = re.fullmatch(r"VERDICT:\s*(PASS|FAIL|ASK)", last, re.I)
    if m:
        return m.group(1).lower(), False
    try:
        obj = json.loads(last)
        if isinstance(obj, dict) and obj.get("verdict") in ("pass", "fail", "ask"):
            return obj["verdict"], False
    except Exception:
        pass
    return "ask", True

def tail_summary(text: str) -> str:
    src = text or ""
    if len(src) > 8192:
        chunk = src[-8192:]
        nl = chunk.find("\n")
        src = chunk[nl + 1:] if 0 <= nl < 4096 else src[-4096:]
    clean = redact_inline(src).strip()
    return clean[-1200:] if clean else ""

def extract_usage(text: str):
    for ln in reversed([x.strip() for x in text[-4096:].splitlines() if x.strip()]):
        if not (ln.startswith("{") and ln.endswith("}")):
            continue
        try:
            doc = json.loads(ln)
            src = doc.get("usage") if isinstance(doc.get("usage"), dict) else doc
            if not isinstance(src, dict):
                continue
            def nn(v):
                return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0 else None
            in_t = nn(src.get("input_tokens"))
            if in_t is None:
                in_t = nn(src.get("prompt_tokens"))
            out_t = nn(src.get("output_tokens"))
            if out_t is None:
                out_t = nn(src.get("completion_tokens"))
            cache_t = nn(src.get("cache_read_input_tokens"))
            if cache_t is None:
                cache_t = nn(src.get("cache_read_tokens"))
            if cache_t is None:
                cache_t = nn(src.get("cached_tokens"))
            if in_t is not None or out_t is not None or cache_t is not None:
                return {"input_tokens": in_t, "output_tokens": out_t, "cache_read_tokens": cache_t}
        except Exception:
            continue
    return None

def pick_live(text: str) -> str:
    clean = ANSI_RE.sub("", text)
    for ln in reversed([" ".join(x.split()) for x in clean.splitlines() if x.strip()]):
        if ln.startswith("{") and ln.endswith("}"):
            continue
        return ln[:120]
    return ""

def run_worker(state_file: Path) -> int:
    st = read_json(state_file)
    if not isinstance(st, dict):
        return 1
    req = st["req"]
    spec = dict(st["spec"]) if isinstance(st.get("spec"), dict) else {}
    raw_spec_env = os.environ.pop("HUFU_SPEC_ENV_JSON", None)
    if raw_spec_env:
        try:
            injected = json.loads(raw_spec_env)
        except Exception:
            injected = None
        if isinstance(injected, dict):
            merged = dict(spec.get("env") or {}) if isinstance(spec.get("env"), dict) else {}
            for k, v in injected.items():
                if isinstance(k, str) and isinstance(v, str):
                    merged[k] = v
            if merged:
                spec["env"] = merged
    host_cfg = st.get("host_cfg") or {}
    families = st.get("families") or {}
    rdir = state_file.parent
    rpath = rdir / "receipt.json"
    cflag = rdir / "cancel.flag"
    cpid_file = rdir / "child.pid"
    live_file = rdir / "live.json"
    did = req["dispatch_id"]
    if cflag.exists():
        atomic_write(rpath, {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "summary": "cancelled before spawn"})
        return 0
    prompt_path = rdir / "prompt.txt"
    prompt_text = prompt_path.read_text(encoding="utf-8") if prompt_path.is_file() else ""
    raw_args = spec.get("review_args") if req.get("role") == "review" and isinstance(spec.get("review_args"), list) else (spec.get("args") or [])
    args = expand_args(raw_args, req, spec, prompt_path, host_cfg)
    mode = "file" if spec.get("prompt_mode") == "file" else "stdin"
    stdin_text = None
    if mode == "file":
        if not any("{prompt_file}" in str(x) for x in raw_args):
            args.append(str(prompt_path))
    else:
        stdin_text = prompt_text
    cmd = [str(spec["command"]), *args]
    env = build_worker_env(spec, host_cfg)
    timeout_s = max(0.5, float((req.get("timeout_ms") or spec.get("timeout_ms") or host_cfg.get("timeout_ms") or 1200000) / 1000.0))
    grace_s = min(120.0, max(0.5, timeout_s / 2.0))
    hard_max_s = min(timeout_s * 2.0, timeout_s + 900.0)
    poll_s = min(1.0, max(0.05, timeout_s / 4.0))
    started_ms = None
    finished_ms = None
    def _finalize(obs):
        model = launched_model(args, raw_args, spec)
        thinking = launched_thinking(args, raw_args, req, spec, host_cfg)
        if model:
            obs["model_version"] = model
        if thinking:
            obs["thinking"] = thinking
        if started_ms is not None:
            end_ms = finished_ms if finished_ms is not None else int(time.time() * 1000)
            obs["worker_duration_ms"] = max(0, int(end_ms) - int(started_ms))
        atomic_write(rpath, obs)
    started_ms = int(time.time() * 1000)
    try:
        proc = subprocess.Popen(cmd, cwd=req["worktree"], env=env, stdin=subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    except OSError as exc:
        obs = {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "error_code": "SPAWN_FAIL", "summary": f"CLI spawn failed: {spec.get('command')} ({exc})"}
        _finalize(obs)
        return 0
    cpid_file.write_text(str(proc.pid), encoding="utf-8")
    start_t = time.monotonic()
    out_chunks, err_chunks = [], []
    lock = threading.Lock()
    last_out = [start_t]
    last_live = [0.0, ""]
    def feed_stdin():
        if stdin_text is not None and proc.stdin is not None:
            try:
                proc.stdin.write(stdin_text.encode("utf-8"))
                proc.stdin.flush()
            except Exception:
                pass
            finally:
                try:
                    proc.stdin.close()
                except Exception:
                    pass
    def drain(stream, bucket):
        try:
            fd = stream.fileno()
            while True:
                buf = os.read(fd, 4096)
                if not buf:
                    break
                txt = buf.decode("utf-8", "replace")
                with lock:
                    bucket.append(txt)
                    if sum(len(x) for x in bucket) > 524288:
                        joined = "".join(bucket)[-262144:]
                        bucket[:] = [joined]
                    now = time.monotonic()
                    last_out[0] = now
                    act = pick_live(txt)
                    if act and act != last_live[1] and (last_live[0] == 0.0 or now - last_live[0] >= 2.0):
                        last_live[0] = now
                        last_live[1] = act
                        try:
                            atomic_write(live_file, {"activity": act, "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
                        except Exception:
                            pass
        except Exception:
            pass
    t_in = threading.Thread(target=feed_stdin, daemon=True)
    t_out = threading.Thread(target=drain, args=(proc.stdout, out_chunks), daemon=True)
    t_err = threading.Thread(target=drain, args=(proc.stderr, err_chunks), daemon=True)
    t_in.start()
    t_out.start()
    t_err.start()
    timed_out = False
    cancelled = False
    grace_notified = False
    while proc.poll() is None:
        if cflag.exists():
            cancelled = True
            kill_tree(proc.pid)
            break
        now = time.monotonic()
        elapsed = now - start_t
        if elapsed >= timeout_s:
            with lock:
                quiet_s = now - last_out[0]
            if quiet_s < grace_s and elapsed < hard_max_s:
                if not grace_notified:
                    grace_notified = True
                    try:
                        cur_act = last_live[1] or "运行中"
                        atomic_write(live_file, {"activity": f"{cur_act[:96]} (执行活跃，自动续命中)", "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
                    except Exception:
                        pass
            else:
                timed_out = True
                kill_tree(proc.pid)
                break
        time.sleep(poll_s)
    if cancelled or timed_out:
        try:
            proc.wait(timeout=2.0)
        except Exception:
            pass
    finished_ms = int(time.time() * 1000)
    t_in.join(timeout=1.0)
    t_out.join(timeout=2.0)
    t_err.join(timeout=2.0)
    try:
        live_file.unlink(missing_ok=True)
    except Exception:
        pass
    out_txt = "".join(out_chunks)
    err_txt = "".join(err_chunks)
    combined = "\n".join(x for x in (out_txt, err_txt) if x)[-2097152:]
    log_path = rdir / "output.log"
    try:
        log_path.write_text(combined, encoding="utf-8")
        _mode(log_path, 0o600)
    except Exception:
        pass
    try:
        cpid_file.unlink(missing_ok=True)
    except Exception:
        pass
    after_head = git_head(req["worktree"])
    summary = tail_summary(combined) or ("completed" if proc.returncode == 0 else f"exit {proc.returncode}")
    usage = extract_usage(combined)
    if cancelled:
        obs = {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "summary": "cancelled"}
    elif timed_out:
        still = is_alive(proc.pid) or is_pg_alive(proc.pid)
        obs = {"schema_version": 1, "dispatch_id": did, "remote": "unknown" if still else "dead", "kind": "error", "error_code": "INFRA_TIMEOUT", "summary": f"worker timeout after {int(timeout_s)}s"}
    elif proc.returncode != 0:
        qf = quota_from_stderr(err_txt)
        obs = {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "exit_code": proc.returncode, **({"error_code": "QUOTA_FREEZE", "retry_after_sec": 120} if qf else {}), **({"usage": usage} if usage else {}), "summary": summary}
    elif req.get("role") == "review":
        sum_path = rdir / "review-summary.md"
        sum_path.write_text(out_txt or combined or "empty review output", encoding="utf-8")
        _mode(sum_path, 0o600)
        real = after_head.lower() if isinstance(after_head, str) and SHA40_RE.fullmatch(after_head) else ""
        want = req.get("head_sha") if isinstance(req.get("head_sha"), str) else ""
        if want and real and want != real:
            obs = {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "exit_code": 0, "summary": "worktree HEAD changed during review"}
        else:
            verdict, verdict_invalid = parse_verdict(out_txt)
            pass_ok = verdict != "pass" or bool(real and real == (want or real))
            if real and pass_ok:
                obs = {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "done", "exit_code": 0, "review": {"family": resolve_family(req["executor"], spec, families), "head_sha": real, "verdict": verdict, "verdict_invalid": bool(verdict_invalid), "summary_path": str(sum_path)}, **({"usage": usage} if usage else {}), "summary": summary}
            else:
                obs = {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "exit_code": 0, "summary": "missing 40-char head_sha for review"}
    else:
        obs = {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "done", "exit_code": 0, **({"head_sha": after_head} if after_head else {}), **({"usage": usage} if usage else {}), "summary": summary}
    _finalize(obs)
    return 0

def handle_start(payload: dict) -> dict:
    req = payload["req"]
    host_cfg = payload.get("host_cfg") or {}
    executors = payload.get("executors") or {}
    families = payload.get("families") or {}
    did = req["dispatch_id"]
    ex = req["executor"]
    spec = (host_cfg.get("executors") or {}).get(ex) or executors.get(ex) or PRESETS.get(ex.lower())
    if not isinstance(spec, dict) or not spec.get("command"):
        return {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "error_code": "UNSUPPORTED", "summary": f"unknown remote executor: {ex}"}
    if not Path(req["worktree"]).is_dir():
        return {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "error_code": "SPAWN_FAIL", "summary": f"missing remote worktree: {req['worktree']}"}
    rdir = run_dir_for(host_cfg, did)
    rdir.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(rdir, 0o700)
    except OSError:
        pass
    prompt_text = str(payload.get("prompt_text") or "")
    ctx_text = payload.get("context_text")
    old_ctx = str(req.get("context_path") or "")
    if isinstance(ctx_text, str) and old_ctx:
        ctx_path = rdir / "context.json"
        ctx_path.write_text(ctx_text, encoding="utf-8")
        try:
            os.chmod(ctx_path, 0o600)
        except OSError:
            pass
        req = {**req, "context_path": str(ctx_path)}
        prompt_text = prompt_text.replace(old_ctx, str(ctx_path)).replace(old_ctx.replace("\\", "/"), str(ctx_path))
    if req.get("role") == "review" and spec.get("review_diff_mode") == "inline":
        wt = str(req["worktree"])
        head_s = str(req.get("head_sha") or "")
        base_s = str(req.get("base_sha") or "")
        if not SHA40_RE.fullmatch(head_s) or not SHA40_RE.fullmatch(base_s):
            return {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "error_code": "SPAWN_FAIL", "summary": "inline review requires valid 40-char base_sha and head_sha"}
        diff_range = f"{base_s}..{head_s}"
        try:
            cap_b = min(524288, max(1024, int(spec.get("review_diff_max_bytes") or 122880)))
        except (TypeError, ValueError):
            cap_b = 122880
        git_env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
        blocks, fence = [], chr(96) * 3
        sr = subprocess.run(["git", "-C", wt, "diff", "--stat", diff_range], capture_output=True, text=True, timeout=15, env=git_env)
        dr = subprocess.run(["git", "-C", wt, "diff", diff_range], capture_output=True, text=True, timeout=15, env=git_env)
        if sr.returncode != 0 or dr.returncode != 0:
            err_msg = (dr.stderr or sr.stderr or "git diff failed").strip()[:200]
            return {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "error_code": "SPAWN_FAIL", "summary": f"inline review git diff failed: {err_msg}"}
        safe_stat = redact_inline(sr.stdout.strip())
        if safe_stat:
            blocks.append("### diff --stat\n" + fence + "text\n" + safe_stat[:4000] + "\n" + fence)
        raw_d = redact_inline(dr.stdout)
        raw_b = raw_d.encode("utf-8", "replace")
        if len(raw_b) > cap_b:
            clipped = raw_b[:cap_b].decode("utf-8", "ignore")
            raw_d = clipped + f"\n... [diff truncated at {cap_b} bytes]"
        if raw_d.strip():
            blocks.append("### diff\n" + fence + "diff\n" + raw_d.strip() + "\n" + fence)
        else:
            blocks.append(f"(empty diff for {diff_range})")
        prompt_text = redact_inline(prompt_text).rstrip() + "\n\n## Inline Diff (read-only reference)\n\n" + "\n\n".join(blocks) + "\n"
    prompt_path = rdir / "prompt.txt"
    prompt_path.write_text(prompt_text, encoding="utf-8")
    try:
        os.chmod(prompt_path, 0o600)
    except OSError:
        pass
    st_path = rdir / "state.json"
    r_path = rdir / "receipt.json"
    disk_host_cfg = dict(host_cfg) if isinstance(host_cfg, dict) else {}
    raw_host_env = disk_host_cfg.pop("env", None)
    host_env = raw_host_env if isinstance(raw_host_env, dict) else None
    disk_spec = dict(spec) if isinstance(spec, dict) else {}
    raw_spec_env = disk_spec.pop("env", None)
    spec_env = raw_spec_env if isinstance(raw_spec_env, dict) else None
    def _str_env(src):
        out = {}
        if isinstance(src, dict):
            for k, v in src.items():
                if isinstance(k, str) and isinstance(v, str):
                    out[k] = v
        return out
    merged_env = {**_str_env(host_env), **_str_env(spec_env)}
    atomic_write(st_path, {"req": req, "spec": disk_spec, "host_cfg": disk_host_cfg, "families": families, "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
    started = {"schema_version": 1, "dispatch_id": did, "remote": "alive", "kind": "started"}
    atomic_write(r_path, started)
    worker_py = rdir / "worker.py"
    worker_py.write_text(str(payload.get("script") or ""), encoding="utf-8")
    _mode(worker_py, 0o600)
    argv = [sys.executable, "-u", str(worker_py), "--worker", str(st_path)]
    worker_env = os.environ.copy()
    if merged_env:
        worker_env["HUFU_SPEC_ENV_JSON"] = json.dumps(merged_env, ensure_ascii=False)
    child = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True, env=worker_env)
    (rdir / "worker.pid").write_text(str(child.pid), encoding="utf-8")
    return started

def handle_status(payload: dict) -> dict:
    req = payload["req"]
    host_cfg = payload.get("host_cfg") or {}
    did = req["dispatch_id"]
    rdir = run_dir_for(host_cfg, did, fallback_legacy=True)
    r_path = rdir / "receipt.json"
    rec = read_json(r_path)
    if isinstance(rec, dict) and rec.get("remote") in ("dead", "unknown"):
        return rec
    wpid = read_pid(rdir / "worker.pid")
    cpid = read_pid(rdir / "child.pid")
    if is_alive(wpid) or is_alive(cpid):
        live = read_json(rdir / "live.json")
        act = live.get("activity") if isinstance(live, dict) and isinstance(live.get("activity"), str) else None
        return {"schema_version": 1, "dispatch_id": did, "remote": "alive", "kind": "started", **({"activity": act[:120]} if act else {})}
    latest = read_json(r_path)
    if isinstance(latest, dict) and latest.get("remote") in ("dead", "unknown"):
        return latest
    dead = {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "summary": "remote worker exited without receipt"}
    if (rdir / "state.json").is_file():
        atomic_write(r_path, dead)
    return dead

def handle_cancel(payload: dict) -> dict:
    req = payload["req"]
    host_cfg = payload.get("host_cfg") or {}
    did = req["dispatch_id"]
    rdir = run_dir_for(host_cfg, did, fallback_legacy=True)
    r_path = rdir / "receipt.json"
    rec = read_json(r_path)
    if isinstance(rec, dict) and rec.get("remote") == "dead":
        return {"schema_version": 1, "dispatch_id": did, "remote": "dead"}
    if not (rdir / "state.json").is_file():
        return {"schema_version": 1, "dispatch_id": did, "remote": "unknown"}
    atomic_write(rdir / "cancel.flag", {"cancelled_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
    cpid = read_pid(rdir / "child.pid")
    wpid = read_pid(rdir / "worker.pid")
    kill_tree(cpid)
    kill_tree(wpid)
    cpid2 = read_pid(rdir / "child.pid")
    if cpid2 and cpid2 != cpid:
        kill_tree(cpid2)
    rem = "dead" if (not is_alive(cpid) and not is_alive(cpid2) and not is_alive(wpid)) else "unknown"
    if rem == "dead" and (not isinstance(rec, dict) or rec.get("remote") not in ("dead", "unknown")):
        atomic_write(r_path, {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "summary": "cancelled"})
    return {"schema_version": 1, "dispatch_id": did, "remote": rem}

def extra_ignored(nul_out: str, allow: list, root: Path) -> list:
    found = []
    for rec in nul_out.split("\0"):
        if not rec.startswith("!! "):
            continue
        raw = rec[3:].replace("\\", "/")
        clean = raw.rstrip("/")
        if not clean:
            continue
        is_dir = raw.endswith("/") or (root / clean).is_dir()
        parts = [p for p in clean.split("/") if p]
        dirs = parts if is_dir else parts[:-1]
        if not any(p in allow for p in dirs):
            found.append(clean)
    return found

def inspect_wt(wt: str, allow: list) -> dict:
    wtp = Path(wt)
    if not wtp.is_dir():
        return {"clean": False, "missing": True, "head_sha": None, "stash_count": -1, "extra_ignored": [], "status_text": "missing worktree"}
    def g(*a):
        return _git(["git", "-C", wt, *a], capture_output=True, text=True, errors="replace")
    st, hd, br, sh, ig = g("status", "--porcelain", "--untracked-files=all"), g("rev-parse", "HEAD"), g("rev-parse", "--abbrev-ref", "HEAD"), g("stash", "list", "--format=%gs"), g("status", "--porcelain", "--ignored=matching", "-z")
    h = hd.stdout.strip() if hd.returncode == 0 else ""
    cur_br = br.stdout.strip() if br.returncode == 0 else ""
    ok = st.returncode == 0 and hd.returncode == 0 and sh.returncode == 0 and ig.returncode == 0
    s_lines = [ln for ln in sh.stdout.splitlines() if ln.strip()] if sh.returncode == 0 else []
    sc = -1 if sh.returncode != 0 else (len([ln for ln in s_lines if ln.startswith(f"On {cur_br}:") or ln.startswith(f"WIP on {cur_br}:")]) if cur_br and cur_br != "HEAD" else len(s_lines))
    return {"clean": bool(ok and st.stdout.strip() == ""), "head_sha": h if SHA40_RE.fullmatch(h) else None, "stash_count": sc, "extra_ignored": extra_ignored(ig.stdout, allow, wtp) if ig.returncode == 0 else [], "status_text": st.stdout}

def handle_inspect(payload: dict) -> dict:
    req = payload["req"]
    return inspect_wt(req["worktree"], list(req.get("allowed_ignored_dirs") or []))

def handle_is_ancestor(payload: dict) -> dict:
    req = payload["req"]
    host_cfg = payload.get("host_cfg") or {}
    wt = req["worktree"]
    sha = req["sha"]
    tref = req["target_ref"]
    git_dir = wt if Path(wt).is_dir() else str(host_cfg.get("repo_dir") or "").strip()
    if not git_dir or not Path(git_dir).is_dir():
        return {"is_ancestor": False}
    cands = [tref] if (SHA40_RE.fullmatch(tref) or tref.startswith("refs/") or re.match(r"^(?:HEAD|FETCH_HEAD|ORIG_HEAD|MERGE_HEAD)", tref)) else [f"refs/heads/{tref}", f"refs/remotes/origin/{tref}"]
    for ref in cands:
        r = _git(["git", "-C", git_dir, "merge-base", "--is-ancestor", sha, ref], capture_output=True)
        if r.returncode == 0:
            return {"is_ancestor": True}
    return {"is_ancestor": False}

def handle_merge_base(payload: dict) -> dict:
    req = payload["req"]
    wt = req["worktree"]
    hsha = req["head_sha"]
    ttip = req["target_tip"]
    mr_iid = req.get("mr_iid")
    mb = _git(["git", "-C", wt, "merge-base", hsha, ttip], capture_output=True, text=True)
    anc = _git(["git", "-C", wt, "merge-base", "--is-ancestor", ttip, hsha], capture_output=True)
    mr_contains = None
    if mr_iid is not None:
        f = _git(["git", "-C", wt, "fetch", "origin", f"refs/merge-requests/{int(mr_iid)}/head"], capture_output=True, timeout=15)
        if f.returncode == 0:
            a = _git(["git", "-C", wt, "merge-base", "--is-ancestor", hsha, "FETCH_HEAD"], capture_output=True)
            mr_contains = a.returncode == 0
    msha = mb.stdout.strip() if mb.returncode == 0 else ""
    out = {"merge_base": msha if SHA40_RE.fullmatch(msha) else None, "is_ancestor": anc.returncode == 0}
    if mr_contains is not None:
        out["mr_head_contains"] = mr_contains
    return out

def parse_wt_entry(porcelain: str, target: str):
    want = os.path.realpath(target)
    blocks = porcelain.strip().split("\n\n")
    main_dir = ""
    for i, b in enumerate(blocks):
        lines = b.splitlines()
        wl = next((x for x in lines if x.startswith("worktree ")), "")
        wp = wl[9:].strip() if wl else ""
        if i == 0:
            main_dir = wp
        if wp and os.path.realpath(wp) == want:
            bl = next((x for x in lines if x.startswith("branch ")), "")
            return main_dir, True, (i == 0), (bl[7:].removeprefix("refs/heads/") if bl else None)
    return main_dir, False, False, None

def handle_merge_local(payload: dict) -> dict:
    req = payload["req"]
    wt, br, tb, esha = req["worktree"], req["branch"], req["target_branch"], req["expected_sha"]
    hd = git_head(wt)
    if hd != esha:
        return {"merged": False, "error": "worktree head mismatch"}
    cr = _git(["git", "-C", wt, "rev-parse", "--path-format=absolute", "--git-common-dir"], capture_output=True, text=True)
    if cr.returncode != 0:
        return {"merged": False, "error": cr.stderr.strip() or "git-common-dir failed"}
    common = cr.stdout.strip()
    lr = _git(["git", "--git-dir", common, "worktree", "list", "--porcelain"], cwd=os.path.dirname(common), capture_output=True, text=True)
    if lr.returncode != 0:
        return {"merged": False, "error": lr.stderr.strip() or "worktree list failed"}
    main_dir, reg, is_main, cur_br = parse_wt_entry(lr.stdout, wt)
    if not main_dir or not reg or is_main:
        return {"merged": False, "error": "refuses main worktree" if is_main else "worktree not registered"}
    if cur_br != br:
        return {"merged": False, "error": "worktree branch mismatch"}
    bs = _git(["git", "--git-dir", common, "rev-parse", "--verify", f"refs/heads/{br}"], cwd=os.path.dirname(common), capture_output=True, text=True)
    if bs.returncode != 0 or bs.stdout.strip() != esha:
        return {"merged": False, "error": "branch head mismatch"}
    st = _git(["git", "-C", main_dir, "status", "--porcelain", "-uall", "--", "."], capture_output=True, text=True)
    if st.returncode != 0:
        return {"merged": False, "error": "status failed"}
    dirty = [ln for ln in st.stdout.splitlines() if ln.strip() and not re.match(r"^\?\? \.hufu/(?:(?:STATE|HANDOFF)\.md|handoffs/[0-9a-f]{6,24}\.md|states/[A-Za-z0-9._-]{1,48}\.md)$", ln)]
    if dirty:
        return {"merged": False, "error": "main worktree is dirty"}
    mbr = _git(["git", "-C", main_dir, "rev-parse", "--abbrev-ref", "HEAD"], capture_output=True, text=True)
    if mbr.returncode != 0 or mbr.stdout.strip() != tb:
        return {"merged": False, "error": "target branch mismatch"}
    mg = _git(["git", "-C", main_dir, "merge", "--no-ff", "-m", f"Merge branch '{br}'", "--", esha], capture_output=True, text=True)
    if mg.returncode == 0:
        return {"merged": True}
    if (Path(common) / "MERGE_HEAD").exists():
        _git(["git", "-C", main_dir, "merge", "--abort"], capture_output=True)
    return {"merged": False, "error": (mg.stderr or mg.stdout or "merge failed").strip()}

def detach_links(root: Path, tracked: set) -> None:
    for cur, dirs, files in os.walk(root, topdown=False, followlinks=False):
        cp = Path(cur)
        for name in [*files, *dirs]:
            fp = cp / name
            if fp.is_symlink():
                rel = fp.relative_to(root).as_posix()
                if rel not in tracked:
                    fp.unlink()

def branch_checked_out(args, br, cwd=None):
    lr = _git(args, cwd=cwd, capture_output=True, text=True)
    if lr.returncode != 0:
        return None
    needle = f"branch refs/heads/{br}"
    return any(ln.strip() == needle for ln in lr.stdout.splitlines())

def handle_gc(payload: dict) -> dict:
    req = payload["req"]
    host_cfg = payload.get("host_cfg") or {}
    wt, br, esha = req["worktree"], req["branch"], req.get("expected_sha")
    tb = req.get("target_branch") or "main"
    keep_branch = bool(req.get("keep_branch"))
    allow = list(req.get("allowed_ignored_dirs") or [])
    if not Path(wt).is_dir():
        if keep_branch:
            return {"removed": True, "already_gone": True}
        repo_dir = str(host_cfg.get("repo_dir") or "").strip()
        if repo_dir and Path(repo_dir).is_dir():
            gok = _git(["git", "-C", repo_dir, "rev-parse", "--git-dir"], capture_output=True, text=True)
            if gok.returncode != 0:
                return {"removed": False, "missing": True, "error": gok.stderr.strip() or "invalid repo_dir"}
            sr = _git(["git", "-C", repo_dir, "show-ref", "--verify", "--quiet", f"refs/heads/{br}"], capture_output=True, text=True)
            if sr.returncode == 1:
                return {"removed": True, "already_gone": True}
            if sr.returncode != 0:
                return {"removed": False, "missing": True, "error": sr.stderr.strip() or "show-ref failed"}
            chk = _git(["git", "-C", repo_dir, "rev-parse", "--verify", f"refs/heads/{br}"], capture_output=True, text=True)
            if chk.returncode != 0:
                return {"removed": False, "missing": True, "error": chk.stderr.strip() or "rev-parse failed"}
            bsha = chk.stdout.strip()
            if esha and bsha != esha:
                return {"removed": False, "error": "branch head mismatch"}
            anc = _git(["git", "-C", repo_dir, "merge-base", "--is-ancestor", bsha, f"refs/heads/{tb}"], capture_output=True)
            if anc.returncode == 0:
                busy = branch_checked_out(["git", "-C", repo_dir, "worktree", "list", "--porcelain"], br)
                if busy is None:
                    return {"removed": False, "error": "worktree list failed"}
                if busy:
                    return {"removed": False, "error": "branch checked out in another worktree"}
                dr = _git(["git", "-C", repo_dir, "update-ref", "-d", f"refs/heads/{br}", bsha], capture_output=True, text=True)
                if dr.returncode != 0:
                    return {"removed": False, "deferred": True, "error": dr.stderr.strip() or "branch drop failed"}
                return {"removed": True, "already_gone": True}
        return {"removed": False, "missing": True, "error": "worktree directory not found"}
    force_dirty = bool(req.get("force_dirty"))
    view = inspect_wt(wt, allow)
    if not view["head_sha"] or (esha and view["head_sha"] != esha) or (not force_dirty and (not view["clean"] or view["stash_count"] != 0 or view["extra_ignored"])):
        return {"removed": False, "error": "blocked by worktree inspection"}
    cr = _git(["git", "-C", wt, "rev-parse", "--path-format=absolute", "--git-common-dir"], capture_output=True, text=True)
    if cr.returncode != 0:
        return {"removed": False, "error": cr.stderr.strip() or "git-common-dir failed"}
    common = cr.stdout.strip()
    cwd = os.path.dirname(common)
    lr = _git(["git", "--git-dir", common, "worktree", "list", "--porcelain"], cwd=cwd, capture_output=True, text=True)
    _, reg, is_main, cur_br = parse_wt_entry(lr.stdout if lr.returncode == 0 else "", wt)
    if not reg or is_main or cur_br != br:
        return {"removed": False, "error": "worktree or branch mismatch"}
    trk = _git(["git", "-C", wt, "ls-files", "-z"], capture_output=True, text=True)
    if trk.returncode != 0:
        return {"removed": False}
    detach_links(Path(wt), set(x for x in trk.stdout.split("\0") if x))
    rm_cmd = ["git", "--git-dir", common, "worktree", "remove", *(["--force"] if force_dirty else []), "--", wt]
    rem = _git(rm_cmd, cwd=cwd, capture_output=True, text=True)
    if rem.returncode != 0:
        err = (rem.stderr or rem.stdout or "worktree remove failed").strip()
        return {"removed": False, "deferred": not Path(wt).exists(), "error": err}
    if keep_branch:
        return {"removed": True}
    busy = branch_checked_out(["git", "--git-dir", common, "worktree", "list", "--porcelain"], br, cwd=cwd)
    if busy is None:
        return {"removed": False, "deferred": True, "error": "worktree list failed"}
    if busy:
        return {"removed": False, "error": "branch checked out in another worktree"}
    dr = _git(["git", "--git-dir", common, "update-ref", "-d", f"refs/heads/{br}", view["head_sha"]], cwd=cwd, capture_output=True, text=True)
    if dr.returncode != 0:
        return {"removed": False, "deferred": True, "error": dr.stderr.strip() or "branch drop failed"}
    return {"removed": True}

def _gib(n: float) -> float:
    return round(float(n) / (1024 ** 3), 1)

def handle_host_probe(payload: dict) -> dict:
    req = payload.get("req") or {}
    host_cfg = payload.get("host_cfg") or {}
    host = str(req.get("host") or "")
    mem_total = 0
    mem_avail = 0
    try:
        info = {}
        with open("/proc/meminfo", "r", encoding="utf-8") as fh:
            for line in fh:
                parts = line.split()
                if len(parts) >= 2 and parts[0].endswith(":"):
                    try:
                        info[parts[0][:-1]] = int(parts[1]) * 1024
                    except ValueError:
                        pass
        mem_total = int(info.get("MemTotal") or 0)
        mem_avail = int(info.get("MemAvailable") or info.get("MemFree") or 0)
    except Exception:
        mem_total, mem_avail = 0, 0
    cores = os.cpu_count() or 1
    load1 = None
    load_ratio = None
    try:
        with open("/proc/loadavg", "r", encoding="utf-8") as fh:
            load1 = float(fh.read().split()[0])
        load_ratio = round(load1 / cores, 2) if cores else None
    except Exception:
        load1, load_ratio = None, None
    disk_path = Path.home()
    raw_runs = host_cfg.get("runs_dir") if isinstance(host_cfg, dict) else None
    if isinstance(raw_runs, str) and raw_runs.strip():
        cur = Path(os.path.expanduser(raw_runs.strip()))
        for _ in range(8):
            if cur.exists():
                disk_path = cur
                break
            if cur.parent == cur:
                break
            cur = cur.parent
    try:
        usage = shutil.disk_usage(str(disk_path))
        disk_avail_gib = _gib(usage.free)
        disk_used_pct = round((usage.used / usage.total) * 100, 1) if usage.total else 0
    except Exception:
        disk_avail_gib, disk_used_pct = 0, 100
    mem_total_gib = _gib(mem_total)
    mem_avail_gib = _gib(mem_avail)
    mem_used_pct = round(((mem_total - mem_avail) / mem_total) * 100, 1) if mem_total else 0
    return {
        "host": host,
        "sampled_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "mem_total_gib": mem_total_gib,
        "mem_avail_gib": mem_avail_gib,
        "mem_used_pct": mem_used_pct,
        "cpu_cores": cores,
        "load1": load1,
        "load_ratio": load_ratio,
        "disk_avail_gib": disk_avail_gib,
        "disk_used_pct": disk_used_pct,
    }

BAD_REF_CHARS = re.compile(r"[\x00-\x20\x7f~^:?*\\\[\]]")

def _ref_ok(ref: str) -> bool:
    if not isinstance(ref, str) or not ref or ref != ref.strip():
        return False
    if ".." in ref or "@{" in ref or ref.startswith(("-", ".", "/")) or ref.endswith(("/", ".", ".lock")) or "//" in ref or "/." in ref:
        return False
    return not bool(BAD_REF_CHARS.search(ref))

def handle_resolve_ref(payload: dict) -> dict:
    req = payload.get("req") or {}
    host_cfg = payload.get("host_cfg") or {}
    repo_dir = os.path.expanduser(str(host_cfg.get("repo_dir") or "").strip()) if isinstance(host_cfg, dict) else ""
    ref = str(req.get("ref") or "").strip()
    if not repo_dir or not Path(repo_dir).is_dir():
        return {"sha": None, "error": "missing repo_dir"}
    if not _ref_ok(ref):
        return {"sha": None, "error": "invalid ref"}
    cands = [f"{ref}^{{commit}}"] if (SHA40_RE.fullmatch(ref) or ref.startswith("refs/") or ref == "HEAD") else [f"refs/heads/{ref}^{{commit}}", f"{ref}^{{commit}}"]
    last_err = "rev-parse failed"
    for target in cands:
        r = _git(["git", "-C", repo_dir, "rev-parse", "--verify", target], capture_output=True, text=True)
        out = (r.stdout or "").strip() if r.returncode == 0 else ""
        if r.returncode == 0 and SHA40_RE.fullmatch(out):
            return {"sha": out}
        last_err = (r.stderr or r.stdout or last_err).strip()[:300]
    return {"sha": None, "error": last_err or "rev-parse failed"}

def _allowed_worktrees_root(host_cfg: dict) -> Path:
    explicit = host_cfg.get("worktrees_root") if isinstance(host_cfg, dict) else None
    if isinstance(explicit, str) and explicit.strip():
        return Path(os.path.expanduser(explicit.strip()))
    raw = str((host_cfg.get("runs_dir") if isinstance(host_cfg, dict) else None) or "~/.hufu/runs")
    return Path(os.path.expanduser(raw)) / "worktrees"

def _strictly_inside(child: Path, parent: Path) -> bool:
    try:
        c = child.resolve()
        p = parent.resolve()
    except Exception:
        return False
    if c == p:
        return False
    try:
        if c.is_relative_to(p):
            return True
    except Exception:
        pass
    if os.name == "nt":
        cn = os.path.normcase(str(c))
        pn = os.path.normcase(str(p))
        if cn == pn:
            return False
        if not pn.endswith(os.sep):
            pn += os.sep
        return cn.startswith(pn)
    return False

def _parse_worktrees(repo_dir: str):
    r = _git(["git", "-C", repo_dir, "worktree", "list", "--porcelain"], capture_output=True, text=True)
    if r.returncode != 0:
        return []
    entries = []
    for i, blk in enumerate(re.split(r"\r?\n\r?\n", r.stdout.strip())):
        wt_line, br_line = None, None
        for ln in blk.splitlines():
            if ln.startswith("worktree "):
                wt_line = ln[9:].strip()
            elif ln.startswith("branch "):
                b = ln[7:].strip()
                br_line = b[11:] if b.startswith("refs/heads/") else b
        if wt_line:
            try:
                res = Path(wt_line).resolve()
            except Exception:
                res = Path(wt_line)
            entries.append((res, i == 0, br_line))
    return entries

def handle_ensure_worktree(payload: dict) -> dict:
    req = payload.get("req") or {}
    host_cfg = payload.get("host_cfg") or {}
    repo_dir = os.path.expanduser(str(host_cfg.get("repo_dir") or "").strip()) if isinstance(host_cfg, dict) else ""
    raw_wt = str(req.get("worktree") or "").strip()
    branch = str(req.get("branch") or "")
    base_sha = str(req.get("base_sha") or "").strip()
    parent = _allowed_worktrees_root(host_cfg if isinstance(host_cfg, dict) else {})
    if not raw_wt:
        return {"ok": False, "worktree": raw_wt, "error": "missing worktree"}
    wt_exp = os.path.expanduser(raw_wt)
    wt_path = Path(wt_exp)
    if not wt_path.is_absolute():
        return {"ok": False, "worktree": raw_wt, "error": "worktree escapes allowed root"}
    try:
        inside = _strictly_inside(wt_path, parent)
    except Exception:
        inside = False
    if not inside:
        return {"ok": False, "worktree": raw_wt, "error": "worktree escapes allowed root"}
    if not _ref_ok(branch):
        return {"ok": False, "worktree": raw_wt, "error": "invalid branch"}
    if not SHA40_RE.fullmatch(base_sha):
        return {"ok": False, "worktree": raw_wt, "error": "invalid base_sha"}
    if not repo_dir or not Path(repo_dir).is_dir():
        return {"ok": False, "worktree": raw_wt, "error": "missing repo_dir"}
    wt_res = wt_path.resolve()
    entries = _parse_worktrees(repo_dir)
    main_res = next((p for p, is_main, _ in entries if is_main), Path(repo_dir).resolve())
    if wt_res == main_res:
        return {"ok": False, "worktree": str(wt_res), "error": "refuses main repo root"}
    if wt_path.exists():
        hit = next((e for e in entries if e[0] == wt_res), None)
        if hit and (not hit[1]) and hit[2] == branch:
            return {"ok": True, "worktree": str(wt_res), "created": False, "branch_created": False}
        return {"ok": False, "worktree": str(wt_res), "error": "existing path conflict"}
    try:
        wt_path.parent.mkdir(parents=True, exist_ok=True)
    except Exception as exc:
        return {"ok": False, "worktree": str(wt_res), "error": str(exc)}
    br_chk = _git(["git", "-C", repo_dir, "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"], capture_output=True, text=True)
    branch_exists = br_chk.returncode == 0
    if branch_exists:
        cur_sha = (br_chk.stdout or "").strip()
        if cur_sha != base_sha:
            return {"ok": False, "worktree": str(wt_res), "error": f"branch {branch} already exists at different commit"}
        r = _git(["git", "-C", repo_dir, "worktree", "add", str(wt_res), branch], capture_output=True, text=True)
    else:
        r = _git(["git", "-C", repo_dir, "worktree", "add", "-b", branch, str(wt_res), base_sha], capture_output=True, text=True)
    if r.returncode == 0:
        return {"ok": True, "worktree": str(wt_res), "created": True, "branch_created": (not branch_exists)}
    err = (r.stderr or r.stdout or "worktree add failed").strip()[:400]
    return {"ok": False, "worktree": str(wt_res), "error": err or "worktree add failed"}

def main() -> int:
    if len(sys.argv) >= 3 and sys.argv[1] == "--worker":
        return run_worker(Path(sys.argv[2]))
    payload = globals().get("_P")
    if not isinstance(payload, dict):
        payload = json.loads(sys.stdin.read())
    op = payload.get("op")
    handlers = {
        "start": handle_start,
        "status": handle_status,
        "cancel": handle_cancel,
        "inspect": handle_inspect,
        "is-ancestor": handle_is_ancestor,
        "merge-base": handle_merge_base,
        "merge-local": handle_merge_local,
        "gc": handle_gc,
        "host-probe": handle_host_probe,
        "resolve-ref": handle_resolve_ref,
        "ensure-worktree": handle_ensure_worktree,
    }
    fn = handlers.get(op)
    if not fn:
        sys.stdout.write(json.dumps({"error": f"unknown op: {op}"}))
        return 1
    out = fn(payload)
    sys.stdout.write(json.dumps(out, ensure_ascii=False))
    return 0

if __name__ == "__main__":
    sys.exit(main())
`;

export function defaultSshExec(
  bin: string,
  args: string[],
  opts: { stdinText?: string; timeoutMs?: number },
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean; errCode?: string }> {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', done = false;
    const finish = (r: { code: number | null; stdout: string; stderr: string; timedOut?: boolean; errCode?: string }) => {
      if (!done) { done = true; resolve(r); }
    };
    const child = spawn(bin, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = opts.timeoutMs ? setTimeout(() => { try { child.kill(); } catch {} finish({ code: null, stdout, stderr, timedOut: true }); }, opts.timeoutMs) : undefined;
    child.stdout?.on('data', (c) => { stdout += c; });
    child.stderr?.on('data', (c) => { stderr += c; });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      finish({ code: null, stdout, stderr: stderr + (err as Error).message, errCode: (err as NodeJS.ErrnoException).code });
    });
    child.on('close', (code) => { if (timer) clearTimeout(timer); finish({ code, stdout, stderr }); });
    if (opts.stdinText !== undefined) child.stdin?.write(opts.stdinText);
    child.stdin?.end();
  });
}

function parseOut<T>(text: string): T | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed) as T; } catch {
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try { return JSON.parse(lines[i]!) as T; } catch {}
    }
    return null;
  }
}

export async function runSshOp(
  op: string,
  req: Record<string, any>,
  runnerEnv: SshRunnerEnv = {},
  execFn: SshExecFn = defaultSshExec,
): Promise<{ code: number; out: unknown }> {
  if (!VALID_OPS.has(op)) return { code: 1, out: { error: `unsupported op: ${op}` } };
  const hostKey = String(req.host ?? '').trim();
  if (!hostKey || hostKey === 'local') {
    return { code: 1, out: { schema_version: 1, dispatch_id: req.dispatch_id ?? '', remote: 'dead', kind: 'error', error_code: 'UNSUPPORTED', summary: `ssh-runner requires remote host (got ${hostKey || 'empty'})` } };
  }
  const hosts = runnerEnv.sshHosts;
  if (!hosts || !Object.hasOwn(hosts, hostKey)) {
    return { code: 1, out: { schema_version: 1, dispatch_id: req.dispatch_id ?? '', remote: 'dead', kind: 'error', error_code: 'SPAWN_FAIL', summary: `unregistered ssh host: ${hostKey}` } };
  }
  const hostCfg = hosts[hostKey] ?? {};
  const sshTarget = hostCfg.ssh_host || hostKey;
  if (/^-/.test(sshTarget) || /[\r\n\0]/.test(sshTarget)) {
    return { code: 1, out: { schema_version: 1, dispatch_id: req.dispatch_id ?? '', remote: 'dead', kind: 'error', error_code: 'SPAWN_FAIL', summary: `invalid ssh target: ${sshTarget}` } };
  }
  let promptText = '';
  let contextText = '';
  if (op === 'start') {
    const pPath = String(req.prompt_path ?? '');
    try { promptText = pPath ? fs.readFileSync(pPath, 'utf8') : ''; } catch (e) {
      const err: DispatchObservation = { schema_version: 1, dispatch_id: String(req.dispatch_id ?? ''), remote: 'dead', kind: 'error', error_code: 'SPAWN_FAIL', summary: `failed to read prompt: ${(e as Error).message}` };
      if (req.receipt_path) writeJsonAtomic(String(req.receipt_path), err);
      return { code: 0, out: err };
    }
    const cPath = String(req.context_path ?? '');
    if (cPath) {
      try { contextText = fs.readFileSync(cPath, 'utf8'); } catch (e) {
        const err: DispatchObservation = { schema_version: 1, dispatch_id: String(req.dispatch_id ?? ''), remote: 'dead', kind: 'error', error_code: 'SPAWN_FAIL', summary: `failed to read context: ${(e as Error).message}` };
        if (req.receipt_path) writeJsonAtomic(String(req.receipt_path), err);
        return { code: 0, out: err };
      }
    }
  }
  const sshArgs = [
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=10',
    ...(hostCfg.ssh_args ?? []),
    '--',
    sshTarget,
    `python3 -u -c "import json,sys;getattr(sys.stdout,'reconfigure',lambda **k:None)(encoding='utf-8');p=json.loads(sys.stdin.buffer.read().decode('utf-8'));exec(p['script'],{'__name__':'__main__','_P':p})"`,
  ];
  const minHostCfg: Record<string, unknown> = {
    ...(hostCfg.runs_dir ? { runs_dir: hostCfg.runs_dir } : {}),
    ...(hostCfg.repo_dir ? { repo_dir: hostCfg.repo_dir } : {}),
    ...(typeof hostCfg.timeout_ms === 'number' ? { timeout_ms: hostCfg.timeout_ms } : {}),
  };
  let startExecutors: Record<string, ExecutorSpec> | undefined;
  let startFamilies: Record<string, string> | undefined;
  if (op === 'start') {
    if (hostCfg.thinking) minHostCfg.thinking = hostCfg.thinking;
    if (hostCfg.env_passthrough) minHostCfg.env_passthrough = hostCfg.env_passthrough;
    if (hostCfg.env && Object.keys(hostCfg.env).length) minHostCfg.env = hostCfg.env;
  }
  if (op === 'ensure-worktree' && hostCfg.worktrees_root) minHostCfg.worktrees_root = hostCfg.worktrees_root;
  if (op === 'start') {
    const exName = String(req.executor ?? '');
    const picked = (exName ? hostCfg.executors?.[exName] : undefined) ?? (exName ? runnerEnv.executors?.[exName] : undefined);
    if (exName && picked) startExecutors = { [exName]: picked };
    const fam = exName ? resolveExecutorFamily(exName, { host: hostKey, executors: runnerEnv.executors, families: runnerEnv.families, sshHosts: runnerEnv.sshHosts }) : '';
    if (exName && fam) startFamilies = { [exName]: fam };
  }
  const payload = JSON.stringify({
    script: REMOTE_PY,
    op,
    req,
    host_cfg: minHostCfg,
    ...(op === 'start' ? { executors: startExecutors ?? {}, families: startFamilies ?? {}, prompt_text: promptText, ...(String(req.context_path ?? '') ? { context_text: contextText } : {}) } : {}),
  });
  const timeoutMs = op === 'start' ? 40000 : 20000;
  const res = await execFn('ssh', sshArgs, { stdinText: payload, timeoutMs });
  if (res.timedOut || res.code === null || res.code !== 0) {
    const msg = (res.stderr || res.stdout || (res.timedOut ? `ssh ${op} timeout` : `ssh ${op} failed (${res.errCode ?? res.code})`)).trim().slice(0, 500);
    if (op === 'start' || op === 'status') {
      const obs: DispatchObservation = {
        schema_version: 1,
        dispatch_id: String(req.dispatch_id ?? ''),
        remote: 'unknown',
        kind: 'error',
        ...(res.errCode === 'ENOENT' ? { error_code: 'SPAWN_FAIL' as const } : {}),
        summary: msg,
      };
      if (op === 'start' && req.receipt_path) writeJsonAtomic(String(req.receipt_path), obs);
      return { code: 0, out: obs };
    }
    if (op === 'cancel') return { code: 0, out: { schema_version: 1, dispatch_id: String(req.dispatch_id ?? ''), remote: 'unknown' } };
    return { code: 1, out: { error: msg } };
  }
  const parsed = parseOut<Record<string, unknown>>(res.stdout);
  if (!parsed) {
    if (op === 'start' || op === 'status') {
      return { code: 0, out: { schema_version: 1, dispatch_id: String(req.dispatch_id ?? ''), remote: 'unknown', kind: 'error', summary: 'invalid json from ssh runner' } };
    }
    return { code: 1, out: { error: 'invalid json from ssh runner' } };
  }
  if ((op === 'start' || op === 'status') && req.receipt_path) {
    const obs = parsed as unknown as DispatchObservation;
    if (obs.remote === 'dead' || obs.remote === 'unknown' || op === 'start') {
      writeJsonAtomic(String(req.receipt_path), obs);
    }
  } else if (op === 'cancel' && req.receipt_path && parsed.remote === 'dead') {
    const cur = readJson<DispatchObservation>(String(req.receipt_path));
    if (!cur || (cur.remote !== 'dead' && cur.remote !== 'unknown')) {
      writeJsonAtomic(String(req.receipt_path), { schema_version: 1, dispatch_id: String(req.dispatch_id ?? ''), remote: 'dead', kind: 'error', summary: 'cancelled' } satisfies DispatchObservation);
    }
  }
  return { code: 0, out: parsed };
}

const isMain = Boolean(process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase());
if (isMain || process.argv[1]?.endsWith('ssh-runner.mjs') || process.argv[1]?.endsWith('ssh-runner.ts')) {
  const argv = process.argv.slice(2);
  const op = argv[0] ?? '';
  const idx = argv.indexOf('--request');
  const reqFile = idx >= 0 ? (argv[idx + 1] ?? '') : '';
  const req = reqFile ? readJson<Record<string, any>>(reqFile) : null;
  if (!op || !req) {
    process.stderr.write('usage: ssh-runner <op> --request <file>\n');
    process.exitCode = 1;
  } else {
    const envCfg: SshRunnerEnv = {
      executors: envJson<Record<string, ExecutorSpec>>('HUFU_RUNNER_EXECUTORS_JSON'),
      families: envJson<Record<string, string>>('HUFU_RUNNER_FAMILIES_JSON'),
      sshHosts: envJson<Record<string, SshHostSpec>>('HUFU_SSH_HOSTS_JSON'),
    };
    void runSshOp(op, req, envCfg).then(({ code, out }) => {
      process.stdout.write(JSON.stringify(out));
      process.exitCode = code;
    });
  }
}
