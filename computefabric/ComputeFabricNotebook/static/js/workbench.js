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
    copy: `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
    move: `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><polyline points="13 6 19 12 13 18"/></svg>`,
    download: `<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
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
let activeFileCodeMirror = null;
let cachedVariablesList = [];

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
        isDirty: false,
    };
    workspaceTabs = [initialTab];
    currentTabId = initialTab.id;
    currentTabSessionId = initialTab.sessionId;
    renderTabBar();
    refreshOutlineSidebar();
    setupTerminalInput();
    setupTerminalResizeHandle();
    setupSidebarResizeHandle();
    setupOsFileDragAndDrop();
    restoreWorkbenchLayoutPrefs();
    fetchTerminalCwd();
}

function restoreWorkbenchLayoutPrefs() {
    const savedSbW = Number(localStorage.getItem('computefabric_sidebar_width') || 0);
    const sbDrawer = document.getElementById('sidebar-drawer');
    if (sbDrawer && savedSbW >= 180 && savedSbW <= 560) {
        sbDrawer.style.width = `${savedSbW}px`;
    }
    const savedTermH = Number(localStorage.getItem('computefabric_terminal_height') || 0);
    const termDrawer = document.getElementById('terminal-drawer');
    if (termDrawer && savedTermH >= 120 && savedTermH <= 500) {
        termDrawer.style.height = `${savedTermH}px`;
    }
    const savedPanel = localStorage.getItem('computefabric_sidebar_panel');
    const savedOpen = localStorage.getItem('computefabric_sidebar_open') === 'true';
    if (savedPanel && ['files', 'outline', 'variables', 'sessions', 'checkpoints', 'experiments'].includes(savedPanel)) {
        activeSidebarPanel = savedPanel;
    }
    if (savedOpen) {
        openSidebarPanel(activeSidebarPanel);
    }
}

function setupSidebarResizeHandle() {
    const handle = document.getElementById('sidebar-resize-handle');
    const drawer = document.getElementById('sidebar-drawer');
    if (!handle || !drawer) return;

    let dragging = false;
    let startX = 0;
    let startWidth = 0;

    handle.addEventListener('mousedown', (e) => {
        dragging = true;
        startX = e.clientX;
        startWidth = drawer.getBoundingClientRect().width;
        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'ew-resize';
        e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
        if (!dragging) return;
        const delta = e.clientX - startX;
        const maxW = Math.min(540, Math.round(window.innerWidth * 0.45));
        const nextW = Math.max(190, Math.min(maxW, startWidth + delta));
        drawer.style.width = `${nextW}px`;
    });

    document.addEventListener('mouseup', () => {
        if (!dragging) return;
        dragging = false;
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
        const w = Math.round(drawer.getBoundingClientRect().width);
        if (w >= 180) localStorage.setItem('computefabric_sidebar_width', String(w));
    });
}

function setupOsFileDragAndDrop() {
    const filesPanel = document.getElementById('sidebar-panel-files');
    if (filesPanel) {
        filesPanel.addEventListener('dragover', (e) => {
            if (e.dataTransfer?.types?.includes('Files')) {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                filesPanel.classList.add('os-drop-active');
            }
        });
        filesPanel.addEventListener('dragleave', (e) => {
            if (!filesPanel.contains(e.relatedTarget)) {
                filesPanel.classList.remove('os-drop-active');
            }
        });
        filesPanel.addEventListener('drop', async (e) => {
            filesPanel.classList.remove('os-drop-active');
            if (!e.dataTransfer?.files?.length) return;
            e.preventDefault();
            const dropped = Array.from(e.dataTransfer.files);
            let uploadedCount = 0;
            for (const f of dropped) {
                const fd = new FormData();
                fd.append('path', currentWorkspacePath);
                fd.append('file', f);
                const res = await fetch('/api/files/upload', { method: 'POST', body: fd });
                if (res.ok) uploadedCount++;
            }
            if (uploadedCount > 0) {
                showToast(`Uploaded ${uploadedCount} file${uploadedCount === 1 ? '' : 's'} to workspace`, 'success');
                refreshFileBrowser(currentWorkspacePath);
            }
        });
    }

    const canvasArea = document.getElementById('main-scroll-area');
    if (canvasArea) {
        canvasArea.addEventListener('dragover', (e) => {
            if (e.dataTransfer?.types?.includes('Files')) {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                canvasArea.classList.add('os-drop-active');
            }
        });
        canvasArea.addEventListener('dragleave', (e) => {
            if (!canvasArea.contains(e.relatedTarget)) {
                canvasArea.classList.remove('os-drop-active');
            }
        });
        canvasArea.addEventListener('drop', async (e) => {
            canvasArea.classList.remove('os-drop-active');
            if (!e.dataTransfer?.files?.length) return;
            const nbFile = Array.from(e.dataTransfer.files).find(f => /\.(ipynb|py)$/i.test(f.name));
            if (!nbFile) return;
            e.preventDefault();
            await processNotebookFile(nbFile);
        });
    }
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
        const h = Math.round(drawer.getBoundingClientRect().height);
        if (h >= 120) localStorage.setItem('computefabric_terminal_height', String(h));
    });
}

// ── Left Sidebar & Activity Rail ───────────────────────────────────────────

function toggleSidebar(forceState = null) {
    sidebarOpen = forceState !== null ? !!forceState : !sidebarOpen;
    localStorage.setItem('computefabric_sidebar_open', String(sidebarOpen));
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
    localStorage.setItem('computefabric_sidebar_open', 'true');
    localStorage.setItem('computefabric_sidebar_panel', panelName);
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
    else if (activeSidebarPanel === 'experiments') refreshExperimentsSidebar();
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
            let html = `<button type="button" class="crumb-btn" data-drop-dir="" onclick="refreshFileBrowser('')">workspace</button>`;
            let acc = '';
            parts.forEach(part => {
                acc = acc ? `${acc}/${part}` : part;
                const jsAcc = escapeHtml(JSON.stringify(acc));
                html += `<span class="crumb-sep">/</span><button type="button" class="crumb-btn" data-drop-dir="${escapeHtml(acc)}" onclick="refreshFileBrowser(${jsAcc})">${escapeHtml(part)}</button>`;
            });
            crumbEl.innerHTML = html;
            crumbEl.querySelectorAll('[data-drop-dir]').forEach(btn => attachFileDropHandlers(btn, btn.dataset.dropDir));
        }

        const entries = data.entries || [];
        if (entries.length === 0) {
            listEl.innerHTML = '<div class="sidebar-empty">Folder is empty. Create a notebook or upload a file.</div>';
            return;
        }

        listEl.innerHTML = entries.map(entry => {
            const jsPath = escapeHtml(JSON.stringify(String(entry.path || '')));
            const jsName = escapeHtml(JSON.stringify(String(entry.name || '')));
            const safeName = escapeHtml(entry.name);
            const icon = entry.type === 'directory'
                ? CF_SVG_ICONS.folder
                : (entry.ext === '.ipynb'
                    ? CF_SVG_ICONS.notebook
                    : (entry.ext === '.py' ? CF_SVG_ICONS.python : CF_SVG_ICONS.file));
            const sizeText = entry.type === 'directory' ? '' : formatFileSize(entry.size);
            const clickAction = entry.type === 'directory'
                ? `refreshFileBrowser(${jsPath})`
                : `openWorkspaceFile(${jsPath})`;
            return `
                <div class="file-row" draggable="true" data-path="${escapeHtml(entry.path)}" data-type="${entry.type}">
                    <button type="button" class="file-row-main" onclick="${clickAction}" title="${safeName}">
                        <span class="file-icon">${icon}</span>
                        <span class="file-name">${safeName}</span>
                        ${sizeText ? `<span class="file-size tabular">${sizeText}</span>` : ''}
                    </button>
                    <div class="file-row-actions">
                        ${entry.type === 'file' ? `<button type="button" class="mini-icon-btn" onclick="openWorkspaceFileInSplit(${jsPath}, event)" aria-label="Open in Split View" title="Open in Split View">${CF_SVG_ICONS.split}</button>` : ''}
                        ${entry.type === 'file' ? `<button type="button" class="mini-icon-btn" onclick="downloadWorkspaceEntry(${jsPath}, event)" aria-label="Download" title="Download">${CF_SVG_ICONS.download}</button>` : ''}
                        <button type="button" class="mini-icon-btn" onclick="copyWorkspaceEntryPrompt(${jsPath}, event)" aria-label="Duplicate" title="Copy / Duplicate">${CF_SVG_ICONS.copy}</button>
                        <button type="button" class="mini-icon-btn" onclick="moveWorkspaceEntryPrompt(${jsPath}, event)" aria-label="Move" title="Move to…">${CF_SVG_ICONS.move}</button>
                        <button type="button" class="mini-icon-btn" onclick="promptRenameWorkspaceEntry(${jsPath}, ${jsName}, event)" aria-label="Rename" title="Rename">${CF_SVG_ICONS.rename}</button>
                        <button type="button" class="mini-icon-btn danger" onclick="deleteWorkspaceEntry(${jsPath}, event)" aria-label="Delete" title="Delete">${CF_SVG_ICONS.close}</button>
                    </div>
                </div>
            `;
        }).join('');

        listEl.querySelectorAll('.file-row').forEach(row => {
            row.addEventListener('dragstart', (e) => {
                e.dataTransfer.setData('text/cf-path', row.dataset.path || '');
                e.dataTransfer.effectAllowed = 'move';
                row.classList.add('dragging');
            });
            row.addEventListener('dragend', () => row.classList.remove('dragging'));
            if (row.dataset.type === 'directory') {
                attachFileDropHandlers(row, row.dataset.path || '');
            }
        });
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

