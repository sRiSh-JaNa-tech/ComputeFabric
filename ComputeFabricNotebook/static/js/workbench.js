/**
 * ComputeFabric Workbench Controller:
 * - Left Activity Sidebar: Files, Table of Contents (Outline), Variables & Debugger,
 *   Running Sessions & Kernelspecs, Checkpoints
 * - Multi-Tab Notebook & File Viewer (CSV, JSON, Image, Text/Code) + Split-Pane Mode
 * - Multi-Format Export (HTML, Markdown, LaTeX, Reveal Slides, PDF Print)
 * - Integrated Stateful Terminal Drawer
 */

const CF_SVG_ICONS = {
    folder: `<svg class="icon-xs file-svg-folder" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/></svg>`,
    notebook: `<svg class="icon-xs file-svg-notebook" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="18" rx="2"/><line x1="8" y1="3" x2="8" y2="21"/><line x1="12" y1="8" x2="16" y2="8"/><line x1="12" y1="12" x2="16" y2="12"/></svg>`,
    python: `<svg class="icon-xs file-svg-python" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><polyline points="10 13 8 15 10 17"/><polyline points="14 13 16 15 14 17"/></svg>`,
    file: `<svg class="icon-xs file-svg-generic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg>`,
    split: `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="12" y1="4" x2="12" y2="20"/></svg>`,
    rename: `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
    close: `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
};

let sidebarOpen = false;
let activeSidebarPanel = 'files';
let currentWorkspacePath = '';

let workspaceTabs = [];
let currentTabId = null;
let currentTabSessionId = 'default';
let splitPaneOpen = false;
let splitPaneTabId = null;

let terminalOpen = false;
let terminalHistory = [];
let terminalHistoryIdx = -1;
let terminalCwd = '/workspace';

// ── Initialization ─────────────────────────────────────────────────────────

function initWorkbench() {
    // Seed initial tab from the default notebook canvas
    const initialTab = {
        id: 'tab-1',
        kind: 'notebook',
        title: currentFilename || 'Untitled.ipynb',
        workspacePath: null,
        sessionId: 'default',
        kernelName: 'python3',
        snapshot: null,
    };
    workspaceTabs = [initialTab];
    currentTabId = initialTab.id;
    currentTabSessionId = initialTab.sessionId;
    renderTabBar();
    refreshOutlineSidebar();
    setupTerminalInput();
    setupTerminalResizeHandle();
    fetchTerminalCwd();
}

function setupTerminalResizeHandle() {
    const handle = document.getElementById('terminal-resize-handle');
    const drawer = document.getElementById('terminal-drawer');
    if (!handle || !drawer) return;

    let dragging = false;
    let startY = 0;
    let startHeight = 0;

    handle.addEventListener('mousedown', (e) => {
        dragging = true;
        startY = e.clientY;
        startHeight = drawer.getBoundingClientRect().height;
        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'ns-resize';
        e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
        if (!dragging) return;
        const delta = startY - e.clientY;
        const maxH = Math.round(window.innerHeight * 0.55);
        const nextH = Math.max(120, Math.min(maxH, startHeight + delta));
        drawer.style.height = `${nextH}px`;
    });

    document.addEventListener('mouseup', () => {
        if (!dragging) return;
        dragging = false;
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
    });
}

// ── Left Sidebar & Activity Rail ───────────────────────────────────────────

function toggleSidebar(forceState = null) {
    sidebarOpen = forceState !== null ? !!forceState : !sidebarOpen;
    const panel = document.getElementById('sidebar-drawer');
    if (panel) panel.classList.toggle('hidden', !sidebarOpen);
    document.querySelectorAll('.rail-btn').forEach(btn => {
        btn.classList.toggle('active', sidebarOpen && btn.dataset.panel === activeSidebarPanel);
    });
    if (sidebarOpen) {
        refreshActiveSidebarPanel();
    }
}

function openSidebarPanel(panelName) {
    if (sidebarOpen && activeSidebarPanel === panelName) {
        toggleSidebar(false);
        return;
    }
    activeSidebarPanel = panelName;
    sidebarOpen = true;
    const drawer = document.getElementById('sidebar-drawer');
    if (drawer) drawer.classList.remove('hidden');

    document.querySelectorAll('.rail-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.panel === panelName);
    });
    document.querySelectorAll('.sidebar-panel').forEach(p => {
        p.classList.toggle('hidden', p.id !== `sidebar-panel-${panelName}`);
    });
    refreshActiveSidebarPanel();
}

function refreshActiveSidebarPanel() {
    if (activeSidebarPanel === 'files') refreshFileBrowser(currentWorkspacePath);
    else if (activeSidebarPanel === 'outline') refreshOutlineSidebar();
    else if (activeSidebarPanel === 'variables') refreshVariablesSidebar();
    else if (activeSidebarPanel === 'sessions') refreshSessionsSidebar();
    else if (activeSidebarPanel === 'checkpoints') refreshCheckpointsSidebar();
}

// ── 1) Server-Side File Browser ────────────────────────────────────────────

