"""
ComputeFabric Local Application Launcher.

Starts CommServer (Node.js) and ComputeFabricNotebook (Python) on a dedicated
collision-free port block (default 18780/18781/18782, auto-selecting free ports
if busy) and opens the notebook directly in Google Chrome — no Docker required.
"""

import argparse
import json
import os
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
DEFAULT_CLUSTER_TOKEN = "computefabric-lan-secret"


def get_repo_root() -> str:
    return os.path.realpath(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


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
    for host in ("127.0.0.1", "0.0.0.0"):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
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
    exe = sys.executable
    if os.name == "nt" and exe.lower().endswith("pythonw.exe"):
        candidate = exe[:-11] + "python.exe"
        if os.path.isfile(candidate):
            return candidate
    return exe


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
    wait_timeout: float = 25.0,
) -> dict:
    """Start local CommServer + Notebook Engine if not running, and open Chrome."""
    data_dir = os.path.realpath(data_dir) if data_dir else get_app_data_dir()
    os.makedirs(data_dir, exist_ok=True)
    existing = get_running_instance(data_dir)
    if existing:
        url = existing["url"]
        if open_browser:
            open_in_chrome(url, app_window=app_window)
        return {**existing, "reused": True}

    repo_root = get_repo_root()
    comm_entry = _ensure_comm_server_built(repo_root)
    node_bin = shutil.which("node.exe" if os.name == "nt" else "node")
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

    logs_dir = os.path.join(data_dir, "logs")
    os.makedirs(logs_dir, exist_ok=True)
    comm_log = open(os.path.join(logs_dir, "comm_server.log"), "a", encoding="utf-8")
    nb_log = open(os.path.join(logs_dir, "notebook.log"), "a", encoding="utf-8")

    token = os.getenv("CF_CLUSTER_TOKEN", DEFAULT_CLUSTER_TOKEN)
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

    comm_env = {
        **os.environ,
        "PORT": str(comm_port),
        "PUBLIC_PORT": str(public_port),
        "NOTEBOOK_UPSTREAM_URL": f"http://127.0.0.1:{notebook_port}",
        "SQLITE_DB_PATH": db_path,
        "CF_CLUSTER_TOKEN": token,
        "CF_CLUSTER_NAME": os.getenv("CF_CLUSTER_NAME", "ComputeFabric-Desktop"),
        "ENABLE_LAN_DISCOVERY": os.getenv("ENABLE_LAN_DISCOVERY", "true"),
    }

    nb_env = {
        **os.environ,
        "PORT": str(notebook_port),
        "COMM_SERVER_URL": f"http://127.0.0.1:{comm_port}",
        "COMM_SERVER_PUBLIC_PORT": str(public_port),
        "CF_CLUSTER_TOKEN": token,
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
    state = {
        "url": url,
        "publicPort": public_port,
        "commPort": comm_port,
        "notebookPort": notebook_port,
        "commPid": comm_proc.pid,
        "notebookPid": nb_proc.pid,
        "workspaceDir": ws_dir,
        "dataDir": data_dir,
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
        open_in_chrome(url, app_window=app_window)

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
        info = start_app(
            preferred_port=port,
            workspace_dir=ws,
            open_browser=not no_browser,
            app_window=app_win,
        )
        mode = "reused running instance" if info.get("reused") else "started"
        print(f"ComputeFabric Notebook ({mode}): {info['url']} (workspace: {info['workspaceDir']})", flush=True)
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


if __name__ == "__main__":
    raise SystemExit(main())
