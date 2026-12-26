"""
ComputeFabric Local Application Launcher.

Starts CommServer (Node.js) and ComputeFabricNotebook (Python) on a dedicated
collision-free port block (default 18780/18781/18782, auto-selecting free ports
if busy) and opens the notebook directly in Google Chrome — no Docker required.
"""

import argparse
import ctypes
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser

import psutil

DEFAULT_PUBLIC_PORT = 18780
DEFAULT_COMM_PORT = 18781
DEFAULT_NOTEBOOK_PORT = 18782


def _load_or_create_cluster_token(data_dir: str) -> str:
    env_tok = os.getenv("CF_CLUSTER_TOKEN", "").strip()
    if env_tok and env_tok != "computefabric-lan-secret":
        return env_tok
    tok_file = os.path.join(data_dir, "cluster_token")
    if os.path.isfile(tok_file):
        try:
            with open(tok_file, "r", encoding="utf-8") as fh:
                existing = fh.read().strip()
            if existing and existing != "computefabric-lan-secret":
                return existing
        except OSError:
            pass
    generated = secrets.token_hex(32)
    try:
        with open(tok_file, "w", encoding="utf-8") as fh:
            fh.write(generated + "\n")
        if os.name != "nt":
            os.chmod(tok_file, 0o600)
    except OSError:
        pass
    return generated


def get_repo_root() -> str:
    env_home = os.getenv("CF_APP_HOME", "").strip()
    if env_home:
        candidate = os.path.realpath(env_home)
        if os.path.isdir(os.path.join(candidate, "ComputeFabricNotebook")):
            return candidate

    pkg_parent = os.path.realpath(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    if os.path.isdir(os.path.join(pkg_parent, "ComputeFabricNotebook")):
        return pkg_parent

    # Support installed bundle layout: <install_root>/runtime/python/python.exe + <install_root>/app/
    exe_dir = os.path.dirname(os.path.realpath(sys.executable))
    for ancestor in (
        os.path.dirname(exe_dir),
        os.path.dirname(os.path.dirname(exe_dir)),
        os.path.dirname(os.path.dirname(os.path.dirname(exe_dir))),
    ):
        bundled_app = os.path.join(ancestor, "app")
        if os.path.isdir(os.path.join(bundled_app, "ComputeFabricNotebook")):
            return os.path.realpath(bundled_app)

    return pkg_parent


def get_app_data_dir() -> str:
    env_dir = os.getenv("CF_DATA_DIR", "").strip()
    if env_dir:
        os.makedirs(env_dir, exist_ok=True)
        return os.path.realpath(env_dir)

    if os.name == "nt":
        base = os.getenv("LOCALAPPDATA") or os.path.expanduser("~")
        path = os.path.join(base, "ComputeFabric")
    elif sys.platform == "darwin":
        path = os.path.expanduser("~/Library/Application Support/ComputeFabric")
    else:
        base = os.getenv("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
        path = os.path.join(base, "computefabric")

    os.makedirs(path, exist_ok=True)
    return os.path.realpath(path)


def get_runtime_file(data_dir: str = None) -> str:
    return os.path.join(data_dir or get_app_data_dir(), "runtime.json")


def get_default_workspace_dir() -> str:
    env_ws = os.getenv("CF_WORKSPACE_DIR", "").strip()
    if env_ws:
        os.makedirs(env_ws, exist_ok=True)
        return os.path.realpath(env_ws)
    ws = os.path.join(os.path.expanduser("~"), "ComputeFabric")
    os.makedirs(ws, exist_ok=True)
    return os.path.realpath(ws)


def is_port_free(port: int) -> bool:
    # First check if anything is actively accepting connections on loopback
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.15)
        if probe.connect_ex(("127.0.0.1", port)) == 0:
            return False

    for host in ("127.0.0.1", "0.0.0.0"):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if os.name == "nt":
                # On Windows, SO_REUSEADDR allows binding over an actively listening port;
                # use SO_EXCLUSIVEADDRUSE instead to reliably detect occupied ports.
                excl = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)
                if excl is not None:
                    try:
                        s.setsockopt(socket.SOL_SOCKET, excl, 1)
                    except OSError:
                        pass
            else:
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind((host, port))
            except OSError:
                return False
    return True