async function refreshFileBrowser(path = currentWorkspacePath) {
    const listEl = document.getElementById('file-browser-list');
    const crumbEl = document.getElementById('file-browser-crumb');
    if (!listEl) return;

    try {
        const res = await fetch(`/api/files?path=${encodeURIComponent(path || '')}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to list workspace');

        currentWorkspacePath = data.path || '';
        if (crumbEl) {
            const parts = currentWorkspacePath ? currentWorkspacePath.split('/') : [];
            let html = `<button type="button" class="crumb-btn" onclick="refreshFileBrowser('')">workspace</button>`;
            let acc = '';
            parts.forEach(part => {
                acc = acc ? `${acc}/${part}` : part;
                const safeAcc = escapeHtml(acc).replace(/'/g, "\\'");
                html += `<span class="crumb-sep">/</span><button type="button" class="crumb-btn" onclick="refreshFileBrowser('${safeAcc}')">${escapeHtml(part)}</button>`;
            });
            crumbEl.innerHTML = html;
        }

        const entries = data.entries || [];
        if (entries.length === 0) {
            listEl.innerHTML = '<div class="sidebar-empty">Folder is empty. Create a notebook or upload a file.</div>';
            return;
        }

        listEl.innerHTML = entries.map(entry => {
            const safePath = escapeHtml(entry.path).replace(/'/g, "\\'");
            const safeName = escapeHtml(entry.name);
            const icon = entry.type === 'directory'
                ? CF_SVG_ICONS.folder
                : (entry.ext === '.ipynb'
                    ? CF_SVG_ICONS.notebook
                    : (entry.ext === '.py' ? CF_SVG_ICONS.python : CF_SVG_ICONS.file));
            const sizeText = entry.type === 'directory' ? '' : formatFileSize(entry.size);
            const clickAction = entry.type === 'directory'
                ? `refreshFileBrowser('${safePath}')`
                : `openWorkspaceFile('${safePath}')`;
            return `
                <div class="file-row" data-path="${safePath}">
                    <button type="button" class="file-row-main" onclick="${clickAction}" title="${safeName}">
                        <span class="file-icon">${icon}</span>
                        <span class="file-name">${safeName}</span>
                        ${sizeText ? `<span class="file-size tabular">${sizeText}</span>` : ''}
                    </button>
                    <div class="file-row-actions">
                        ${entry.type === 'file' ? `<button type="button" class="mini-icon-btn" onclick="openWorkspaceFileInSplit('${safePath}', event)" aria-label="Open in Split View" title="Open in Split View">${CF_SVG_ICONS.split}</button>` : ''}
                        <button type="button" class="mini-icon-btn" onclick="promptRenameWorkspaceEntry('${safePath}', '${safeName.replace(/'/g, "\\'")}', event)" aria-label="Rename" title="Rename">${CF_SVG_ICONS.rename}</button>
                        <button type="button" class="mini-icon-btn danger" onclick="deleteWorkspaceEntry('${safePath}', event)" aria-label="Delete" title="Delete">${CF_SVG_ICONS.close}</button>
                    </div>
                </div>
            `;
        }).join('');
    } catch (err) {
        listEl.innerHTML = `<div class="sidebar-empty">${escapeHtml(err.message)}</div>`;
    }
}

function formatFileSize(bytes) {
    if (bytes == null) return '';
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

async function promptCreateWorkspaceEntry(kind) {
    const defaultName = kind === 'notebook' ? 'NewNotebook.ipynb' : (kind === 'folder' ? 'folder' : 'script.py');
    const name = prompt(`Enter new ${kind} name:`, defaultName);
    if (!name || !name.trim()) return;
    try {
        const res = await fetch('/api/files/create', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: currentWorkspacePath, name: name.trim(), kind }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Create failed');
        showToast(`Created ${data.name}`, 'success');
        await refreshFileBrowser(currentWorkspacePath);
        if (kind === 'notebook' || kind === 'file') {
            await openWorkspaceFile(data.path);
        }
    } catch (err) {
        showToast(err.message, 'error');
    }
}

function triggerWorkspaceUpload() {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.onchange = async (e) => {
        const files = Array.from(e.target.files || []);
        for (const f of files) {
            const fd = new FormData();
            fd.append('path', currentWorkspacePath);
            fd.append('file', f);
            const res = await fetch('/api/files/upload', { method: 'POST', body: fd });
            if (!res.ok) {
                showToast(`Upload failed: ${f.name}`, 'error');
            }
        }
        if (files.length > 0) {
            showToast(`Uploaded ${files.length} file${files.length === 1 ? '' : 's'}`, 'success');
            refreshFileBrowser(currentWorkspacePath);
        }
    };
    input.click();
}

async function promptRenameWorkspaceEntry(relPath, currentName, event) {
    if (event) event.stopPropagation();
    const newName = prompt('Rename to:', currentName);
    if (!newName || newName.trim() === currentName) return;
    try {
        const res = await fetch('/api/files/rename', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: relPath, newName: newName.trim() }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Rename failed');
        showToast(`Renamed to ${data.name}`, 'success');
        refreshFileBrowser(currentWorkspacePath);
    } catch (err) {
        showToast(err.message, 'error');
    }
}

async function deleteWorkspaceEntry(relPath, event) {
    if (event) event.stopPropagation();
    if (!confirm(`Delete "${relPath}" from workspace?`)) return;
    try {
        const res = await fetch(`/api/files?path=${encodeURIComponent(relPath)}`, { method: 'DELETE' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Delete failed');
        showToast(`Deleted ${relPath}`, 'info');
        refreshFileBrowser(currentWorkspacePath);
    } catch (err) {
        showToast(err.message, 'error');
    }
}

async function openWorkspaceFile(relPath) {
    const existing = workspaceTabs.find(t => t.workspacePath === relPath);
    if (existing) {
        switchWorkspaceTab(existing.id);
        return;
    }

    try {
        const res = await fetch(`/api/files/content?path=${encodeURIComponent(relPath)}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Cannot read file');

        if (data.ext === '.ipynb' || data.ext === '.py') {
            const sessRes = await fetch('/api/sessions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: data.name, kernelName: 'python3' }),
            });
            const sessData = await sessRes.json();
            const sessionId = sessData.session?.sessionId || `sess-${Date.now()}`;

            saveCurrentTabSnapshot();
            const newTab = {
                id: `tab-${Date.now()}`,
                kind: 'notebook',
                title: data.name,
                workspacePath: data.path,
                sessionId,
                kernelName: 'python3',
                snapshot: null,
            };
            workspaceTabs.push(newTab);
            currentTabId = newTab.id;
            currentTabSessionId = sessionId;

            const virtualFile = new File([data.content], data.name, { type: 'application/json' });
            await processNotebookFile(virtualFile);
            renderTabBar();
            showNotebookCanvasView();
        } else {
            saveCurrentTabSnapshot();
            const newTab = {
                id: `tab-${Date.now()}`,
                kind: 'file',
                title: data.name,
                workspacePath: data.path,
                ext: data.ext,
                mime: data.mime,
                encoding: data.encoding,
                content: data.content,
            };
            workspaceTabs.push(newTab);
            currentTabId = newTab.id;
            renderTabBar();
            renderFileViewerInMain(newTab);
        }
    } catch (err) {
        showToast(err.message, 'error');
    }
}

