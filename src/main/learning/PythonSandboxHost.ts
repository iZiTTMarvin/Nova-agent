/**
 * 学习模式离线 Python 沙箱宿主（唯一 Owner）。
 *
 * 使用独立非持久化 partition 的隐藏 BrowserWindow（sandbox: true、无 preload、无 nodeIntegration、
 * 禁止一切外部网络与导航），通过自定义协议 nova-python:// 从本地 node_modules/pyodide 加载离线
 * CPython WASM；主窗口 CSP 保持不变。冷启动与单次执行分设超时，每次运行清理临时目录与全局环境，
 * 超时即销毁隔离窗口防死循环，闲置自动回收内存。
 */
import { app, BrowserWindow, session } from 'electron'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { InlineUiCodeTraceStep, InlineUiCodeTraceVar } from '../../shared/inline-ui/inlineUiLanguage'
import {
  MAX_PYTHON_TRACE_STEPS,
  parsePythonRunRequest,
  type PythonRunRequest,
  type PythonRunResult
} from '../../shared/learning/pythonSandbox'
import { NOVA_PYTHON_SCHEME } from '../protocol/privilegedSchemes'

const SANDBOX_PARTITION = 'nova-python-sandbox'
const SANDBOX_ORIGIN = `${NOVA_PYTHON_SCHEME}://sandbox`
const BOOT_TIMEOUT_MS = 25_000
const EXEC_TIMEOUT_MS = 6_000
const IDLE_RECLAIM_MS = 10 * 60_000

const ALLOWED_PYODIDE_FILES: Readonly<Record<string, string>> = {
  'pyodide.mjs': 'text/javascript; charset=utf-8',
  'pyodide.js': 'text/javascript; charset=utf-8',
  'pyodide.asm.mjs': 'text/javascript; charset=utf-8',
  'pyodide.asm.wasm': 'application/wasm',
  'python_stdlib.zip': 'application/zip',
  'pyodide-lock.json': 'application/json; charset=utf-8'
}

const SANDBOX_CSP = [
  "default-src 'none'",
  `script-src ${NOVA_PYTHON_SCHEME}: 'wasm-unsafe-eval'`,
  `connect-src ${NOVA_PYTHON_SCHEME}:`
].join('; ')

const SANDBOX_HTML = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /></head>
<body>
<script type="module" src="${SANDBOX_ORIGIN}/runner.mjs"></script>
</body>
</html>`

const PYTHON_HARNESS = `
import builtins, io, json, os, shutil, sys, types

_MAX_OUTPUT = 16384
_MAX_TRACE_EVENTS = 25000
_RUN_WORKDIR = "/tmp/nova_run"
_ORIG_BUILTINS = dict(builtins.__dict__)
_ORIG_SYS_PATH = list(sys.path)
_ORIG_RECURSION_LIMIT = sys.getrecursionlimit()

def _reset_workdir():
    try:
        os.chdir("/")
        if os.path.exists(_RUN_WORKDIR):
            shutil.rmtree(_RUN_WORKDIR, ignore_errors=True)
        os.makedirs(_RUN_WORKDIR, exist_ok=True)
        os.chdir(_RUN_WORKDIR)
    except Exception:
        pass

def _restore_environment():
    try:
        builtins.__dict__.clear()
        builtins.__dict__.update(_ORIG_BUILTINS)
    except Exception:
        pass
    try:
        sys.path[:] = _ORIG_SYS_PATH
        sys.setrecursionlimit(_ORIG_RECURSION_LIMIT)
    except Exception:
        pass
    _reset_workdir()

def _safe_repr(val, limit=160):
    try:
        r = repr(val)
    except Exception:
        r = f"<{type(val).__name__}>"
    return r if len(r) <= limit else r[:limit - 3] + "..."

def _snapshot_vars_dict(frame):
    out = {}
    for k, v in list(frame.f_locals.items()):
        if (k.startswith("__") and k.endswith("__")) or k.startswith("_nova_"):
            continue
        if isinstance(v, (types.ModuleType, types.FunctionType, types.BuiltinFunctionType, type)):
            continue
        name = str(k)[:60]
        out[name] = _safe_repr(v)
        if len(out) >= 16:
            break
    return out

