"""
Workspace, Checkpoints, Multi-Format Export, and Integrated Terminal Manager
for ComputeFabric Notebook.
"""

import base64
import datetime
import glob
import html as html_mod
import json
import mimetypes
import os
import re
import shutil
import stat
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


def browse_host_directories(target_path: str = "", include_hidden: bool = False) -> dict:
    """List subdirectories and quick-access roots for the visual folder picker."""
    home_dir = os.path.realpath(os.path.expanduser("~"))
    raw = (target_path or "").strip()
    if raw:
        candidate = os.path.realpath(os.path.expanduser(raw))
        if not os.path.isdir(candidate):
            raise FileNotFoundError(f"Directory does not exist: {candidate}")
        current = candidate
    else:
        current = home_dir

    parent = os.path.dirname(current)
    if parent == current:
        parent = None

    dirs = []
    try:
        for name in sorted(os.listdir(current), key=lambda s: s.lower()):
            if not include_hidden and name.startswith("."):
                continue
            full = os.path.join(current, name)
            try:
                if os.path.isdir(full):
                    dirs.append({"name": name, "path": os.path.realpath(full)})
            except OSError:
                continue
    except OSError as e:
        raise PermissionError(str(e))

    quick_roots = [{"label": "Home", "path": home_dir}]
    for label in ("Desktop", "Documents", "Downloads"):
        p = os.path.join(home_dir, label)
        if os.path.isdir(p):
            quick_roots.append({"label": label, "path": os.path.realpath(p)})
    if os.name == "nt":
        import string

        for letter in string.ascii_uppercase:
            drive = f"{letter}:\\"
            if os.path.isdir(drive):
                quick_roots.append({"label": f"{letter}:", "path": drive})
    else:
        quick_roots.append({"label": "/", "path": "/"})

    return {
        "current": current,
        "parent": parent,
        "directories": dirs,
        "roots": quick_roots,
    }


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

    def search_files(self, query: str = "", limit: int = 100):
        """Recursively search workspace files for Quick Open (Ctrl+P)."""
        q = (query or "").strip().lower()
        skip_dirs = {".cf_checkpoints", "__pycache__", ".git", "node_modules", ".venv", "venv"}
        results = []

        for dirpath, dirnames, filenames in os.walk(self.root):
            dirnames[:] = sorted(d for d in dirnames if d not in skip_dirs and not d.startswith("."))
            for fname in sorted(filenames, key=lambda s: s.lower()):
                if fname.startswith("."):
                    continue
                full = os.path.join(dirpath, fname)
                rel = self._to_rel(full)
                rel_lower = rel.lower()
                fname_lower = fname.lower()
                if q and q not in rel_lower:
                    continue
                score = 0 if (not q or fname_lower.startswith(q)) else (1 if q in fname_lower else 2)
                ext = os.path.splitext(fname)[1].lower()
                try:
                    size = os.path.getsize(full)
                except OSError:
                    size = 0
                results.append(
                    {
                        "name": fname,
                        "path": rel,
                        "ext": ext,
                        "size": size,
                        "_score": score,
                    }
                )
                if len(results) >= max(limit * 3, 300):
                    break
            if len(results) >= max(limit * 3, 300):
                break

        results.sort(key=lambda r: (r["_score"], r["name"].lower(), r["path"].lower()))
        for r in results:
            r.pop("_score", None)
        return {"root": self.root, "query": query, "files": results[:limit]}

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

    def move_entry(self, src_rel: str, dst_rel: str):
        """Move or rename a workspace file or directory safely within workspace root."""
        src = self._safe_path(src_rel)
        if src == self.root or not os.path.exists(src):
            raise FileNotFoundError(f"Source not found: {src_rel}")
        clean_dst = (dst_rel or "").strip()
        dst_candidate = self._safe_path(clean_dst)
        if os.path.isdir(dst_candidate):
            dst = self._safe_path(os.path.join(self._to_rel(dst_candidate), os.path.basename(src)))
        else:
            dst = dst_candidate
        if os.path.normcase(src) == os.path.normcase(dst):
            return {"name": os.path.basename(dst), "path": self._to_rel(dst)}
        if os.path.isdir(src) and (dst == src or dst.startswith(src + os.sep)):
            raise ValueError("Cannot move a folder into itself")
        if os.path.exists(dst):
            raise FileExistsError(f"Destination already exists: {self._to_rel(dst)}")
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.move(src, dst)
        return {"name": os.path.basename(dst), "path": self._to_rel(dst)}

    def copy_entry(self, src_rel: str, dst_rel: str = ""):
        """Copy a workspace file or directory safely within workspace root."""
        src = self._safe_path(src_rel)
        if src == self.root or not os.path.exists(src):
            raise FileNotFoundError(f"Source not found: {src_rel}")
        clean_dst = (dst_rel or "").strip()
        if not clean_dst:
            base, ext = os.path.splitext(os.path.basename(src))
            parent_rel = self._to_rel(os.path.dirname(src))
            idx = 1
            while True:
                suffix = "_copy" if idx == 1 else f"_copy{idx}"
                candidate_name = f"{base}{suffix}{ext}" if not os.path.isdir(src) else f"{os.path.basename(src)}{suffix}"
                dst = self._safe_path(os.path.join(parent_rel, candidate_name))
                if not os.path.exists(dst):
                    break
                idx += 1
        else:
            dst_candidate = self._safe_path(clean_dst)
            if os.path.isdir(dst_candidate):
                dst = self._safe_path(os.path.join(self._to_rel(dst_candidate), os.path.basename(src)))
            else:
                dst = dst_candidate
            if os.path.isdir(src) and (dst == src or dst.startswith(src + os.sep)):
                raise ValueError("Cannot copy a folder into itself")
            if os.path.exists(dst):
                raise FileExistsError(f"Destination already exists: {self._to_rel(dst)}")
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if os.path.isdir(src):
            shutil.copytree(src, dst)
        else:
            shutil.copy2(src, dst)
        return {"name": os.path.basename(dst), "path": self._to_rel(dst)}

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