async function saveActiveNotebookToWorkspace() {
    const tab = workspaceTabs.find(t => t.id === currentTabId);
    if (!tab) return;
    if (tab.kind === 'file') {
        const editorEl = document.getElementById('file-viewer-textarea');
        if (!editorEl || !tab.workspacePath) return;
        const res = await fetch('/api/files/content', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: tab.workspacePath, content: editorEl.value }),
        });
        if (res.ok) {
            tab.content = editorEl.value;
            showToast(`Saved ${tab.title} to workspace`, 'success');
            if (activeSidebarPanel === 'files') refreshFileBrowser(currentWorkspacePath);
        } else {
            showToast('Failed to save file', 'error');
        }
        return;
    }

    let targetPath = tab.workspacePath;
    if (!targetPath) {
        const defaultName = currentFilename || 'Untitled.ipynb';
        const entered = prompt('Save notebook path inside workspace:', currentWorkspacePath ? `${currentWorkspacePath}/${defaultName}` : defaultName);
        if (!entered || !entered.trim()) return;
        targetPath = entered.trim();
        if (!targetPath.endsWith('.ipynb') && !targetPath.endsWith('.py')) targetPath += '.ipynb';
    }

    const content = targetPath.endsWith('.py')
        ? buildPythonExportContent()
        : JSON.stringify(buildNotebookJsonObject(), null, 2);

    const res = await fetch('/api/files/content', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: targetPath, content }),
    });
    if (res.ok) {
        tab.workspacePath = targetPath;
        tab.title = targetPath.split('/').pop();
        updateNotebookTitle(tab.title);
        markSaved();
        renderTabBar();
        showToast(`Saved ${targetPath} to workspace`, 'success');
        if (activeSidebarPanel === 'files') refreshFileBrowser(currentWorkspacePath);
    } else {
        showToast('Failed to save to workspace', 'error');
    }
}

// ── 2) Table of Contents (Outline) Sidebar ─────────────────────────────────

