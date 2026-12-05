"""
Workspace, Checkpoints, Multi-Format Export, and Integrated Terminal Manager
for ComputeFabric Notebook.
"""

import base64
import datetime
import html as html_mod
import json
import mimetypes
import os
import re
import shutil
import subprocess
import threading
import time
import uuid


IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".bmp"}
TEXT_EXTENSIONS = {
    ".ipynb", ".py", ".md", ".txt", ".json", ".csv", ".tsv", ".yml", ".yaml",
    ".toml", ".ini", ".cfg", ".sh", ".bat", ".ps1", ".js", ".ts", ".css",
    ".html", ".xml", ".sql", ".r", ".log", ".env",
}


def resolve_workspace_root() -> str:
    env_dir = os.getenv("CF_WORKSPACE_DIR", "").strip()
    if env_dir:
        os.makedirs(env_dir, exist_ok=True)
        return os.path.realpath(env_dir)
    if os.path.exists("/.dockerenv") and os.path.isdir("/workspace") and os.access("/workspace", os.W_OK):
        return os.path.realpath("/workspace")
    home_ws = os.path.join(os.path.expanduser("~"), "ComputeFabric")
    os.makedirs(home_ws, exist_ok=True)
    return os.path.realpath(home_ws)


class WorkspaceManager:
    """Safe workspace file browser, persistence, and notebook checkpoints."""

    def __init__(self, root_dir: str = None):
        self.root = os.path.realpath(root_dir) if root_dir else resolve_workspace_root()
        os.makedirs(self.root, exist_ok=True)
        data_dir = os.getenv("CF_DATA_DIR", "").strip()
        if data_dir:
            self.checkpoints_dir = os.path.join(os.path.realpath(data_dir), "checkpoints")
        else:
            self.checkpoints_dir = os.path.join(self.root, ".cf_checkpoints")
        os.makedirs(self.checkpoints_dir, exist_ok=True)

    def set_root(self, new_root: str) -> str:
        expanded = os.path.expanduser((new_root or "").strip())
        if not expanded:
            raise ValueError("Workspace directory path is required")
        resolved = os.path.realpath(expanded)
        if not os.path.isdir(resolved):
            raise FileNotFoundError(f"Directory does not exist: {resolved}")
        self.root = resolved
        if not os.getenv("CF_DATA_DIR", "").strip():
            self.checkpoints_dir = os.path.join(self.root, ".cf_checkpoints")
            os.makedirs(self.checkpoints_dir, exist_ok=True)
        return self.root

    def _safe_path(self, rel_path: str = "") -> str:
        rel = (rel_path or "").replace("\\", "/").lstrip("/")
        candidate = os.path.realpath(os.path.join(self.root, rel))
        if candidate != self.root and not candidate.startswith(self.root + os.sep):
            raise ValueError("Path escapes workspace root")
        return candidate

    def _to_rel(self, abs_path: str) -> str:
        rel = os.path.relpath(abs_path, self.root).replace("\\", "/")
        return "" if rel == "." else rel

    def list_dir(self, rel_path: str = ""):
        target = self._safe_path(rel_path)
        if not os.path.isdir(target):
            raise FileNotFoundError(f"Directory not found: {rel_path}")
        entries = []
        for name in sorted(os.listdir(target), key=lambda s: s.lower()):
            if name in (".cf_checkpoints", "__pycache__"):
                continue
            full = os.path.join(target, name)
            try:
                st = os.stat(full)
            except OSError:
                continue
            is_dir = os.path.isdir(full)
            ext = "" if is_dir else os.path.splitext(name)[1].lower()
            entries.append(
                {
                    "name": name,
                    "path": self._to_rel(full),
                    "type": "directory" if is_dir else "file",
                    "ext": ext,
                    "size": 0 if is_dir else st.st_size,
                    "mtime": st.st_mtime,
                }
            )
        entries.sort(key=lambda e: (0 if e["type"] == "directory" else 1, e["name"].lower()))
        return {
            "root": self.root,
            "path": self._to_rel(target),
            "entries": entries,
        }

    def read_file(self, rel_path: str):
        target = self._safe_path(rel_path)
        if not os.path.isfile(target):
            raise FileNotFoundError(f"File not found: {rel_path}")
        name = os.path.basename(target)
        ext = os.path.splitext(name)[1].lower()
        size = os.path.getsize(target)
        mime, _ = mimetypes.guess_type(target)

        if ext in IMAGE_EXTENSIONS and ext != ".svg":
            with open(target, "rb") as fh:
                b64 = base64.b64encode(fh.read()).decode("ascii")
            return {
                "name": name,
                "path": self._to_rel(target),
                "ext": ext,
                "mime": mime or "application/octet-stream",
                "encoding": "base64",
                "size": size,
                "content": b64,
            }

        with open(target, "r", encoding="utf-8", errors="replace") as fh:
            text = fh.read()
        return {
            "name": name,
            "path": self._to_rel(target),
            "ext": ext,
            "mime": mime or "text/plain",
            "encoding": "utf-8",
            "size": size,
            "content": text,
        }

    def write_file(self, rel_path: str, content: str):
        if not rel_path or not rel_path.strip():
            raise ValueError("File path is required")
        target = self._safe_path(rel_path)
        parent = os.path.dirname(target)
        os.makedirs(parent, exist_ok=True)
        with open(target, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
        st = os.stat(target)
        return {
            "name": os.path.basename(target),
            "path": self._to_rel(target),
            "size": st.st_size,
            "mtime": st.st_mtime,
        }

    def create_entry(self, parent_path: str, name: str, kind: str = "file"):
        clean_name = os.path.basename((name or "").strip())
        if not clean_name or clean_name in (".", ".."):
            raise ValueError("Invalid name")
        parent_abs = self._safe_path(parent_path or "")
        if not os.path.isdir(parent_abs):
            raise FileNotFoundError("Parent directory does not exist")
        if kind == "notebook" and not clean_name.lower().endswith(".ipynb"):
            clean_name += ".ipynb"
        target = self._safe_path(os.path.join(self._to_rel(parent_abs), clean_name))
        if os.path.exists(target):
            raise FileExistsError(f"Already exists: {clean_name}")
        if kind == "folder" or kind == "directory":
            os.makedirs(target, exist_ok=False)
        elif kind == "notebook":
            blank_nb = {
                "cells": [
                    {
                        "cell_type": "code",
                        "execution_count": None,
                        "metadata": {"computefabric_agent": "current"},
                        "outputs": [],
                        "source": [],
                    }
                ],
                "metadata": {
                    "kernelspec": {
                        "display_name": "Python 3",
                        "language": "python",
                        "name": "python3",
                    },
                    "computefabric": {"created_at": datetime.datetime.utcnow().isoformat() + "Z"},
                },
                "nbformat": 4,
                "nbformat_minor": 5,
            }
            with open(target, "w", encoding="utf-8") as fh:
                json.dump(blank_nb, fh, indent=2)
        else:
            with open(target, "w", encoding="utf-8") as fh:
                fh.write("")
        return {
            "name": os.path.basename(target),
            "path": self._to_rel(target),
            "type": "directory" if kind in ("folder", "directory") else "file",
        }

    def rename_entry(self, old_path: str, new_name: str):
        src = self._safe_path(old_path)
        if src == self.root or not os.path.exists(src):
            raise FileNotFoundError(f"Not found: {old_path}")
        clean_new = os.path.basename((new_name or "").strip())
        if not clean_new or clean_new in (".", ".."):
            raise ValueError("Invalid new name")
        dst = self._safe_path(os.path.join(self._to_rel(os.path.dirname(src)), clean_new))
        if os.path.exists(dst):
            raise FileExistsError(f"Target already exists: {clean_new}")
        os.rename(src, dst)
        return {"name": os.path.basename(dst), "path": self._to_rel(dst)}

    def delete_entry(self, rel_path: str):
        target = self._safe_path(rel_path)
        if target == self.root or not os.path.exists(target):
            raise FileNotFoundError(f"Not found: {rel_path}")
        if os.path.isdir(target):
            shutil.rmtree(target)
        else:
            os.remove(target)
        return {"deleted": rel_path}

    def save_upload(self, parent_path: str, filename: str, raw_bytes: bytes):
        clean_name = os.path.basename((filename or "").strip())
        if not clean_name or clean_name in (".", ".."):
            raise ValueError("Invalid upload filename")
        parent_abs = self._safe_path(parent_path or "")
        os.makedirs(parent_abs, exist_ok=True)
        target = self._safe_path(os.path.join(self._to_rel(parent_abs), clean_name))
        with open(target, "wb") as fh:
            fh.write(raw_bytes)
        return {"name": clean_name, "path": self._to_rel(target), "size": len(raw_bytes)}

    # ── Checkpoints ──────────────────────────────────────────────────────────

    def _safe_key(self, notebook_key: str) -> str:
        safe = re.sub(r"[^a-zA-Z0-9._-]+", "_", (notebook_key or "Untitled.ipynb").strip())
        return safe[:120] or "Untitled.ipynb"

    def create_checkpoint(self, notebook_key: str, notebook_data: dict, label: str = None):
        cp_id = f"cp-{int(time.time() * 1000)}-{uuid.uuid4().hex[:6]}"
        safe_key = self._safe_key(notebook_key)
        cp_dir = os.path.join(self.checkpoints_dir, safe_key)
        os.makedirs(cp_dir, exist_ok=True)
        now_iso = datetime.datetime.utcnow().isoformat() + "Z"
        record = {
            "id": cp_id,
            "notebookKey": notebook_key or "Untitled.ipynb",
            "label": label or f"Checkpoint {now_iso[11:19]} UTC",
            "createdAt": now_iso,
            "cellCount": len((notebook_data or {}).get("cells", [])),
            "notebook": notebook_data,
        }
        cp_file = os.path.join(cp_dir, f"{cp_id}.json")
        with open(cp_file, "w", encoding="utf-8") as fh:
            json.dump(record, fh, indent=2)
        return {k: v for k, v in record.items() if k != "notebook"}

    def list_checkpoints(self, notebook_key: str):
        safe_key = self._safe_key(notebook_key)
        cp_dir = os.path.join(self.checkpoints_dir, safe_key)
        if not os.path.isdir(cp_dir):
            return []
        items = []
        for fn in sorted(os.listdir(cp_dir), reverse=True):
            if not fn.endswith(".json"):
                continue
            try:
                with open(os.path.join(cp_dir, fn), "r", encoding="utf-8") as fh:
                    rec = json.load(fh)
                items.append(
                    {
                        "id": rec["id"],
                        "notebookKey": rec.get("notebookKey", notebook_key),
                        "label": rec.get("label", rec["id"]),
                        "createdAt": rec.get("createdAt", ""),
                        "cellCount": rec.get("cellCount", 0),
                    }
                )
            except Exception:
                continue
        return items

    def get_checkpoint(self, notebook_key: str, cp_id: str):
        safe_key = self._safe_key(notebook_key)
        safe_id = os.path.basename(cp_id)
        cp_file = os.path.join(self.checkpoints_dir, safe_key, f"{safe_id}.json")
        if not os.path.isfile(cp_file):
            raise FileNotFoundError(f"Checkpoint not found: {cp_id}")
        with open(cp_file, "r", encoding="utf-8") as fh:
            return json.load(fh)

    def delete_checkpoint(self, notebook_key: str, cp_id: str):
        safe_key = self._safe_key(notebook_key)
        safe_id = os.path.basename(cp_id)
        cp_file = os.path.join(self.checkpoints_dir, safe_key, f"{safe_id}.json")
        if not os.path.isfile(cp_file):
            raise FileNotFoundError(f"Checkpoint not found: {cp_id}")
        os.remove(cp_file)
        return {"deleted": cp_id}


# ── Multi-Format Notebook Exporter ───────────────────────────────────────────


def _cell_source(cell: dict) -> str:
    src = cell.get("source", "")
    return "".join(src) if isinstance(src, list) else str(src or "")


def _render_simple_md_to_html(md_text: str) -> str:
    """Lightweight server-side Markdown -> HTML renderer for HTML/Slides export."""
    lines = md_text.splitlines()
    out = []
    in_list = False
    for line in lines:
        s = line.strip()
        if not s:
            if in_list:
                out.append("</ul>")
                in_list = False
            continue
        m = re.match(r"^(#{1,6})\s+(.*)$", s)
        if m:
            if in_list:
                out.append("</ul>")
                in_list = False
            lvl = len(m.group(1))
            out.append(f"<h{lvl}>{html_mod.escape(m.group(2))}</h{lvl}>")
            continue
        if s.startswith(("- ", "* ")):
            if not in_list:
                out.append("<ul>")
                in_list = True
            out.append(f"<li>{html_mod.escape(s[2:])}</li>")
            continue
        if in_list:
            out.append("</ul>")
            in_list = False
        escaped = html_mod.escape(line)
        escaped = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", escaped)
        escaped = re.sub(r"`([^`]+)`", r"<code>\1</code>", escaped)
        out.append(f"<p>{escaped}</p>")
    if in_list:
        out.append("</ul>")
    return "\n".join(out)


def _render_outputs_html(outputs: list) -> str:
    parts = []
    for out in outputs or []:
        otype = out.get("output_type")
        if otype == "stream":
            txt = "".join(out.get("text", [])) if isinstance(out.get("text"), list) else str(out.get("text", ""))
            parts.append(f"<pre class='out-stream'>{html_mod.escape(txt)}</pre>")
        elif otype == "error":
            tb = "\n".join(out.get("traceback") or [out.get("evalue", "Error")])
            parts.append(f"<pre class='out-error'>{html_mod.escape(tb)}</pre>")
        elif otype in ("display_data", "execute_result"):
            data = out.get("data") or {}
            if "text/html" in data:
                val = data["text/html"]
                parts.append(f"<div class='out-html'>{''.join(val) if isinstance(val, list) else val}</div>")
            elif "image/svg+xml" in data:
                val = data["image/svg+xml"]
                parts.append(f"<div class='out-svg'>{''.join(val) if isinstance(val, list) else val}</div>")
            elif "image/png" in data:
                parts.append(f"<div class='out-img'><img src='data:image/png;base64,{data['image/png']}'/></div>")
            elif "image/jpeg" in data:
                parts.append(f"<div class='out-img'><img src='data:image/jpeg;base64,{data['image/jpeg']}'/></div>")
            elif "text/plain" in data:
                val = data["text/plain"]
                txt = "".join(val) if isinstance(val, list) else str(val)
                parts.append(f"<pre class='out-stream'>{html_mod.escape(txt)}</pre>")
    return "\n".join(parts)


def export_notebook(notebook_data: dict, fmt: str = "html", title: str = "Notebook"):
    """Export an nbformat 4 notebook dict to html, markdown, latex, slides, or pdf_html."""
    fmt = (fmt or "html").lower().strip()
    cells = (notebook_data or {}).get("cells", [])
    safe_title = html_mod.escape(title or "Notebook")

    if fmt == "markdown" or fmt == "md":
        blocks = [f"# {title}\n"]
        for c in cells:
            ctype = c.get("cell_type", "code")
            src = _cell_source(c)
            if ctype == "markdown":
                blocks.append(src)
            elif ctype == "raw":
                blocks.append(f"```\n{src}\n```")
            else:
                blocks.append(f"```python\n{src}\n```")
                for out in c.get("outputs") or []:
                    otype = out.get("output_type")
                    if otype == "stream":
                        txt = "".join(out.get("text", [])) if isinstance(out.get("text"), list) else str(out.get("text", ""))
                        if txt.strip():
                            blocks.append(f"```text\n{txt.rstrip()}\n```")
                    elif otype in ("execute_result", "display_data"):
                        data = out.get("data") or {}
                        if "text/plain" in data:
                            txt = "".join(data["text/plain"]) if isinstance(data["text/plain"], list) else str(data["text/plain"])
                            if txt.strip():
                                blocks.append(f"```text\n{txt.rstrip()}\n```")
        return {
            "content": "\n\n".join(blocks) + "\n",
            "mime": "text/markdown; charset=utf-8",
            "ext": ".md",
        }

    if fmt == "latex" or fmt == "tex":
        def _tex_escape(s: str) -> str:
            for a, b in [("\\", "\\textbackslash{}"), ("&", "\\&"), ("%", "\\%"), ("$", "\\$"), ("#", "\\#"), ("_", "\\_"), ("{", "\\{"), ("}", "\\}")]:
                s = s.replace(a, b)
            return s

        body = []
        for c in cells:
            ctype = c.get("cell_type", "code")
            src = _cell_source(c)
            if ctype == "markdown":
                for line in src.splitlines():
                    if line.startswith("# "):
                        body.append(f"\\section{{{_tex_escape(line[2:])}}}")
                    elif line.startswith("## "):
                        body.append(f"\\subsection{{{_tex_escape(line[3:])}}}")
                    elif line.startswith("### "):
                        body.append(f"\\subsubsection{{{_tex_escape(line[4:])}}}")
                    elif line.strip():
                        body.append(_tex_escape(line))
            else:
                body.append("\\begin{verbatim}\n" + src + "\n\\end{verbatim}")
                for out in c.get("outputs") or []:
                    if out.get("output_type") == "stream":
                        txt = "".join(out.get("text", [])) if isinstance(out.get("text"), list) else str(out.get("text", ""))
                        if txt.strip():
                            body.append("\\begin{quote}\\begin{verbatim}\n" + txt.rstrip() + "\n\\end{verbatim}\\end{quote}")
        tex = (
            "\\documentclass[11pt]{article}\n"
            "\\usepackage[utf8]{inputenc}\n"
            "\\usepackage[margin=1in]{geometry}\n"
            f"\\title{{{_tex_escape(title)}}}\n"
            "\\begin{document}\n"
            "\\maketitle\n\n"
            + "\n\n".join(body)
            + "\n\\end{document}\n"
        )
        return {"content": tex, "mime": "application/x-tex; charset=utf-8", "ext": ".tex"}

    if fmt == "slides":
        slides = []
        current = []
        for c in cells:
            meta_slide = ((c.get("metadata") or {}).get("slideshow") or {}).get("slide_type")
            src = _cell_source(c)
            starts_heading = c.get("cell_type") == "markdown" and src.lstrip().startswith("#")
            if (meta_slide == "slide" or starts_heading) and current:
                slides.append(current)
                current = []
            current.append(c)
        if current:
            slides.append(current)

        slide_html_parts = []
        for idx, group in enumerate(slides):
            inner = []
            for c in group:
                ctype = c.get("cell_type", "code")
                src = _cell_source(c)
                if ctype == "markdown":
                    inner.append(f"<div class='md'>{_render_simple_md_to_html(src)}</div>")
                else:
                    inner.append(f"<pre class='code'><code>{html_mod.escape(src)}</code></pre>")
                    out_html = _render_outputs_html(c.get("outputs"))
                    if out_html:
                        inner.append(f"<div class='outputs'>{out_html}</div>")
            active_cls = " active" if idx == 0 else ""
            slide_html_parts.append(f"<section class='slide{active_cls}' data-idx='{idx}'>{''.join(inner)}</section>")

        slides_doc = f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>{safe_title} — Slides</title>
<style>
body{{margin:0;background:#0f1117;color:#eceef3;font-family:system-ui,-apple-system,sans-serif;height:100vh;display:flex;flex-direction:column;}}
main{{flex:1;display:flex;align-items:center;justify-content:center;padding:40px;overflow:auto;}}
.slide{{display:none;max-width:960px;width:100%;background:#14171e;border:1px solid #232732;border-radius:12px;padding:36px;box-shadow:0 24px 64px rgba(0,0,0,.5);}}
.slide.active{{display:block;}}
pre.code{{background:#0c0d10;border:1px solid #232732;border-radius:8px;padding:14px;overflow:auto;font-family:monospace;font-size:14px;}}
.out-stream{{background:#0b0d12;padding:10px;border-left:3px solid #38bdf8;margin:8px 0;white-space:pre-wrap;}}
.out-img img{{max-width:100%;border-radius:6px;}}
footer{{display:flex;justify-content:space-between;align-items:center;padding:12px 24px;border-top:1px solid #232732;background:#111318;font-size:13px;}}
button{{background:#1c202a;color:#eceef3;border:1px solid #343a4a;padding:6px 14px;border-radius:6px;cursor:pointer;}}
</style></head><body>
<main>{''.join(slide_html_parts)}</main>
<footer><span>{safe_title}</span><div><button onclick="go(-1)">Prev</button> <span id="counter">1 / {max(len(slides),1)}</span> <button onclick="go(1)">Next</button></div></footer>
<script>
let cur=0;const ss=[...document.querySelectorAll('.slide')];
function go(d){{if(!ss.length)return;ss[cur].classList.remove('active');cur=Math.max(0,Math.min(ss.length-1,cur+d));ss[cur].classList.add('active');document.getElementById('counter').textContent=(cur+1)+' / '+ss.length;}}
document.addEventListener('keydown',e=>{{if(e.key==='ArrowRight'||e.key===' ')go(1);if(e.key==='ArrowLeft')go(-1);}});
</script></body></html>"""
        return {"content": slides_doc, "mime": "text/html; charset=utf-8", "ext": ".slides.html"}

    # Default: standalone HTML (and print-ready PDF HTML)
    cell_blocks = []
    for idx, c in enumerate(cells):
        ctype = c.get("cell_type", "code")
        src = _cell_source(c)
        if ctype == "markdown":
            cell_blocks.append(f"<div class='cell md-cell'>{_render_simple_md_to_html(src)}</div>")
        elif ctype == "raw":
            cell_blocks.append(f"<div class='cell raw-cell'><pre>{html_mod.escape(src)}</pre></div>")
        else:
            ec = c.get("execution_count")
            prompt = f"In [{ec if ec is not None else ' '}]"
            out_html = _render_outputs_html(c.get("outputs"))
            cell_blocks.append(
                f"<div class='cell code-cell'>"
                f"<div class='prompt'>{prompt}</div>"
                f"<pre class='code'><code>{html_mod.escape(src)}</code></pre>"
                + (f"<div class='outputs'>{out_html}</div>" if out_html else "")
                + "</div>"
            )

    auto_print = "<script>window.addEventListener('load',()=>setTimeout(()=>window.print(),300));</script>" if fmt == "pdf_html" else ""
    doc = f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>{safe_title}</title>
<style>
body{{font-family:system-ui,-apple-system,sans-serif;max-width:960px;margin:28px auto;padding:0 20px;background:#f8fafc;color:#0f172a;line-height:1.55;}}
h1,h2,h3{{color:#0f172a;}}
.cell{{background:#fff;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:16px;overflow:hidden;}}
.md-cell{{padding:16px 20px;border:none;background:transparent;}}
.prompt{{font-family:monospace;font-size:12px;color:#64748b;padding:8px 14px 4px;border-bottom:1px solid #f1f5f9;}}
pre.code{{margin:0;padding:12px 14px;background:#f8fafc;overflow:auto;font-family:monospace;font-size:13px;}}
.outputs{{padding:10px 14px;border-top:1px solid #e2e8f0;background:#fff;}}
.out-stream{{margin:0;white-space:pre-wrap;font-family:monospace;font-size:12.5px;}}
.out-error{{margin:0;white-space:pre-wrap;color:#b91c1c;background:#fef2f2;padding:8px;border-radius:4px;font-family:monospace;}}
.out-html table{{border-collapse:collapse;font-size:12px;}}
.out-html th,.out-html td{{border:1px solid #cbd5e1;padding:4px 8px;text-align:left;}}
.out-img img{{max-width:100%;height:auto;}}
@media print{{body{{background:#fff;margin:0;max-width:none;}}.cell{{break-inside:avoid;}}}}
</style></head><body>{''.join(cell_blocks)}{auto_print}</body></html>"""
    return {"content": doc, "mime": "text/html; charset=utf-8", "ext": ".html"}


# ── Integrated Stateful Terminal ─────────────────────────────────────────────


class TerminalSession:
    """Persistent shell command runner anchored at workspace root."""

    def __init__(self, initial_cwd: str):
        self.cwd = os.path.realpath(initial_cwd)
        self._lock = threading.Lock()
        self._proc = None

    def set_cwd(self, new_cwd: str):
        resolved = os.path.realpath(new_cwd)
        if os.path.isdir(resolved):
            self.cwd = resolved
        return self.cwd

    def execute(self, command: str, timeout: float = 30.0):
        cmd = (command or "").strip()
        if not cmd:
            return {"stdout": "", "stderr": "", "exitCode": 0, "cwd": self.cwd}

        # Handle `cd` natively to persist directory across commands
        if cmd == "cd" or cmd.startswith("cd "):
            target = cmd[2:].strip()
            if target.lower().startswith("/d "):
                target = target[3:].strip()
            target = target.strip('"').strip("'")
            if not target or target == "~":
                new_dir = os.path.expanduser("~")
            else:
                new_dir = os.path.realpath(os.path.join(self.cwd, target))
            if os.path.isdir(new_dir):
                self.cwd = new_dir
                return {"stdout": f"{self.cwd}\n", "stderr": "", "exitCode": 0, "cwd": self.cwd}
            return {"stdout": "", "stderr": f"cd: no such directory: {target}\n", "exitCode": 1, "cwd": self.cwd}

        if cmd == "pwd":
            return {"stdout": f"{self.cwd}\n", "stderr": "", "exitCode": 0, "cwd": self.cwd}

        with self._lock:
            try:
                popen_kwargs = {
                    "cwd": self.cwd,
                    "stdout": subprocess.PIPE,
                    "stderr": subprocess.PIPE,
                    "text": True,
                    "env": {**os.environ, "PYTHONUNBUFFERED": "1", "TERM": "xterm-256color"},
                }
                if os.name == "nt":
                    popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
                    proc = subprocess.Popen(
                        ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", cmd],
                        **popen_kwargs,
                    )
                else:
                    proc = subprocess.Popen(cmd, shell=True, **popen_kwargs)
                self._proc = proc
                try:
                    out, err = proc.communicate(timeout=timeout)
                    code = proc.returncode
                except subprocess.TimeoutExpired:
                    proc.kill()
                    out, err = proc.communicate()
                    err = (err or "") + f"\nCommand timed out after {timeout:.0f}s."
                    code = 124
                finally:
                    self._proc = None
                return {"stdout": out or "", "stderr": err or "", "exitCode": code, "cwd": self.cwd}
            except Exception as e:
                self._proc = None
                return {"stdout": "", "stderr": str(e) + "\n", "exitCode": 1, "cwd": self.cwd}

    def interrupt(self) -> bool:
        proc = self._proc
        if proc and proc.poll() is None:
            try:
                proc.terminate()
                return True
            except Exception:
                return False
        return False