_POSIX_BUILTINS = {
    "cd", "pwd", "ls", "ll", "la", "mkdir", "rmdir", "touch",
    "rm", "cp", "mv", "cat", "head", "tail", "which",
}


def _tokenize_cmd(segment: str) -> list[str]:
    """Split a single command segment into arguments, preserving Windows backslashes."""
    tokens = []
    buf = []
    in_single = False
    in_double = False
    has_token = False
    i = 0
    n = len(segment)
    while i < n:
        ch = segment[i]
        if in_single:
            if ch == "'":
                in_single = False
            else:
                buf.append(ch)
        elif in_double:
            if ch == '"' and (i == 0 or segment[i - 1] != "\\"):
                in_double = False
            elif ch == "\\" and i + 1 < n and segment[i + 1] in ('"', "$"):
                buf.append(segment[i + 1])
                i += 1
            else:
                buf.append(ch)
        else:
            if ch == "'":
                in_single = True
                has_token = True
            elif ch == '"':
                in_double = True
                has_token = True
            elif ch.isspace():
                if has_token or buf:
                    tokens.append("".join(buf))
                    buf = []
                    has_token = False
            else:
                buf.append(ch)
                has_token = True
        i += 1
    if has_token or buf:
        tokens.append("".join(buf))
    return tokens


def _has_unquoted_shell_ops(segment: str) -> bool:
    """Return True if segment contains unquoted pipes or redirection operators."""
    in_single = False
    in_double = False
    for ch in segment:
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif not in_single and not in_double and ch in ("|", ">", "<"):
            return True
    return False


def _split_command_chain(cmd: str) -> list[tuple[str, str]]:
    """Split top-level &&, ||, and ; outside quotes/braces into [(op_before, segment), ...]."""
    parts: list[tuple[str, str]] = []
    buf: list[str] = []
    in_single = False
    in_double = False
    paren_depth = 0
    brace_depth = 0
    pending_op = ""
    i = 0
    n = len(cmd)

    while i < n:
        ch = cmd[i]
        if ch == "'" and not in_double:
            in_single = not in_single
            buf.append(ch)
        elif ch == '"' and not in_single and (i == 0 or cmd[i - 1] != "\\"):
            in_double = not in_double
            buf.append(ch)
        elif not in_single and not in_double:
            if ch == "(":
                paren_depth += 1
                buf.append(ch)
            elif ch == ")" and paren_depth > 0:
                paren_depth -= 1
                buf.append(ch)
            elif ch == "{":
                brace_depth += 1
                buf.append(ch)
            elif ch == "}" and brace_depth > 0:
                brace_depth -= 1
                buf.append(ch)
            elif paren_depth == 0 and brace_depth == 0:
                two = cmd[i : i + 2]
                if two in ("&&", "||"):
                    seg = "".join(buf).strip()
                    if seg:
                        parts.append((pending_op, seg))
                    buf = []
                    pending_op = two
                    i += 2
                    continue
                if ch == ";":
                    seg = "".join(buf).strip()
                    if seg:
                        parts.append((pending_op, seg))
                    buf = []
                    pending_op = ";"
                    i += 1
                    continue
                buf.append(ch)
            else:
                buf.append(ch)
        else:
            buf.append(ch)
        i += 1

    tail = "".join(buf).strip()
    if tail:
        parts.append((pending_op, tail))
    return parts


