import codecs, hashlib, json, os, re, shutil, signal, stat, subprocess, sys, threading, time
from pathlib import Path

DISPATCH_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$")
SHA40_RE = re.compile(r"^[0-9a-f]{40}$")
ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
SIGNATURE_VALUE_RE = re.compile(r'("(?:signature|thinkingSignature)"\s*:\s*)"[A-Za-z0-9+/_=-]{256,}"')
STDOUT_PARSE_MAX = 4 * 1024 * 1024
HARD_GIT_BLOCK = re.compile(r"^(?:GITLAB_TOKEN|GLAB_TOKEN|GH_TOKEN|GITHUB_TOKEN|CI_JOB_TOKEN|GIT_ASKPASS|GITLAB_PRIVATE_TOKEN|GL_TOKEN|GITHUB_PAT|GH_ENTERPRISE_TOKEN|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG_PARAMETERS|GIT_HTTP_EXTRAHEADER)$", re.I)
HOST_NEST = re.compile(r"^(?:CLAUDECODE|CLAUDE_CODE_(?!OAUTH_TOKEN$).*|CODEX_(?!HOME$).*|ANTIGRAVITY_.*|AGENT_AUTOLOOP_.*|HUFU_RUNNER_.*)$", re.I)
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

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

def _win_process_alive(pid: int) -> bool:
    # Windows CPython os.kill(pid, 0) calls TerminateProcess. Query the exit code instead.
    try:
        import ctypes
        kernel = ctypes.windll.kernel32
        kernel.OpenProcess.restype = ctypes.c_void_p
        kernel.OpenProcess.argtypes = (ctypes.c_uint32, ctypes.c_bool, ctypes.c_uint32)
        kernel.GetExitCodeProcess.argtypes = (ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong))
        kernel.GetExitCodeProcess.restype = ctypes.c_int
        kernel.CloseHandle.argtypes = (ctypes.c_void_p,)
        handle = kernel.OpenProcess(0x1000, False, pid)
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            ok = kernel.GetExitCodeProcess(handle, ctypes.byref(code))
            return bool(ok) and int(code.value) == 259
        finally:
            kernel.CloseHandle(handle)
    except Exception:
        return False

def _stat_state(stat_text: str) -> str:
    # comm 可含空格与括号，调度状态位在最后一个 ")" 之后。
    end = stat_text.rfind(")")
    return stat_text[end + 1:].lstrip()[:1] if end >= 0 else ""

def _zombie_state(stat_text: str) -> bool:
    return _stat_state(stat_text) in ("Z", "X")

def is_alive(pid) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    if os.name == "nt":
        return _win_process_alive(pid)
    try:
        os.kill(pid, 0)
    except PermissionError:
        return True
    except OSError:
        return False
    # Linux 僵尸（Z）与已死（X）进程对 kill(pid, 0) 仍可见，按 /proc 状态位排除。
    if sys.platform.startswith("linux"):
        try:
            return not _zombie_state(Path(f"/proc/{pid}/stat").read_text(encoding="utf-8"))
        except OSError:
            return False
    return True