function closeWorkbenchModal(id = 'workbench-modal') {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove('open');
    setTimeout(() => el.remove(), 170);
}

function openWorkbenchModal({ id = 'workbench-modal', title, subtitle = '', bodyHtml, footerHtml = '' }) {
    const existing = document.getElementById(id);
    if (existing) existing.remove();
    const modal = document.createElement('div');
    modal.id = id;
    modal.className = 'modal-backdrop';
    modal.addEventListener('click', (e) => {
        if (e.target === modal) closeWorkbenchModal(id);
    });
    modal.innerHTML = `
        <div class="modal-dialog wb-modal-dialog" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
            <div class="modal-header">
                <div class="modal-title-group">
                    <h2 class="modal-title">${escapeHtml(title)}</h2>
                    ${subtitle ? `<span class="modal-subtitle">${escapeHtml(subtitle)}</span>` : ''}
                </div>
                <button type="button" class="icon-btn" onclick="closeWorkbenchModal('${escapeHtml(id)}')" aria-label="Close">
                    ${CF_SVG_ICONS.close}
                </button>
            </div>
            <div class="modal-body wb-modal-body">${bodyHtml}</div>
            ${footerHtml ? `<div class="wb-modal-footer">${footerHtml}</div>` : ''}
        </div>
    `;
    const onEsc = (e) => {
        if (e.key === 'Escape') {
            document.removeEventListener('keydown', onEsc);
            closeWorkbenchModal(id);
        }
    };
    document.addEventListener('keydown', onEsc);
    document.body.appendChild(modal);
    requestAnimationFrame(() => modal.classList.add('open'));
    return modal;
}

function showWorkbenchConfirm({ title, message, confirmLabel = 'Confirm', danger = false }) {
    return new Promise((resolve) => {
        const modal = openWorkbenchModal({
            id: 'wb-confirm-modal',
            title,
            bodyHtml: `<p class="wb-confirm-msg">${escapeHtml(message)}</p>`,
            footerHtml: `
                <button type="button" class="worker-secondary-btn" id="wb-confirm-cancel">Cancel</button>
                <button type="button" class="${danger ? 'worker-remove-btn' : 'worker-run-btn'}" id="wb-confirm-ok">${escapeHtml(confirmLabel)}</button>
            `,
        });
        let settled = false;
        const finish = (val) => {
            if (settled) return;
            settled = true;
            closeWorkbenchModal('wb-confirm-modal');
            resolve(val);
        };
        modal.querySelector('#wb-confirm-cancel')?.addEventListener('click', () => finish(false));
        modal.querySelector('#wb-confirm-ok')?.addEventListener('click', () => finish(true));
        modal.addEventListener('click', (e) => {
            if (e.target === modal) finish(false);
        });
        modal.querySelector('#wb-confirm-ok')?.focus();
    });
}

function promptCreateWorkspaceEntry(kind) {
    const listEl = document.getElementById('file-browser-list');
    if (!listEl) return;
    if (!sidebarOpen || activeSidebarPanel !== 'files') {
        openSidebarPanel('files');
    }
    const prev = listEl.querySelector('.file-row-inline-create');
    if (prev) prev.remove();

    const emptyEl = listEl.querySelector('.sidebar-empty');
    if (emptyEl) emptyEl.remove();

    const defaultName = kind === 'notebook' ? 'NewNotebook.ipynb' : (kind === 'folder' ? 'new-folder' : 'script.py');
    const icon = kind === 'folder' ? CF_SVG_ICONS.folder : (kind === 'notebook' ? CF_SVG_ICONS.notebook : CF_SVG_ICONS.file);

    const row = document.createElement('div');
    row.className = 'file-row file-row-inline-create';
    row.innerHTML = `
        <div class="file-row-main">
            <span class="file-icon">${icon}</span>
            <input type="text" class="file-inline-input" value="${escapeHtml(defaultName)}" aria-label="New ${escapeHtml(kind)} name" />
        </div>
    `;
    listEl.prepend(row);
    const input = row.querySelector('input');
    input.focus();
    const dotIdx = defaultName.lastIndexOf('.');
    input.setSelectionRange(0, dotIdx > 0 ? dotIdx : defaultName.length);

    let done = false;
    const cancel = () => {
        if (done) return;
        done = true;
        row.remove();
        if (!listEl.children.length) refreshFileBrowser(currentWorkspacePath);
    };
    const commit = async () => {
        if (done) return;
        const name = input.value.trim();
        if (!name) {
            cancel();
            return;
        }
        done = true;
        try {
            const res = await fetch('/api/files/create', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path: currentWorkspacePath, name, kind }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Create failed');
            showToast(`Created ${data.name}`, 'success');
            await refreshFileBrowser(currentWorkspacePath);
            if (kind === 'notebook' || kind === 'file') {
                await openWorkspaceFile(data.path);
            }
        } catch (err) {
            row.remove();
            showToast(err.message, 'error');
        }
    };

    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            commit();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            cancel();
        }
    });
    input.addEventListener('blur', () => cancel());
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

function promptRenameWorkspaceEntry(relPath, currentName, event) {
    if (event) event.stopPropagation();
    const listEl = document.getElementById('file-browser-list');
    const row = Array.from(listEl?.querySelectorAll('.file-row') || []).find((r) => r.dataset.path === relPath);
    const nameSpan = row?.querySelector('.file-name');
    if (!row || !nameSpan) return;

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'file-inline-input';
    input.value = currentName;
    nameSpan.replaceWith(input);
    input.focus();
    const dotIdx = currentName.lastIndexOf('.');
    input.setSelectionRange(0, dotIdx > 0 ? dotIdx : currentName.length);

    let done = false;
    const cancel = () => {
        if (done) return;
        done = true;
        refreshFileBrowser(currentWorkspacePath);
    };
    const commit = async () => {
        if (done) return;
        const newName = input.value.trim();
        if (!newName || newName === currentName) {
            cancel();
            return;
        }
        done = true;
        try {
            const res = await fetch('/api/files/rename', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path: relPath, newName }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Rename failed');
            showToast(`Renamed to ${data.name}`, 'success');
        } catch (err) {
            showToast(err.message, 'error');
        }
        refreshFileBrowser(currentWorkspacePath);
    };

    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
            e.preventDefault();
            commit();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            cancel();
        }
    });
    input.addEventListener('blur', () => commit());
}

async function deleteWorkspaceEntry(relPath, event) {
    if (event) event.stopPropagation();
    const ok = await showWorkbenchConfirm({
        title: 'Delete from Workspace',
        message: `Delete "${relPath}" permanently?`,
        confirmLabel: 'Delete',
        danger: true,
    });
    if (!ok) return;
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

function attachFileDropHandlers(targetEl, targetDir) {
    targetEl.addEventListener('dragover', (e) => {
        if (e.dataTransfer.types.includes('text/cf-path')) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            targetEl.classList.add('drop-target');
        }
    });
    targetEl.addEventListener('dragleave', () => targetEl.classList.remove('drop-target'));
    targetEl.addEventListener('drop', async (e) => {
        targetEl.classList.remove('drop-target');
        const srcPath = e.dataTransfer.getData('text/cf-path');
        if (!srcPath || srcPath === targetDir) return;
        e.preventDefault();
        await moveWorkspaceEntry(srcPath, targetDir);
    });
}