def _format_call_sig(frame):
    name = frame.f_code.co_name
    if name == "<module>":
        return "<module>"
    argc = min(4, frame.f_code.co_argcount)
    parts = []
    for arg_name in frame.f_code.co_varnames[:argc]:
        if arg_name in frame.f_locals:
            val = _safe_repr(frame.f_locals[arg_name], 32)
            parts.append(f"{arg_name}={val}")
    if frame.f_code.co_argcount > argc:
        parts.append("...")
    return f"{name}({', '.join(parts)})"

def _snapshot_stack(frame):
    frames = []
    cur = frame
    while cur is not None and len(frames) < 10:
        if cur.f_code.co_filename == "<learning>":
            frames.append(_format_call_sig(cur))
        cur = cur.f_back
    frames.reverse()
    return frames

def _summarize_step(call_note, extra_note, vars_list, delta_out, src_line):
    pieces = []
    if call_note:
        pieces.append(call_note)
    new_items = [f"{v['name']} = {v['value']}" for v in vars_list if v.get("isNew")]
    changed_items = [f"{v['name']}: {v['prevValue']} → {v['value']}" for v in vars_list if v.get("changed")]
    if new_items:
        shown = "，".join(new_items[:2])
        if len(new_items) > 2:
            shown += f" 等 {len(new_items)} 项"
        pieces.append(f"绑定 {shown}")
    if changed_items:
        shown = "，".join(changed_items[:2])
        if len(changed_items) > 2:
            shown += f" 等 {len(changed_items)} 项"
        pieces.append(f"更新 {shown}")
    if delta_out:
        first_line = delta_out.splitlines()[0][:48]
        pieces.append(f"输出 {first_line!r}")
    if extra_note:
        pieces.append(extra_note)
    if pieces:
        return "；".join(pieces)
    stripped = (src_line or "").strip()
    if stripped.startswith(("if ", "elif ", "while ")):
        return f"判断条件：{stripped.rstrip(':')[:56]}"
    if stripped.startswith("for "):
        return f"循环迭代：{stripped.rstrip(':')[:56]}"
    if stripped.startswith("def "):
        return f"定义函数 {stripped[4:].split('(')[0].strip()}()"
    if stripped.startswith("class "):
        return f"定义类 {stripped[6:].split('(')[0].rstrip(':').strip()}"
    return None

class _BoundedIO(io.StringIO):
    def write(self, s):
        if self.tell() >= _MAX_OUTPUT:
            return 0
        remain = _MAX_OUTPUT - self.tell()
        return super().write(s[:remain])

class _SandboxStdin(io.StringIO):
    def readline(self, size=-1):
        line = super().readline(size)
        return line

def _make_input_fn(stdin_buf, stdout_buf):
    def _sandbox_input(prompt=""):
        if prompt:
            stdout_buf.write(str(prompt))
        line = stdin_buf.readline()
        if line == "":
            raise EOFError("未提供标准输入（可在编辑模式填写 stdin，或在代码中直接给变量赋值）")
        return line.rstrip("\\r\\n")
    return _sandbox_input