def is_pg_alive(pgid) -> bool:
    if not isinstance(pgid, int) or pgid <= 0 or not hasattr(os, "killpg"):
        return False
    try:
        os.killpg(pgid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False

def _signal_group(pid, sig) -> None:
    if hasattr(os, "killpg"):
        try:
            os.killpg(pid, sig)
            return
        except Exception:
            pass
    try:
        os.kill(pid, sig)
    except Exception:
        pass

def kill_tree(pid) -> None:
    if not is_alive(pid) and not is_pg_alive(pid):
        return
    _signal_group(pid, signal.SIGTERM)
    for _ in range(10):
        if not is_alive(pid) and not is_pg_alive(pid):
            return
        time.sleep(0.1)
    _signal_group(pid, getattr(signal, "SIGKILL", signal.SIGTERM))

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
    env["GIT_CONFIG_PARAMETERS"] = "'core.sshCommand=false' 'ssh.forwardAgent=false' 'credential.helper=' 'credential.interactive=never'"
    env["GCM_INTERACTIVE"] = "never"
    env["HUFU_WORKER"] = "1"
    env["HUFU_DISABLE_HOOKS"] = "1"
    return env

def _git(args, **kwargs):
    env = os.environ.copy()
    extra = kwargs.pop("env", None)
    if isinstance(extra, dict):
        env.update({str(k): str(v) for k, v in extra.items()})
    env["GIT_TERMINAL_PROMPT"] = "0"
    return subprocess.run(args, env=env, shell=False, creationflags=NO_WINDOW, **kwargs)

def git_head(wt: str):
    r = _git(["git", "-C", wt, "rev-parse", "HEAD"], capture_output=True, text=True)
    s = r.stdout.strip() if r.returncode == 0 else ""
    return s if SHA40_RE.fullmatch(s) else None

def pick_live(text: str) -> str:
    clean = ANSI_RE.sub("", text)
    for ln in reversed([" ".join(x.split()) for x in clean.splitlines() if x.strip()]):
        if ln.startswith("{") and ln.endswith("}"):
            continue
        return ln[:120]
    return ""

def _str_list(v):
    if not isinstance(v, list) or not v:
        return None
    out = []
    for item in v:
        if not isinstance(item, str):
            return None
        out.append(item)
    return out

def bind_prompt_argv(argv, hint: str, actual: str):
    out = []
    for item in argv:
        s = item
        if hint and hint != actual:
            s = s.replace(hint, actual)
        if "{prompt_file}" in s:
            s = s.replace("{prompt_file}", actual)
        out.append(s)
    return out

DIFF_CMD_TIMEOUT_S = 15.0

def handle_diff(payload: dict) -> dict:
    req = payload.get("req") or {}
    wt = str(req.get("worktree") or "")
    head_s = str(req.get("head_sha") or "")
    base_s = str(req.get("base_sha") or "")
    if not SHA40_RE.fullmatch(head_s) or not SHA40_RE.fullmatch(base_s):
        return {"ok": False, "error_code": "SPAWN_FAIL", "summary": "inline review requires valid 40-char base_sha and head_sha"}
    if not wt or not Path(wt).is_dir():
        return {"ok": False, "error_code": "SPAWN_FAIL", "summary": "inline review git diff failed: missing worktree"}
    diff_range = f"{base_s}..{head_s}"
    # 只读查询：禁止刷新 index，避免预取被掐断时留下 index.lock 损坏审查工作树。
    git_env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0"}
    prefix = ["git", "-c", "diff.autoRefreshIndex=false", "-C", wt]
    commands = {"stat": ["diff", "--stat", diff_range], "diff": ["diff", diff_range]}
    results = {}
    def run_one(name: str, extra: list) -> None:
        try:
            results[name] = subprocess.run([*prefix, *extra], capture_output=True, text=True, timeout=DIFF_CMD_TIMEOUT_S, env=git_env, shell=False, creationflags=NO_WINDOW)
        except Exception as exc:
            results[name] = exc
    threads = [threading.Thread(target=run_one, args=(name, extra)) for name, extra in commands.items()]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    for name in ("stat", "diff"):
        got = results.get(name)
        if not isinstance(got, subprocess.CompletedProcess):
            return {"ok": False, "error_code": "SPAWN_FAIL", "summary": f"inline review git diff failed: {str(got or 'git diff failed')[:200]}"}
        if got.returncode != 0:
            err_msg = (got.stderr or got.stdout or "git diff failed").strip()[:200]
            return {"ok": False, "error_code": "SPAWN_FAIL", "summary": f"inline review git diff failed: {err_msg}"}
    return {"ok": True, "stat": results["stat"].stdout or "", "diff": results["diff"].stdout or "", "range": diff_range}

def _node_bin() -> str:
    env_bin = os.environ.get("HUFU_NODE")
    if isinstance(env_bin, str) and env_bin:
        if (os.path.isabs(env_bin) and os.path.isfile(env_bin)) or shutil.which(env_bin):
            return env_bin
    return shutil.which("node") or shutil.which("node.exe") or ""

def _finalize_raw(rdir: Path) -> str:
    script = rdir / "finalize.mjs"
    raw_path = rdir / "result.json"
    if not script.is_file() or not raw_path.is_file():
        return "missing finalize bundle"
    node = _node_bin()
    if not node:
        return "node not found"
    try:
        proc = subprocess.run([node, str(script), "--finalize-raw", str(raw_path)], capture_output=True, text=True, timeout=90, shell=False, creationflags=NO_WINDOW)
    except Exception as exc:
        return str(exc)[:300]
    if proc.returncode == 0:
        return ""
    return (proc.stderr or proc.stdout or "finalize failed").strip()[:300] or "finalize failed"

def _write_raw(rdir: Path, obj: dict) -> None:
    atomic_write(rdir / "result.json", obj)
    _finalize_raw(rdir)

END_FRAME_TYPES = ("result", "turn.completed", "end", "exec.result")

def _json_frame(line: str):
    if not (line.startswith("{") and line.endswith("}")):
        return None
    try:
        obj = json.loads(line)
    except ValueError:
        return None
    return obj if isinstance(obj, dict) else None

def sees_end_marker(line: str, role=None) -> bool:
    """通用结束帧：审查结语或 result / turn.completed / end / exec.result。哑执行器只用它收尾，不解析裁决。"""
    s = line.strip()
    if not s:
        return False
    if role == "review" and re.match(r"^VERDICT\x3a\s*(?:PASS|FAIL|ASK)\b", s, re.I):
        return True
    obj = _json_frame(s)
    return obj is not None and obj.get("type") in END_FRAME_TYPES

def sees_protocol_error(line: str) -> bool:
    obj = _json_frame(line.strip())
    return obj is not None and (obj.get("is_error") is True or obj.get("type") == "error" or (obj.get("type") == "result" and obj.get("subtype") == "error"))

def _tail_grace_s(req: dict, spec: dict) -> float:
    for raw in (req.get("tail_grace_ms"), spec.get("tail_grace_ms"), os.environ.get("HUFU_TAIL_GRACE_MS")):
        try:
            ms = float(raw)
        except (TypeError, ValueError):
            continue
        if 200 <= ms <= 120_000:
            return ms / 1000.0
    return 30.0

def run_worker(state_file: Path) -> int:
    st = read_json(state_file)
    if not isinstance(st, dict):
        return 1
    req = st["req"]
    spec = dict(st["spec"]) if isinstance(st.get("spec"), dict) else {}
    launch = dict(st["launch"]) if isinstance(st.get("launch"), dict) else {}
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
    argv = _str_list(launch.get("argv"))
    if not argv:
        atomic_write(rpath, {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "error_code": "SPAWN_FAIL", "summary": "CLI spawn failed: missing argv"})
        return 0
    mode = launch.get("prompt_mode") if launch.get("prompt_mode") in ("file", "stdin") else ("file" if spec.get("prompt_mode") == "file" else "stdin")
    stdin_text = None if mode == "file" else prompt_text
    env = build_worker_env(spec, host_cfg)
    try:
        timeout_ms = float(launch.get("timeout_ms") or req.get("timeout_ms") or spec.get("timeout_ms") or host_cfg.get("timeout_ms") or 1200000)
    except (TypeError, ValueError):
        timeout_ms = 1200000.0
    timeout_s = max(0.5, timeout_ms / 1000.0)
    grace_s = min(120.0, max(0.5, timeout_s / 2.0))
    hard_max_s = min(timeout_s * 2.0, timeout_s + 900.0)
    poll_s = min(1.0, max(0.05, timeout_s / 4.0))
    started_ms = int(time.time() * 1000)
    meta = {
        "model_version": launch.get("model_version") if isinstance(launch.get("model_version"), str) else "",
        "thinking": launch.get("thinking") if isinstance(launch.get("thinking"), str) else "",
        "family": launch.get("family") if isinstance(launch.get("family"), str) else "",
        "role": req.get("role") if isinstance(req.get("role"), str) else "",
        "want_head": req.get("head_sha") if isinstance(req.get("head_sha"), str) else "",
        "executor": req.get("executor") if isinstance(req.get("executor"), str) else "",
        "run_dir": str(rdir),
        "command": argv[0],
    }
    try:
        proc = subprocess.Popen(argv, cwd=req["worktree"], env=env, stdin=subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True, shell=False, creationflags=NO_WINDOW)
    except OSError as exc:
        _write_raw(rdir, {"hufu_raw_result": True, "schema_version": 1, "dispatch_id": did, "stdout": "", "stderr": "", "combined": "", "head_sha": None, "cancelled": False, "timed_out": False, "still_alive": False, "spawn_error": str(exc), "exit_code": None, "worker_duration_ms": max(0, int(time.time() * 1000) - started_ms), "timeout_s": timeout_s, **meta})
        return 0
    cpid_file.write_text(str(proc.pid), encoding="utf-8")
    start_t = time.monotonic()
    out_chunks, err_chunks, full_stdout = [], [], []
    lock = threading.Lock()
    last_out = [start_t]
    last_live = [0.0, ""]
    last_head = [git_head(req["worktree"])]
    last_commit = [start_t]
    settle_at = [0.0]
    proto_err = [False]
    tail_grace_s = _tail_grace_s(req, spec)

    def note_frame(line: str) -> None:
        if sees_end_marker(line, req.get("role")) and settle_at[0] == 0.0:
            settle_at[0] = time.monotonic() + tail_grace_s
        if sees_protocol_error(line):
            proto_err[0] = True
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
    def drain(stream, bucket, full=None):
        try:
            fd = stream.fileno()
            decode = codecs.getincrementaldecoder("utf-8")(errors="replace").decode
            full_size = 0
            pending = ""
            tail = ""
            while True:
                buf = os.read(fd, 4096)
                txt = decode(buf, final=not buf)
                # 按整行识别结束帧与协议错误帧；流结束时的残行同样判定。
                tail += txt
                while "\n" in tail:
                    frame, tail = tail.split("\n", 1)
                    note_frame(frame)
                if not buf:
                    note_frame(tail)
                if full is not None:
                    block = pending + txt
                    if buf:
                        complete, sep, pending = block.rpartition("\n")
                        block = complete + sep
                    compact = SIGNATURE_VALUE_RE.sub(r'\1""', block)
                    full_size += len(compact)
                    if full_size > STDOUT_PARSE_MAX or len(pending) > STDOUT_PARSE_MAX:
                        full.clear()
                        full = None
                    elif compact:
                        full.append(compact)
                if not txt and not buf:
                    break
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
                if not buf:
                    break
        except Exception:
            pass
    t_in = threading.Thread(target=feed_stdin, daemon=True)
    t_out = threading.Thread(target=drain, args=(proc.stdout, out_chunks, full_stdout), daemon=True)
    t_err = threading.Thread(target=drain, args=(proc.stderr, err_chunks), daemon=True)
    t_in.start()
    t_out.start()
    t_err.start()
    timed_out = False
    cancelled = False
    settled = False
    grace_notified = False
    while proc.poll() is None:
        if cflag.exists():
            cancelled = True
            kill_tree(proc.pid)
            break
        now = time.monotonic()
        elapsed = now - start_t
        if settle_at[0] and now >= settle_at[0]:
            # 结束帧后的尾部宽限到期仍未退出：收尾并按正常完成处理（协议错误帧除外）。
            settled = True
            kill_tree(proc.pid)
            break
        if elapsed >= hard_max_s:
            # 总上限对尾部宽限同样生效：结束帧后挂死太久仍按超时处理，不能无限等。
            timed_out = True
            kill_tree(proc.pid)
            break
        if settle_at[0]:
            # 结束帧已到：尾部宽限内停用普通超时判断（静默时心跳宽限可能先于尾部宽限到期，误判 INFRA_TIMEOUT），只等 settle_at 或总上限。
            time.sleep(poll_s)
            continue
        if elapsed + grace_s >= timeout_s:
            # 临门新提交也算心跳：临近超时起轮询 HEAD 指向，刚产出 commit 的 worker 续上滑动宽限（仍受 hard_max_s 封顶）。
            head = git_head(req["worktree"])
            if head and head != last_head[0]:
                last_head[0] = head
                last_commit[0] = now
        if elapsed >= timeout_s:
            with lock:
                quiet_s = now - last_out[0]
            quiet_s = min(quiet_s, now - last_commit[0])
            if quiet_s < grace_s:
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
    if cancelled or timed_out or settled:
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
    full_out_txt = "".join(full_stdout) if not t_out.is_alive() else ""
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
    still = False
    if timed_out:
        still = is_alive(proc.pid) or is_pg_alive(proc.pid)
    _write_raw(rdir, {
        "hufu_raw_result": True,
        "schema_version": 1,
        "dispatch_id": did,
        "stdout": out_txt,
        **({"stdout_full": full_out_txt} if full_out_txt and full_out_txt != out_txt else {}),
        "stderr": err_txt,
        "combined": combined,
        "head_sha": after_head,
        "cancelled": cancelled,
        "timed_out": timed_out,
        "still_alive": still,
        "spawn_error": None,
        "exit_code": ((proc.returncode or 1) if proto_err[0] else 0) if settled else proc.returncode,
        "worker_duration_ms": max(0, finished_ms - started_ms),
        "timeout_s": timeout_s,
        **meta,
    })
    return 0

def _str_env(src):
    out = {}
    if isinstance(src, dict):
        for k, v in src.items():
            if isinstance(k, str) and isinstance(v, str):
                out[k] = v
    return out

def handle_start(payload: dict) -> dict:
    if payload.get("phase") == "diff":
        return handle_diff(payload)
    req = payload["req"]
    host_cfg = payload.get("host_cfg") or {}
    executors = payload.get("executors") or {}
    families = payload.get("families") or {}
    did = req["dispatch_id"]
    ex = req["executor"]
    spec = (host_cfg.get("executors") or {}).get(ex) or executors.get(ex)
    if not isinstance(spec, dict) or not spec.get("command"):
        return {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "error_code": "UNSUPPORTED", "summary": f"unknown remote executor: {ex}"}
    if not Path(req["worktree"]).is_dir():
        return {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "error_code": "SPAWN_FAIL", "summary": f"missing remote worktree: {req['worktree']}"}
    if req.get("role") == "review" and spec.get("review_diff_mode") == "inline" and not payload.get("inline_ready"):
        # 预取未把补丁附上时不得写 prompt / 回执，也不得拉起审查进程。
        return {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "error_code": "SPAWN_FAIL", "summary": "inline review diff was not attached before start"}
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
    prompt_path = rdir / "prompt.txt"
    prompt_path.write_text(prompt_text, encoding="utf-8")
    try:
        os.chmod(prompt_path, 0o600)
    except OSError:
        pass
    launch = dict(payload.get("launch")) if isinstance(payload.get("launch"), dict) else {}
    argv = _str_list(launch.get("argv"))
    if not argv:
        raw_args = spec.get("review_args") if req.get("role") == "review" and isinstance(spec.get("review_args"), list) else (spec.get("args") or [])
        argv = [str(spec.get("command")), *( _str_list(raw_args) or [])]
    launch.pop("env", None)
    mode = launch.get("prompt_mode") if launch.get("prompt_mode") in ("file", "stdin") else ("file" if spec.get("prompt_mode") == "file" else "stdin")
    bound = bind_prompt_argv(argv, str(launch.get("prompt_file") or ""), str(prompt_path))
    if mode == "file" and not any(str(prompt_path) in item for item in bound):
        bound.append(str(prompt_path))
    launch["argv"] = bound
    launch["prompt_mode"] = mode
    st_path = rdir / "state.json"
    r_path = rdir / "receipt.json"
    disk_host_cfg = dict(host_cfg) if isinstance(host_cfg, dict) else {}
    raw_host_env = disk_host_cfg.pop("env", None)
    host_env = raw_host_env if isinstance(raw_host_env, dict) else None
    disk_spec = dict(spec) if isinstance(spec, dict) else {}
    raw_spec_env = disk_spec.pop("env", None)
    spec_env = raw_spec_env if isinstance(raw_spec_env, dict) else None
    merged_env = {**_str_env(host_env), **_str_env(spec_env)}
    atomic_write(st_path, {"req": req, "spec": disk_spec, "host_cfg": disk_host_cfg, "families": families, "launch": launch, "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
    started = {"schema_version": 1, "dispatch_id": did, "remote": "alive", "kind": "started"}
    atomic_write(r_path, started)
    fin = payload.get("finalize_js")
    if isinstance(fin, str) and fin:
        fp = rdir / "finalize.mjs"
        fp.write_text(fin, encoding="utf-8")
        _mode(fp, 0o600)
    worker_py = rdir / "worker.py"
    worker_py.write_text(str(payload.get("script") or ""), encoding="utf-8")
    _mode(worker_py, 0o600)
    argv_worker = [sys.executable, "-u", str(worker_py), "--worker", str(st_path)]
    worker_env = os.environ.copy()
    node_bin = payload.get("node_bin")
    if isinstance(node_bin, str) and node_bin:
        worker_env["HUFU_NODE"] = node_bin
    if merged_env:
        worker_env["HUFU_SPEC_ENV_JSON"] = json.dumps(merged_env, ensure_ascii=False)
    child = subprocess.Popen(argv_worker, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True, env=worker_env, shell=False, creationflags=NO_WINDOW)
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
    raw = read_json(rdir / "result.json")
    if isinstance(raw, dict) and raw.get("hufu_raw_result") is True:
        return raw
    if not (rdir / "state.json").is_file():
        return {"schema_version": 1, "dispatch_id": did, "remote": "unknown", "summary": "dispatch state not found on ssh host"}
    dead = {"schema_version": 1, "dispatch_id": did, "remote": "dead", "kind": "error", "summary": "remote worker exited without receipt"}
    atomic_write(r_path, dead)
    return dead

def handle_commit(payload: dict) -> dict:
    req = payload.get("req") or {}
    host_cfg = payload.get("host_cfg") or {}
    obs = payload.get("obs")
    did = req.get("dispatch_id")
    if not isinstance(did, str) or not isinstance(obs, dict):
        return {"error": "bad obs"}
    try:
        rdir = run_dir_for(host_cfg, did, fallback_legacy=True)
    except Exception as exc:
        return {"error": str(exc)}
    review_text = payload.get("review_text")
    if isinstance(review_text, str) and isinstance(obs.get("review"), dict) and (rdir / "result.json").is_file():
        summary_path = rdir / "review-summary.md"
        try:
            if not summary_path.is_symlink():
                summary_path.write_bytes(review_text.encode("utf-8"))
                _mode(summary_path, 0o600)
                obs["review"]["summary_path"] = str(summary_path)
        except OSError:
            pass
    atomic_write(rdir / "receipt.json", obs)
    return obs

def main() -> int:
    if len(sys.argv) >= 3 and sys.argv[1] == "--worker":
        return run_worker(Path(sys.argv[2]))
    payload = globals().get("_P")
    if not isinstance(payload, dict):
        payload = json.loads(sys.stdin.read())
    op = payload.get("op")
    if op == "start" and payload.get("phase") == "diff":
        out = handle_diff(payload)
        sys.stdout.write(json.dumps(out, ensure_ascii=False))
        return 0
    handlers = {
        "start": handle_start,
        "status": handle_status,
        "cancel": handle_cancel,
        "inspect": handle_inspect,
        "is-ancestor": handle_is_ancestor,
        "merge-base": handle_merge_base,
        "merge-local": handle_merge_local,
        "diff-overlap": handle_diff_overlap,
        "publish-branch": handle_publish_branch,
        "gc": handle_gc,
        "host-probe": handle_host_probe,
        "resolve-ref": handle_resolve_ref,
        "ensure-worktree": handle_ensure_worktree,
        "verify-patch": handle_verify_patch,
        "commit-receipt": handle_commit,
    }
    fn = handlers.get(op)
    if not fn:
        sys.stdout.write(json.dumps({"error": f"unknown op: {op}"}))
        return 1
    out = fn(payload)
    sys.stdout.write(json.dumps(out, ensure_ascii=False))
    return 0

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
    allow_build_info = any(name in allow for name in ("dist", "build", ".cache"))
    for rec in nul_out.split("\0"):
        if not rec.startswith("!! "):
            continue
        raw = rec[3:]
        clean = raw.rstrip("/")
        if not clean:
            continue
        *dirs, name = clean.split("/")
        if any(p in allow for p in dirs) or (allow_build_info and raw.endswith(".tsbuildinfo")):
            continue
        if name in allow:
            if raw.endswith("/") or (not dirs and name in (".coverage", ".eslintcache")):
                continue
            try:
                if (root / clean).is_dir():
                    continue
            except OSError:
                pass  # Keep unverifiable entries.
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

def handle_diff_overlap(payload: dict) -> dict:
    req = payload["req"]
    base, head_a, head_b = (req.get(k) for k in ("base_sha", "head_a", "head_b"))
    if not all(isinstance(sha, str) and SHA40_RE.fullmatch(sha) for sha in (base, head_a, head_b)):
        return {"overlap": None}
    paths = []
    for head in (head_a, head_b):
        r = _git(["git", "-C", req["worktree"], "diff", "--no-renames", "--name-only", "-z", f"{base}..{head}", "--"], capture_output=True)
        if r.returncode != 0:
            return {"overlap": None}
        paths.append(set(r.stdout.split(b"\0")) - {b""})
    return {"overlap": bool(paths[0] & paths[1])}

def handle_publish_branch(payload: dict) -> dict:
    req = payload["req"]
    wt, branch, expected = (req.get(k) for k in ("worktree", "branch", "expected_sha"))
    if not isinstance(wt, str) or not wt or not isinstance(branch, str) or not branch or branch.startswith("-") or not isinstance(expected, str) or not SHA40_RE.fullmatch(expected):
        return {"ok": False, "code": "failed", "error": "invalid worktree, branch or expected_sha"}
    ref = f"refs/heads/{branch}"
    git = ["git", "-C", wt]
    if _git(["git", "check-ref-format", ref], capture_output=True).returncode != 0:
        return {"ok": False, "code": "failed", "error": "invalid branch"}
    view = inspect_wt(wt, [])
    if not view["clean"]:
        return {"ok": False, "code": "dirty", "error": "worktree is not clean"}
    source = _git([*git, "rev-parse", "--verify", ref], capture_output=True, text=True)
    if view["head_sha"] != expected or git_head(wt) != expected or source.returncode != 0 or source.stdout.strip() != expected:
        return {"ok": False, "code": "head_mismatch", "error": "worktree HEAD or branch differs from reviewed SHA"}
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_TRACE2_EVENT": "2"}
    env.pop("HUFU_WORKER", None)
    env.pop("HUFU_DISABLE_HOOKS", None)
    try:
        r = subprocess.run([*git, "push", "-u", "origin", f"{ref}:{ref}"], env=env, shell=False,
                           creationflags=NO_WINDOW, capture_output=True, text=True, errors="replace", timeout=120)
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "git push timed out"}
    except OSError as exc:
        return {"ok": False, "error": str(exc)}
    if r.returncode == 0:
        return {"ok": True}
    hooks, diagnostics, refused = set(), [], False
    for line in r.stderr.splitlines():
        try:
            event = json.loads(line) if line.startswith('{"event":') else None
        except ValueError:
            event = None
        if not isinstance(event, dict) or not isinstance(event.get("sid"), str):
            diagnostics.append(line)
            continue
        child_id = event.get("child_id")
        if not isinstance(child_id, int):
            continue
        child = (event["sid"], child_id)
        if event.get("event") == "child_start" and event.get("hook_name") == "pre-push":
            hooks.add(child)
        if event.get("event") == "child_exit" and child in hooks and isinstance(event.get("code"), int) and event["code"] != 0:
            refused = True
    message = "\n".join(diagnostics).strip() or r.stdout.strip()
    if refused:
        message = f"pre-push hook declined\n{message}".strip()
    return {"ok": False, "error": message or "git push failed"}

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
            # 目录已不在而 git 登记可能还在：`worktree add` 写完登记后被预算掐断会留下僵尸条目，
            # 它会让下面的分支清理误判「分支被其他工作树占用」。先 prune，再查分支。
            _git(["git", "-C", repo_dir, "worktree", "prune"], capture_output=True, text=True)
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

def _ensure_root_exclude(wt_dir: Path, name: str) -> None:
    # POSIX 上 `.gitignore` 的目录模式 `name/` 不匹配软链：幂等追加根级 `/<name>` 到 info/exclude，绝不改受跟踪的 .gitignore。
    r = _git(["git", "-C", str(wt_dir), "rev-parse", "--path-format=absolute", "--git-common-dir"], capture_output=True, text=True)
    if r.returncode != 0:
        return
    exclude = Path(r.stdout.strip()) / "info" / "exclude"
    try:
        text = exclude.read_text(encoding="utf-8") if exclude.is_file() else ""
    except OSError:
        return
    if f"/{name}" in text.splitlines():
        return
    try:
        exclude.parent.mkdir(parents=True, exist_ok=True)
        with open(exclude, "a", encoding="utf-8") as fh:
            fh.write(("" if not text or text.endswith("\n") else "\n") + f"/{name}\n")
    except OSError:
        pass

def _link_shared_deps(main_dir: Path, wt_dir: Path) -> None:
    def ignored(spec: str) -> bool:
        return _git(["git", "-C", str(wt_dir), "check-ignore", "-q", "--", spec], capture_output=True).returncode == 0

    for name in ("node_modules", ".venv"):
        src, dst = main_dir / name, wt_dir / name
        try:
            if not src.is_dir() or dst.exists() or dst.is_symlink():
                continue
            if not ignored(name) and ignored(f"{name}/"):
                _ensure_root_exclude(wt_dir, name)
            if ignored(name):
                os.symlink(str(src), str(dst), target_is_directory=True)
        except Exception:
            pass

def handle_ensure_worktree(payload: dict) -> dict:
    req = payload.get("req") or {}
    host_cfg = payload.get("host_cfg") or {}
    repo_dir = os.path.expanduser(str(host_cfg.get("repo_dir") or "").strip()) if isinstance(host_cfg, dict) else ""
    raw_wt = str(req.get("worktree") or "").strip()
    branch = str(req.get("branch") or "")
    base_sha = str(req.get("base_sha") or "").strip()
    sync_from_sha = req.get("sync_from_sha")
    if sync_from_sha is not None:
        sync_from_sha = str(sync_from_sha).strip()
        if not SHA40_RE.fullmatch(sync_from_sha):
            return {"ok": False, "worktree": raw_wt, "error": "invalid sync_from_sha"}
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
            if sync_from_sha and sync_from_sha != base_sha:
                head_r = _git(["git", "-C", str(wt_res), "rev-parse", "--verify", "HEAD"], capture_output=True, text=True)
                if head_r.returncode != 0 or (head_r.stdout or "").strip() != sync_from_sha:
                    return {"ok": False, "worktree": str(wt_res), "error": "worktree_head_moved"}
                st_r = _git(["git", "-C", str(wt_res), "status", "--porcelain"], capture_output=True, text=True)
                if st_r.returncode != 0 or (st_r.stdout or "").strip() != "":
                    return {"ok": False, "worktree": str(wt_res), "error": "worktree_dirty"}
                anc_r = _git(["git", "-C", str(wt_res), "merge-base", "--is-ancestor", sync_from_sha, base_sha], capture_output=True, text=True)
                if anc_r.returncode != 0:
                    return {"ok": False, "worktree": str(wt_res), "error": "base_not_ancestor"}
                added_r = _git(["git", "-C", str(wt_res), "diff", "--no-renames", "--name-only", "-z", "--diff-filter=A", f"{sync_from_sha}..{base_sha}"], capture_output=True, text=True)
                if added_r.returncode != 0:
                    return {"ok": False, "worktree": str(wt_res), "error": "diff_check_failed"}
                for rel in [x for x in (added_r.stdout or "").split("\0") if x]:
                    if not _strictly_inside(wt_res / rel, wt_res):
                        return {"ok": False, "worktree": str(wt_res), "error": "worktree_ignored_conflict"}
                    cur_p = wt_res
                    segs = [s for s in rel.split("/") if s]
                    for idx, seg in enumerate(segs):
                        cur_p = cur_p / seg
                        if cur_p.exists() and (idx == len(segs) - 1 or not cur_p.is_dir()):
                            return {"ok": False, "worktree": str(wt_res), "error": "worktree_ignored_conflict"}
                ff_r = _git(["git", "-C", str(wt_res), "merge", "--ff-only", base_sha], capture_output=True, text=True)
                if ff_r.returncode != 0:
                    return {"ok": False, "worktree": str(wt_res), "error": "ff_merge_failed"}
                after_r = _git(["git", "-C", str(wt_res), "rev-parse", "--verify", "HEAD"], capture_output=True, text=True)
                if after_r.returncode != 0 or (after_r.stdout or "").strip() != base_sha:
                    return {"ok": False, "worktree": str(wt_res), "error": "ff_merge_failed"}
                _link_shared_deps(main_res, wt_res)
                return {"ok": True, "worktree": str(wt_res), "created": False, "branch_created": False, "synced": True}
            _link_shared_deps(main_res, wt_res)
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
        _link_shared_deps(main_res, wt_res)
        return {"ok": True, "worktree": str(wt_res), "created": True, "branch_created": (not branch_exists)}
    err = (r.stderr or r.stdout or "worktree add failed").strip()[:400]
    return {"ok": False, "worktree": str(wt_res), "error": err or "worktree add failed"}

VERIFY_GIT_TIMEOUT_S = 60.0
VERIFY_CMD_TIMEOUT_S = 120.0
# 有引擎预算时，预算尾部留给掐断命令与清理裁判工作树的时间；远端须在 ssh 侧同一预算的硬超时之前收敛。
VERIFY_CLEANUP_RESERVE_S = 15.0
VERIFY_ERR_RE = re.compile(r"^\s*(?:✖|FAIL\b|FAILED\b|ERROR\b|AssertionError\b|Error:|SyntaxError:|TypeError:|ReferenceError:|.*\berror TS\d+:)", re.I)
TEST_EXACT_RE = re.compile(r"^--test$")
SCRIPT_LIKE_RE = re.compile(r"[\\/]|\.[cm]?js$|\.ts$", re.I)
NODE_BIN_RE = re.compile(r"^node(?:\.exe)?$", re.I)
PYTHON_BIN_RE = re.compile(r"^python\d*(?:\.\d+)?(?:\.exe)?$", re.I)
PM_BIN_RE = re.compile(r"^(?:npm|pnpm|yarn)(?:\.cmd|\.exe)?$", re.I)
NPX_BIN_RE = re.compile(r"^npx(?:\.cmd|\.exe)?$", re.I)
TEST_SCRIPT_RE = re.compile(r"^(?:t|test)(?::[A-Za-z0-9_.-]+)?$")
RUNNER_RE = re.compile(r"^(?:vitest|jest|mocha|ava)(?:\.mjs|\.cjs|\.js|\.ts)?$", re.I)
PLAYWRIGHT_RE = re.compile(r"^playwright(?:\.mjs|\.cjs|\.js|\.ts)?$", re.I)
PM_VALUE_FLAGS_RE = re.compile(r"^(?:-C|-p|-w|--prefix|--package|--workspace|--loglevel|--registry|--cache|--userconfig|--dir|--cwd)$")
NODE_SUMMARY_RE = re.compile(r"(?:^|\n)\s*(?:ℹ|#)\s*(tests|pass|fail|cancelled|skipped|todo)\s+(\d+)")
# pytest 终局行：默认带等号边框，`-q` 下没有边框（`3 passed in 0.13s`）；正文须是逗号分隔的状态计数，普通日志 `Compiled in 1.5s` 不算。
PYTEST_STATUS = r"\d+ (?:passed|failed|skipped|xfailed|xpassed|errors?|warnings?|deselected|rerun)"
PYTEST_SUMMARY_RE = re.compile(r"^(?:=+ )?(?=\S)((?:%s)(?:, %s)*|no tests ran) in [\d.]+s(?: \([^)]*\))?(?: =+)?[ \t]*$" % ((PYTEST_STATUS,) * 2), re.M)
VITEST_SUMMARY_RE = re.compile(r"^\s*Tests\s+([^\n]+)$", re.M)
JEST_SUMMARY_RE = re.compile(r"^\s*Tests:\s+([^\n]+)$", re.M)
# 逐行汇总：mocha（`2 passing` / `1 pending` / `1 failing`）、playwright（`11 passed (2.0m)` / `1 skipped` / `2 flaky`）、ava（`12 tests passed`）。
LINE_SUMMARY_RE = re.compile(r"^\s*(\d+) (passing|pending|failing|passed|failed|skipped|flaky|todo|did not run|interrupted|tests? (?:passed|failed|skipped|todo))(?: \([^)]*\))?[ \t]*$", re.M)
LINE_LABELS = {"passing": "passed", "pending": "skipped", "failing": "failed"}
UNITTEST_SUMMARY_RE = re.compile(r"^Ran (\d+) tests? in [\d.]+s\s*$", re.M)
UNITTEST_STATUS_RE = re.compile(r"^(OK|FAILED|NO TESTS RAN)(?: \(([^)]*)\))?\s*$", re.M)
COUNT_RE = re.compile(r"(\d+)\s+(passed|failed|skipped|todo|xfailed|xpassed|errors?|deselected)")

def _clip_failure(output: str) -> str:
    lines = [" ".join(ln.split()) for ln in output[-64000:].splitlines() if ln.strip()]
    hit_text = " | ".join([ln for ln in lines if VERIFY_ERR_RE.search(ln)][-8:])
    tail = " ".join(output[-4000:].split())[-500:]
    return (f"{hit_text} || {tail}" if hit_text and hit_text not in tail else tail)[:850]

def _node_runs_tests(args) -> bool:
    # node 自身选项里的 `--test` 才算数：脚本路径之后的参数属于脚本（`node scripts/smoke.js --test` 不是测试命令）；选项值（`--require tsx`）不是脚本。
    for a in args:
        s = str(a)
        if TEST_EXACT_RE.fullmatch(s):
            return True
        if not s.startswith("-") and SCRIPT_LIKE_RE.search(s):
            return False
    return False

def _pm_positionals(args) -> list:
    # 包管理器命令里的位置参数：跳过 run / exec / dlx 引导词、带值选项（`--prefix <dir>` 等）与主体之后的 `--` 透传段。
    out = []
    skip_value = False
    for item in args:
        a = str(item)
        if skip_value:
            skip_value = False
            continue
        if a == "--" and out:
            break
        if a.startswith("-"):
            skip_value = bool(PM_VALUE_FLAGS_RE.match(a))
            continue
        if not out and a in ("run", "exec", "dlx"):
            continue
        out.append(a.lower())
    return out

def _test_command(argv) -> bool:
    # “明显是测试命令”的判定与 verify-counts.ts 同构：node --test、pytest、unittest、vitest、jest、mocha、playwright test、ava，
    # 以及 npm / pnpm / yarn / npx 的测试脚本与透传入口（npm test、yarn run test:unit、npx jest）；构建、装包命令不在其列。
    if not argv:
        return False
    rest = [str(a) for a in argv[1:]]
    head = str(argv[0]).replace("\\", "/").rsplit("/", 1)[-1].lower()
    if PM_BIN_RE.match(head) or NPX_BIN_RE.match(head):
        pos = _pm_positionals(rest)
        subject = pos[0] if pos else ""
        return bool(TEST_SCRIPT_RE.match(subject) or RUNNER_RE.match(subject) or (subject == "playwright" and len(pos) > 1 and pos[1] == "test"))
    if PLAYWRIGHT_RE.match(head):
        pos = _pm_positionals(rest)
        return bool(pos and pos[0] == "test")
    if re.match(r"^(?:pytest|py\.test)\d*(?:\.\d+)*(?:\.exe)?$", head) or RUNNER_RE.match(head):
        return True
    if NODE_BIN_RE.match(head) and _node_runs_tests(rest):
        return True
    return bool(PYTHON_BIN_RE.match(head) and len(rest) > 1 and rest[0] == "-m" and re.match(r"^(?:pytest|py\.test|unittest)$", rest[1]))

def _count_pairs(text: str) -> dict:
    return {kind.rstrip("s"): int(n) for n, kind in COUNT_RE.findall(text)}

def _test_runner_counts(output: str):
    # 与 verify-counts.ts 同构：先剥 ANSI，再累加所有测试段；任一段零执行都由 zero 标记上抛。
    output = ANSI_RE.sub("", output)
    node_segments = []
    for kind, value in NODE_SUMMARY_RE.findall(output):
        if kind == "tests" or not node_segments:
            node_segments.append({})
        node_segments[-1][kind] = int(value)
    node_segments = [node for node in node_segments if "tests" in node]
    if node_segments:
        total = {"run": 0, "skipped": 0, "zero": False}
        for node in node_segments:
            judged = "pass" in node or "fail" in node
            run = node.get("pass", 0) + node.get("fail", 0) if judged else max(0, node["tests"] - node.get("skipped", 0) - node.get("todo", 0))
            total["run"] += run
            total["skipped"] += node.get("skipped", 0)
            total["zero"] = total["zero"] or run == 0
        return total
    found = list(PYTEST_SUMMARY_RE.finditer(output))
    if found:
        total = {"run": 0, "skipped": 0, "zero": False}
        for match in found:
            pairs = _count_pairs(match.group(1))
            judged = ("passed", "failed", "xpassed", "error") + (("xfailed",) if pairs.get("passed") else ())
            run = sum(pairs.get(k, 0) for k in judged)
            total["run"] += run
            total["skipped"] += pairs.get("skipped", 0)
            total["zero"] = total["zero"] or run == 0
        return total
    total, claimed = {"run": 0, "skipped": 0, "zero": False}, False
    for pattern in (VITEST_SUMMARY_RE, JEST_SUMMARY_RE):
        for match in pattern.finditer(output):
            pairs = _count_pairs(match.group(1))
            if not pairs:
                continue
            claimed = True
            run = pairs.get("passed", 0) + pairs.get("failed", 0)
            total["run"] += run
            total["skipped"] += pairs.get("skipped", 0)
            total["zero"] = total["zero"] or run == 0
    if claimed:
        return total
    ran, status = UNITTEST_SUMMARY_RE.search(output), UNITTEST_STATUS_RE.search(output)
    if ran and status:
        hit = re.search(r"skipped=(\d+)", status.group(2) or "")
        skipped = int(hit.group(1)) if hit else 0
        run = 0 if status.group(1) == "NO TESTS RAN" else max(0, int(ran.group(1)) - skipped)
        return {"run": run, "skipped": skipped, "zero": run == 0}
    lines = {}
    for n, label in LINE_SUMMARY_RE.findall(output):
        lines[LINE_LABELS.get(label, re.sub(r"^tests? ", "", label))] = int(n)
    if lines:
        run = lines.get("passed", 0) + lines.get("failed", 0)
        return {"run": run, "skipped": lines.get("skipped", 0), "zero": run == 0}
    return None

def _assertion_invariant(argv, output: str):
    # P-01 断言执行计数不变量：明显的测试命令必须留下可识别的运行器汇总且确有用例执行，skip 视作未执行证据。
    detail = _test_runner_counts(output)
    if detail is None:
        if not _test_command(argv):
            return None
        return {"run": 0, "skipped": 0, "fail": "assertion_invariant: test command exited 0 without any test summary (0 tests ran)"}
    counts = {"run": detail["run"], "skipped": detail["skipped"]}
    if detail["zero"]:
        return {**counts, "fail": "assertion_invariant: test command executed 0 tests (exit 0 fake green)"}
    if counts["skipped"] > 0:
        return {**counts, "fail": f"assertion_invariant: {counts['skipped']} test(s) skipped; every test must execute"}
    return {**counts, "fail": None}

def _norm_repo_path(raw) -> str:
    s = str(raw).replace("\\", "/").strip()
    if not s or s.startswith(("/", "~")) or re.match(r"^[A-Za-z]:", s):
        return ""
    parts = [p for p in s.split("/") if p and p != "."]
    return "" if not parts or ".." in parts else "/".join(parts)

def _file_matches_allowed(file: str, allowed: list) -> bool:
    norm = _norm_repo_path(file)
    for item in allowed:
        root = _norm_repo_path(item)
        if norm and root and (norm == root or norm.startswith(root + "/")):
            return True
    return False

def _budget_exhausted() -> dict:
    # 耗尽的是引擎截止预算而非票据问题：门禁据此按 stale_or_busy 收口，不记 verify_failed。
    return {"ok": False, "exit_code": 1, "summary": "verify_patch: verify budget exhausted", "budget_exhausted": True}

VERIFY_OUTPUT_MAX = 1024 * 1024

def _run_verify_commands(verifier: str, commands: list, deadline=None, host_cfg=None) -> dict:
    # 每条命令的时限取 120s 与剩余预算的较小者；deadline 为 None 表示没有引擎预算。
    env = build_worker_env({}, host_cfg if isinstance(host_cfg, dict) else {})
    env.pop("HUFU_WORKER", None)
    env.pop("HUFU_DISABLE_HOOKS", None)
    env.pop("FORCE_COLOR", None)
    env.pop("CLICOLOR_FORCE", None)
    env["NO_COLOR"] = "1"
    run_total, skipped_total, counted = 0, 0, False
    for argv in commands:
        window = VERIFY_CMD_TIMEOUT_S if deadline is None else min(VERIFY_CMD_TIMEOUT_S, deadline - time.monotonic())
        if window <= 0:
            return _budget_exhausted()
        proc = subprocess.Popen(argv, cwd=verifier, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True, shell=False, creationflags=NO_WINDOW)
        chunks = {"stdout": [], "stderr": []}
        sizes = {"stdout": 0, "stderr": 0}
        overflow = threading.Event()

        def collect(name, stream) -> None:
            while True:
                chunk = stream.read(65536)
                if not chunk:
                    return
                room = max(0, VERIFY_OUTPUT_MAX - sizes[name])
                if room:
                    chunks[name].append(chunk[:room])
                sizes[name] += len(chunk)
                if sizes[name] > VERIFY_OUTPUT_MAX:
                    overflow.set()

        readers = [threading.Thread(target=collect, args=(name, stream), daemon=True) for name, stream in (("stdout", proc.stdout), ("stderr", proc.stderr))]
        for reader in readers:
            reader.start()
        timed_out = False
        end_at = time.monotonic() + window
        while (proc.poll() is None or any(reader.is_alive() for reader in readers)):
            if overflow.is_set():
                break
            left = end_at - time.monotonic()
            if left <= 0:
                timed_out = True
                break
            time.sleep(min(0.05, left))
        if timed_out or overflow.is_set():
            kill_tree(proc.pid)
        try:
            proc.wait(timeout=2.0)
        except subprocess.TimeoutExpired:
            kill_tree(proc.pid)
            proc.wait(timeout=2.0)
        for reader in readers:
            reader.join(timeout=2.0)
        output = "\n".join(text for text in (b"".join(chunks["stdout"]).decode("utf-8", "replace"), b"".join(chunks["stderr"]).decode("utf-8", "replace")) if text)
        if overflow.is_set():
            return {"ok": False, "exit_code": proc.returncode if proc.returncode is not None else 1, "summary": f"verify_patch: verify command output exceeded {VERIFY_OUTPUT_MAX} bytes", "command": argv}
        if timed_out:
            # 时限被预算压短后掐断：耗尽的是引擎截止时间，不是票据问题。
            return _budget_exhausted() if window < VERIFY_CMD_TIMEOUT_S else {"ok": False, "exit_code": 1, "summary": "verify_patch: verify command timed out", "command": argv}
        if proc.returncode != 0:
            return {"ok": False, "exit_code": proc.returncode, "summary": _clip_failure(output), "command": argv}
        inv = _assertion_invariant(argv, output)
        if inv and inv["fail"]:
            return {"ok": False, "exit_code": 0, "summary": inv["fail"], "assertions_run": inv["run"], "assertions_skipped": inv["skipped"], "command": argv}
        if inv:
            run_total += inv["run"]
            skipped_total += inv["skipped"]
            counted = True
    result = {"ok": True, "exit_code": 0, "summary": "verify_patch: ok"}
    if counted:
        result.update({"assertions_run": run_total, "assertions_skipped": skipped_total})
    return result

def _is_dir_link(p: Path) -> bool:
    try:
        st = os.lstat(p)
    except OSError:
        return False
    reparse_dir = bool(getattr(st, "st_file_attributes", 0) & 0x400) and getattr(st, "st_reparse_tag", 0) in (0xA0000003, 0xA000000C)
    return stat.S_ISLNK(st.st_mode) or reparse_dir

def _drop_verifier(verifier: Path, holder: Path, wt: str, created: bool, add_sent: bool = False) -> bool:
    # Windows 上 git worktree remove 不跟随 junction 却会留下链接骨架：先摘共享依赖链接，再移除登记，最后兜底清目录。
    for name in ("node_modules", ".venv"):
        link = verifier / name
        if not _is_dir_link(link):
            continue
        try:
            os.rmdir(link)
        except OSError:
            try:
                os.unlink(link)
            except OSError:
                pass
    if created:
        # 目录被刚掐断的命令进程占着时 remove 会短暂失败：稍候重试，成功后登记与目录一并移除（兜底删目录只会留下登记）。
        for attempt in range(4):
            try:
                if _git(["git", "-C", wt, "worktree", "remove", "--force", str(verifier)], capture_output=True, text=True, errors="replace", timeout=VERIFY_GIT_TIMEOUT_S).returncode == 0:
                    break
            except Exception:
                break
            if attempt < 3:
                time.sleep(0.2 * (attempt + 1))
    shutil.rmtree(holder, ignore_errors=True)
    if not created:
        # add 没发出（如 holder 建不出来）：没有登记可清。
        if not add_sent:
            return not verifier.exists()
        # `worktree add` 写完登记、检出途中被预算掐断：目录已删，补跑 prune 清掉指向不存在目录的僵尸登记。
        try:
            _git(["git", "-C", wt, "worktree", "prune"], capture_output=True, text=True, errors="replace", timeout=VERIFY_GIT_TIMEOUT_S)
        except Exception:
            return False
    # 目录与 Git 工作树登记须双双移除才算清理干净：remove 失败后兜底删目录会留下登记；登记列表读不到同样按未清理处理，交给门禁阻断进审。
    try:
        lr = _git(["git", "-C", wt, "worktree", "list", "--porcelain"], capture_output=True, text=True, errors="replace", timeout=VERIFY_GIT_TIMEOUT_S)
    except Exception:
        return False
    return not verifier.exists() and lr.returncode == 0 and not parse_wt_entry(lr.stdout, str(verifier))[1]

class _BudgetSpent(Exception):
    pass

def handle_verify_patch(payload: dict) -> dict:
    # 净室裁判：先判 base..head 全量变更未越界，再基于 baseSha 新建 detached 临时工作树、仅重放白名单补丁并执行校验命令。
    req = payload.get("req") or {}
    host_cfg = payload.get("host_cfg") or {}
    wt = str(req.get("worktree") or "")
    base, head = str(req.get("base_sha") or ""), str(req.get("head_sha") or "")
    allowed = [x for x in (req.get("allowed_files") or []) if isinstance(x, str)]
    commands = [list(c) for c in (req.get("verify_commands") or []) if isinstance(c, list) and c and all(isinstance(a, str) for a in c)][:8]
    try:
        budget_ms = float(req.get("timeout_ms") or 0)
    except (TypeError, ValueError):
        budget_ms = 0.0
    # 引擎剩余预算随 req.timeout_ms 送到远端，ssh 侧按同一预算硬超时：预算尾部必须留给掐断命令与清理裁判工作树，
    # 否则客户端会先一步掐死 worker，净室登记与命令进程一并泄漏。没有预算时取各步自身的上限。
    budget_s = budget_ms / 1000.0 if budget_ms > 0 else None
    deadline = None if budget_s is None else time.monotonic() + max(0.0, budget_s - VERIFY_CLEANUP_RESERVE_S)

    def fail(summary: str, **extra) -> dict:
        # 尚未创建裁判工作树即失败：无残留；进入 try 后 finally 会用实际清理结果覆盖。
        return {"ok": False, "exit_code": 1, "summary": summary, "verifier_cleaned": True, **extra}

    if not Path(wt).is_dir() or not SHA40_RE.fullmatch(base) or not SHA40_RE.fullmatch(head):
        return fail("verify_patch: invalid worktree, base_sha or head_sha")

    def vgit(*a, cwd=wt):
        window = VERIFY_GIT_TIMEOUT_S if deadline is None else min(VERIFY_GIT_TIMEOUT_S, deadline - time.monotonic())
        if window <= 0:
            raise _BudgetSpent()
        try:
            return _git(["git", "-C", cwd, *a], capture_output=True, text=True, errors="replace", timeout=window)
        except subprocess.TimeoutExpired as exc:
            # 时限被预算压短后掐断算预算耗尽；否则是 git 步骤自身的 60s 超时，原样上抛。
            if window < VERIFY_GIT_TIMEOUT_S:
                raise _BudgetSpent() from exc
            raise

    try:
        names = vgit("diff", "--no-renames", "--name-only", "-z", f"{base}..{head}", "--")
        if names.returncode != 0:
            return fail("verify_patch: diff_read_failed: " + (names.stderr or names.stdout).strip()[:300])
        outside = sorted(f for f in names.stdout.split("\0") if f and allowed and not _file_matches_allowed(f, allowed))
        if outside:
            return fail("scope_violation: " + ", ".join(outside[:20]), code="scope_violation", outside=outside[:100], allowed_files=allowed)
        # 未配置校验命令 = 只判范围：不建裁判工作树，自然无残留。
        if not commands:
            return {"ok": True, "exit_code": 0, "summary": "verify_patch: ok", "verifier_cleaned": True}
        common = vgit("rev-parse", "--path-format=absolute", "--git-common-dir")
    except _BudgetSpent:
        return _budget_exhausted()
    except subprocess.TimeoutExpired:
        return fail("verify_patch: verify command timed out")
    common_dir = common.stdout.strip()
    if common.returncode != 0 or not os.path.isabs(common_dir):
        return fail("verify_patch: git_common_dir_failed")
    try:
        holder = _allowed_worktrees_root(host_cfg if isinstance(host_cfg, dict) else {}) / f"hufu-verify-{os.getpid()}-{int(time.time() * 1000)}"
    except Exception as exc:
        return fail(f"verify_patch: verifier_root_failed: {str(exc)[:200]}")
    verifier = holder / "wt"
    main_res = next((p for p, is_main, _ in _parse_worktrees(common_dir) if is_main), Path(common_dir).parent)
    result = fail("verify_patch: worktree_add_failed")
    created = False
    # 登记由 git 在检出完成前写入：add 一经发出，即使被预算掐断（created 仍为 False）也可能残留登记。
    add_sent = False
    try:
        holder.mkdir(parents=True, exist_ok=True)
        add_sent = True
        add = vgit("worktree", "add", "--detach", str(verifier), base)
        if add.returncode != 0:
            result = fail("verify_patch: worktree_add_failed: " + (add.stderr or add.stdout).strip()[:300])
        else:
            created = True
            patch = holder / "patch.diff"
            diff = vgit("diff", "--binary", "--no-renames", "--full-index", f"--output={patch}", base, head, "--", *allowed)
            applied = vgit("apply", "--index", "--whitespace=nowarn", str(patch), cwd=str(verifier)) if (diff.returncode == 0 and patch.is_file() and patch.stat().st_size) else None
            if diff.returncode != 0 or (applied is not None and applied.returncode != 0):
                err = (applied.stderr or applied.stdout) if applied is not None else (diff.stderr or diff.stdout)
                result = fail("verify_patch: patch_replay_failed: " + err.strip()[:300])
            else:
                _link_shared_deps(main_res, verifier)
                result = _run_verify_commands(str(verifier), commands, deadline, host_cfg)
    except _BudgetSpent:
        result = _budget_exhausted()
    except subprocess.TimeoutExpired:
        result = fail("verify_patch: verify command timed out")
    except Exception as exc:
        result = fail(f"verify_patch: {str(exc)[:300]}")
    finally:
        result["verifier_cleaned"] = _drop_verifier(verifier, holder, wt, created, add_sent)
    return result

if __name__ == "__main__":
    sys.exit(main())