def pick_free_port(preferred: int, exclude: set = None, max_scan: int = 50) -> int:
    exclude = exclude or set()
    for candidate in range(preferred, preferred + max_scan):
        if candidate in exclude:
            continue
        if is_port_free(candidate):
            return candidate
    # OS ephemeral fallback
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def check_health(port: int, timeout: float = 1.5) -> bool:
    url = f"http://127.0.0.1:{port}/health"
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return resp.status == 200
    except Exception:
        return False


def read_runtime_state(data_dir: str = None):
    rf = get_runtime_file(data_dir)
    if not os.path.isfile(rf):
        return None
    try:
        with open(rf, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return None


def write_runtime_state(state: dict, data_dir: str = None):
    rf = get_runtime_file(data_dir)
    os.makedirs(os.path.dirname(rf), exist_ok=True)
    with open(rf, "w", encoding="utf-8") as fh:
        json.dump(state, fh, indent=2)
    if os.name != "nt":
        try:
            os.chmod(rf, 0o600)
        except OSError:
            pass


def _pid_alive(pid) -> bool:
    if not pid:
        return False
    try:
        p = psutil.Process(int(pid))
        return p.is_running() and p.status() != psutil.STATUS_ZOMBIE
    except Exception:
        return False


def _terminate_pid(pid):
    if not pid:
        return
    try:
        p = psutil.Process(int(pid))
        children = p.children(recursive=True)
        for child in children:
            try:
                child.terminate()
            except Exception:
                pass
        p.terminate()
        _, alive = psutil.wait_procs([p, *children], timeout=3.0)
        for proc in alive:
            try:
                proc.kill()
            except Exception:
                pass
    except Exception:
        pass


def get_running_instance(data_dir: str = None):
    state = read_runtime_state(data_dir)
    if not state:
        return None
    pub_port = state.get("publicPort")
    if pub_port and check_health(int(pub_port), timeout=1.2):
        return state
    # Clean stale runtime state if both processes are gone
    if not _pid_alive(state.get("commPid")) and not _pid_alive(state.get("notebookPid")):
        try:
            os.remove(get_runtime_file(data_dir))
        except OSError:
            pass
    return None


def find_chrome_executable():
    """Locate Google Chrome binary across Windows, macOS, and Linux."""
    if os.name == "nt":
        candidates = [
            os.path.join(os.getenv("PROGRAMFILES", r"C:\Program Files"), "Google", "Chrome", "Application", "chrome.exe"),
            os.path.join(os.getenv("PROGRAMFILES(X86)", r"C:\Program Files (x86)"), "Google", "Chrome", "Application", "chrome.exe"),
            os.path.join(os.getenv("LOCALAPPDATA", ""), "Google", "Chrome", "Application", "chrome.exe"),
        ]
        for c in candidates:
            if c and os.path.isfile(c):
                return c
        return shutil.which("chrome") or shutil.which("chrome.exe")

    if sys.platform == "darwin":
        mac_chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        if os.path.isfile(mac_chrome):
            return mac_chrome
        return shutil.which("google-chrome")

    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"):
        found = shutil.which(name)
        if found:
            return found
    return None


def open_in_chrome(url: str, app_window: bool = False) -> str:
    """Open ComputeFabric Notebook URL in Google Chrome (or system browser fallback)."""
    chrome = find_chrome_executable()
    if chrome:
        args = [chrome, f"--app={url}"] if app_window else [chrome, url]
        popen_kwargs = {"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
        if os.name == "nt":
            popen_kwargs["creationflags"] = (
                getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
                | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
            )
        else:
            popen_kwargs["start_new_session"] = True
        subprocess.Popen(args, **popen_kwargs)
        return "chrome"

    webbrowser.open(url, new=2)
    return "default-browser"


def _resolve_python_executable() -> str:
    """Prefer console python.exe over pythonw.exe for spawning the backend subprocess."""
    env_py = os.getenv("CF_PYTHON_BIN", "").strip()
    if env_py and os.path.isfile(env_py):
        return os.path.realpath(env_py)
    exe = sys.executable
    if os.name == "nt" and exe.lower().endswith("pythonw.exe"):
        candidate = exe[:-11] + "python.exe"
        if os.path.isfile(candidate):
            return candidate
    return exe


def _resolve_node_executable(repo_root: str):
    """Locate bundled Node.js first (for zero-prereq installs), then fall back to system PATH."""
    env_node = os.getenv("CF_NODE_BIN", "").strip()
    if env_node and os.path.isfile(env_node):
        return os.path.realpath(env_node)

    install_root = os.path.dirname(repo_root)
    if os.name == "nt":
        candidates = [
            os.path.join(install_root, "runtime", "node", "node.exe"),
            os.path.join(repo_root, "runtime", "node", "node.exe"),
        ]
    else:
        candidates = [
            os.path.join(install_root, "runtime", "node", "bin", "node"),
            os.path.join(install_root, "runtime", "node", "node"),
            os.path.join(repo_root, "runtime", "node", "bin", "node"),
            os.path.join(repo_root, "runtime", "node", "node"),
        ]

    for candidate in candidates:
        if os.path.isfile(candidate):
            return os.path.realpath(candidate)

    return shutil.which("node.exe" if os.name == "nt" else "node")


def _build_runtime_path(python_bin: str, node_bin: str, repo_root: str) -> str:
    """Prepend bundled Python, Scripts, Node.js, and bin directories to PATH."""
    extra_dirs = []
    if python_bin:
        py_dir = os.path.dirname(os.path.realpath(python_bin))
        extra_dirs.append(py_dir)
        scripts_dir = os.path.join(py_dir, "Scripts" if os.name == "nt" else "bin")
        if os.path.isdir(scripts_dir):
            extra_dirs.append(scripts_dir)
    if node_bin:
        extra_dirs.append(os.path.dirname(os.path.realpath(node_bin)))
    bin_dir = os.path.join(os.path.dirname(repo_root), "bin")
    if os.path.isdir(bin_dir):
        extra_dirs.append(bin_dir)

    existing = os.environ.get("PATH", "")
    parts = [d for d in extra_dirs if d]
    if existing:
        parts.append(existing)
    return os.pathsep.join(parts)


def _seed_starter_examples(repo_root: str, ws_dir: str):
    """Copy starter example notebooks into a brand-new empty default workspace."""
    if os.getenv("CF_SKIP_SEED_EXAMPLES", "").strip().lower() == "true":
        return
    examples_src = os.path.join(repo_root, "examples")
    if not os.path.isdir(examples_src):
        return
    try:
        if os.listdir(ws_dir):
            return
        dest_dir = os.path.join(ws_dir, "examples")
        os.makedirs(dest_dir, exist_ok=True)
        for name in os.listdir(examples_src):
            src_path = os.path.join(examples_src, name)
            if os.path.isfile(src_path) and name.endswith((".ipynb", ".py")):
                shutil.copy2(src_path, os.path.join(dest_dir, name))
    except OSError:
        pass


def _is_windowless_windows() -> bool:
    return os.name == "nt" and (
        sys.stderr is None or sys.executable.lower().endswith("pythonw.exe")
    )


def _show_windows_error(title: str, message: str):
    if os.name != "nt":
        return
    try:
        ctypes.windll.user32.MessageBoxW(0, message, title, 0x10)
    except Exception:
        pass


def _ensure_comm_server_built(repo_root: str):
    dist_entry = os.path.join(repo_root, "comm_server", "dist", "index.js")
    if os.path.isfile(dist_entry):
        return dist_entry

    npm_bin = shutil.which("npm.cmd" if os.name == "nt" else "npm")
    if not npm_bin:
        raise RuntimeError("comm_server/dist/index.js not found and npm is not installed.")

    comm_dir = os.path.join(repo_root, "comm_server")
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0
    subprocess.run([npm_bin, "run", "build"], cwd=comm_dir, check=True, creationflags=flags)
    if not os.path.isfile(dist_entry):
        raise RuntimeError("Failed to build comm_server/dist/index.js")
    return dist_entry


def start_app(
    preferred_port: int = None,
    workspace_dir: str = None,
    data_dir: str = None,
    open_browser: bool = True,
    app_window: bool = False,
    allow_lan: bool = False,
    wait_timeout: float = 25.0,
) -> dict:
    """Start local CommServer + Notebook Engine if not running, and open Chrome."""
    data_dir = os.path.realpath(data_dir) if data_dir else get_app_data_dir()
    os.makedirs(data_dir, exist_ok=True)
    lan_enabled = bool(allow_lan or os.getenv("CF_ALLOW_LAN", "false").strip().lower() == "true")
    existing = get_running_instance(data_dir)
    if existing:
        if bool(existing.get("lanEnabled")) == lan_enabled:
            launch_url = existing.get("loginUrl") or existing["url"]
            if open_browser:
                open_in_chrome(launch_url, app_window=app_window)
            return {**existing, "reused": True}
        # Requested LAN mode differs from the running instance; restart cleanly to apply it
        stop_app(data_dir)
        time.sleep(0.35)

    repo_root = get_repo_root()
    comm_entry = _ensure_comm_server_built(repo_root)
    node_bin = _resolve_node_executable(repo_root)
    if not node_bin:
        raise RuntimeError("Node.js ('node') is required to run ComputeFabric CommServer.")

    python_bin = _resolve_python_executable()
    nb_dir = os.path.join(repo_root, "ComputeFabricNotebook")
    nb_entry = os.path.join(nb_dir, "main.py")
    if not os.path.isfile(nb_entry):
        raise RuntimeError(f"Notebook entrypoint not found: {nb_entry}")

    base_public = int(preferred_port or os.getenv("CF_APP_PORT") or DEFAULT_PUBLIC_PORT)
    used = set()
    public_port = pick_free_port(base_public, exclude=used)
    used.add(public_port)
    comm_port = pick_free_port(max(public_port + 1, DEFAULT_COMM_PORT), exclude=used)
    used.add(comm_port)
    notebook_port = pick_free_port(max(comm_port + 1, DEFAULT_NOTEBOOK_PORT), exclude=used)

    ws_dir = os.path.realpath(workspace_dir) if workspace_dir else get_default_workspace_dir()
    os.makedirs(ws_dir, exist_ok=True)
    if workspace_dir is None:
        _seed_starter_examples(repo_root, ws_dir)

    logs_dir = os.path.join(data_dir, "logs")
    os.makedirs(logs_dir, exist_ok=True)
    comm_log = open(os.path.join(logs_dir, "comm_server.log"), "a", encoding="utf-8")
    nb_log = open(os.path.join(logs_dir, "notebook.log"), "a", encoding="utf-8")

    token = _load_or_create_cluster_token(data_dir)
    nb_token = os.getenv("CF_NOTEBOOK_TOKEN", "").strip() or secrets.token_urlsafe(32)
    db_path = os.path.join(data_dir, "computefabric.db")
    runtime_file = get_runtime_file(data_dir)

    bg_kwargs = {}
    if os.name == "nt":
        bg_kwargs["creationflags"] = (
            getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            | getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
        )
    else:
        bg_kwargs["start_new_session"] = True

    runtime_path = _build_runtime_path(python_bin, node_bin, repo_root)

    comm_env = {
        **os.environ,
        "PATH": runtime_path,
        "CF_APP_HOME": repo_root,
        "PORT": str(comm_port),
        "PUBLIC_PORT": str(public_port),
        "CF_COMM_HOST": "127.0.0.1",
        "CF_ALLOW_LAN": "true" if lan_enabled else "false",
        "CF_PUBLIC_HOST": "0.0.0.0" if lan_enabled else "127.0.0.1",
        "NOTEBOOK_UPSTREAM_URL": f"http://127.0.0.1:{notebook_port}",
        "SQLITE_DB_PATH": db_path,
        "CF_CLUSTER_TOKEN": token,
        "CF_CLUSTER_NAME": os.getenv("CF_CLUSTER_NAME", "ComputeFabric-Desktop"),
        "ENABLE_LAN_DISCOVERY": os.getenv("ENABLE_LAN_DISCOVERY", "true" if lan_enabled else "false"),
    }

    nb_env = {
        **os.environ,
        "PATH": runtime_path,
        "CF_APP_HOME": repo_root,
        "PORT": str(notebook_port),
        "CF_NOTEBOOK_HOST": "127.0.0.1",
        "CF_ALLOW_LAN": "true" if lan_enabled else "false",
        "COMM_SERVER_URL": f"http://127.0.0.1:{comm_port}",
        "COMM_SERVER_PUBLIC_PORT": str(public_port),
        "CF_CLUSTER_TOKEN": token,
        "CF_NOTEBOOK_TOKEN": nb_token,
        "CF_WORKSPACE_DIR": ws_dir,
        "CF_DATA_DIR": data_dir,
        "CF_RUNTIME_FILE": runtime_file,
        "FLASK_DEBUG": "false",
        "PYTHONUNBUFFERED": "1",
    }

    comm_proc = subprocess.Popen(
        [node_bin, comm_entry],
        cwd=os.path.join(repo_root, "comm_server"),
        env=comm_env,
        stdin=subprocess.DEVNULL,
        stdout=comm_log,
        stderr=comm_log,
        **bg_kwargs,
    )

    nb_proc = subprocess.Popen(
        [python_bin, nb_entry],
        cwd=nb_dir,
        env=nb_env,
        stdin=subprocess.DEVNULL,
        stdout=nb_log,
        stderr=nb_log,
        **bg_kwargs,
    )

    comm_log.close()
    nb_log.close()

    url = f"http://localhost:{public_port}"
    login_url = f"{url}/?token={nb_token}"
    state = {
        "url": url,
        "loginUrl": login_url,
        "notebookToken": nb_token,
        "publicPort": public_port,
        "commPort": comm_port,
        "notebookPort": notebook_port,
        "commPid": comm_proc.pid,
        "notebookPid": nb_proc.pid,
        "workspaceDir": ws_dir,
        "dataDir": data_dir,
        "lanEnabled": lan_enabled,
        "startedAt": time.time(),
    }
    write_runtime_state(state, data_dir)

    deadline = time.time() + wait_timeout
    ready = False
    while time.time() < deadline:
        if check_health(public_port, timeout=1.0):
            ready = True
            break
        if comm_proc.poll() is not None or nb_proc.poll() is not None:
            break
        time.sleep(0.25)

    if not ready:
        _terminate_pid(nb_proc.pid)
        _terminate_pid(comm_proc.pid)
        try:
            os.remove(runtime_file)
        except OSError:
            pass
        raise RuntimeError(
            f"ComputeFabric failed to start on port {public_port}. Check logs in {logs_dir}."
        )

    if open_browser:
        open_in_chrome(login_url, app_window=app_window)

    return {**state, "reused": False}


def stop_app(data_dir: str = None) -> dict:
    data_dir = os.path.realpath(data_dir) if data_dir else get_app_data_dir()
    state = read_runtime_state(data_dir)
    if not state:
        return {"stopped": False, "message": "ComputeFabric is not running."}

    _terminate_pid(state.get("notebookPid"))
    _terminate_pid(state.get("commPid"))
    try:
        os.remove(get_runtime_file(data_dir))
    except OSError:
        pass
    return {"stopped": True, "url": state.get("url"), "publicPort": state.get("publicPort")}


def main(argv=None):
    # Guard against AttributeError in argparse/print when launched under pythonw.exe (sys.stdout/stderr are None)
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w", encoding="utf-8")

    try:
        parser = argparse.ArgumentParser(
            prog="computefabric",
            description="ComputeFabric Local Notebook Application Launcher",
        )
        sub = parser.add_subparsers(dest="command")

        p_start = sub.add_parser("start", help="Start ComputeFabric and open in Chrome")
        p_start.add_argument("--port", type=int, default=None, help=f"Preferred public port (default: {DEFAULT_PUBLIC_PORT})")
        p_start.add_argument("--workspace", type=str, default=None, help="Workspace folder path")
        p_start.add_argument("--app-window", action="store_true", help="Open Chrome in frameless app window mode")
        p_start.add_argument("--no-browser", action="store_true", help="Start servers without opening Chrome")
        p_start.add_argument("--lan", action="store_true", help="Bind gateway to 0.0.0.0 and enable LAN worker discovery")
        p_start.add_argument("--foreground", action="store_true", help="Keep launcher alive until interrupted or stopped")

        sub.add_parser("stop", help="Stop running ComputeFabric servers")
        sub.add_parser("status", help="Show running ComputeFabric application status")

        p_icon = sub.add_parser("install-icon", help="Create Desktop and Start Menu shortcuts")
        p_icon.add_argument("--app-window", action="store_true", help="Shortcut opens Chrome in app-window mode")
        sub.add_parser("uninstall-icon", help="Remove Desktop and Start Menu shortcuts")

        args = parser.parse_args(argv)
        cmd = args.command or "start"

        if cmd == "start":
            port = getattr(args, "port", None)
            ws = getattr(args, "workspace", None)
            app_win = getattr(args, "app_window", False)
            no_browser = getattr(args, "no_browser", False)
            lan_flag = getattr(args, "lan", False)
            info = start_app(
                preferred_port=port,
                workspace_dir=ws,
                open_browser=not no_browser,
                app_window=app_win,
                allow_lan=lan_flag,
            )
            mode = "reused running instance" if info.get("reused") else "started"
            print(
                f"ComputeFabric Notebook ({mode}): {info.get('loginUrl') or info['url']} "
                f"(workspace: {info['workspaceDir']})",
                flush=True,
            )
            if getattr(args, "foreground", False):
                try:
                    while _pid_alive(info.get("notebookPid")) and _pid_alive(info.get("commPid")):
                        time.sleep(0.5)
                except KeyboardInterrupt:
                    stop_app()
            return 0

        if cmd == "stop":
            res = stop_app()
            print("ComputeFabric stopped." if res["stopped"] else res["message"])
            return 0

        if cmd == "status":
            inst = get_running_instance()
            if inst:
                print(json.dumps({"running": True, **inst}, indent=2))
            else:
                print(json.dumps({"running": False}, indent=2))
            return 0

        if cmd == "install-icon":
            from computefabric_app.install_shortcut import install_desktop_shortcuts

            res = install_desktop_shortcuts(app_window=getattr(args, "app_window", False))
            print(json.dumps(res, indent=2))
            return 0

        if cmd == "uninstall-icon":
            from computefabric_app.install_shortcut import uninstall_desktop_shortcuts

            res = uninstall_desktop_shortcuts()
            print(json.dumps(res, indent=2))
            return 0

        return 0
    except Exception as exc:
        if _is_windowless_windows():
            _show_windows_error(
                "ComputeFabric Startup Error",
                f"ComputeFabric could not start:\n\n{exc}\n\n"
                f"Logs folder: {os.path.join(get_app_data_dir(), 'logs')}",
            )
            return 1
        raise


if __name__ == "__main__":
    raise SystemExit(main())