def _nova_exec(payload_json):
    req = json.loads(payload_json)
    code = req["code"]
    want_trace = bool(req.get("trace", False))
    max_steps = max(1, min(80, int(req.get("maxSteps", 80))))
    stdin_text = req.get("stdin") or ""

    _reset_workdir()
    src_lines = code.splitlines()
    stdout_buf = _BoundedIO()
    stderr_buf = _BoundedIO()
    stdin_buf = _SandboxStdin(stdin_text)
    old_out, old_err, old_in = sys.stdout, sys.stderr, sys.stdin
    sys.stdout, sys.stderr, sys.stdin = stdout_buf, stderr_buf, stdin_buf
    builtins.input = _make_input_fn(stdin_buf, stdout_buf)

    steps = []
    truncated = False
    event_count = 0
    pending = None
    pending_frame = None
    pending_before_vars = None
    pending_call_note = None
    pending_out_offset = 0
    next_call_note = None

    def detach_trace(frame):
        sys.settrace(None)
        cur = frame
        while cur is not None:
            cur.f_trace = None
            cur = cur.f_back

    def flush_pending(extra_note=None):
        nonlocal pending, pending_frame, pending_before_vars, pending_call_note, pending_out_offset, truncated
        if pending is None:
            return
        if len(steps) < max_steps:
            vars_list = []
            if pending_frame is not None:
                after_dict = _snapshot_vars_dict(pending_frame)
                before_dict = pending_before_vars or {}
                for k, val_str in after_dict.items():
                    is_new = k not in before_dict
                    prev_val = before_dict.get(k)
                    is_changed = (not is_new) and (prev_val != val_str)
                    entry = {
                        "name": k,
                        "value": val_str,
                        "changed": is_changed,
                        "isNew": is_new
                    }
                    if is_changed and prev_val is not None:
                        entry["prevValue"] = prev_val
                    vars_list.append(entry)
            pending["vars"] = vars_list
            cur_out = stdout_buf.getvalue()
            delta_out = cur_out[pending_out_offset:].rstrip("\\n")
            cum_out = cur_out.rstrip("\\n")
            pending["out"] = cum_out if cum_out else None
            line_idx = pending["line"] - 1
            src_line = src_lines[line_idx] if 0 <= line_idx < len(src_lines) else ""
            note = _summarize_step(pending_call_note, extra_note, vars_list, delta_out, src_line)
            if note:
                pending["note"] = note
            steps.append(pending)
        else:
            truncated = True
        pending = None
        pending_frame = None
        pending_before_vars = None
        pending_call_note = None

    def tracer(frame, event, arg):
        nonlocal event_count, pending, pending_frame, pending_before_vars
        nonlocal pending_call_note, pending_out_offset, next_call_note, truncated
        if frame.f_code.co_filename != "<learning>":
            return None
        event_count += 1
        if event_count > _MAX_TRACE_EVENTS:
            truncated = True
            flush_pending()
            detach_trace(frame)
            return None
        if event == "call":
            if frame.f_code.co_name != "<module>":
                next_call_note = f"进入 {_format_call_sig(frame)}"
            return tracer
        if event == "line":
            flush_pending()
            if len(steps) >= max_steps:
                truncated = True
                detach_trace(frame)
                return None
            pending = {
                "line": int(frame.f_lineno),
                "vars": [],
                "stack": _snapshot_stack(frame),
                "out": None
            }
            pending_frame = frame
            pending_before_vars = _snapshot_vars_dict(frame)
            pending_call_note = next_call_note
            pending_out_offset = len(stdout_buf.getvalue())
            next_call_note = None
            return tracer
        if event == "return":
            ret_note = None
            if frame.f_code.co_name != "<module>":
                ret_note = f"从 {frame.f_code.co_name}() 返回 {_safe_repr(arg, 48)}"
            if pending is not None:
                flush_pending(ret_note if frame is pending_frame else None)
            elif ret_note and len(steps) < max_steps:
                after_dict = _snapshot_vars_dict(frame)
                cum_out = stdout_buf.getvalue().rstrip("\\n")
                steps.append({
                    "line": int(frame.f_lineno),
                    "vars": [{"name": k, "value": v, "changed": False, "isNew": False} for k, v in after_dict.items()],
                    "stack": _snapshot_stack(frame),
                    "note": ret_note,
                    "out": cum_out if cum_out else None
                })
            if len(steps) >= max_steps:
                truncated = True
                detach_trace(frame)
                return None
            return tracer
        if event == "exception":
            exc_type, exc_val, _ = arg
            if exc_type is not None and issubclass(exc_type, Exception):
                exc_note = f"抛出 {exc_type.__name__}: {exc_val}"
                if pending is not None and frame is pending_frame:
                    flush_pending(exc_note)
            return tracer
        return tracer

    ns = {"__name__": "__main__"}
    try:
        compiled = compile(code, "<learning>", "exec")
        if want_trace:
            sys.settrace(tracer)
        try:
            exec(compiled, ns, ns)
        finally:
            if want_trace:
                sys.settrace(None)
        flush_pending()
        return json.dumps({
            "ok": True,
            "stdout": stdout_buf.getvalue(),
            "stderr": stderr_buf.getvalue(),
            "steps": steps,
            "truncatedSteps": truncated
        }, ensure_ascii=False)
    except SystemExit as exc:
        flush_pending(f"程序调用 exit({exc.code!r}) 结束")
        code_val = exc.code
        is_clean_exit = code_val is None or code_val == 0
        if is_clean_exit:
            return json.dumps({
                "ok": True,
                "stdout": stdout_buf.getvalue(),
                "stderr": stderr_buf.getvalue(),
                "steps": steps,
                "truncatedSteps": truncated
            }, ensure_ascii=False)
        return json.dumps({
            "ok": False,
            "stdout": stdout_buf.getvalue(),
            "stderr": stderr_buf.getvalue(),
            "error": f"SystemExit: {code_val}",
            "errorLine": steps[-1]["line"] if steps else None,
            "steps": steps
        }, ensure_ascii=False)
    except SyntaxError as exc:
        return json.dumps({
            "ok": False,
            "stdout": stdout_buf.getvalue(),
            "stderr": stderr_buf.getvalue(),
            "error": f"SyntaxError: {exc.msg}",
            "errorLine": exc.lineno,
            "steps": steps
        }, ensure_ascii=False)
    except BaseException as exc:
        tb = exc.__traceback__
        err_line = None
        while tb is not None:
            if tb.tb_frame.f_code.co_filename == "<learning>":
                err_line = int(tb.tb_lineno)
            tb = tb.tb_next
        flush_pending(f"抛出 {type(exc).__name__}: {exc}")
        return json.dumps({
            "ok": False,
            "stdout": stdout_buf.getvalue(),
            "stderr": stderr_buf.getvalue(),
            "error": f"{type(exc).__name__}: {exc}",
            "errorLine": err_line,
            "steps": steps
        }, ensure_ascii=False)
    finally:
        sys.stdout, sys.stderr, sys.stdin = old_out, old_err, old_in
        _restore_environment()
