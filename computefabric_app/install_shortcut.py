"""
Desktop & Start Menu Shortcut Installer for ComputeFabric Notebook.

Creates a branded Desktop Icon that launches ComputeFabric silently (using
pythonw.exe on Windows so no console window flashes) and opens Google Chrome.
"""

import os
import stat
import subprocess
import sys

from computefabric_app.launcher import get_repo_root


SHORTCUT_NAME = "ComputeFabric Notebook"


def _resolve_windows_pythonw() -> str:
    exe = sys.executable
    if exe.lower().endswith("python.exe"):
        candidate = exe[:-10] + "pythonw.exe"
        if os.path.isfile(candidate):
            return candidate
    return exe


def _ps_escape(val: str) -> str:
    return val.replace("'", "''")


def install_desktop_shortcuts(app_window: bool = False) -> dict:
    repo_root = get_repo_root()
    icon_ico = os.path.join(repo_root, "ComputeFabricNotebook", "static", "images", "favicon.ico")
    icon_png = os.path.join(repo_root, "ComputeFabricNotebook", "static", "images", "computefabric.png")
    created = []

    if os.name == "nt":
        pythonw = _resolve_windows_pythonw()
        extra_flag = " --app-window" if app_window else ""
        arguments = f"-m computefabric_app start{extra_flag}"

        ps_script = f"""
$ws = New-Object -ComObject WScript.Shell
$desktop = $ws.SpecialFolders('Desktop')
$programs = $ws.SpecialFolders('Programs')
$targets = @(
    (Join-Path $desktop '{_ps_escape(SHORTCUT_NAME)}.lnk'),
    (Join-Path $programs '{_ps_escape(SHORTCUT_NAME)}.lnk')
)
foreach ($lnkPath in $targets) {{
    $sc = $ws.CreateShortcut($lnkPath)
    $sc.TargetPath = '{_ps_escape(pythonw)}'
    $sc.Arguments = '{_ps_escape(arguments)}'
    $sc.WorkingDirectory = '{_ps_escape(repo_root)}'
    $sc.Description = 'Launch ComputeFabric Notebook in Google Chrome'
    if (Test-Path '{_ps_escape(icon_ico)}') {{
        $sc.IconLocation = '{_ps_escape(icon_ico)},0'
    }}
    $sc.Save()
    Write-Output $lnkPath
}}
"""
        proc = subprocess.run(
            ["powershell.exe", "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_script],
            capture_output=True,
            text=True,
            check=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
        )
        created = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
        return {
            "platform": "windows",
            "installed": True,
            "shortcuts": created,
            "icon": icon_ico if os.path.isfile(icon_ico) else None,
            "target": pythonw,
            "arguments": arguments,
        }

    if sys.platform == "darwin":
        desktop = os.path.expanduser("~/Desktop")
        os.makedirs(desktop, exist_ok=True)
        cmd_path = os.path.join(desktop, f"{SHORTCUT_NAME}.command")
        flag = " --app-window" if app_window else ""
        with open(cmd_path, "w", encoding="utf-8") as fh:
            fh.write(f"#!/bin/bash\ncd \"{repo_root}\"\n\"{sys.executable}\" -m computefabric_app start{flag}\n")
        os.chmod(cmd_path, os.stat(cmd_path).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        return {"platform": "macos", "installed": True, "shortcuts": [cmd_path]}

    # Linux .desktop entry
    flag = " --app-window" if app_window else ""
    desktop_entry = (
        "[Desktop Entry]\n"
        "Type=Application\n"
        f"Name={SHORTCUT_NAME}\n"
        "Comment=Distributed Jupyter-style Notebook\n"
        f"Path={repo_root}\n"
        f"Exec={sys.executable} -m computefabric_app start{flag}\n"
        f"Icon={icon_png}\n"
        "Terminal=false\n"
        "Categories=Development;Science;\n"
    )
    for target_dir in (
        os.path.expanduser("~/.local/share/applications"),
        os.path.expanduser("~/Desktop"),
    ):
        if os.path.isdir(target_dir) or target_dir.endswith("applications"):
            os.makedirs(target_dir, exist_ok=True)
            path = os.path.join(target_dir, "computefabric-notebook.desktop")
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(desktop_entry)
            os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR)
            created.append(path)
    return {"platform": "linux", "installed": True, "shortcuts": created}


def uninstall_desktop_shortcuts() -> dict:
    removed = []
    if os.name == "nt":
        ps_script = f"""
$ws = New-Object -ComObject WScript.Shell
$targets = @(
    (Join-Path $ws.SpecialFolders('Desktop') '{_ps_escape(SHORTCUT_NAME)}.lnk'),
    (Join-Path $ws.SpecialFolders('Programs') '{_ps_escape(SHORTCUT_NAME)}.lnk')
)
foreach ($p in $targets) {{
    if (Test-Path $p) {{
        Remove-Item -Force $p
        Write-Output $p
    }}
}}
"""
        proc = subprocess.run(
            ["powershell.exe", "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_script],
            capture_output=True,
            text=True,
            check=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
        )
        removed = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
    elif sys.platform == "darwin":
        p = os.path.expanduser(f"~/Desktop/{SHORTCUT_NAME}.command")
        if os.path.isfile(p):
            os.remove(p)
            removed.append(p)
    else:
        for p in (
            os.path.expanduser("~/.local/share/applications/computefabric-notebook.desktop"),
            os.path.expanduser("~/Desktop/computefabric-notebook.desktop"),
        ):
            if os.path.isfile(p):
                os.remove(p)
                removed.append(p)
    return {"removed": removed}