def _format_size(num_bytes: int, human: bool) -> str:
    if not human:
        return str(num_bytes)
    val = float(num_bytes)
    for unit in ("B", "K", "M", "G", "T"):
        if val < 1024.0 or unit == "T":
            return f"{int(val)}{unit}" if unit == "B" else f"{val:.1f}{unit}"
        val /= 1024.0
    return f"{num_bytes}B"


class TerminalSession:
    """Persistent shell command runner anchored at workspace root."""

    def __init__(self, initial_cwd: str):
        self.root = os.path.realpath(initial_cwd)
        self.cwd = self.root
        self._prev_cwd = self.root
        self._lock = threading.Lock()
        self._proc = None

    def set_cwd(self, new_cwd: str, update_root: bool = True):
        resolved = os.path.realpath(new_cwd)
        if os.path.isdir(resolved):
            self._prev_cwd = self.cwd
            self.cwd = resolved
            if update_root:
                self.root = resolved
        return self.cwd

    def _resolve_arg_path(self, raw: str) -> str:
        expanded = os.path.expanduser(raw)
        if os.path.isabs(expanded):
            return os.path.realpath(expanded)
        return os.path.realpath(os.path.join(self.cwd, expanded))

    def _expand_globs(self, args: list[str]) -> list[str]:
        out = []
        for raw in args:
            expanded = os.path.expanduser(raw)
            pattern = expanded if os.path.isabs(expanded) else os.path.join(self.cwd, expanded)
            if any(ch in raw for ch in ("*", "?", "[")):
                matches = sorted(glob.glob(pattern))
                if matches:
                    out.extend(os.path.realpath(m) for m in matches)
                    continue
            out.append(self._resolve_arg_path(raw))
        return out

    def _run_cd(self, args: list[str]):
        target = args[0] if args else ""
        if target.lower() == "/d" and len(args) > 1:
            target = args[1]
        if target == "-":
            new_dir = self._prev_cwd
        elif not target or target == "~":
            new_dir = os.path.expanduser("~")
        else:
            new_dir = self._resolve_arg_path(target)
        if os.path.isdir(new_dir):
            self._prev_cwd = self.cwd
            self.cwd = new_dir
            return {"stdout": f"{self.cwd}\n", "stderr": "", "exitCode": 0, "cwd": self.cwd}
        return {"stdout": "", "stderr": f"cd: no such directory: {target}\n", "exitCode": 1, "cwd": self.cwd}

    def _run_ls(self, cmd_name: str, args: list[str]):
        show_all = cmd_name == "la"
        long_fmt = cmd_name in ("ll", "la")
        human = cmd_name in ("ll", "la")
        targets = []
        for a in args:
            if a.startswith("-") and len(a) > 1:
                for ch in a[1:]:
                    if ch in ("a", "A"):
                        show_all = True
                    elif ch == "l":
                        long_fmt = True
                    elif ch == "h":
                        human = True
                    elif ch == "1":
                        long_fmt = False
                    elif ch not in ("F", "G", "color"):
                        return None
            else:
                targets.append(a)

        if not targets:
            targets = ["."]

        resolved_targets = self._expand_globs(targets)
        out_lines = []
        err_lines = []
        exit_code = 0
        multi = len(resolved_targets) > 1

        for idx, path in enumerate(resolved_targets):
            if not os.path.exists(path):
                err_lines.append(f"ls: cannot access '{targets[min(idx, len(targets) - 1)]}': No such file or directory")
                exit_code = 1
                continue
            if os.path.isdir(path):
                if multi:
                    if idx > 0:
                        out_lines.append("")
                    out_lines.append(f"{os.path.relpath(path, self.cwd)}:")
                try:
                    names = sorted(os.listdir(path), key=lambda s: s.lower())
                except OSError as e:
                    err_lines.append(f"ls: {e}")
                    exit_code = 1
                    continue
                if not show_all:
                    names = [n for n in names if not n.startswith(".")]
                for n in names:
                    full = os.path.join(path, n)
                    is_dir = os.path.isdir(full)
                    display = f"{n}/" if is_dir else n
                    if long_fmt:
                        try:
                            st = os.stat(full)
                            mode_str = stat.filemode(st.st_mode)
                            size_str = _format_size(st.st_size if not is_dir else 0, human)
                            mtime = datetime.datetime.fromtimestamp(st.st_mtime).strftime("%Y-%m-%d %H:%M")
                            out_lines.append(f"{mode_str}  {size_str:>8}  {mtime}  {display}")
                        except OSError:
                            out_lines.append(display)
                    else:
                        out_lines.append(display)
            else:
                name = os.path.basename(path)
                if long_fmt:
                    st = os.stat(path)
                    mtime = datetime.datetime.fromtimestamp(st.st_mtime).strftime("%Y-%m-%d %H:%M")
                    out_lines.append(f"{stat.filemode(st.st_mode)}  {_format_size(st.st_size, human):>8}  {mtime}  {name}")
                else:
                    out_lines.append(name)

        stdout = ("\n".join(out_lines) + "\n") if out_lines else ""
        stderr = ("\n".join(err_lines) + "\n") if err_lines else ""
        return {"stdout": stdout, "stderr": stderr, "exitCode": exit_code, "cwd": self.cwd}

    def _run_mkdir(self, args: list[str]):
        parents = False
        targets = []
        for a in args:
            if a in ("-p", "--parents"):
                parents = True
            elif a.startswith("-"):
                return None
            else:
                targets.append(a)
        if not targets:
            return {"stdout": "", "stderr": "mkdir: missing operand\n", "exitCode": 1, "cwd": self.cwd}
        errs = []
        for raw in targets:
            target = self._resolve_arg_path(raw)
            try:
                if parents:
                    os.makedirs(target, exist_ok=True)
                else:
                    os.mkdir(target)
            except FileExistsError:
                errs.append(f"mkdir: cannot create directory '{raw}': File exists")
            except OSError as e:
                errs.append(f"mkdir: cannot create directory '{raw}': {e.strerror or e}")
        return {
            "stdout": "",
            "stderr": ("\n".join(errs) + "\n") if errs else "",
            "exitCode": 1 if errs else 0,
            "cwd": self.cwd,
        }

    def _run_rmdir(self, args: list[str]):
        parents = False
        targets = []
        for a in args:
            if a in ("-p", "--parents"):
                parents = True
            elif a.startswith("-"):
                return None
            else:
                targets.append(a)
        if not targets:
            return {"stdout": "", "stderr": "rmdir: missing operand\n", "exitCode": 1, "cwd": self.cwd}
        errs = []
        for raw in targets:
            target = self._resolve_arg_path(raw)
            try:
                if parents:
                    os.removedirs(target)
                else:
                    os.rmdir(target)
            except OSError as e:
                errs.append(f"rmdir: failed to remove '{raw}': {e.strerror or e}")
        return {
            "stdout": "",
            "stderr": ("\n".join(errs) + "\n") if errs else "",
            "exitCode": 1 if errs else 0,
            "cwd": self.cwd,
        }

    def _run_touch(self, args: list[str]):
        no_create = False
        targets = []
        for a in args:
            if a == "-c":
                no_create = True
            elif a.startswith("-"):
                return None
            else:
                targets.append(a)
        if not targets:
            return {"stdout": "", "stderr": "touch: missing file operand\n", "exitCode": 1, "cwd": self.cwd}
        errs = []
        for raw in targets:
            target = self._resolve_arg_path(raw)
            try:
                if os.path.exists(target):
                    os.utime(target, None)
                elif not no_create:
                    with open(target, "a", encoding="utf-8"):
                        pass
            except OSError as e:
                errs.append(f"touch: cannot touch '{raw}': {e.strerror or e}")
        return {
            "stdout": "",
            "stderr": ("\n".join(errs) + "\n") if errs else "",
            "exitCode": 1 if errs else 0,
            "cwd": self.cwd,
        }

    def _run_rm(self, args: list[str]):
        recursive = False
        force = False
        targets = []
        for a in args:
            if a.startswith("-") and len(a) > 1:
                for ch in a[1:]:
                    if ch in ("r", "R"):
                        recursive = True
                    elif ch == "f":
                        force = True
                    elif ch != "v":
                        return None
            else:
                targets.append(a)
        if not targets:
            if force:
                return {"stdout": "", "stderr": "", "exitCode": 0, "cwd": self.cwd}
            return {"stdout": "", "stderr": "rm: missing operand\n", "exitCode": 1, "cwd": self.cwd}

        errs = []
        for raw in targets:
            expanded = self._expand_globs([raw])
            for target in expanded:
                if not os.path.lexists(target):
                    if not force:
                        errs.append(f"rm: cannot remove '{raw}': No such file or directory")
                    continue
                if os.path.realpath(target) == self.cwd:
                    errs.append(f"rm: refusing to remove current working directory '{raw}'")
                    continue
                try:
                    if os.path.isdir(target) and not os.path.islink(target):
                        if not recursive:
                            errs.append(f"rm: cannot remove '{raw}': Is a directory (use -r)")
                            continue
                        shutil.rmtree(target)
                    else:
                        os.remove(target)
                except OSError as e:
                    errs.append(f"rm: cannot remove '{raw}': {e.strerror or e}")
        return {
            "stdout": "",
            "stderr": ("\n".join(errs) + "\n") if errs else "",
            "exitCode": 1 if errs else 0,
            "cwd": self.cwd,
        }

    def _run_cp(self, args: list[str]):
        recursive = False
        targets = []
        for a in args:
            if a.startswith("-") and len(a) > 1:
                for ch in a[1:]:
                    if ch in ("r", "R", "a"):
                        recursive = True
                    elif ch not in ("f", "v", "p"):
                        return None
            else:
                targets.append(a)
        if len(targets) < 2:
            return {"stdout": "", "stderr": "cp: missing source or destination operand\n", "exitCode": 1, "cwd": self.cwd}

        srcs = self._expand_globs(targets[:-1])
        dst = self._resolve_arg_path(targets[-1])
        if len(srcs) > 1 and not os.path.isdir(dst):
            return {"stdout": "", "stderr": f"cp: target '{targets[-1]}' is not a directory\n", "exitCode": 1, "cwd": self.cwd}

        errs = []
        for src in srcs:
            if not os.path.exists(src):
                errs.append(f"cp: cannot stat '{os.path.basename(src)}': No such file or directory")
                continue
            final_dst = os.path.join(dst, os.path.basename(src)) if os.path.isdir(dst) else dst
            try:
                if os.path.isdir(src):
                    if not recursive:
                        errs.append(f"cp: -r not specified; omitting directory '{os.path.basename(src)}'")
                        continue
                    shutil.copytree(src, final_dst, dirs_exist_ok=True)
                else:
                    shutil.copy2(src, final_dst)
            except OSError as e:
                errs.append(f"cp: failed to copy '{os.path.basename(src)}': {e.strerror or e}")
        return {
            "stdout": "",
            "stderr": ("\n".join(errs) + "\n") if errs else "",
            "exitCode": 1 if errs else 0,
            "cwd": self.cwd,
        }

    def _run_mv(self, args: list[str]):
        targets = []
        for a in args:
            if a.startswith("-") and len(a) > 1:
                for ch in a[1:]:
                    if ch not in ("f", "v", "n"):
                        return None
            else:
                targets.append(a)
        if len(targets) < 2:
            return {"stdout": "", "stderr": "mv: missing source or destination operand\n", "exitCode": 1, "cwd": self.cwd}

        srcs = self._expand_globs(targets[:-1])
        dst = self._resolve_arg_path(targets[-1])
        if len(srcs) > 1 and not os.path.isdir(dst):
            return {"stdout": "", "stderr": f"mv: target '{targets[-1]}' is not a directory\n", "exitCode": 1, "cwd": self.cwd}

        errs = []
        for src in srcs:
            if not os.path.lexists(src):
                errs.append(f"mv: cannot stat '{os.path.basename(src)}': No such file or directory")
                continue
            final_dst = os.path.join(dst, os.path.basename(src)) if os.path.isdir(dst) else dst
            try:
                shutil.move(src, final_dst)
            except OSError as e:
                errs.append(f"mv: failed to move '{os.path.basename(src)}': {e.strerror or e}")
        return {
            "stdout": "",
            "stderr": ("\n".join(errs) + "\n") if errs else "",
            "exitCode": 1 if errs else 0,
            "cwd": self.cwd,
        }

    def _run_read_text(self, cmd_name: str, args: list[str]):
        lines_count = 10
        targets = []
        i = 0
        while i < len(args):
            a = args[i]
            if cmd_name in ("head", "tail") and a == "-n" and i + 1 < len(args):
                try:
                    lines_count = max(0, int(args[i + 1]))
                except ValueError:
                    return {"stdout": "", "stderr": f"{cmd_name}: invalid number of lines: '{args[i + 1]}'\n", "exitCode": 1, "cwd": self.cwd}
                i += 2
                continue
            if cmd_name in ("head", "tail") and a.startswith("-") and a[1:].isdigit():
                lines_count = max(0, int(a[1:]))
                i += 1
                continue
            if a.startswith("-"):
                return None
            targets.append(a)
            i += 1

        if not targets:
            return {"stdout": "", "stderr": f"{cmd_name}: missing file operand\n", "exitCode": 1, "cwd": self.cwd}

        out_parts = []
        errs = []
        for idx, raw in enumerate(targets):
            path = self._resolve_arg_path(raw)
            if not os.path.isfile(path):
                errs.append(f"{cmd_name}: {raw}: No such file")
                continue
            try:
                with open(path, "r", encoding="utf-8", errors="replace") as fh:
                    if cmd_name == "cat":
                        out_parts.append(fh.read())
                    else:
                        all_lines = fh.readlines()
                        slice_lines = all_lines[:lines_count] if cmd_name == "head" else all_lines[-lines_count:] if lines_count > 0 else []
                        if len(targets) > 1:
                            out_parts.append(f"==> {raw} <==\n" + "".join(slice_lines))
                        else:
                            out_parts.append("".join(slice_lines))
            except OSError as e:
                errs.append(f"{cmd_name}: {raw}: {e.strerror or e}")

        return {
            "stdout": "".join(out_parts),
            "stderr": ("\n".join(errs) + "\n") if errs else "",
            "exitCode": 1 if errs else 0,
            "cwd": self.cwd,
        }

    def _run_which(self, args: list[str]):
        if not args:
            return {"stdout": "", "stderr": "", "exitCode": 1, "cwd": self.cwd}
        found = []
        missing = []
        for name in args:
            p = shutil.which(name)
            if p:
                found.append(p)
            else:
                missing.append(f"which: no {name} in PATH")
        return {
            "stdout": ("\n".join(found) + "\n") if found else "",
            "stderr": ("\n".join(missing) + "\n") if missing else "",
            "exitCode": 0 if found and not missing else 1,
            "cwd": self.cwd,
        }

    def _try_builtin(self, segment: str):
        if _has_unquoted_shell_ops(segment):
            return None
        tokens = _tokenize_cmd(segment)
        if not tokens:
            return {"stdout": "", "stderr": "", "exitCode": 0, "cwd": self.cwd}
        cmd_name = tokens[0].lower()
        args = tokens[1:]

        if cmd_name == "cd":
            return self._run_cd(args)
        if cmd_name == "pwd" and not args:
            return {"stdout": f"{self.cwd}\n", "stderr": "", "exitCode": 0, "cwd": self.cwd}
        if cmd_name in ("ls", "ll", "la"):
            return self._run_ls(cmd_name, args)
        if cmd_name == "mkdir":
            return self._run_mkdir(args)
        if cmd_name == "rmdir":
            return self._run_rmdir(args)
        if cmd_name == "touch":
            return self._run_touch(args)
        if cmd_name == "rm":
            return self._run_rm(args)
        if cmd_name == "cp":
            return self._run_cp(args)
        if cmd_name == "mv":
            return self._run_mv(args)
        if cmd_name in ("cat", "head", "tail"):
            return self._run_read_text(cmd_name, args)
        if cmd_name == "which":
            return self._run_which(args)
        return None

    def _exec_shell(self, cmd: str, timeout: float):
        with self._lock:
            try:
                popen_kwargs = {
                    "cwd": self.cwd,
                    "stdin": subprocess.DEVNULL,
                    "stdout": subprocess.PIPE,
                    "stderr": subprocess.PIPE,
                    "text": True,
                    "encoding": "utf-8",
                    "errors": "replace",
                    "env": {
                        **os.environ,
                        "PYTHONUNBUFFERED": "1",
                        "PYTHONIOENCODING": "utf-8",
                        "TERM": "xterm-256color",
                    },
                }
                if os.name == "nt":
                    popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
                    ps_cmd = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " + cmd
                    proc = subprocess.Popen(
                        ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", ps_cmd],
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

    def execute(self, command: str, timeout: float = 30.0):
        cmd = (command or "").strip()
        if not cmd:
            return {"stdout": "", "stderr": "", "exitCode": 0, "cwd": self.cwd}

        chain = _split_command_chain(cmd)
        has_logical_ops = any(op in ("&&", "||") for op, _ in chain)
        has_builtin_in_chain = any(
            (_tokenize_cmd(seg)[0].lower() in _POSIX_BUILTINS if _tokenize_cmd(seg) else False)
            for _, seg in chain
        )

        if len(chain) <= 1 or (not has_logical_ops and not has_builtin_in_chain):
            builtin_res = self._try_builtin(cmd)
            if builtin_res is not None:
                return builtin_res
            return self._exec_shell(cmd, timeout)

        stdout_acc = []
        stderr_acc = []
        last_code = 0
        for op, seg in chain:
            if op == "&&" and last_code != 0:
                continue
            if op == "||" and last_code == 0:
                continue
            res = self._try_builtin(seg)
            if res is None:
                res = self._exec_shell(seg, timeout)
            if res.get("stdout"):
                stdout_acc.append(res["stdout"])
            if res.get("stderr"):
                stderr_acc.append(res["stderr"])
            last_code = int(res.get("exitCode", 0))

        return {
            "stdout": "".join(stdout_acc),
            "stderr": "".join(stderr_acc),
            "exitCode": last_code,
            "cwd": self.cwd,
        }

    def complete(self, line: str) -> dict:
        """Tab-complete path or command name at the end of a terminal input line."""
        raw = line or ""
        # Find the last whitespace-delimited token (respecting open quotes)
        in_single = False
        in_double = False
        token_start = 0
        for idx, ch in enumerate(raw):
            if ch == "'" and not in_double:
                in_single = not in_single
            elif ch == '"' and not in_single:
                in_double = not in_double
            elif ch.isspace() and not in_single and not in_double:
                token_start = idx + 1

        prefix_before = raw[:token_start]
        token = raw[token_start:]
        quote_char = ""
        if token.startswith(('"', "'")):
            quote_char = token[0]
            token = token[1:]

        is_first_word = token_start == 0
        matches = []

        # Path completion
        expanded = os.path.expanduser(token)
        sep = "\\" if (os.name == "nt" and "\\" in token and "/" not in token) else "/"
        if "/" in token or "\\" in token:
            dir_part, base_prefix = os.path.split(expanded)
            raw_dir_part = token[: len(token) - len(base_prefix)]
            search_dir = dir_part if os.path.isabs(dir_part) else os.path.realpath(os.path.join(self.cwd, dir_part))
        else:
            raw_dir_part = ""
            base_prefix = token
            search_dir = self.cwd

        if os.path.isdir(search_dir):
            try:
                for entry in sorted(os.listdir(search_dir), key=lambda s: s.lower()):
                    if entry.lower().startswith(base_prefix.lower()):
                        full = os.path.join(search_dir, entry)
                        suffix = sep if os.path.isdir(full) else ""
                        matches.append(raw_dir_part + entry + suffix)
            except OSError:
                pass

        if is_first_word and "/" not in token and "\\" not in token:
            for b in sorted(_POSIX_BUILTINS | {"python", "pip", "git", "clear", "cls", "echo"}):
                if b.startswith(token.lower()) and b not in matches:
                    matches.append(b)

        common = os.path.commonprefix(matches) if matches else token
        completed_token = (f"{quote_char}{common}" if quote_char else common) if matches else raw[token_start:]
        return {
            "line": prefix_before + completed_token,
            "matches": matches[:50],
            "cwd": self.cwd,
        }

    def interrupt(self) -> bool:
        proc = self._proc
        if proc and proc.poll() is None:
            try:
                proc.terminate()
                return True
            except Exception:
                return False
        return False