`

const SANDBOX_RUNNER_MJS = `
import { loadPyodide } from '${SANDBOX_ORIGIN}/pyodide.mjs';

const HARNESS = ${JSON.stringify(PYTHON_HARNESS)};
let pyodidePromise = null;

async function ensurePyodide() {
  if (!pyodidePromise) {
    pyodidePromise = (async () => {
      const py = await loadPyodide({
        indexURL: '${SANDBOX_ORIGIN}/',
        stdLibURL: '${SANDBOX_ORIGIN}/python_stdlib.zip',
        lockFileURL: '${SANDBOX_ORIGIN}/pyodide-lock.json',
        jsglobals: Object.create(null)
      });
      py.runPython(HARNESS);
      return py;
    })().catch((err) => {
      pyodidePromise = null;
      throw err;
    });
  }
  return pyodidePromise;
}

window.__novaEnsurePyodide = async () => {
  await ensurePyodide();
  return true;
};

window.__novaRunPython = async (payloadJson) => {
  try {
    const py = await ensurePyodide();
    const fn = py.globals.get('_nova_exec');
    try {
      return String(fn(payloadJson));
    } finally {
      if (fn && typeof fn.destroy === 'function') fn.destroy();
    }
  } catch (err) {
    return JSON.stringify({
      ok: false,
      stdout: '',
      stderr: '',
      error: err instanceof Error ? err.message : String(err),
      errorLine: null,
      steps: []
    });
  }
};
window.__novaPythonBooted = true;
`

function resolvePyodideDir(): string {
  const req = createRequire(__filename)
  const pkgPath = req.resolve('pyodide/package.json')
  const dir = dirname(pkgPath)
  const unpacked = dir.replace(/app\.asar([/\\])/, 'app.asar.unpacked$1')
  if (unpacked !== dir && existsSync(unpacked)) return unpacked
  return dir
}

let protocolRegistered = false
let pyodideDirCache: string | null = null
let sandboxWindow: BrowserWindow | null = null
let pyodideReady = false
let idleTimer: ReturnType<typeof setTimeout> | null = null
let runQueue: Promise<unknown> = Promise.resolve()
let shuttingDown = false

function getPyodideDir(): string {
  if (!pyodideDirCache) pyodideDirCache = resolvePyodideDir()
  return pyodideDirCache
}

function ensureSandboxProtocol(): Electron.Session {
  const ses = session.fromPartition(SANDBOX_PARTITION, { cache: false })
  if (protocolRegistered) return ses
  protocolRegistered = true

  // 禁止沙箱 partition 访问任何外部 URL（含 http/https/file/ws）
  ses.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !details.url.startsWith(`${SANDBOX_ORIGIN}/`) })
  })

  ses.protocol.handle(NOVA_PYTHON_SCHEME, async request => {
    const url = new URL(request.url)
    if (url.hostname !== 'sandbox') {
      return new Response('Not Found', { status: 404 })
    }
    const name = url.pathname.replace(/^\/+/, '')
    if (name === 'index.html' || name === '') {
      return new Response(SANDBOX_HTML, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': SANDBOX_CSP
        }
      })
    }
    if (name === 'runner.mjs') {
      return new Response(SANDBOX_RUNNER_MJS, {
        status: 200,
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Content-Security-Policy': SANDBOX_CSP
        }
      })
    }
    const contentType = ALLOWED_PYODIDE_FILES[name]
    if (!contentType) {
      return new Response('Not Found', { status: 404 })
    }
    try {
      const data = await readFile(join(getPyodideDir(), name))
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Security-Policy': SANDBOX_CSP
        }
      })
    } catch {
      return new Response('Asset Missing', { status: 404 })
    }
  })

  return ses
}

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

function scheduleIdleReclaim(): void {
  clearIdleTimer()
  idleTimer = setTimeout(() => {
    destroySandboxWindow()
  }, IDLE_RECLAIM_MS)
}

function destroySandboxWindow(): void {
  clearIdleTimer()
  pyodideReady = false
  const win = sandboxWindow
  sandboxWindow = null
  if (win && !win.isDestroyed()) {
    try {
      win.destroy()
    } catch {
      // 销毁异常不影响下次重建
    }
  }
}

async function ensureSandboxReady(): Promise<BrowserWindow> {
  if (sandboxWindow && !sandboxWindow.isDestroyed() && !sandboxWindow.webContents.isDestroyed() && pyodideReady) {
    return sandboxWindow
  }
  destroySandboxWindow()
  const ses = ensureSandboxProtocol()
  const win = new BrowserWindow({
    show: false,
    width: 200,
    height: 120,
    skipTaskbar: true,
    webPreferences: {
      session: ses,
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
      backgroundThrottling: false,
      javascript: true
    }
  })
  sandboxWindow = win
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (targetUrl !== `${SANDBOX_ORIGIN}/index.html`) event.preventDefault()
  })
  win.webContents.on('render-process-gone', () => {
    if (sandboxWindow === win) {
      sandboxWindow = null
      pyodideReady = false
    }
  })
  win.on('closed', () => {
    if (sandboxWindow === win) {
      sandboxWindow = null
      pyodideReady = false
    }
  })

  await withTimeout(
    (async () => {
      await win.loadURL(`${SANDBOX_ORIGIN}/index.html`)
      await win.webContents.executeJavaScript(
        `new Promise((resolve, reject) => {
          const deadline = Date.now() + 10000;
          const check = () => {
            if (window.__novaPythonBooted) return resolve(true);
            if (Date.now() > deadline) return reject(new Error('沙箱脚本加载超时'));
            setTimeout(check, 20);
          };
          check();
        })`
      )
      await win.webContents.executeJavaScript('window.__novaEnsurePyodide()')
      pyodideReady = true
    })(),
    BOOT_TIMEOUT_MS,
    'Python 沙箱初始化超时'
  ).catch(err => {
    destroySandboxWindow()
    throw err
  })

  return win
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    promise.then(
      val => {
        clearTimeout(timer)
        resolve(val)
      },
      err => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

function normalizeSteps(raw: unknown): InlineUiCodeTraceStep[] {
  if (!Array.isArray(raw)) return []
  const out: InlineUiCodeTraceStep[] = []
  for (const item of raw.slice(0, MAX_PYTHON_TRACE_STEPS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const line = typeof rec.line === 'number' && Number.isInteger(rec.line) && rec.line >= 1 ? rec.line : null
    if (line === null) continue
    const vars: InlineUiCodeTraceVar[] = []
    if (Array.isArray(rec.vars)) {
      for (const v of rec.vars.slice(0, 16)) {
        if (!v || typeof v !== 'object') continue
        const vr = v as Record<string, unknown>
        if (typeof vr.name === 'string' && typeof vr.value === 'string') {
          const changed = vr.changed === true
          const isNew = vr.isNew === true
          const prevValue = typeof vr.prevValue === 'string' ? vr.prevValue : null
          vars.push({
            name: vr.name,
            value: vr.value,
            changed,
            ...(isNew ? { isNew: true } : {}),
            ...(prevValue !== null ? { prevValue } : {})
          })
        }
      }
    }
    const stack = Array.isArray(rec.stack)
      ? rec.stack.filter((f): f is string => typeof f === 'string').slice(0, 10)
      : []
    const outText = typeof rec.out === 'string' && rec.out.length > 0 ? rec.out : null
    const noteText = typeof rec.note === 'string' && rec.note.length > 0 ? rec.note : null
    out.push({
      line,
      endLine: null,
      note: noteText,
      vars,
      stack,
      out: outText
    })
  }
  return out
}

async function executeOnce(req: PythonRunRequest): Promise<PythonRunResult> {
  const start = Date.now()
  if (shuttingDown || !app.isReady()) {
    return {
      ok: false,
      stdout: '',
      stderr: '',
      error: 'Python 沙箱尚未就绪',
      errorLine: null,
      steps: [],
      durationMs: 0
    }
  }
  try {
    const win = await ensureSandboxReady()
    const execStart = Date.now()
    const payload = JSON.stringify({
      code: req.code,
      trace: req.trace === true,
      maxSteps: req.maxSteps ?? MAX_PYTHON_TRACE_STEPS,
      ...(req.stdin ? { stdin: req.stdin } : {})
    })
    const rawJson = await withTimeout(
      win.webContents.executeJavaScript(`window.__novaRunPython(${JSON.stringify(payload)})`) as Promise<string>,
      EXEC_TIMEOUT_MS,
      '运行超时（超过 6 秒，可能存在死循环或计算量过大）'
    )
    scheduleIdleReclaim()
    const parsed = JSON.parse(rawJson) as Record<string, unknown>
    const durationMs = Math.max(1, Date.now() - execStart)
    const stdout = typeof parsed.stdout === 'string' ? parsed.stdout : ''
    const stderr = typeof parsed.stderr === 'string' ? parsed.stderr : ''
    const steps = normalizeSteps(parsed.steps)
    if (parsed.ok === true) {
      return {
        ok: true,
        stdout,
        stderr,
        steps,
        durationMs,
        truncatedSteps: parsed.truncatedSteps === true
      }
    }
    return {
      ok: false,
      stdout,
      stderr,
      error: typeof parsed.error === 'string' ? parsed.error : 'Python 执行失败',
      errorLine: typeof parsed.errorLine === 'number' && Number.isInteger(parsed.errorLine) ? parsed.errorLine : null,
      steps,
      durationMs
    }
  } catch (err) {
    // 超时或沙箱崩溃时立刻销毁窗口，确保死循环进程被回收且下次运行状态干净
    destroySandboxWindow()
    return {
      ok: false,
      stdout: '',
      stderr: '',
      error: err instanceof Error ? err.message : 'Python 沙箱执行异常',
      errorLine: null,
      steps: [],
      durationMs: Date.now() - start
    }
  }
}

export function runLearningPython(rawRequest: unknown): Promise<PythonRunResult> {
  const parsed = parsePythonRunRequest(rawRequest)
  if (!parsed) {
    return Promise.resolve({
      ok: false,
      stdout: '',
      stderr: '',
      error: '代码为空或超过 8000 字符上限',
      errorLine: null,
      steps: [],
      durationMs: 0
    })
  }
  const task = runQueue.then(() => executeOnce(parsed), () => executeOnce(parsed))
  runQueue = task.then(() => undefined, () => undefined)
  return task
}

export function shutdownPythonSandbox(): void {
  shuttingDown = true
  destroySandboxWindow()
}