function refreshOutlineSidebar() {
    const listEl = document.getElementById('outline-list');
    if (!listEl) return;

    const headings = [];
    cells.forEach(cell => {
        if (cell.type !== 'markdown' || !cell.editor) return;
        const lines = cell.editor.getValue().split('\n');
        for (const line of lines) {
            const m = line.trim().match(/^(#{1,6})\s+(.+)$/);
            if (m) {
                headings.push({
                    cellId: cell.id,
                    level: m[1].length,
                    text: m[2].replace(/[#*`]/g, '').trim(),
                });
            }
        }
    });

    if (headings.length === 0) {
        listEl.innerHTML = '<div class="sidebar-empty">Add Markdown headings (# Title, ## Section) to build an outline.</div>';
        return;
    }

    listEl.innerHTML = headings.map(h => `
        <button type="button" class="outline-item outline-lvl-${h.level}" onclick="jumpToHeadingCell('${h.cellId}')">
            <span class="outline-hash">H${h.level}</span>
            <span class="outline-text">${escapeHtml(h.text)}</span>
        </button>
    `).join('');
}

function jumpToHeadingCell(cellId) {
    const el = document.getElementById(cellId);
    if (!el) return;
    el.classList.remove('folded-by-heading');
    setActiveCell(cellId, false);
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ── 3) Variable Inspector & Debugger Sidebar ───────────────────────────────

async function refreshVariablesSidebar() {
    const listEl = document.getElementById('variables-list');
    if (!listEl) return;
    try {
        const res = await fetch(`/api/variables?sessionId=${encodeURIComponent(getActiveSessionId())}`);
        const data = await res.json();
        const vars = data.variables || [];
        if (vars.length === 0) {
            listEl.innerHTML = '<div class="sidebar-empty">No variables in active kernel namespace yet. Run a cell to populate.</div>';
            return;
        }
        listEl.innerHTML = vars.map(v => `
            <div class="var-row">
                <div class="var-row-head">
                    <span class="var-name">${escapeHtml(v.name)}</span>
                    <span class="var-type">${escapeHtml(v.type)}</span>
                    ${v.shape ? `<span class="var-shape">${escapeHtml(v.shape)}</span>` : ''}
                    <button type="button" class="mini-icon-btn danger" onclick="deleteKernelVariable('${escapeHtml(v.name).replace(/'/g, "\\'")}')" title="Delete variable">&times;</button>
                </div>
                <div class="var-preview" title="${escapeHtml(v.preview)}">${escapeHtml(v.preview)}</div>
            </div>
        `).join('');
    } catch {
        listEl.innerHTML = '<div class="sidebar-empty">Could not load variables.</div>';
    }
}

async function deleteKernelVariable(name) {
    await fetch(`/api/variables/${encodeURIComponent(name)}?sessionId=${encodeURIComponent(getActiveSessionId())}`, {
        method: 'DELETE',
    });
    refreshVariablesSidebar();
}

function renderDebugSidebarState(state) {
    const box = document.getElementById('debug-sidebar-section');
    if (!box) return;
    if (!state || state.finished) {
        box.classList.add('hidden');
        return;
    }
    box.classList.remove('hidden');
    const stackHtml = (state.stack || []).map(f => `
        <div class="debug-frame ${f.isCell ? 'cell-frame' : ''}">
            <span>${escapeHtml(f.function)}</span>
            <span class="tabular">line ${f.line}</span>
        </div>
    `).join('');
    const localsHtml = (state.locals || []).map(v => `
        <div class="var-row">
            <div class="var-row-head">
                <span class="var-name">${escapeHtml(v.name)}</span>
                <span class="var-type">${escapeHtml(v.type)}</span>
            </div>
            <div class="var-preview">${escapeHtml(v.preview)}</div>
        </div>
    `).join('') || '<div class="sidebar-empty">No local variables yet.</div>';

    box.innerHTML = `
        <div class="sidebar-subhead">Debugger Call Stack (Line ${state.line || '?'})</div>
        <div class="debug-stack">${stackHtml}</div>
        <div class="sidebar-subhead" style="margin-top:8px;">Frame Locals</div>
        <div>${localsHtml}</div>
    `;
}

// ── 4) Running Sessions & Kernelspecs Sidebar ──────────────────────────────

async function refreshSessionsSidebar() {
    const listEl = document.getElementById('sessions-list');
    const specSel = document.getElementById('kernelspec-select');
    if (!listEl) return;

    try {
        const [sessRes, specRes] = await Promise.all([
            fetch('/api/sessions'),
            fetch('/api/kernelspecs'),
        ]);
        const sessData = await sessRes.json();
        const specData = await specRes.json();
        const sessions = sessData.sessions || [];
        const specs = specData.kernelspecs || [];

        if (specSel) {
            const activeSess = sessions.find(s => s.sessionId === getActiveSessionId());
            const activeKernel = activeSess?.kernelName || 'python3';
            specSel.innerHTML = specs.map(sp =>
                `<option value="${escapeHtml(sp.name)}" ${sp.name === activeKernel ? 'selected' : ''}>${escapeHtml(sp.display_name)}</option>`
            ).join('');
        }

        listEl.innerHTML = sessions.map(s => {
            const isActive = s.sessionId === getActiveSessionId();
            return `
                <div class="session-card ${isActive ? 'active-session' : ''}">
                    <div class="session-card-head">
                        <span class="session-name">${escapeHtml(s.name)}</span>
                        <span class="session-status status-${escapeHtml(s.status)}">${escapeHtml(s.status)}</span>
                    </div>
                    <div class="session-meta">${escapeHtml(s.kernelName)} &middot; ${s.variableCount} vars &middot; In [${s.executionCount}]</div>
                    <div class="session-actions">
                        <button type="button" class="mini-btn" onclick="restartSpecificSession('${escapeHtml(s.sessionId)}')">Restart</button>
                        ${s.sessionId !== 'default' ? `<button type="button" class="mini-btn danger" onclick="shutdownSession('${escapeHtml(s.sessionId)}')">Shut Down</button>` : ''}
                    </div>
                </div>
            `;
        }).join('') || '<div class="sidebar-empty">No running sessions.</div>';
    } catch {
        listEl.innerHTML = '<div class="sidebar-empty">Could not load sessions.</div>';
    }
}

async function applySelectedKernelspec() {
    const sel = document.getElementById('kernelspec-select');
    if (!sel) return;
    const kernelName = sel.value;
    const sid = getActiveSessionId();
    const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/kernel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kernelName }),
    });
    if (res.ok) {
        const tab = workspaceTabs.find(t => t.id === currentTabId);
        if (tab) tab.kernelName = kernelName;
        const pyText = document.getElementById('pyText');
        if (pyText) pyText.textContent = kernelName;
        showToast(`Switched kernel to ${kernelName}`, 'success');
        refreshSessionsSidebar();
    }
}