async function moveWorkspaceEntry(srcPath, dstPath) {
    try {
        const res = await fetch('/api/files/move', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ src: srcPath, dst: dstPath }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Move failed');
        showToast(`Moved to ${data.path}`, 'success');
        refreshFileBrowser(currentWorkspacePath);
    } catch (err) {
        showToast(err.message, 'error');
    }
}

async function openWorkspaceFolderPickerModal({ title, subtitle, initialPath = '', actionLabel, extraInputHtml = '', onConfirm }) {
    let browseDir = initialPath || '';
    const modal = openWorkbenchModal({
        id: 'wb-ws-picker-modal',
        title,
        subtitle,
        bodyHtml: `
            <div class="wb-picker-crumb" id="wb-ws-crumb"></div>
            <div class="wb-picker-list" id="wb-ws-dirs">Loading folders…</div>
            ${extraInputHtml}
        `,
        footerHtml: `
            <button type="button" class="worker-secondary-btn" onclick="closeWorkbenchModal('wb-ws-picker-modal')">Cancel</button>
            <button type="button" class="worker-run-btn" id="wb-ws-confirm-btn">${escapeHtml(actionLabel)}</button>
        `,
    });

    async function loadDir(rel) {
        browseDir = rel || '';
        const crumbEl = modal.querySelector('#wb-ws-crumb');
        const listEl = modal.querySelector('#wb-ws-dirs');
        const parts = browseDir ? browseDir.split('/') : [];
        let crumbHtml = `<button type="button" class="crumb-btn" data-rel="">workspace</button>`;
        let acc = '';
        for (const p of parts) {
            acc = acc ? `${acc}/${p}` : p;
            crumbHtml += `<span class="crumb-sep">/</span><button type="button" class="crumb-btn" data-rel="${escapeHtml(acc)}">${escapeHtml(p)}</button>`;
        }
        crumbEl.innerHTML = crumbHtml;
        crumbEl.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => loadDir(b.dataset.rel || '')));

        try {
            const res = await fetch(`/api/files?path=${encodeURIComponent(browseDir)}`);
            const data = await res.json();
            const dirs = (data.entries || []).filter((e) => e.type === 'directory');
            listEl.innerHTML = dirs.length
                ? dirs.map((d) => `
                    <button type="button" class="wb-picker-row" data-rel="${escapeHtml(d.path)}">
                        <span class="file-icon">${CF_SVG_ICONS.folder}</span>
                        <span>${escapeHtml(d.name)}</span>
                    </button>
                `).join('')
                : '<div class="sidebar-empty">No subfolders here.</div>';
            listEl.querySelectorAll('.wb-picker-row').forEach((btn) => {
                btn.addEventListener('click', () => loadDir(btn.dataset.rel || ''));
            });
        } catch {
            listEl.innerHTML = '<div class="sidebar-empty">Could not load folders.</div>';
        }
    }

    await loadDir(browseDir);
    modal.querySelector('#wb-ws-confirm-btn')?.addEventListener('click', async () => {
        await onConfirm(browseDir, modal);
    });
}

async function moveWorkspaceEntryPrompt(relPath, event) {
    if (event) event.stopPropagation();
    const itemName = relPath.split('/').pop();
    await openWorkspaceFolderPickerModal({
        title: `Move "${itemName}"`,
        subtitle: 'Select destination folder inside workspace',
        initialPath: currentWorkspacePath,
        actionLabel: 'Move Here',
        onConfirm: async (destDir) => {
            closeWorkbenchModal('wb-ws-picker-modal');
            await moveWorkspaceEntry(relPath, destDir);
        },
    });
}

async function copyWorkspaceEntryPrompt(relPath, event) {
    if (event) event.stopPropagation();
    try {
        const res = await fetch('/api/files/copy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ src: relPath, dst: '' }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Copy failed');
        showToast(`Created copy ${data.name}`, 'success');
        refreshFileBrowser(currentWorkspacePath);
    } catch (err) {
        showToast(err.message, 'error');
    }
}

function downloadWorkspaceEntry(relPath, event) {
    if (event) event.stopPropagation();
    const a = document.createElement('a');
    a.href = `/api/files/download?path=${encodeURIComponent(relPath)}`;
    a.download = relPath.split('/').pop() || 'download';
    document.body.appendChild(a);
    a.click();
    a.remove();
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
                isDirty: false,
            };
            workspaceTabs.push(newTab);
            currentTabId = newTab.id;
            currentTabSessionId = sessionId;

            const virtualFile = new File([data.content], data.name, { type: 'application/json' });
            await processNotebookFile(virtualFile);
            renderTabBar();
            showNotebookCanvasView();
            cachedVariablesList = [];
            renderDebugSidebarState({ finished: true });
            if (sidebarOpen) refreshActiveSidebarPanel();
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
            size: data.size,
            truncated: data.truncated,
            csvSummary: data.csvSummary,
                isDirty: false,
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

function getActiveWorkspaceTab() {
    return workspaceTabs.find(t => t.id === currentTabId) || null;
}

function setActiveTabDirty(dirty) {
    const tab = getActiveWorkspaceTab();
    if (!tab) return;
    if (Boolean(tab.isDirty) === Boolean(dirty)) return;
    tab.isDirty = Boolean(dirty);
    renderTabBar();
}

function hasAnyDirtyWorkspaceTab() {
    return workspaceTabs.some(t => Boolean(t.isDirty) && (t.workspacePath || t.kind === 'file'));
}

async function saveActiveNotebookToWorkspace() {
    const tab = workspaceTabs.find(t => t.id === currentTabId);
    if (!tab) return;
    if (tab.kind === 'file') {
        const currentContent = activeFileCodeMirror
            ? activeFileCodeMirror.getValue()
            : document.getElementById('file-viewer-textarea')?.value;
        if (currentContent === undefined || !tab.workspacePath) return;
        const res = await fetch('/api/files/content', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: tab.workspacePath, content: currentContent }),
        });
        if (res.ok) {
            tab.content = currentContent;
            tab.isDirty = false;
            renderTabBar();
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
        await openWorkspaceFolderPickerModal({
            title: 'Save Notebook to Workspace',
            subtitle: 'Choose a workspace folder and filename',
            initialPath: currentWorkspacePath,
            actionLabel: 'Save',
            extraInputHtml: `
                <div class="wb-save-field">
                    <label class="form-label" for="wb-save-filename">Filename</label>
                    <input type="text" id="wb-save-filename" class="cloud-input" value="${escapeHtml(defaultName)}" />
                </div>
            `,
            onConfirm: async (destDir, modal) => {
                let fname = (modal.querySelector('#wb-save-filename')?.value || '').trim();
                if (!fname) return;
                if (!fname.endsWith('.ipynb') && !fname.endsWith('.py')) fname += '.ipynb';
                const fullRel = destDir ? `${destDir}/${fname}` : fname;
                closeWorkbenchModal('wb-ws-picker-modal');
                await commitNotebookSaveToWorkspace(tab, fullRel);
            },
        });
        return;
    }

    await commitNotebookSaveToWorkspace(tab, targetPath);
}