async function restartSpecificSession(sessionId) {
    await fetch('/api/kernel/restart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
    });
    showToast(`Session ${sessionId} restarted`, 'info');
    refreshSessionsSidebar();
}

async function shutdownSession(sessionId) {
    await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
    showToast(`Session ${sessionId} shut down`, 'info');
    refreshSessionsSidebar();
}

// ── 5) Checkpoints & Revision History ──────────────────────────────────────

function getActiveNotebookKey() {
    const tab = workspaceTabs.find(t => t.id === currentTabId);
    return (tab && tab.workspacePath) || currentFilename || 'Untitled.ipynb';
}

async function createNotebookCheckpoint() {
    const key = getActiveNotebookKey();
    const nb = buildNotebookJsonObject();
    const res = await fetch('/api/checkpoints', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notebookKey: key, notebook: nb }),
    });
    if (res.ok) {
        showToast(`Checkpoint saved for ${key}`, 'success');
        if (sidebarOpen && activeSidebarPanel === 'checkpoints') refreshCheckpointsSidebar();
    } else {
        showToast('Failed to save checkpoint', 'error');
    }
}

async function refreshCheckpointsSidebar() {
    const listEl = document.getElementById('checkpoints-list');
    if (!listEl) return;
    const key = getActiveNotebookKey();
    try {
        const res = await fetch(`/api/checkpoints?notebookKey=${encodeURIComponent(key)}`);
        const data = await res.json();
        const cps = data.checkpoints || [];
        if (cps.length === 0) {
            listEl.innerHTML = '<div class="sidebar-empty">No checkpoints yet. Click "+ Checkpoint" to save a snapshot.</div>';
            return;
        }
        listEl.innerHTML = cps.map(cp => `
            <div class="checkpoint-row">
                <div class="checkpoint-info">
                    <div class="checkpoint-label">${escapeHtml(cp.label)}</div>
                    <div class="checkpoint-meta">${cp.cellCount} cells &middot; ${escapeHtml((cp.createdAt || '').replace('T', ' ').slice(0, 19))}</div>
                </div>
                <div class="checkpoint-actions">
                    <button type="button" class="mini-btn" onclick="revertToCheckpoint('${escapeHtml(cp.id)}')">Revert</button>
                    <button type="button" class="mini-icon-btn danger" onclick="deleteCheckpointItem('${escapeHtml(cp.id)}')">&times;</button>
                </div>
            </div>
        `).join('');
    } catch {
        listEl.innerHTML = '<div class="sidebar-empty">Failed to load checkpoints.</div>';
    }
}

async function revertToCheckpoint(cpId) {
    const key = getActiveNotebookKey();
    const res = await fetch('/api/checkpoints/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notebookKey: key, id: cpId }),
    });
    const data = await res.json();
    if (!res.ok || !data.checkpoint?.notebook) {
        showToast('Failed to restore checkpoint', 'error');
        return;
    }
    pushCellUndoState('revert checkpoint');
    const virtualFile = new File([JSON.stringify(data.checkpoint.notebook)], currentFilename || 'Untitled.ipynb', { type: 'application/json' });
    await processNotebookFile(virtualFile);
    showToast(`Reverted to ${data.checkpoint.label}`, 'success');
}

async function deleteCheckpointItem(cpId) {
    const key = getActiveNotebookKey();
    await fetch(`/api/checkpoints/${encodeURIComponent(cpId)}?notebookKey=${encodeURIComponent(key)}`, { method: 'DELETE' });
    refreshCheckpointsSidebar();
}

// ── Multi-Tab Bar & Split-Pane Workspace ───────────────────────────────────

function saveCurrentTabSnapshot() {
    const cur = workspaceTabs.find(t => t.id === currentTabId);
    if (!cur) return;
    if (cur.kind === 'notebook') {
        cur.title = currentFilename || cur.title;
        cur.snapshot = snapshotCellsState();
    } else {
        const ta = document.getElementById('file-viewer-textarea');
        if (ta) cur.content = ta.value;
    }
}

async function createNewNotebookTab() {
    saveCurrentTabSnapshot();
    let sessionId = `sess-${Date.now()}`;
    try {
        const res = await fetch('/api/sessions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: `Notebook-${workspaceTabs.length + 1}.ipynb`, kernelName: 'python3' }),
        });
        const data = await res.json();
        if (data.session?.sessionId) sessionId = data.session.sessionId;
    } catch {}

    const title = `Untitled-${workspaceTabs.length + 1}.ipynb`;
    const tab = {
        id: `tab-${Date.now()}`,
        kind: 'notebook',
        title,
        workspacePath: null,
        sessionId,
        kernelName: 'python3',
        snapshot: null,
    };
    workspaceTabs.push(tab);
    currentTabId = tab.id;
    currentTabSessionId = sessionId;
    showNotebookCanvasView();
    resetNotebookCanvas(title);
    renderTabBar();
    showToast(`Opened new tab (${title})`, 'info');
}

function switchWorkspaceTab(tabId) {
    if (tabId === currentTabId) return;
    const target = workspaceTabs.find(t => t.id === tabId);
    if (!target) return;

    saveCurrentTabSnapshot();
    currentTabId = target.id;

    if (target.kind === 'notebook') {
        currentTabSessionId = target.sessionId || 'default';
        showNotebookCanvasView();
        updateNotebookTitle(target.title);
        if (target.snapshot) {
            restoreCellsSnapshot(target.snapshot);
        }
    } else {
        renderFileViewerInMain(target);
    }
    renderTabBar();
    if (sidebarOpen) refreshActiveSidebarPanel();
}

function closeWorkspaceTab(tabId, event) {
    if (event) event.stopPropagation();
    if (workspaceTabs.length <= 1) {
        showToast('At least one tab must remain open', 'info');
        return;
    }
    const idx = workspaceTabs.findIndex(t => t.id === tabId);
    if (idx === -1) return;
    const [removed] = workspaceTabs.splice(idx, 1);
    if (removed.kind === 'notebook' && removed.sessionId && removed.sessionId !== 'default') {
        fetch(`/api/sessions/${encodeURIComponent(removed.sessionId)}`, { method: 'DELETE' }).catch(() => {});
    }
    if (splitPaneTabId === tabId) {
        splitPaneTabId = null;
        if (splitPaneOpen) renderSplitPaneContent();
    }
    if (currentTabId === tabId) {
        const next = workspaceTabs[Math.max(0, idx - 1)];
        currentTabId = null;
        switchWorkspaceTab(next.id);
    } else {
        renderTabBar();
    }
}

function renderTabBar() {
    const bar = document.getElementById('workspace-tab-list');
    if (!bar) return;
    bar.innerHTML = workspaceTabs.map(t => {
        const active = t.id === currentTabId ? 'active' : '';
        const icon = t.kind === 'notebook'
            ? CF_SVG_ICONS.notebook
            : (t.ext === '.py' ? CF_SVG_ICONS.python : CF_SVG_ICONS.file);
        return `
            <div class="ws-tab ${active}" onclick="switchWorkspaceTab('${t.id}')" title="${escapeHtml(t.workspacePath || t.title)}">
                <span class="ws-tab-icon">${icon}</span>
                <span class="ws-tab-title">${escapeHtml(t.title)}</span>
                ${workspaceTabs.length > 1 ? `<button type="button" class="ws-tab-close" onclick="closeWorkspaceTab('${t.id}', event)" aria-label="Close tab">${CF_SVG_ICONS.close}</button>` : ''}
            </div>
        `;
    }).join('');
}

function showNotebookCanvasView() {
    document.getElementById('notebook-sheet-wrapper')?.classList.remove('hidden');
    document.getElementById('file-viewer-pane')?.classList.add('hidden');
}