async function commitNotebookSaveToWorkspace(tab, targetPath) {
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

function renderFilteredVariablesList() {
    const listEl = document.getElementById('variables-list');
    if (!listEl) return;
    const query = (document.getElementById('variables-filter-input')?.value || '').trim().toLowerCase();
    const vars = query
        ? cachedVariablesList.filter(v =>
            v.name.toLowerCase().includes(query) ||
            (v.type || '').toLowerCase().includes(query) ||
            (v.preview || '').toLowerCase().includes(query)
        )
        : cachedVariablesList;

    if (cachedVariablesList.length === 0) {
        listEl.innerHTML = '<div class="sidebar-empty">No variables in active kernel namespace yet. Run a cell to populate.</div>';
        return;
    }
    if (vars.length === 0) {
        listEl.innerHTML = `<div class="sidebar-empty">No variables matching "${escapeHtml(query)}".</div>`;
        return;
    }
    listEl.innerHTML = vars.map(v => {
        const jsArg = typeof cfJsArg === 'function'
            ? cfJsArg(v.name)
            : escapeHtml(JSON.stringify(String(v.name ?? '')));
        return `
            <div class="var-row var-row-clickable" onclick="openVariablePreviewInSplit(${jsArg})" title="Click to inspect in Split Pane">
                <div class="var-row-head">
                    <span class="var-name">${escapeHtml(v.name)}</span>
                    <span class="var-type">${escapeHtml(v.type)}</span>
                    ${v.shape ? `<span class="var-shape">${escapeHtml(v.shape)}</span>` : ''}
                    <button type="button" class="mini-icon-btn danger" onclick="event.stopPropagation(); deleteKernelVariable(${jsArg})" title="Delete variable">&times;</button>
                </div>
                <div class="var-preview" title="${escapeHtml(v.preview)}">${escapeHtml(v.preview)}</div>
            </div>
        `;
    }).join('');
}

async function refreshVariablesSidebar() {
    const listEl = document.getElementById('variables-list');
    if (!listEl) return;
    try {
        const res = await fetch(`/api/variables?sessionId=${encodeURIComponent(getActiveSessionId())}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        cachedVariablesList = Array.isArray(data.variables) ? data.variables : [];
        renderFilteredVariablesList();
    } catch (err) {
        cachedVariablesList = [];
        listEl.innerHTML = `<div class="sidebar-empty">${escapeHtml(err?.message || 'Could not load variables.')}</div>`;
    }
}

async function syncDebugSidebarForActiveSession() {
    try {
        const res = await fetch(`/api/debug/state?sessionId=${encodeURIComponent(getActiveSessionId())}`);
        if (!res.ok) {
            renderDebugSidebarState({ finished: true });
            return;
        }
        const state = await res.json();
        renderDebugSidebarState(state);
    } catch {
        renderDebugSidebarState({ finished: true });
    }
}

async function openVariablePreviewInSplit(name) {
    try {
        const res = await fetch(`/api/variables/${encodeURIComponent(name)}/preview?sessionId=${encodeURIComponent(getActiveSessionId())}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not inspect variable');

        const pane = document.getElementById('split-pane-right');
        if (!pane) return;
        splitPaneOpen = true;
        pane.classList.remove('hidden');

        let contentHtml = '';
        if (data.kind === 'html') {
            const note = data.truncated ? `<div class="var-inspect-note">Showing first ${data.shownRows} of ${data.totalRows} rows</div>` : '';
            const safeTable = typeof DOMPurify !== 'undefined' ? DOMPurify.sanitize(data.html || '') : escapeHtml(data.html || '');
            contentHtml = `${note}<div class="csv-table-wrap">${safeTable}</div>`;
        } else if (data.kind === 'json') {
            const holder = document.createElement('div');
            holder.className = 'output-json';
            if (typeof buildJsonTreeNode === 'function') {
                holder.appendChild(buildJsonTreeNode(data.data));
                contentHtml = holder.outerHTML;
            } else {
                contentHtml = `<pre class="split-code-view">${escapeHtml(JSON.stringify(data.data, null, 2))}</pre>`;
            }
        } else {
            contentHtml = `<pre class="split-code-view">${escapeHtml(data.text || '')}</pre>`;
        }

        pane.innerHTML = `
            <div class="split-pane-header">
                <span><strong>${escapeHtml(data.name)}</strong> <span class="var-type">${escapeHtml(data.type || '')}</span>${data.shape ? ` <span class="var-shape">${escapeHtml(data.shape)}</span>` : ''}</span>
                <button type="button" class="mini-icon-btn" onclick="toggleSplitPane()" title="Close Split Pane">${CF_SVG_ICONS.close}</button>
            </div>
            <div class="split-pane-body">${contentHtml}</div>
        `;
    } catch (err) {
        showToast(err.message || 'Variable preview failed', 'error');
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
        const [res, batchRes] = await Promise.all([
            fetch(`/api/checkpoints?notebookKey=${encodeURIComponent(key)}`),
            fetch('/api/batches?limit=12').catch(() => null),
        ]);
        const data = await res.json();
        const cps = data.checkpoints || [];
        let batches = [];
        if (batchRes && batchRes.ok) {
            try {
                const bd = await batchRes.json();
                batches = bd.batches || [];
            } catch {
                batches = [];
            }
        }

        let html = '';
        if (cps.length === 0) {
            html += '<div class="sidebar-empty">No notebook checkpoints yet. Click "+ Checkpoint" to save a snapshot.</div>';
        } else {
            html += cps.map(cp => `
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
        }

        if (batches.length > 0) {
            html += `<div style="margin:12px 0 6px;padding-top:10px;border-top:1px solid var(--border);font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.04em;color:var(--text-muted);">Distributed Batch Checkpoints</div>`;
            html += batches.map(b => {
                const statusColor = b.status === 'completed' ? 'var(--accent-green, #22c55e)'
                    : (b.status === 'failed' ? 'var(--accent-red, #ef4444)' : 'var(--accent-blue, #3b82f6)');
                const total = Number(b.totalItems ?? b.totalShards ?? 0);
                const done = Number(b.completedItems ?? b.completedShards ?? 0);
                const failed = Number(b.failedItems ?? b.failedShards ?? 0);
                const pct = total > 0 ? Math.round((done / total) * 100) : 0;
                const copyCmd = `cf.map(fn, items, checkpoint_id=${JSON.stringify(b.batchId)})`;
                return `
                    <div class="checkpoint-row">
                        <div class="checkpoint-info">
                            <div class="checkpoint-label" style="display:flex;align-items:center;gap:6px;">
                                <span style="font-family:var(--font-mono);font-size:11px;">${escapeHtml(b.batchId)}</span>
                                <span style="font-size:10px;color:${statusColor};font-weight:600;">${escapeHtml(b.status)}</span>
                            </div>
                            <div class="checkpoint-meta">${done}/${total} shards (${pct}%)${failed ? ` &middot; ${failed} failed` : ''}</div>
                        </div>
                        <div class="checkpoint-actions">
                            <button type="button" class="mini-btn" onclick="navigator.clipboard && navigator.clipboard.writeText(${cfJsArg(copyCmd)}).then(() => showToast('Copied resume snippet', 'success'))" title="Copy cf.map() resume snippet">Resume</button>
                        </div>
                    </div>
                `;
            }).join('');
        }
        listEl.innerHTML = html;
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
    cachedVariablesList = [];
    renderDebugSidebarState({ finished: true });
    if (sidebarOpen) refreshActiveSidebarPanel();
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
        syncDebugSidebarForActiveSession();
    } else {
        renderFileViewerInMain(target);
        renderDebugSidebarState({ finished: true });
    }
    renderTabBar();
    if (sidebarOpen) refreshActiveSidebarPanel();
}

async function closeWorkspaceTab(tabId, event) {
    if (event) event.stopPropagation();
    if (workspaceTabs.length <= 1) {
        showToast('At least one tab must remain open', 'info');
        return;
    }
    const idx = workspaceTabs.findIndex(t => t.id === tabId);
    if (idx === -1) return;
    const target = workspaceTabs[idx];
    if (target.isDirty && (target.workspacePath || target.kind === 'file')) {
        const ok = await showWorkbenchConfirm({
            title: 'Close Unsaved Tab',
            message: `"${target.title}" has unsaved changes. Close without saving?`,
            confirmLabel: 'Close Without Saving',
            danger: true,
        });
        if (!ok) return;
    }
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
        const dirtyDot = t.isDirty ? `<span class="ws-tab-dirty" title="Unsaved changes"></span>` : '';
        return `
            <div class="ws-tab ${active}" onclick="switchWorkspaceTab('${t.id}')" title="${escapeHtml(t.workspacePath || t.title)}">
                <span class="ws-tab-icon">${icon}</span>
                <span class="ws-tab-title">${escapeHtml(t.title)}</span>
                ${dirtyDot}
                ${workspaceTabs.length > 1 ? `<button type="button" class="ws-tab-close" onclick="closeWorkspaceTab('${t.id}', event)" aria-label="Close tab">${CF_SVG_ICONS.close}</button>` : ''}
            </div>
        `;
    }).join('');
}

function showNotebookCanvasView() {
    if (activeFileCodeMirror) {
        try { activeFileCodeMirror.toTextArea(); } catch {}
        activeFileCodeMirror = null;
    }
    document.getElementById('notebook-sheet-wrapper')?.classList.remove('hidden');
    document.getElementById('file-viewer-pane')?.classList.add('hidden');
}

window._csvPreviewStore = window._csvPreviewStore || {};
window._csvPreviewSeq = window._csvPreviewSeq || 0;

function _parseDelimitedLine(line, delimiter = ',') {
    const out = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
            if (inQuotes && line[i + 1] === '"') {
                cur += '"';
                i++;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (ch === delimiter && !inQuotes) {
            out.push(cur.trim());
            cur = '';
        } else {
            cur += ch;
        }
    }
    out.push(cur.trim());
    return out;
}

function renderCsvPreviewPage(previewId, page) {
    const entry = window._csvPreviewStore && window._csvPreviewStore[previewId];
    if (!entry) return '';
    return renderCsvTableHtml(entry.csvText, page, entry.meta, previewId);
}

function renderCsvTableHtml(csvText, page = 0, meta = null, existingId = null) {
    const previewId = existingId || `csvprev_${++window._csvPreviewSeq}`;
    window._csvPreviewStore[previewId] = { csvText, meta };
    const delim = meta && meta.ext === '.tsv' ? '\t' : ',';
    const trimmed = String(csvText || '').trim();
    if (!trimmed) return '<div class="sidebar-empty">Empty CSV</div>';
    const lines = trimmed.split(/\r?\n/);
    const pageSize = 100;
    const totalPages = Math.max(1, Math.ceil(Math.max(0, lines.length - 1) / pageSize));
    page = Math.min(Math.max(0, page), totalPages - 1);
    const headers = _parseDelimitedLine(lines[0], delim);
    const rows = lines.slice(1 + page * pageSize, 1 + (page + 1) * pageSize).map(l => _parseDelimitedLine(l, delim));
    const summary = meta && meta.csvSummary ? meta.csvSummary : null;
    const totalRows = summary ? summary.totalRows : Math.max(0, lines.length - 1);
    const columnCount = summary ? summary.columnCount : headers.length;
    const statsHtml = summary ? summary.columns.map(c => `<span class="var-type">${escapeHtml(c.name)}: nulls ${c.nullCount}${c.min !== null ? `, min ${c.min}, max ${c.max}` : ''}</span>`).join(' ') : '';
    const headerStrip = `<div class="csv-summary-strip">${totalRows} rows &middot; ${columnCount} columns${meta && meta.size != null ? ` &middot; ${escapeHtml(formatFileSize(meta.size))}` : ''}${meta && meta.truncated ? ' &middot; <strong>Truncated preview</strong>' : ''}<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px;">${statsHtml}</div></div>`;
    const pidArg = escapeHtml(JSON.stringify(previewId));
    const pager = `<div class="csv-pager"><button type="button" class="mini-btn" ${page <= 0 ? 'disabled' : ''} onclick="this.closest('.csv-table-wrap').outerHTML = renderCsvPreviewPage(${pidArg}, ${page - 1})">Previous</button> Page ${page + 1} of ${totalPages} <button type="button" class="mini-btn" ${page >= totalPages - 1 ? 'disabled' : ''} onclick="this.closest('.csv-table-wrap').outerHTML = renderCsvPreviewPage(${pidArg}, ${page + 1})">Next</button></div>`;
    return `
        <div class="csv-table-wrap">
            ${headerStrip}${pager}<table class="csv-table">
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
    if (tab.ext === '.csv' || tab.ext === '.tsv') {
        return renderCsvTableHtml(tab.content || '', 0, tab);
    }
    if (tab.ext === '.json' && isSplit) {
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

function detectCodeMirrorModeForExt(ext) {
    const e = (ext || '').toLowerCase();
    if (e === '.py') return 'python';
    if (e === '.md' || e === '.markdown') return 'markdown';
    if (e === '.json') return { name: 'javascript', json: true };
    if (e === '.js' || e === '.ts' || e === '.mjs' || e === '.cjs') return 'javascript';
    if (e === '.css') return 'css';
    if (e === '.yml' || e === '.yaml') return 'yaml';
    if (e === '.sh' || e === '.bash' || e === '.zsh' || e === '.ps1') return 'shell';
    return null;
}

function renderFileViewerInMain(tab) {
    if (activeFileCodeMirror) {
        try { activeFileCodeMirror.toTextArea(); } catch {}
        activeFileCodeMirror = null;
    }
    document.getElementById('notebook-sheet-wrapper')?.classList.add('hidden');
    const pane = document.getElementById('file-viewer-pane');
    if (!pane) return;
    pane.classList.remove('hidden');
    pane.innerHTML = renderFileViewerMarkup(tab, false);

    const textarea = pane.querySelector('#file-viewer-textarea');
    if (textarea && typeof CodeMirror !== 'undefined') {
        const cm = CodeMirror.fromTextArea(textarea, {
            mode: detectCodeMirrorModeForExt(tab.ext),
            theme: 'cf-theme',
            lineNumbers: true,
            indentUnit: 4,
            tabSize: 4,
            indentWithTabs: false,
            matchBrackets: true,
            autoCloseBrackets: true,
            extraKeys: {
                'Ctrl-S': () => saveActiveNotebookToWorkspace(),
                'Cmd-S': () => saveActiveNotebookToWorkspace(),
                'Tab': (instance) => {
                    if (instance.somethingSelected()) instance.indentSelection('add');
                    else instance.replaceSelection('    ', 'end');
                },
            },
        });
        cm.on('change', () => {
            tab.content = cm.getValue();
            if (!tab.isDirty) {
                tab.isDirty = true;
                renderTabBar();
            }
        });
        activeFileCodeMirror = cm;
        setTimeout(() => cm.refresh(), 20);
    }
}

async function openQuickOpenModal() {
    let allFiles = [];
    let selectedIdx = 0;
    const modal = openWorkbenchModal({
        id: 'wb-quick-open-modal',
        title: 'Quick Open File',
        subtitle: 'Search files across workspace (Ctrl+P)',
        bodyHtml: `
            <input type="text" id="wb-qo-input" class="cloud-input" placeholder="Type filename or path…" autocomplete="off" />
            <div id="wb-qo-list" class="wb-picker-list">Loading files…</div>
        `,
    });

    const inputEl = modal.querySelector('#wb-qo-input');
    const listEl = modal.querySelector('#wb-qo-list');

    function renderMatches() {
        if (!allFiles.length) {
            listEl.innerHTML = '<div class="sidebar-empty">No matching files in workspace.</div>';
            return;
        }
        selectedIdx = Math.max(0, Math.min(allFiles.length - 1, selectedIdx));
        listEl.innerHTML = allFiles.map((f, idx) => {
            const icon = f.ext === '.ipynb' ? CF_SVG_ICONS.notebook : (f.ext === '.py' ? CF_SVG_ICONS.python : CF_SVG_ICONS.file);
            return `
                <button type="button" class="wb-picker-row ${idx === selectedIdx ? 'active' : ''}" data-idx="${idx}">
                    <span class="file-icon">${icon}</span>
                    <span class="qo-name">${escapeHtml(f.name)}</span>
                    <span class="qo-path">${escapeHtml(f.path)}</span>
                </button>
            `;
        }).join('');
        listEl.querySelectorAll('.wb-picker-row').forEach((btn) => {
            btn.addEventListener('click', () => {
                const picked = allFiles[Number(btn.dataset.idx)];
                if (picked) {
                    closeWorkbenchModal('wb-quick-open-modal');
                    openWorkspaceFile(picked.path);
                }
            });
        });
    }

    async function fetchMatches(q) {
        try {
            const res = await fetch(`/api/files/search?q=${encodeURIComponent(q || '')}&limit=60`);
            const data = await res.json();
            allFiles = data.files || [];
            selectedIdx = 0;
            renderMatches();
        } catch {
            listEl.innerHTML = '<div class="sidebar-empty">Failed to search workspace.</div>';
        }
    }

    inputEl.addEventListener('input', () => fetchMatches(inputEl.value));
    inputEl.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            selectedIdx = Math.min(allFiles.length - 1, selectedIdx + 1);
            renderMatches();
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            selectedIdx = Math.max(0, selectedIdx - 1);
            renderMatches();
        } else if (e.key === 'Enter' && allFiles[selectedIdx]) {
            e.preventDefault();
            const picked = allFiles[selectedIdx];
            closeWorkbenchModal('wb-quick-open-modal');
            openWorkspaceFile(picked.path);
        }
    });

    inputEl.focus();
    await fetchMatches('');
}

function openShortcutsModal() {
    const groups = [
        {
            title: 'Execution & Cluster',
            items: [
                ['Shift + Enter', 'Run cell and advance to next'],
                ['Ctrl + Enter', 'Run cell in place'],
                ['Ctrl + . / Ctrl + ,', 'Cycle cell execution target (Local / Auto / Worker)'],
                ['I, I (Command)', 'Interrupt active cell / task'],
                ['0, 0 (Command)', 'Restart kernel'],
            ],
        },
        {
            title: 'Cells & Navigation (Command Mode — Press Esc)',
            items: [
                ['A / B', 'Insert Code cell above / below'],
                ['M / Y / R', 'Convert cell to Markdown / Code / Raw'],
                ['D, D', 'Delete active cell'],
                ['Z / Shift + Z', 'Undo / Redo cell action'],
                ['X / C / V', 'Cut / Copy / Paste cell'],
                ['Shift + M', 'Merge cell with below or merge selected'],
                ['Ctrl + Shift + -', 'Split cell at cursor'],
                ['J / K or ↑ / ↓', 'Move focus down / up'],
                ['L / O', 'Toggle line numbers / Collapse cell output'],
            ],
        },
        {
            title: 'Workbench & Editing',
            items: [
                ['Ctrl + S', 'Save to open workspace file (or download)'],
                ['Ctrl + P', 'Quick Open file in workspace'],
                ['Ctrl + Shift + P', 'Open Command Palette'],
                ['Ctrl + F / Ctrl + H', 'Find / Find & Replace in notebook'],
                ['Ctrl + B', 'Toggle Left Sidebar'],
                ['Ctrl + `', 'Toggle Integrated Terminal'],
                ['Tab / Shift + Tab', 'Autocomplete / Inspect object docs'],
                ['? (Command)', 'Show this Keyboard Shortcuts reference'],
            ],
        },
    ];

    const bodyHtml = groups.map(g => `
        <div class="shortcuts-group">
            <div class="shortcuts-group-title">${escapeHtml(g.title)}</div>
            ${g.items.map(([k, desc]) => `
                <div class="shortcut-row">
                    <span>${escapeHtml(desc)}</span>
                    <kbd>${escapeHtml(k)}</kbd>
                </div>
            `).join('')}
        </div>
    `).join('');

    openWorkbenchModal({
        id: 'wb-shortcuts-modal',
        title: 'Keyboard Shortcuts',
        subtitle: 'Press Esc for Command Mode, Enter for Edit Mode',
        bodyHtml: `<div class="shortcuts-list">${bodyHtml}</div>`,
        footerHtml: `<button type="button" class="worker-run-btn" onclick="closeWorkbenchModal('wb-shortcuts-modal')">Close</button>`,
    });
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
            size: data.size,
            truncated: data.truncated,
            csvSummary: data.csvSummary,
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
            // Render print view in an isolated blob document without window.opener access
            const blob = new Blob([data.content], { type: 'text/html;charset=utf-8' });
            const printUrl = URL.createObjectURL(blob);
            const win = window.open(printUrl, '_blank', 'noopener,noreferrer');
            setTimeout(() => URL.revokeObjectURL(printUrl), 60000);
            if (win) {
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

function updateTerminalPrompt(cwd) {
    if (!cwd) return;
    terminalCwd = cwd;
    const promptEl = document.getElementById('terminal-prompt-cwd');
    if (promptEl) promptEl.textContent = terminalCwd;
    const inputPromptEl = document.getElementById('terminal-input-prompt');
    if (inputPromptEl) {
        const parts = terminalCwd.replace(/\\/g, '/').split('/').filter(Boolean);
        const shortCwd = parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : terminalCwd;
        inputPromptEl.textContent = `${shortCwd} $`;
        inputPromptEl.title = terminalCwd;
    }
}

async function fetchTerminalCwd() {
    try {
        const res = await fetch('/api/terminal/cwd');
        const data = await res.json();
        if (data.cwd) updateTerminalPrompt(data.cwd);
    } catch {}
}

async function resetTerminalToWorkspaceRoot() {
    try {
        const res = await fetch('/api/terminal/cd', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: '' }),
        });
        const data = await res.json();
        if (data.cwd) {
            updateTerminalPrompt(data.cwd);
            showToast(`Terminal cd → ${data.cwd}`, 'info');
        }
    } catch {}
}

async function syncTerminalToWorkspaceFolder() {
    try {
        const res = await fetch('/api/terminal/cd', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: currentWorkspacePath || '' }),
        });
        const data = await res.json();
        if (data.cwd) {
            updateTerminalPrompt(data.cwd);
            if (!terminalOpen) toggleTerminalDrawer(true);
            showToast(`Terminal cd → ${data.cwd}`, 'info');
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
        } else if (e.key === 'Tab') {
            e.preventDefault();
            try {
                const res = await fetch('/api/terminal/complete', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ line: input.value }),
                });
                const data = await res.json();
                if (typeof data.line === 'string') {
                    input.value = data.line;
                }
                if (Array.isArray(data.matches) && data.matches.length > 1) {
                    const out = document.getElementById('terminal-output');
                    if (out) {
                        const hint = document.createElement('div');
                        hint.className = 'term-entry';
                        hint.innerHTML = `<pre class="term-res term-muted">${escapeHtml(data.matches.join('  '))}</pre>`;
                        out.appendChild(hint);
                        out.scrollTop = out.scrollHeight;
                    }
                }
            } catch {}
        } else if (e.ctrlKey && e.key.toLowerCase() === 'l') {
            e.preventDefault();
            clearTerminalOutput();
        } else if (e.ctrlKey && e.key.toLowerCase() === 'c' && input.selectionStart === input.selectionEnd) {
            e.preventDefault();
            await interruptTerminalCommand();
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
        if (data.cwd) updateTerminalPrompt(data.cwd);
        const combined = (data.stdout || '') + (data.stderr || '');
        const pre = entry.querySelector('.term-res');
        if (pre) {
            const firstWord = cmd.trim().split(/\s+/)[0].toLowerCase();
            if (combined) {
                pre.innerHTML = ansiToHtml(combined);
            } else if (data.exitCode === 0 && (firstWord === 'ls' || firstWord === 'dir' || firstWord === 'll' || firstWord === 'la')) {
                pre.innerHTML = '<span class="term-muted">(empty directory)</span>';
            } else if (data.exitCode === 0) {
                pre.innerHTML = '';
            } else {
                pre.textContent = `Exited with code ${data.exitCode}`;
            }
            if (data.exitCode !== 0) pre.classList.add('term-err');
        }
        if (sidebarOpen && activeSidebarPanel === 'files') {
            refreshFileBrowser(currentWorkspacePath);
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
    let selectedPath = '';
    try {
        const curRes = await fetch('/api/workspace/root');
        const curData = await curRes.json();
        selectedPath = curData.root || '';
    } catch {}

    const modal = openWorkbenchModal({
        id: 'wb-folder-browser-modal',
        title: 'Open Workspace Folder',
        subtitle: 'Browse and select a folder on this machine',
        bodyHtml: `
            <div class="wb-quick-roots" id="wb-fs-roots"></div>
            <div class="wb-fs-nav">
                <button type="button" class="mini-btn" id="wb-fs-up" title="Parent folder">Up</button>
                <div class="wb-fs-current" id="wb-fs-current" title=""></div>
            </div>
            <div class="wb-picker-list" id="wb-fs-list">Loading folders…</div>
        `,
        footerHtml: `
            <button type="button" class="worker-secondary-btn" onclick="closeWorkbenchModal('wb-folder-browser-modal')">Cancel</button>
            <button type="button" class="worker-run-btn" id="wb-fs-open-btn">Open Folder</button>
        `,
    });

    async function loadHostDir(target) {
        const listEl = modal.querySelector('#wb-fs-list');
        const curEl = modal.querySelector('#wb-fs-current');
        const rootsEl = modal.querySelector('#wb-fs-roots');
        const upBtn = modal.querySelector('#wb-fs-up');
        try {
            const res = await fetch(`/api/fs/browse?path=${encodeURIComponent(target || '')}`);
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Cannot read directory');

            selectedPath = data.current;
            curEl.textContent = selectedPath;
            curEl.title = selectedPath;
            upBtn.disabled = !data.parent;
            upBtn.onclick = () => data.parent && loadHostDir(data.parent);

            if (rootsEl && !rootsEl.dataset.seeded) {
                rootsEl.dataset.seeded = '1';
                rootsEl.innerHTML = (data.roots || []).map((r) => `
                    <button type="button" class="mini-btn" data-root="${escapeHtml(r.path)}">${escapeHtml(r.label)}</button>
                `).join('');
                rootsEl.querySelectorAll('button').forEach((b) => {
                    b.addEventListener('click', () => loadHostDir(b.dataset.root));
                });
            }

            const dirs = data.directories || [];
            listEl.innerHTML = dirs.length
                ? dirs.map((d) => `
                    <button type="button" class="wb-picker-row" data-path="${escapeHtml(d.path)}">
                        <span class="file-icon">${CF_SVG_ICONS.folder}</span>
                        <span>${escapeHtml(d.name)}</span>
                    </button>
                `).join('')
                : '<div class="sidebar-empty">No subfolders inside this directory.</div>';
            listEl.querySelectorAll('.wb-picker-row').forEach((btn) => {
                btn.addEventListener('click', () => loadHostDir(btn.dataset.path));
            });
        } catch (err) {
            listEl.innerHTML = `<div class="sidebar-empty">${escapeHtml(err.message)}</div>`;
        }
    }

    await loadHostDir(selectedPath);

    modal.querySelector('#wb-fs-open-btn')?.addEventListener('click', async () => {
        if (!selectedPath) return;
        try {
            const res = await fetch('/api/workspace/root', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ path: selectedPath }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Could not switch workspace folder');

            closeWorkbenchModal('wb-folder-browser-modal');
            currentWorkspacePath = '';
            updateTerminalPrompt(data.cwd || data.root);
            showToast(`Workspace switched to ${data.root}`, 'success');
            if (sidebarOpen && activeSidebarPanel === 'files') refreshFileBrowser('');
        } catch (err) {
            showToast(err.message, 'error');
        }
    });
}

async function actionShutdownServer() {
    const ok = await showWorkbenchConfirm({
        title: 'Shut Down Server',
        message: 'Shut down the local ComputeFabric Notebook & CommServer? Unsaved edits stay buffered in your browser tab.',
        confirmLabel: 'Shut Down',
        danger: true,
    });
    if (!ok) return;
    try {
        await fetch('/api/app/shutdown', { method: 'POST' });
        showToast('ComputeFabric server shutting down… You can close this tab.', 'info');
    } catch {
        showToast('Server stopped.', 'info');
    }
}

// ── Experiments & Metrics Sidebar + Inline SVG Sparklines ──────────────────

async function refreshExperimentsSidebar() {
    const listEl = document.getElementById('experiments-list');
    const filterEl = document.getElementById('experiments-filter-select');
    if (!listEl) return;
    const selectedExp = filterEl ? filterEl.value : '';
    try {
        const [expRes, runsRes] = await Promise.all([
            fetch('/api/experiments'),
            fetch(`/api/runs${selectedExp ? `?experiment=${encodeURIComponent(selectedExp)}` : ''}`),
        ]);
        const expData = await expRes.json();
        const runsData = await runsRes.json();

        if (filterEl && Array.isArray(expData.experiments)) {
            const opts = ['<option value="">All Experiments</option>'].concat(
                expData.experiments.map(e =>
                    `<option value="${escapeHtml(e.id)}"${e.id === selectedExp ? ' selected' : ''}>${escapeHtml(e.name)} (${Number(e.runCount || 0)})</option>`
                )
            );
            filterEl.innerHTML = opts.join('');
        }

        const runs = runsData.runs || [];
        if (runs.length === 0) {
            listEl.innerHTML = '<div class="sidebar-empty">No experiment runs yet. Use <code>with cf.start_run("my-exp"): cf.log_metric("loss", 0.1)</code> in any cell.</div>';
            return;
        }

        listEl.innerHTML = runs.map(r => {
            const jsId = typeof cfJsArg === 'function' ? cfJsArg(r.id) : escapeHtml(JSON.stringify(String(r.id)));
            const metricEntries = Object.entries(r.metrics || {}).slice(0, 4);
            const paramEntries = Object.entries(r.params || {}).slice(0, 4);
            const statusColor = r.status === 'finished' ? '#16a34a' : r.status === 'failed' ? '#dc2626' : '#2563eb';
            const metricChips = metricEntries.map(([k, v]) =>
                `<span class="var-type" title="${escapeHtml(k)}">${escapeHtml(k)}: ${escapeHtml(Number(v).toFixed(4))}</span>`
            ).join(' ');
            const paramLine = paramEntries.map(([k, v]) => `${escapeHtml(k)}=${escapeHtml(v)}`).join(', ');
            const sparkSvg = _buildRunMetricSparklineSvg(r.metricHistory || {});
            return `
                <div class="var-row var-row-clickable" onclick="openExperimentRunInSplit(${jsId})" title="Click to inspect run & metric curves">
                    <div class="var-row-head">
                        <span class="var-name">${escapeHtml(r.name || r.id)}</span>
                        <span class="var-type" style="color:${statusColor};">${escapeHtml(r.status)}</span>
                        <button type="button" class="mini-icon-btn danger" onclick="event.stopPropagation(); deleteExperimentRun(${jsId})" title="Delete run">&times;</button>
                    </div>
                    <div class="var-preview">${escapeHtml(r.experimentName || 'default')} &middot; ${escapeHtml(r.nodeId || 'head')}</div>
                    ${paramLine ? `<div class="var-preview" style="font-size:11px;opacity:0.85;">${paramLine}</div>` : ''}
                    ${metricChips ? `<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px;">${metricChips}</div>` : ''}
                    ${sparkSvg}
                </div>
            `;
        }).join('');
    } catch {
        listEl.innerHTML = '<div class="sidebar-empty">Could not load experiments.</div>';
    }
}

function _buildRunMetricSparklineSvg(history) {
    const keys = Object.keys(history || {});
    if (!keys.length) return '';
    const pts = history[keys[0]] || [];
    if (pts.length < 2) return '';
    const vals = pts.map(p => Number(p.value));
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = max - min || 1;
    const w = 180;
    const h = 28;
    const coords = pts.map((p, i) => {
        const x = (i / Math.max(1, pts.length - 1)) * w;
        const y = h - 3 - ((Number(p.value) - min) / span) * (h - 6);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
    return `<svg width="100%" height="${h}" viewBox="0 0 ${w} ${h}" style="margin-top:4px;display:block;"><polyline fill="none" stroke="var(--accent, #2563eb)" stroke-width="1.6" points="${coords}"/></svg>`;
}

async function copyArtifactRef(sha256) {
    const snippet = `cf.get_blob(${JSON.stringify(String(sha256 || ""))})`;
    try {
        await navigator.clipboard.writeText(snippet);
        showToast(`Copied ${snippet}`, 'success');
    } catch {
        showToast(`Copy failed: ${snippet}`, 'error');
    }
}

async function openExperimentRunInSplit(runId) {
    try {
        const res = await fetch(`/api/runs/${encodeURIComponent(runId)}`);
        const data = await res.json();
        if (!res.ok || !data.run) throw new Error(data.error || 'Run not found');
        const r = data.run;
        const paramsHtml = Object.entries(r.params || {}).map(([k, v]) =>
            `<tr><td><code>${escapeHtml(k)}</code></td><td>${escapeHtml(JSON.stringify(v))}</td></tr>`
        ).join('') || '<tr><td colspan="2" class="sidebar-empty">No params logged</td></tr>';
        const metricsHtml = Object.entries(r.metricHistory || {}).map(([k, pts]) => {
            const latest = pts.length ? pts[pts.length - 1].value : '';
            return `<div style="margin-bottom:10px;"><strong>${escapeHtml(k)}</strong> (latest: <code>${escapeHtml(latest)}</code>, ${pts.length} pts)${_buildRunMetricSparklineSvg({ [k]: pts })}</div>`;
        }).join('') || '<div class="sidebar-empty">No metrics logged</div>';

        const artifacts = Array.isArray(r.artifacts) ? r.artifacts : [];
        const artifactsHtml = artifacts.length
            ? artifacts.map(a => {
                const sz = a.sizeBytes >= 1048576
                    ? `${(a.sizeBytes / 1048576).toFixed(2)} MB`
                    : `${Math.max(1, Math.round((a.sizeBytes || 0) / 1024))} KB`;
                const dlUrl = `/api/blobs/${encodeURIComponent(a.sha256)}`;
                const extMatch = String(a.name || '').match(/\.([A-Za-z0-9]+)$/);
                const fileType = extMatch ? extMatch[1].toUpperCase() : 'BIN';
                const jsSha = escapeHtml(JSON.stringify(String(a.sha256 || '')));
                return `
                    <tr>
                        <td><code>${escapeHtml(a.name || a.sha256.slice(0, 12))}</code> <span class="artifact-type-badge">${escapeHtml(fileType)}</span></td>
                        <td class="tabular">${escapeHtml(sz)}</td>
                        <td><code title="${escapeHtml(a.sha256)}">${escapeHtml(String(a.sha256 || '').slice(0, 12))}</code></td>
                        <td><a class="mini-btn" href="${dlUrl}" download="${escapeHtml(a.name || 'artifact.bin')}" style="text-decoration:none;">Download</a> <button type="button" class="mini-btn" onclick="copyArtifactRef(${jsSha})" title="Copy cf.get_blob reference">${CF_SVG_ICONS.copy} Copy Ref</button></td>
                    </tr>
                `;
            }).join('')
            : '<tr><td colspan="4" class="sidebar-empty">No artifacts logged (use <code>cf.log_artifact(path)</code>)</td></tr>';

        const pane = document.getElementById('split-pane-right');
        if (pane) {
            splitPaneOpen = true;
            pane.classList.remove('hidden');
            pane.innerHTML = `
                <div class="split-pane-header">
                    <span>Run: <strong>${escapeHtml(r.name)}</strong> (${escapeHtml(r.experimentName)})</span>
                    <button type="button" class="mini-icon-btn" onclick="toggleSplitPane()" title="Close Split Pane">${CF_SVG_ICONS.close}</button>
                </div>
                <div class="split-pane-body" style="padding:14px;overflow:auto;">
                    <div style="margin-bottom:12px;">Status: <strong>${escapeHtml(r.status)}</strong> &middot; Node: <code>${escapeHtml(r.nodeId)}</code></div>
                    <h4 style="margin:8px 0 4px;">Parameters</h4>
                    <table style="width:100%;border-collapse:collapse;font-size:12px;margin-bottom:14px;">${paramsHtml}</table>
                    <h4 style="margin:8px 0 4px;">Metrics</h4>
                    ${metricsHtml}
                    <h4 style="margin:12px 0 4px;">Artifacts</h4>
                    <table style="width:100%;border-collapse:collapse;font-size:12px;">
                        <tbody>${artifactsHtml}</tbody>
                    </table>
                </div>
            `;
        }
    } catch (err) {
        showToast(err.message, 'error');
    }
}

async function deleteExperimentRun(runId) {
    try {
        const res = await fetch(`/api/runs/${encodeURIComponent(runId)}`, { method: 'DELETE' });
        if (!res.ok) throw new Error('Failed to delete run');
        showToast('Deleted experiment run', 'success');
        refreshExperimentsSidebar();
    } catch (err) {
        showToast(err.message, 'error');
    }
}

function exportExperimentsCsv() {
    const filterEl = document.getElementById('experiments-filter-select');
    const expId = (filterEl && filterEl.value) ? filterEl.value : 'all';
    window.location.href = `/api/experiments/${encodeURIComponent(expId)}/export?format=csv`;
}

function exportExperimentsMlflowJson() {
    const filterEl = document.getElementById('experiments-filter-select');
    const expId = (filterEl && filterEl.value) ? filterEl.value : 'all';
    window.location.href = `/api/experiments/${encodeURIComponent(expId)}/export?format=mlflow_json`;
}

async function openExperimentComparisonSplit() {
    const filterEl = document.getElementById('experiments-filter-select');
    const selectedExp = filterEl ? filterEl.value : '';
    try {
        const res = await fetch(`/api/runs${selectedExp ? `?experiment=${encodeURIComponent(selectedExp)}` : ''}`);
        const data = await res.json();
        const runs = (data.runs || []).slice(0, 8);
        if (runs.length === 0) {
            showToast('No experiment runs to compare yet', 'info');
            return;
        }

        const palette = ['#2563eb', '#16a34a', '#dc2626', '#9333ea', '#ea580c', '#0891b2', '#ca8a04', '#db2777'];
        const allMetricKeys = Array.from(new Set(runs.flatMap(r => Object.keys(r.metricHistory || {}))));
        const allParamKeys = Array.from(new Set(runs.flatMap(r => Object.keys(r.params || {})))).sort();

        const chartsHtml = allMetricKeys.map(mKey => {
            const series = runs
                .map((r, idx) => ({ name: r.name || r.id, color: palette[idx % palette.length], pts: (r.metricHistory || {})[mKey] || [] }))
                .filter(s => s.pts.length >= 2);
            if (!series.length) return '';
            const allVals = series.flatMap(s => s.pts.map(p => Number(p.value)));
            const allSteps = series.flatMap(s => s.pts.map(p => Number(p.step)));
            const minV = Math.min(...allVals);
            const maxV = Math.max(...allVals);
            const spanV = maxV - minV || 1;
            const minS = Math.min(...allSteps);
            const maxS = Math.max(...allSteps);
            const spanS = maxS - minS || 1;
            const w = 360;
            const h = 110;
            const linesSvg = series.map(s => {
                const coords = s.pts.map(p => {
                    const x = 8 + ((Number(p.step) - minS) / spanS) * (w - 16);
                    const y = h - 8 - ((Number(p.value) - minV) / spanV) * (h - 16);
                    return `${x.toFixed(1)},${y.toFixed(1)}`;
                }).join(' ');
                return `<polyline fill="none" stroke="${s.color}" stroke-width="2" points="${coords}"/>`;
            }).join('');
            const legend = series.map(s =>
                `<span style="display:inline-flex;align-items:center;gap:4px;margin-right:10px;font-size:11px;"><span style="width:8px;height:8px;border-radius:50%;background:${s.color};display:inline-block;"></span>${escapeHtml(s.name)}</span>`
            ).join('');
            return `
                <div style="margin-bottom:16px;padding:10px;border:1px solid var(--border-color, #e5e7eb);border-radius:8px;">
                    <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:6px;">
                        <strong>${escapeHtml(mKey)}</strong>
                        <span style="opacity:0.7;">range: ${escapeHtml(minV.toFixed(4))} – ${escapeHtml(maxV.toFixed(4))}</span>
                    </div>
                    <svg width="100%" height="${h}" viewBox="0 0 ${w} ${h}" style="display:block;background:var(--bg-subtle, rgba(0,0,0,0.02));border-radius:4px;">${linesSvg}</svg>
                    <div style="margin-top:6px;display:flex;flex-wrap:wrap;">${legend}</div>
                </div>
            `;
        }).join('');

        const headerCols = [
            'Run',
            'Status',
            ...allParamKeys.map(k => `p:${k}`),
            ...allMetricKeys.map(k => `m:${k}`),
        ].map(h => `<th style="text-align:left;padding:5px 8px;border-bottom:1px solid var(--border-color, #e5e7eb);">${escapeHtml(h)}</th>`).join('');

        const tableRows = runs.map((r, idx) => {
            const color = palette[idx % palette.length];
            const cells = [
                `<span style="display:inline-flex;align-items:center;gap:5px;"><span style="width:8px;height:8px;border-radius:50%;background:${color};display:inline-block;"></span>${escapeHtml(r.name || r.id)}</span>`,
                escapeHtml(r.status),
                ...allParamKeys.map(k => escapeHtml(r.params?.[k] ?? '—')),
                ...allMetricKeys.map(k => r.metrics?.[k] !== undefined ? escapeHtml(Number(r.metrics[k]).toFixed(4)) : '—'),
            ].map(c => `<td style="padding:5px 8px;border-bottom:1px solid var(--border-color, #eee);">${c}</td>`).join('');
            return `<tr>${cells}</tr>`;
        }).join('');

        const pane = document.getElementById('split-pane-right');
        if (pane) {
            splitPaneOpen = true;
            pane.classList.remove('hidden');
            pane.innerHTML = `
                <div class="split-pane-header">
                    <span><strong>Experiment Comparison</strong> (${runs.length} runs)</span>
                    <div style="display:flex;gap:6px;align-items:center;">
                        <button type="button" class="mini-btn" onclick="exportExperimentsCsv()" title="Export CSV">CSV</button>
                        <button type="button" class="mini-btn" onclick="exportExperimentsMlflowJson()" title="Export MLflow JSON">MLflow JSON</button>
                        <button type="button" class="mini-icon-btn" onclick="toggleSplitPane()" title="Close Split Pane">${CF_SVG_ICONS.close}</button>
                    </div>
                </div>
                <div class="split-pane-body" style="padding:14px;overflow:auto;">
                    ${chartsHtml || '<div class="sidebar-empty">Log 2+ steps per metric to plot comparison curves.</div>'}
                    <h4 style="margin:10px 0 6px;">Run Summary Table</h4>
                    <div style="overflow:auto;">
                        <table style="width:100%;border-collapse:collapse;font-size:12px;">
                            <thead><tr>${headerCols}</tr></thead>
                            <tbody>${tableRows}</tbody>
                        </table>
                    </div>
                </div>
            `;
        }
    } catch (err) {
        showToast(err.message || 'Comparison failed', 'error');
    }
}