function renderCsvTableHtml(csvText) {
    const lines = csvText.trim().split(/\r?\n/).slice(0, 200);
    if (lines.length === 0) return '<div class="sidebar-empty">Empty CSV</div>';
    const parseRow = (line) => line.split(',').map(c => c.trim().replace(/^"|"$/g, ''));
    const headers = parseRow(lines[0]);
    const rows = lines.slice(1).map(parseRow);
    return `
        <div class="csv-table-wrap">
            <table class="csv-table">
                <thead><tr>${headers.map(h => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead>
                <tbody>${rows.map(r => `<tr>${r.map(c => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('')}</tbody>
            </table>
        </div>
    `;
}

function renderFileViewerMarkup(tab, isSplit = false) {
    if (tab.encoding === 'base64') {
        return `<div class="file-image-preview"><img src="data:${escapeHtml(tab.mime)};base64,${tab.content}" alt="${escapeHtml(tab.title)}" /></div>`;
    }
    if (tab.ext === '.csv') {
        return renderCsvTableHtml(tab.content || '');
    }
    if (tab.ext === '.json') {
        try {
            const parsed = JSON.parse(tab.content || '{}');
            const holder = document.createElement('div');
            holder.className = 'output-json';
            holder.appendChild(buildJsonTreeNode(parsed));
            return holder.outerHTML;
        } catch {}
    }
    if (tab.ext === '.md' && isSplit) {
        return `<div class="markdown-body" style="padding:14px;">${renderMarkdownWithMath(tab.content || '')}</div>`;
    }
    if (isSplit) {
        return `<pre class="split-code-view">${escapeHtml(tab.content || '')}</pre>`;
    }
    return `
        <div class="file-editor-bar">
            <span class="file-editor-path">${escapeHtml(tab.workspacePath || tab.title)}</span>
            <button type="button" class="worker-run-btn" onclick="saveActiveNotebookToWorkspace()">Save File</button>
        </div>
        <textarea id="file-viewer-textarea" class="file-viewer-textarea" spellcheck="false">${escapeHtml(tab.content || '')}</textarea>
    `;
}

function renderFileViewerInMain(tab) {
    document.getElementById('notebook-sheet-wrapper')?.classList.add('hidden');
    const pane = document.getElementById('file-viewer-pane');
    if (!pane) return;
    pane.classList.remove('hidden');
    pane.innerHTML = renderFileViewerMarkup(tab, false);
}

async function openWorkspaceFileInSplit(relPath, event) {
    if (event) event.stopPropagation();
    try {
        const res = await fetch(`/api/files/content?path=${encodeURIComponent(relPath)}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Cannot read file');
        let existing = workspaceTabs.find(t => t.workspacePath === relPath);
        if (!existing) {
            existing = {
                id: `tab-split-${Date.now()}`,
                kind: 'file',
                title: data.name,
                workspacePath: data.path,
                ext: data.ext,
                mime: data.mime,
                encoding: data.encoding,
                content: data.content,
            };
            workspaceTabs.push(existing);
            renderTabBar();
        }
        splitPaneTabId = existing.id;
        splitPaneOpen = true;
        renderSplitPaneContent();
    } catch (err) {
        showToast(err.message, 'error');
    }
}

function toggleSplitPane() {
    splitPaneOpen = !splitPaneOpen;
    if (splitPaneOpen && !splitPaneTabId) {
        const other = workspaceTabs.find(t => t.id !== currentTabId);
        splitPaneTabId = other ? other.id : currentTabId;
    }
    renderSplitPaneContent();
}

function renderSplitPaneContent() {
    const pane = document.getElementById('split-pane-right');
    if (!pane) return;
    pane.classList.toggle('hidden', !splitPaneOpen);
    if (!splitPaneOpen) return;

    const target = workspaceTabs.find(t => t.id === splitPaneTabId) || workspaceTabs[0];
    const options = workspaceTabs.map(t =>
        `<option value="${t.id}" ${target && t.id === target.id ? 'selected' : ''}>${escapeHtml(t.title)}</option>`
    ).join('');

    let bodyHtml = '<div class="sidebar-empty">Select a tab or open a workspace file in split view.</div>';
    if (target) {
        if (target.kind === 'file') {
            bodyHtml = renderFileViewerMarkup(target, true);
        } else {
            const snap = target.id === currentTabId ? snapshotCellsState() : target.snapshot;
            const list = snap?.cells || [];
            bodyHtml = list.map((c, idx) => `
                <div class="split-nb-cell">
                    <div class="split-nb-meta">#${idx + 1} · ${escapeHtml(c.type.toUpperCase())}</div>
                    ${c.type === 'markdown'
                        ? `<div class="markdown-body">${renderMarkdownWithMath(c.content)}</div>`
                        : `<pre class="split-code-view">${escapeHtml(c.content)}</pre>`}
                </div>
            `).join('') || '<div class="sidebar-empty">Empty notebook</div>';
        }
    }

    pane.innerHTML = `
        <div class="split-pane-header">
            <span class="split-pane-title">Split View</span>
            <select class="agent-dropdown" onchange="splitPaneTabId=this.value;renderSplitPaneContent()">${options}</select>
            <button type="button" class="mini-icon-btn" onclick="toggleSplitPane()" title="Close split view">&times;</button>
        </div>
        <div class="split-pane-body">${bodyHtml}</div>
    `;
}

// ── Multi-Format Export (HTML, Markdown, LaTeX, Slides, PDF) ───────────────

async function exportNotebookAs(fmt) {
    const nb = buildNotebookJsonObject();
    const baseName = (currentFilename || 'ComputeFabric').replace(/\.(ipynb|py)$/i, '');
    try {
        const res = await fetch('/api/export', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ notebook: nb, format: fmt, title: baseName }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Export failed');

        if (fmt === 'pdf_html') {
            const win = window.open('', '_blank');
            if (win) {
                win.document.open();
                win.document.write(data.content);
                win.document.close();
                showToast('Opened print-ready PDF view', 'success');
                return;
            }
        }

        const blob = new Blob([data.content], { type: data.mime || 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${baseName}${data.ext || '.txt'}`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        showToast(`Exported ${baseName}${data.ext}`, 'success');
    } catch (err) {
        showToast(`Export error: ${err.message}`, 'error');
    }
}

// ── Integrated Stateful Terminal Drawer ────────────────────────────────────

function toggleTerminalDrawer(forceState = null) {
    terminalOpen = forceState !== null ? !!forceState : !terminalOpen;
    const drawer = document.getElementById('terminal-drawer');
    if (drawer) drawer.classList.toggle('hidden', !terminalOpen);
    document.getElementById('rail-terminal-btn')?.classList.toggle('active', terminalOpen);
    if (terminalOpen) {
        fetchTerminalCwd();
        document.getElementById('terminal-input')?.focus();
    }
}

async function fetchTerminalCwd() {
    try {
        const res = await fetch('/api/terminal/cwd');
        const data = await res.json();
        if (data.cwd) {
            terminalCwd = data.cwd;
            const promptEl = document.getElementById('terminal-prompt-cwd');
            if (promptEl) promptEl.textContent = terminalCwd;
        }
    } catch {}
}

function setupTerminalInput() {
    const input = document.getElementById('terminal-input');
    if (!input) return;
    input.addEventListener('keydown', async (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            const cmd = input.value.trim();
            input.value = '';
            if (!cmd) return;
            if (cmd === 'clear' || cmd === 'cls') {
                clearTerminalOutput();
                return;
            }
            terminalHistory.push(cmd);
            terminalHistoryIdx = terminalHistory.length;
            await runTerminalCommand(cmd);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (terminalHistoryIdx > 0) {
                terminalHistoryIdx--;
                input.value = terminalHistory[terminalHistoryIdx] || '';
            }
        } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (terminalHistoryIdx < terminalHistory.length - 1) {
                terminalHistoryIdx++;
                input.value = terminalHistory[terminalHistoryIdx] || '';
            } else {
                terminalHistoryIdx = terminalHistory.length;
                input.value = '';
            }
        }
    });
}

function clearTerminalOutput() {
    const out = document.getElementById('terminal-output');
    if (out) out.innerHTML = '';
}

async function runTerminalCommand(cmd) {
    const out = document.getElementById('terminal-output');
    if (!out) return;

    const entry = document.createElement('div');
    entry.className = 'term-entry';
    entry.innerHTML = `<div class="term-cmd"><span class="term-prompt">${escapeHtml(terminalCwd)} $</span> ${escapeHtml(cmd)}</div><pre class="term-res">Running…</pre>`;
    out.appendChild(entry);
    out.scrollTop = out.scrollHeight;

    try {
        const res = await fetch('/api/terminal/exec', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ command: cmd }),
        });
        const data = await res.json();
        if (data.cwd) {
            terminalCwd = data.cwd;
            const promptEl = document.getElementById('terminal-prompt-cwd');
            if (promptEl) promptEl.textContent = terminalCwd;
        }
        const combined = (data.stdout || '') + (data.stderr || '');
        const pre = entry.querySelector('.term-res');
        if (pre) {
            pre.innerHTML = combined ? ansiToHtml(combined) : (data.exitCode === 0 ? '' : `Exited with code ${data.exitCode}`);
            if (data.exitCode !== 0) pre.classList.add('term-err');
        }
    } catch (err) {
        const pre = entry.querySelector('.term-res');
        if (pre) {
            pre.textContent = `Terminal error: ${err.message}`;
            pre.classList.add('term-err');
        }
    }
    out.scrollTop = out.scrollHeight;
}

async function interruptTerminalCommand() {
    await fetch('/api/terminal/interrupt', { method: 'POST' }).catch(() => {});
    showToast('Sent interrupt to terminal', 'info');
}

async function promptSwitchWorkspaceRoot() {
    try {
        const curRes = await fetch('/api/workspace/root');
        const curData = await curRes.json();
        const currentRoot = curData.root || '';
        const nextRoot = prompt('Enter local workspace folder path:', currentRoot);
        if (!nextRoot || nextRoot.trim() === currentRoot) return;

        const res = await fetch('/api/workspace/root', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: nextRoot.trim() }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not switch workspace folder');

        currentWorkspacePath = '';
        terminalCwd = data.cwd || data.root;
        const promptEl = document.getElementById('terminal-prompt-cwd');
        if (promptEl) promptEl.textContent = terminalCwd;
        showToast(`Workspace switched to ${data.root}`, 'success');
        if (sidebarOpen && activeSidebarPanel === 'files') refreshFileBrowser('');
    } catch (err) {
        showToast(err.message, 'error');
    }
}

async function actionShutdownServer() {
    if (!confirm('Shut down the local ComputeFabric Notebook & CommServer? Unsaved edits will be buffered in your browser tab.')) {
        return;
    }
    try {
        await fetch('/api/app/shutdown', { method: 'POST' });
        showToast('ComputeFabric server shutting down… You can close this tab.', 'info');
    } catch {
        showToast('Server stopped.', 'info');
    }
}
