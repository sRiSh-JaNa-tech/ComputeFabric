/**
 * State Management & UI Controller for ComputeFabric Notebook
 */

let cells = [];
let activeCellId = null;
let clipboardCell = null;
let cellCounter = 0;
let execCounter = 0;
let isDarkTheme = true;
let availableAgents = [];
let commServerWs = null;
let selectedCells = new Set();
let lastSelectedCellId = null;
let currentFileHandle = null;
let currentFilename = 'Untitled.ipynb';
let lineNumbersEnabled = localStorage.getItem('computefabric_line_numbers') === 'true';
let _knownOnlineNodeIds = null;

const PLAY_ICON_SVG = `<svg class="icon-xs" viewBox="0 0 24 24" fill="currentColor"><path d="M6 4l14 8-14 8V4z"/></svg>`;
const STOP_ICON_SVG = `<svg class="icon-xs" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>`;
const SPINNER_ICON_SVG = `<svg class="icon-xs spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 2a10 10 0 0 1 10 10"/></svg>`;

// 1. Initialization
document.addEventListener('DOMContentLoaded', () => {
    initTheme();
    setupMenus();
    setupFilenameInput();
    logAction('Notebook environment initialized');

    if (!loadBuffer()) {
        addCell();
    }
    updateStatusUI();
    setupKeyboardShortcuts();
    if (typeof initJupyterKeyboardShortcuts === 'function') initJupyterKeyboardShortcuts();
    if (typeof initWorkbench === 'function') initWorkbench();
    pollAgents();
    connectCommServer();
    setInterval(pollAgents, 10000);
});

// ── Theme & Menus ──────────────────────────────────────────────────────────

function initTheme() {
    const saved = localStorage.getItem('computefabric_theme');
    isDarkTheme = saved !== 'light';
    applyTheme();
}

function applyTheme() {
    const scrollArea = document.getElementById('main-scroll-area');
    const prevScroll = scrollArea ? scrollArea.scrollTop : 0;

    document.documentElement.setAttribute('data-theme', isDarkTheme ? 'dark' : 'light');
    const sun = document.getElementById('theme-icon-sun');
    const moon = document.getElementById('theme-icon-moon');
    if (sun && moon) {
        sun.classList.toggle('hidden', !isDarkTheme);
        moon.classList.toggle('hidden', isDarkTheme);
    }
    for (const cell of cells) {
        if (cell.editor) {
            cell.editor.setOption('theme', 'cf-theme');
            cell.editor.refresh();
        }
    }
    if (scrollArea) {
        requestAnimationFrame(() => { scrollArea.scrollTop = prevScroll; });
    }
}

function toggleTheme() {
    isDarkTheme = !isDarkTheme;
    localStorage.setItem('computefabric_theme', isDarkTheme ? 'dark' : 'light');
    applyTheme();
    logAction(`Theme switched to ${isDarkTheme ? 'Dark' : 'Light'}`);
}

function setupMenus() {
    const dropdowns = Array.from(document.querySelectorAll('.menu-dropdown'));

    const closeAllMenus = () => {
        dropdowns.forEach(d => d.classList.remove('open'));
    };

    dropdowns.forEach(dropdown => {
        const trigger = dropdown.querySelector('.menu-trigger');
        if (!trigger) return;

        trigger.addEventListener('click', (e) => {
            e.stopPropagation();
            const isOpen = dropdown.classList.contains('open');
            closeAllMenus();
            if (!isOpen) dropdown.classList.add('open');
        });

        dropdown.addEventListener('mouseenter', () => {
            const anyOpen = dropdowns.some(d => d.classList.contains('open'));
            if (anyOpen && !dropdown.classList.contains('open')) {
                closeAllMenus();
                dropdown.classList.add('open');
            }
        });

        dropdown.querySelectorAll('.menu-item').forEach(item => {
            item.addEventListener('click', () => closeAllMenus());
        });
    });

    document.addEventListener('click', closeAllMenus);
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeAllMenus();
    });
}

function sizeFilenameInput(input) {
    if (!input) return;
    const len = (input.value || 'Untitled.ipynb').length;
    input.style.width = `${Math.min(34, Math.max(9, len + 1.5))}ch`;
}

function setupFilenameInput() {
    const input = document.getElementById('notebook-filename');
    if (!input) return;

    sizeFilenameInput(input);
    input.addEventListener('input', () => sizeFilenameInput(input));

    const commit = () => {
        let name = input.value.trim() || 'Untitled.ipynb';
        if (!name.toLowerCase().endsWith('.ipynb') && !name.toLowerCase().endsWith('.py')) {
            name += '.ipynb';
        }
        currentFilename = name;
        input.value = name;
        sizeFilenameInput(input);
        document.title = `${name} — ComputeFabric`;
        saveBuffer();
    };

    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            input.blur();
        }
    });
}

// 2. Cell DOM Operations

function cellTypeShortLabel(type) {
    if (type === 'markdown') return 'MD';
    if (type === 'raw') return 'RAW';
    return 'PY';
}

function generateCellHtml(id, type = 'code') {
    const isCode = type === 'code';
    return `
        <div class="cell-container ${type === 'markdown' ? 'cell-markdown' : ''}" id="${id}" onclick="setActiveCell('${id}')">
            <div class="cell-header">
                <div class="cell-header-left">
                    <span class="cell-drag-handle" id="drag-handle-${id}" title="Drag to reorder cell" aria-label="Drag to reorder cell">
                        <svg class="icon-xs" viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>
                    </span>
                    <div class="cell-gutter" id="gutter-${id}" onclick="toggleCellSelection('${id}', event)" title="Click to select • Shift+Click for range">
                        <div class="cell-select-dot"></div>
                    </div>

                    <button type="button" class="cell-play-button" id="play-btn-${id}" onclick="onCellPlayOrStop('${id}', event)" title="Run cell (stays on cell; Shift+Enter advances)">
                        ${PLAY_ICON_SVG}
                    </button>

                    <button type="button" class="cell-fold-btn ${type === 'markdown' ? '' : 'hidden'}" id="fold-btn-${id}" onclick="toggleHeadingSectionCollapse('${id}', event)" aria-label="Toggle section fold" title="Collapse / expand Markdown heading section">
                        <svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
                    </button>
                    <span class="fold-count-pill hidden" id="fold-count-${id}"></span>

                    <span class="prompt in ${isCode ? '' : 'hidden'}" id="prompt-in-${id}">In [ ]</span>

                    <div class="cell-agent-selection ${isCode ? '' : 'hidden'}" id="agent-wrap-${id}">
                        <select id="agent-select-${id}" class="agent-dropdown" onclick="event.stopPropagation()" onchange="onCellAgentChanged('${id}', this)" title="Execution target (Ctrl+. / Ctrl+,)">
                            <option value="current">Local Kernel</option>
                            <option value="auto">Auto (Cluster)</option>
                        </select>
                    </div>

                    <span class="cell-exec-meta" id="exec-meta-${id}"></span>
                    <span class="cell-tags-list hidden" id="cell-tags-${id}"></span>
                </div>

                <div class="cell-header-right">
                    <div class="cell-controls">
                        <button type="button" class="cell-ctrl-btn" id="collapse-in-${id}" onclick="toggleCellInputCollapse('${id}', event)" title="Collapse / expand input">
                            <svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="5" y1="12" x2="19" y2="12"/></svg>
                        </button>
                        <button type="button" class="cell-ctrl-btn" onclick="openCellMetadataModal('${id}', event)" title="Edit cell tags & metadata">
                            <svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>
                        </button>
                        <button type="button" class="cell-ctrl-btn" onclick="moveCellUp('${id}', event)" title="Move cell up">
                            <svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>
                        </button>
                        <button type="button" class="cell-ctrl-btn" onclick="moveCellDown('${id}', event)" title="Move cell down">
                            <svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
                        </button>
                        <button type="button" class="cell-ctrl-btn" onclick="insertCellAfter('${id}', event)" title="Insert code cell below">
                            <svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
                        </button>
                        <button type="button" class="cell-ctrl-btn delete-btn" onclick="deleteCell('${id}', event)" title="Delete cell">
                            <svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                        </button>
                    </div>
                    <span class="cell-type-tag" id="type-tag-${id}">${cellTypeShortLabel(type)}</span>
                </div>
            </div>

            <div class="cell-input-row">
                <div class="cell-content">
                    <div id="md-render-${id}" class="markdown-body hidden" ondblclick="editMarkdown('${id}')"></div>
                    <div id="editor-wrapper-${id}">
                        <textarea id="textarea-${id}"></textarea>
                    </div>
                </div>
            </div>

            <div class="cell-output-row hidden" id="output-row-${id}">
                <div class="output-bar">
                    <span class="prompt out" id="prompt-out-${id}">Out [ ]</span>
                    <div class="output-bar-actions">
                        <button type="button" class="output-copy-btn" onclick="toggleCellOutputScroll('${id}', event)" title="Toggle scrollable output">Scroll</button>
                        <button type="button" class="output-copy-btn" onclick="toggleCellOutputCollapse('${id}', event)" title="Collapse / expand output">Fold</button>
                        <button type="button" class="output-copy-btn" onclick="clearCellOutput('${id}')" title="Clear output">Clear</button>
                        <button type="button" class="output-copy-btn" onclick="copyCellOutput('${id}', event)" title="Copy output text">Copy</button>
                    </div>
                </div>
                <div id="output-${id}" class="output-area"></div>
            </div>

            <div class="cell-between-insert" onclick="event.stopPropagation()">
                <span class="between-line"></span>
                <button type="button" class="between-pill" onclick="insertCellAfter('${id}', event, 'code')" title="Insert Code cell below">+ Code</button>
                <button type="button" class="between-pill" onclick="insertCellAfter('${id}', event, 'markdown')" title="Insert Markdown cell below">+ Markdown</button>
                <span class="between-line"></span>
            </div>
        </div>
    `;
}

function getInheritedAgent(insertIndex) {
    if (cells.length === 0) return 'current';
    const startIdx = (insertIndex === -1 || insertIndex > cells.length)
        ? cells.length - 1
        : insertIndex - 1;
    if (startIdx < 0) return 'current';

    // Prefer the nearest code cell above; fall back to the immediate cell above
    let refCell = null;
    for (let i = startIdx; i >= 0; i--) {
        if (cells[i].type === 'code') {
            refCell = cells[i];
            break;
        }
    }
    if (!refCell) refCell = cells[startIdx];

    const refSelect = document.getElementById(`agent-select-${refCell.id}`);
    return (refSelect && refSelect.value) || refCell.lastAgent || 'current';
}

function addCell(index = -1, type = 'code', content = '', restoreState = null) {
    let id;
    if (restoreState) {
        id = restoreState.id;
        const num = parseInt(id.replace('cell-', ''), 10);
        if (!isNaN(num) && num > cellCounter) cellCounter = num;
    } else {
        cellCounter++;
        id = `cell-${cellCounter}`;
    }

    const initialAgent = restoreState
        ? (restoreState.lastAgent || 'current')
        : getInheritedAgent(index);

    const cellState = {
        id,
        type,
        editor: null,
        executionCount: restoreState ? restoreState.executionCount : null,
        lastAgent: initialAgent,
        lastResult: restoreState ? restoreState.lastResult : null,
        lastDurationMs: restoreState ? restoreState.lastDurationMs : null,
        metadata: (restoreState && restoreState.metadata) ? JSON.parse(JSON.stringify(restoreState.metadata)) : { tags: [] },
        breakpoints: (restoreState && Array.isArray(restoreState.breakpoints)) ? [...restoreState.breakpoints] : [],
        collapsedInput: !!(restoreState && restoreState.collapsedInput),
        collapsedOutput: !!(restoreState && restoreState.collapsedOutput),
        scrolledOutput: !!(restoreState && restoreState.scrolledOutput),
        sectionCollapsed: false
    };

    const html = generateCellHtml(id, type);
    const container = document.getElementById('notebook-container');

    if (index === -1 || index >= cells.length) {
        if (index > 0 && index === cells.length && document.getElementById(cells[index - 1].id)) {
            document.getElementById(cells[index - 1].id).insertAdjacentHTML('afterend', html);
        } else {
            container.insertAdjacentHTML('beforeend', html);
        }
        cells.push(cellState);
    } else {
        const refId = cells[index].id;
        document.getElementById(refId).insertAdjacentHTML('beforebegin', html);
        cells.splice(index, 0, cellState);
    }

    const textarea = document.getElementById(`textarea-${id}`);
    const editor = CodeMirror.fromTextArea(textarea, {
        mode: type === 'code' ? { name: 'python', version: 3 } : 'markdown',
        lineNumbers: lineNumbersEnabled,
        gutters: ['CodeMirror-linenumbers', 'cf-breakpoints'],
        indentUnit: 4,
        matchBrackets: true,
        autoCloseBrackets: true,
        viewportMargin: Infinity,
        theme: 'cf-theme',
        extraKeys: {
            'Shift-Enter': () => runCell(id, true, document.getElementById(`agent-select-${id}`).value),
            'Ctrl-Enter': () => runCell(id, false, document.getElementById(`agent-select-${id}`).value),
            'Ctrl-Space': (cm) => { if (typeof triggerKernelAutocomplete === 'function') triggerKernelAutocomplete(cm); },
            'Shift-Tab': (cm) => { if (typeof triggerKernelInspect === 'function') triggerKernelInspect(cm); },
            'Ctrl-Shift--': () => { if (typeof splitActiveCellAtCursor === 'function') splitActiveCellAtCursor(); },
            'Tab': (cm) => {
                if (cm.somethingSelected()) {
                    cm.indentSelection('add');
                    return;
                }
                const cur = cm.getCursor();
                const beforeCursor = cm.getLine(cur.line).slice(0, cur.ch);
                if (cellState.type === 'code' && /[A-Za-z0-9_.]$/.test(beforeCursor) && typeof triggerKernelAutocomplete === 'function') {
                    triggerKernelAutocomplete(cm);
                } else {
                    cm.replaceSelection('    ', 'end');
                }
            },
            'Escape': () => {
                if (typeof enterCommandMode === 'function') enterCommandMode();
                if (selectedCells.size > 0) {
                    clearCellSelection();
                    showToast('Selection cleared', 'info');
                }
            }
        }
    });

    editor.on('gutterClick', (_cm, line) => {
        if (cellState.type === 'code' && typeof toggleBreakpoint === 'function') {
            toggleBreakpoint(id, line);
        }
    });

    if (content) {
        editor.setValue(content);
    }

    cellState.editor = editor;

    if (restoreState) {
        if (restoreState.executionCount) {
            document.getElementById(`prompt-in-${id}`).textContent = `In [${restoreState.executionCount}]`;
            if (restoreState.executionCount > execCounter) {
                execCounter = restoreState.executionCount;
            }
        }
        if (restoreState.lastResult) {
            renderOutputs(id, restoreState.lastResult, restoreState.executionCount);
        }
        if (restoreState.lastDurationMs != null) {
            updateCellExecMeta(id, restoreState.lastResult, restoreState.lastAgent, restoreState.lastDurationMs);
        }
    }

    editor.on('change', () => {
        if (!restoreState) {
            markDirty();
            saveBuffer();
        }
        if (cellState.type === 'markdown' && typeof refreshOutlineSidebar === 'function') {
            refreshOutlineSidebar();
        }
    });

    editor.on('focus', () => {
        if (activeCellId !== id) {
            setActiveCell(id, false);
        }
        if (typeof setNotebookMode === 'function') setNotebookMode('edit');
    });

    if (typeof initCellDragDrop === 'function') initCellDragDrop(id);
    if (typeof renderCellTagsBadges === 'function') renderCellTagsBadges(id);
    if (typeof restoreCellBreakpoints === 'function') restoreCellBreakpoints(id);

    if (!restoreState) {
        setActiveCell(id);
    } else {
        setActiveCell(id, false);
    }
    updateAllAgentDropdowns();

    if (initialAgent) {
        const sel = document.getElementById(`agent-select-${id}`);
        if (sel) {
            let resolvedAgent = initialAgent;
            if (initialAgent !== 'current' && initialAgent !== 'auto' && initialAgent !== 'auto-gpu') {
                const exact = availableAgents.find(a => a.nodeId === initialAgent);
                if (!exact) {
                    const desiredName = restoreState?.targetNodeName || initialAgent.replace(/-[a-z0-9]{6}$/, '');
                    const byName = availableAgents.find(a => a.nodeName === desiredName);
                    if (byName) resolvedAgent = byName.nodeId;
                }
            }
            const agentAvailable = resolvedAgent === 'current' ||
                resolvedAgent === 'auto' ||
                (resolvedAgent === 'auto-gpu' && availableAgents.some(a => (a.specs?.GPU || []).length > 0)) ||
                availableAgents.some(a => a.nodeId === resolvedAgent);
            if (agentAvailable) {
                sel.value = resolvedAgent;
                cellState.lastAgent = resolvedAgent;
            } else {
                sel.value = 'current';
                cellState.lastAgent = 'current';
            }
            syncAgentSelectStyle(sel);
        }
    }

    if (restoreState && restoreState.type === 'markdown') {
        renderMarkdown(id, restoreState.content);
    }

    setTimeout(() => editor.refresh(), 10);
    updateStatusUI();
    logAction(`Cell added (${type})`);

    if (!restoreState) saveBuffer();
    return id;
}

function addCellBelow(type = 'code') {
    const idx = getCellIndex(activeCellId);
    addCell(idx === -1 ? -1 : idx + 1, type);
}

function insertCellAfter(id, event, type = 'code') {
    if (event) event.stopPropagation();
    const idx = getCellIndex(id);
    const newId = addCell(idx === -1 ? -1 : idx + 1, type);
    const newEl = document.getElementById(newId);
    if (newEl) {
        newEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
}

function onCellAgentChanged(id, selectEl) {
    const state = cells.find(c => c.id === id);
    if (state) state.lastAgent = selectEl.value;
    syncAgentSelectStyle(selectEl);
    saveBuffer();
}

function syncAgentSelectStyle(selectEl) {
    if (!selectEl) return;
    selectEl.classList.toggle('remote-target', selectEl.value !== 'current');
}

function deleteCell(id, event, skipUndo = false) {
    if (event) event.stopPropagation();

    if (cells.length <= 1) {
        showToast('Cannot delete the only cell', 'error');
        return;
    }

    const idx = getCellIndex(id);
    if (idx === -1) return;

    if (!skipUndo && typeof pushCellUndoState === 'function') {
        pushCellUndoState('delete cell');
    }

    cells.splice(idx, 1);
    const el = document.getElementById(id);
    if (el) el.remove();

    selectedCells.delete(id);
    if (lastSelectedCellId === id) lastSelectedCellId = null;

    if (activeCellId === id) {
        const nextId = cells[Math.min(idx, cells.length - 1)].id;
        setActiveCell(nextId, false);
    }

    updateStatusUI();
    logAction('Cell deleted');
    saveBuffer();
    if (typeof refreshOutlineSidebar === 'function') refreshOutlineSidebar();
}

function actionDeleteCell() {
    if (selectedCells.size > 0) {
        const toDelete = [...selectedCells];
        if (toDelete.length >= cells.length) {
            toDelete.pop(); // keep at least one cell
        }
        toDelete.forEach(id => deleteCell(id));
        clearCellSelection();
        return;
    }
    if (activeCellId) {
        deleteCell(activeCellId);
    }
}

function getCellIndex(id) {
    return cells.findIndex(c => c.id === id);
}

function syncCellTypeToolbar(type) {
    const nativeSelect = document.getElementById('global-cell-type');
    if (nativeSelect) nativeSelect.value = type;

    document.querySelectorAll('.seg-btn[data-cell-type]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.cellType === type);
    });
}

function setActiveCell(id, shouldFocus = true) {
    if (!id) return;
    if (activeCellId && document.getElementById(activeCellId)) {
        document.getElementById(activeCellId).classList.remove('active');
    }
    activeCellId = id;
    const el = document.getElementById(id);
    if (el) {
        el.classList.add('active');
        const state = cells.find(c => c.id === id);
        if (state) {
            if (shouldFocus && state.editor) {
                const mdRender = document.getElementById(`md-render-${id}`);
                if (!mdRender || mdRender.classList.contains('hidden')) {
                    state.editor.focus();
                }
            }
            syncCellTypeToolbar(state.type);
        }
    }
}

// 3. Reordering & Clipboard

function moveCellUp(id, event) {
    if (event) event.stopPropagation();
    const idx = getCellIndex(id);
    if (idx > 0) {
        if (typeof pushCellUndoState === 'function') pushCellUndoState('move cell up');
        const el = document.getElementById(id);
        el.parentNode.insertBefore(el, document.getElementById(cells[idx - 1].id));
        [cells[idx - 1], cells[idx]] = [cells[idx], cells[idx - 1]];
        logAction('Moved cell up');
        saveBuffer();
        if (typeof refreshOutlineSidebar === 'function') refreshOutlineSidebar();
    }
}

function moveCellDown(id, event) {
    if (event) event.stopPropagation();
    const idx = getCellIndex(id);
    if (idx < cells.length - 1) {
        if (typeof pushCellUndoState === 'function') pushCellUndoState('move cell down');
        const el = document.getElementById(cells[idx + 1].id);
        el.parentNode.insertBefore(el, document.getElementById(id));
        [cells[idx], cells[idx + 1]] = [cells[idx + 1], cells[idx]];
        logAction('Moved cell down');
        saveBuffer();
        if (typeof refreshOutlineSidebar === 'function') refreshOutlineSidebar();
    }
}

function actionCutCell() {
    if (activeCellId) {
        const state = cells.find(c => c.id === activeCellId);
        if (!state) return;
        clipboardCell = { type: state.type, content: state.editor.getValue() };
        deleteCell(activeCellId);
        showToast('Cell cut to clipboard', 'info');
    }
}

function actionCopyCell() {
    if (activeCellId) {
        const state = cells.find(c => c.id === activeCellId);
        if (!state) return;
        clipboardCell = { type: state.type, content: state.editor.getValue() };
        showToast('Cell copied', 'info');
    }
}

function actionPasteCell() {
    if (!clipboardCell) {
        showToast('Clipboard is empty', 'error');
        return;
    }
    const idx = getCellIndex(activeCellId);
    addCell(idx + 1, clipboardCell.type, clipboardCell.content);
    showToast('Cell pasted', 'success');
}

function copyCellOutput(id, event) {
    if (event) event.stopPropagation();
    const outputArea = document.getElementById(`output-${id}`);
    if (!outputArea) return;
    const text = outputArea.innerText || '';
    if (!text.trim()) return;
    navigator.clipboard?.writeText(text).then(() => {
        showToast('Output copied', 'info');
    }).catch(() => {});
}

// ── CommServer WebSocket ───────────────────────────────────────────────────

function setWsStatus(state) {
    const dot = document.getElementById('ws-status-dot');
    const text = document.getElementById('ws-status-text');
    if (!dot || !text) return;

    dot.classList.remove('connected', 'disconnected');
    if (state === 'connected') {
        dot.classList.add('connected');
        text.textContent = 'CommServer: Live';
    } else if (state === 'disconnected') {
        dot.classList.add('disconnected');
        text.textContent = 'CommServer: Offline';
    } else {
        text.textContent = 'CommServer: Connecting';
    }
}

async function connectCommServer() {
    let wsPort = 5380;
    let ticket = '';
    setWsStatus('connecting');

    try {
        const cfgRes = await fetch('/api/cluster_config');
        if (cfgRes.ok) {
            const cfg = await cfgRes.json();
            wsPort = cfg.wsPort || 5380;
            ticket = cfg.ticket || '';
        }
    } catch (e) {}

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.hostname}:${wsPort}`;

    try {
        commServerWs = new WebSocket(wsUrl);
    } catch (e) {
        setWsStatus('disconnected');
        setTimeout(connectCommServer, 3000);
        return;
    }

    commServerWs.onopen = () => {
        commServerWs.send(JSON.stringify({ type: 'register_browser', ticket }));
        setWsStatus('connected');
        logAction('Connected to CommServer for live logs');
    };

    commServerWs.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            if (data.type === 'execute_output') {
                appendLiveOutput(data.taskId, data.data, data.stream);
            } else if (data.type === 'task_progress') {
                renderDistributedProgress(data);
            } else if (data.type === 'cluster_updated') {
                pollAgents().then(() => {
                    if (document.getElementById('agents-modal')) {
                        fetchAndShowAgents(true);
                    }
                });
            }
        } catch (e) {
            console.error('Error parsing WS message:', e);
        }
    };

    commServerWs.onerror = () => {
        setWsStatus('disconnected');
    };

    commServerWs.onclose = () => {
        setWsStatus('disconnected');
        setTimeout(connectCommServer, 3000);
    };
}

function renderDistributedProgress(data) {
    const targetCellId = currentlyRunningCellId || activeCellId || (cells[0] && cells[0].id);
    if (!targetCellId) return;
    const outputRow = document.getElementById(`output-row-${targetCellId}`);
    const outputArea = document.getElementById(`output-${targetCellId}`);
    if (!outputRow || !outputArea) return;

    outputRow.classList.remove('hidden');
    let bar = document.getElementById(`dist-progress-${targetCellId}`);
    if (!bar) {
        bar = document.createElement('div');
        bar.id = `dist-progress-${targetCellId}`;
        bar.className = 'dist-progress';
        outputArea.prepend(bar);
    }

    const done = data.completed || 0;
    const total = data.total || 1;
    const pct = Math.min(100, Math.round((done / total) * 100));

    bar.innerHTML = `
        <div class="dist-progress-header">
            <span>Distributing across ${data.workerCount || '?'} worker(s) &middot; ${escapeHtml(data.nodeName || data.nodeId || 'cluster')}</span>
            <span class="tabular">${done}/${total} chunks (${pct}%)</span>
        </div>
        <div class="dist-progress-track">
            <div class="dist-progress-fill" style="width: ${pct}%"></div>
        </div>
    `;
}

function stripAnsi(str) {
    return String(str ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function appendLiveOutput(taskId, text, stream) {
    const cell = cells.find(c => c.lastTaskId === taskId);
    if (!cell) return;

    const outputRow = document.getElementById(`output-row-${cell.id}`);
    const outputArea = document.getElementById(`output-${cell.id}`);
    const outPrompt = document.getElementById(`prompt-out-${cell.id}`);

    outputRow.classList.remove('hidden');
    if (!outPrompt.textContent || outPrompt.textContent.trim() === 'Out [ ]') {
        outPrompt.textContent = 'Out [*]';
    }

    const streamClass = stream === 'stderr' ? 'stderr' : 'stdout';
    let textBlock = outputArea.querySelector(`.output-text.${streamClass}:last-child`);
    if (!textBlock) {
        textBlock = document.createElement('pre');
        textBlock.className = `output-text ${streamClass}`;
        textBlock.dataset.rawStream = '';
        outputArea.appendChild(textBlock);
    }

    textBlock.dataset.rawStream = (textBlock.dataset.rawStream || '') + String(text ?? '');
    if (typeof ansiToHtml === 'function') {
        textBlock.innerHTML = ansiToHtml(textBlock.dataset.rawStream);
    } else {
        textBlock.textContent = stripAnsi(textBlock.dataset.rawStream);
    }
    outputArea.scrollTop = outputArea.scrollHeight;
}

// 4. Execution Engine

function setKernelBusy(busy) {
    const dot = document.getElementById('kernel-status');
    if (!dot) return;
    dot.classList.toggle('busy', busy);
    dot.title = busy ? 'Kernel Busy' : 'Kernel Idle';
}

function onCellPlayOrStop(id, event) {
    if (event) event.stopPropagation();
    const el = document.getElementById(id);
    if (el && el.classList.contains('running')) {
        interruptSpecificCell(id);
        return;
    }
    const sel = document.getElementById(`agent-select-${id}`);
    runCell(id, false, sel ? sel.value : 'current');
}

async function interruptSpecificCell(id) {
    const cell = cells.find(c => c.id === id);
    const sel = document.getElementById(`agent-select-${id}`);
    const nodeId = sel ? sel.value : 'current';
    const sessionId = typeof getActiveSessionId === 'function' ? getActiveSessionId() : 'default';
    try {
        if (nodeId !== 'current' && cell?.lastTaskId) {
            await fetch(`/api/interrupt/task/${encodeURIComponent(cell.lastTaskId)}`, { method: 'POST' });
        } else {
            await fetch(`/api/interrupt/${encodeURIComponent(nodeId)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ taskId: cell?.lastTaskId || null, sessionId }),
            });
        }
        showToast('Interrupt signal sent to cell', 'info');
    } catch {
        showToast('Failed to send interrupt', 'error');
    }
}

function setCellRunningState(id, running) {
    const el = document.getElementById(id);
    const playBtn = document.getElementById(`play-btn-${id}`);
    if (el) el.classList.toggle('running', running);
    if (playBtn) {
        playBtn.innerHTML = running
            ? `<span class="play-spinner">${SPINNER_ICON_SVG}</span><span class="play-stop-icon">${STOP_ICON_SVG}</span>`
            : PLAY_ICON_SVG;
        playBtn.title = running ? 'Stop running cell' : 'Run cell (stays on cell; Shift+Enter advances)';
        playBtn.setAttribute('aria-label', running ? 'Stop running cell' : 'Run cell');
    }
}

function formatDuration(ms) {
    if (ms == null) return '';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(2)}s`;
    const mins = Math.floor(ms / 60000);
    const secs = ((ms % 60000) / 1000).toFixed(1);
    return `${mins}m ${secs}s`;
}

function updateCellExecMeta(id, data, nodeId, durationMs) {
    const metaEl = document.getElementById(`exec-meta-${id}`);
    if (!metaEl) return;
    const parts = [];
    const nodeLabel = data && (data.nodeName || data.executedOn);
    if (nodeLabel && nodeId !== 'current') {
        parts.push(nodeLabel);
    }
    if (durationMs != null) {
        parts.push(formatDuration(durationMs));
    }
    metaEl.textContent = parts.join(' · ');
}

let runTimerInterval = null;
let runTimerHideTimeout = null;
let runTimerFadeTimeout = null;
let runTimerStartedAt = 0;
let runTimerPrefix = 'Running';
let batchRunTimerDepth = 0;
let currentlyRunningCellId = null;

function setToolbarRunTimerPrefix(prefix) {
    runTimerPrefix = prefix || 'Running';
    const textEl = document.getElementById('toolbar-run-timer-text');
    if (textEl && runTimerStartedAt > 0) {
        const sec = ((performance.now() - runTimerStartedAt) / 1000).toFixed(1);
        textEl.textContent = `${runTimerPrefix} · ${sec}s`;
    }
}

function startToolbarRunTimer(prefix = 'Running') {
    const chip = document.getElementById('toolbar-run-timer');
    const textEl = document.getElementById('toolbar-run-timer-text');
    if (!chip || !textEl) return;

    if (runTimerInterval) clearInterval(runTimerInterval);
    if (runTimerHideTimeout) clearTimeout(runTimerHideTimeout);
    if (runTimerFadeTimeout) clearTimeout(runTimerFadeTimeout);

    runTimerStartedAt = performance.now();
    runTimerPrefix = prefix || 'Running';
    chip.classList.remove('hidden', 'fading', 'done', 'error');
    chip.classList.add('running');
    textEl.textContent = `${runTimerPrefix} · 0.0s`;

    runTimerInterval = setInterval(() => {
        const sec = ((performance.now() - runTimerStartedAt) / 1000).toFixed(1);
        textEl.textContent = `${runTimerPrefix} · ${sec}s`;
    }, 100);
}

function stopToolbarRunTimer(isError = false, durationMs = null, summaryLabel = null) {
    const chip = document.getElementById('toolbar-run-timer');
    const textEl = document.getElementById('toolbar-run-timer-text');
    if (!chip || !textEl) return;

    if (runTimerInterval) {
        clearInterval(runTimerInterval);
        runTimerInterval = null;
    }

    const elapsed = durationMs != null ? durationMs : (performance.now() - runTimerStartedAt);
    chip.classList.remove('running', 'hidden', 'fading', 'done', 'error');
    chip.classList.add(isError ? 'error' : 'done');
    const verb = summaryLabel || (isError ? 'Failed' : 'Ran');
    textEl.textContent = `${verb} · ${formatDuration(elapsed)}`;

    runTimerFadeTimeout = setTimeout(() => {
        chip.classList.add('fading');
    }, 20000);
    runTimerHideTimeout = setTimeout(() => {
        chip.classList.add('hidden');
        chip.classList.remove('fading');
    }, 20400);
}

async function runCell(id, advanceFocus = false, nodeId = 'current') {
    const cell = cells.find(c => c.id === id);
    if (!cell) return;

    const content = cell.editor.getValue();

    if (cell.type === 'markdown') {
        renderMarkdown(id, content);
        logAction('Rendered Markdown cell');
        saveBuffer();
        if (advanceFocus) advanceToNextCell(id);
        return;
    }

    if (cell.type === 'raw') {
        if (advanceFocus) advanceToNextCell(id);
        return;
    }

    const scrollArea = document.getElementById('main-scroll-area');
    const savedScrollTop = scrollArea ? scrollArea.scrollTop : 0;

    logAction('Running code cell...');
    const inPrompt = document.getElementById(`prompt-in-${id}`);
    const outPrompt = document.getElementById(`prompt-out-${id}`);
    const outputRow = document.getElementById(`output-row-${id}`);
    const outputArea = document.getElementById(`output-${id}`);
    const metaEl = document.getElementById(`exec-meta-${id}`);

    inPrompt.textContent = 'In [*]';
    outPrompt.textContent = '';
    if (metaEl) metaEl.textContent = 'running…';
    outputArea.innerHTML = '';
    outputArea.className = 'output-area';
    outputRow.classList.add('hidden');
    setCellRunningState(id, true);
    setKernelBusy(true);
    currentlyRunningCellId = id;

    const ownsTimer = batchRunTimerDepth === 0;
    if (ownsTimer) startToolbarRunTimer('Running');

    const taskId = (window.crypto && crypto.randomUUID)
        ? crypto.randomUUID()
        : `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    cell.lastTaskId = taskId;

    const startedAt = performance.now();
    let hadError = false;

    try {
        const url = nodeId === 'current' ? '/api/execute' : `/api/execute/${encodeURIComponent(nodeId)}`;
        const sessionId = typeof getActiveSessionId === 'function' ? getActiveSessionId() : 'default';
        const executePromise = fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: content, taskId, sessionId })
        });

        let pollingInterval = null;
        let isPolling = false;

        const pollForInput = async () => {
            if (isPolling) return;
            if (document.getElementById(`kernel-input-${id}`)) return;
            isPolling = true;
            try {
                const pollRes = await fetch('/api/poll_input');
                const pollData = await pollRes.json();
                if (pollData.is_blocked) {
                    const inputContainer = document.createElement('div');
                    inputContainer.className = 'kernel-input-row';
                    inputContainer.id = `kernel-input-${id}`;
                    inputContainer.innerHTML = `
                        <span class="kernel-input-label">${escapeHtml(pollData.prompt || 'input> ')}</span>
                        <input type="text" class="kernel-input-box" id="kernel-input-box-${id}" autocomplete="off" />
                    `;
                    outputRow.classList.remove('hidden');
                    outputArea.appendChild(inputContainer);

                    const inputBox = document.getElementById(`kernel-input-box-${id}`);
                    inputBox.focus();

                    inputBox.addEventListener('keydown', async (e) => {
                        if (e.key === 'Enter') {
                            const val = inputBox.value;
                            inputContainer.remove();
                            await fetch('/api/provide_input', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ response: val })
                            });
                        }
                    });
                }
            } catch (e) {}
            isPolling = false;
        };

        if (nodeId === 'current') {
            pollingInterval = setInterval(pollForInput, 400);
        }

        const response = await executePromise;
        if (pollingInterval) clearInterval(pollingInterval);

        const data = await response.json();
        if (!response.ok && !data.error) {
            data.error = `HTTP ${response.status}: Execution failed`;
        }
        hadError = Boolean(data.error);

        const elapsedMs = performance.now() - startedAt;
        cell.executionCount = ++execCounter;
        cell.lastDurationMs = elapsedMs;
        inPrompt.textContent = `In [${cell.executionCount}]`;
        updateCellExecMeta(id, data, nodeId, elapsedMs);

        renderOutputs(id, data, cell.executionCount);

        cell.lastResult = data;
        cell.lastAgent = nodeId;
        const agentSel = document.getElementById(`agent-select-${id}`);
        if (agentSel) {
            agentSel.value = nodeId;
            syncAgentSelectStyle(agentSel);
        }
    } catch (err) {
        hadError = true;
        console.error(err);
        inPrompt.textContent = 'In [ ]';
        if (metaEl) metaEl.textContent = 'error';
        outputRow.classList.remove('hidden');
        outputArea.classList.add('output-error');
        outputArea.textContent = 'Network Error: Could not connect to kernel.';
        showToast('Execution failed', 'error');
    } finally {
        const elapsedMs = performance.now() - startedAt;
        if (currentlyRunningCellId === id) currentlyRunningCellId = null;
        setCellRunningState(id, false);
        setKernelBusy(false);
        if (ownsTimer) stopToolbarRunTimer(hadError, elapsedMs);
        saveBuffer();
        if (typeof sidebarOpen !== 'undefined' && sidebarOpen && activeSidebarPanel === 'variables' && typeof refreshVariablesSidebar === 'function') {
            refreshVariablesSidebar();
        }
        if (!advanceFocus && scrollArea) {
            requestAnimationFrame(() => { scrollArea.scrollTop = savedScrollTop; });
        }
    }

    if (advanceFocus) advanceToNextCell(id);
}

function advanceToNextCell(currentId) {
    const idx = getCellIndex(currentId);
    if (idx === cells.length - 1) {
        addCell();
    } else {
        setActiveCell(cells[idx + 1].id);
    }
}

function runActiveCell() {
    if (activeCellId) {
        const nodeId = document.getElementById(`agent-select-${activeCellId}`).value;
        runCell(activeCellId, false, nodeId);
    }
}

async function runAllCells() {
    const scrollArea = document.getElementById('main-scroll-area');
    const savedScrollTop = scrollArea ? scrollArea.scrollTop : 0;
    const snapshot = [...cells];
    const codeCells = snapshot.filter(c => c.type === 'code');
    const totalCode = codeCells.length;

    logAction(`Running all ${snapshot.length} cells sequentially...`);
    showToast(`Running all ${totalCode} code cell${totalCode === 1 ? '' : 's'}…`, 'info');
    batchRunTimerDepth++;
    const startedAt = performance.now();
    startToolbarRunTimer(totalCode > 0 ? `Running 0/${totalCode}` : 'Running All');

    // Mark every code cell as queued before execution begins so progress is unambiguous
    codeCells.forEach(c => {
        const inPrompt = document.getElementById(`prompt-in-${c.id}`);
        const metaEl = document.getElementById(`exec-meta-${c.id}`);
        const outRow = document.getElementById(`output-row-${c.id}`);
        const outArea = document.getElementById(`output-${c.id}`);
        if (inPrompt) inPrompt.textContent = 'In [ ]';
        if (metaEl) metaEl.textContent = 'queued…';
        if (outArea) {
            outArea.innerHTML = '';
            outArea.className = 'output-area';
        }
        if (outRow) outRow.classList.add('hidden');
    });

    let hadError = false;
    let completedCode = 0;
    try {
        for (const cell of snapshot) {
            if (cell.type === 'code') {
                completedCode++;
                setToolbarRunTimerPrefix(`Running ${completedCode}/${totalCode}`);
                const sel = document.getElementById(`agent-select-${cell.id}`);
                const nodeId = sel ? sel.value : 'current';
                await runCell(cell.id, false, nodeId);
                if (cell.lastResult?.error) {
                    hadError = true;
                    if (typeof stopOnErrorEnabled !== 'undefined' && stopOnErrorEnabled) {
                        showToast(`Run All stopped at cell ${completedCode}/${totalCode} due to error`, 'error');
                        break;
                    }
                }
            } else if (cell.type === 'markdown') {
                renderMarkdown(cell.id, cell.editor.getValue());
            }
        }
        showToast(
            hadError ? `All ${totalCode} cells finished with errors` : `All ${totalCode} cells completed`,
            hadError ? 'warning' : 'success'
        );
    } finally {
        batchRunTimerDepth = Math.max(0, batchRunTimerDepth - 1);
        const summary = hadError
            ? `Failed (${completedCode}/${totalCode})`
            : `Ran ${totalCode} cell${totalCode === 1 ? '' : 's'}`;
        stopToolbarRunTimer(hadError, performance.now() - startedAt, summary);
        if (scrollArea) {
            requestAnimationFrame(() => { scrollArea.scrollTop = savedScrollTop; });
        }
    }
}

async function runAllAbove() {
    const targetIdx = getCellIndex(activeCellId);
    batchRunTimerDepth++;
    const startedAt = performance.now();
    startToolbarRunTimer('Running');
    let hadError = false;
    try {
        for (let i = 0; i < targetIdx; i++) {
            const cell = cells[i];
            if (cell.type === 'code') {
                const nodeId = document.getElementById(`agent-select-${cell.id}`).value;
                await runCell(cell.id, false, nodeId);
                if (cell.lastResult?.error) {
                    hadError = true;
                    if (typeof stopOnErrorEnabled !== 'undefined' && stopOnErrorEnabled) {
                        showToast(`Run All stopped at cell ${completedCode}/${totalCode} due to error`, 'error');
                        break;
                    }
                }
            }
        }
    } finally {
        batchRunTimerDepth = Math.max(0, batchRunTimerDepth - 1);
        stopToolbarRunTimer(hadError, performance.now() - startedAt);
    }
}

async function runAllBelow() {
    const targetIdx = getCellIndex(activeCellId);
    batchRunTimerDepth++;
    const startedAt = performance.now();
    startToolbarRunTimer('Running');
    let hadError = false;
    try {
        for (let i = targetIdx; i < cells.length; i++) {
            const cell = cells[i];
            if (cell.type === 'code') {
                const nodeId = document.getElementById(`agent-select-${cell.id}`).value;
                await runCell(cell.id, false, nodeId);
                if (cell.lastResult?.error) {
                    hadError = true;
                    if (typeof stopOnErrorEnabled !== 'undefined' && stopOnErrorEnabled) {
                        showToast(`Run All stopped at cell ${completedCode}/${totalCode} due to error`, 'error');
                        break;
                    }
                }
            }
        }
    } finally {
        batchRunTimerDepth = Math.max(0, batchRunTimerDepth - 1);
        stopToolbarRunTimer(hadError, performance.now() - startedAt);
    }
}

async function runSelectedParallel() {
    if (selectedCells.size === 0) {
        showToast('Select one or more code cells using the left gutter first', 'warning');
        return;
    }

    const targetIds = cells.filter(c => selectedCells.has(c.id)).map(c => c.id);

    const codeCells = targetIds
        .map(id => cells.find(c => c.id === id))
        .filter(c => c && c.type === 'code');

    if (codeCells.length === 0) {
        showToast('Select one or more code cells to distribute', 'warning');
        return;
    }

    logAction(`Distributing ${codeCells.length} cell(s) in parallel across cluster...`);
    showToast(`Distributing ${codeCells.length} cell(s) in parallel…`, 'info');
    setKernelBusy(true);
    startToolbarRunTimer('Parallel');
    const startedAt = performance.now();
    let parallelError = false;

    const payloadCells = codeCells.map(cell => {
        const taskId = (window.crypto && crypto.randomUUID)
            ? crypto.randomUUID()
            : `par-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        cell.lastTaskId = taskId;

        const sel = document.getElementById(`agent-select-${cell.id}`);
        const selectedTarget = sel ? sel.value : 'auto';
        const nodeId = selectedTarget === 'current' && availableAgents.length > 0 ? 'auto' : selectedTarget;

        document.getElementById(`prompt-in-${cell.id}`).textContent = 'In [*]';
        const metaEl = document.getElementById(`exec-meta-${cell.id}`);
        if (metaEl) metaEl.textContent = 'dispatched…';
        document.getElementById(`output-${cell.id}`).innerHTML = '';
        document.getElementById(`output-row-${cell.id}`).classList.add('hidden');
        setCellRunningState(cell.id, true);

        return {
            cellId: cell.id,
            taskId,
            nodeId,
            code: cell.editor.getValue()
        };
    });

    try {
        const sessionId = typeof getActiveSessionId === 'function' ? getActiveSessionId() : 'default';
        const response = await fetch('/api/execute_parallel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cells: payloadCells, sessionId })
        });
        const data = await response.json();
        const results = data.results || [];
        const elapsedMs = performance.now() - startedAt;

        results.forEach(res => {
            const cell = cells.find(c => c.id === res.cellId);
            if (!cell) return;
            if (res.error) parallelError = true;
            cell.executionCount = ++execCounter;
            cell.lastResult = res;
            cell.lastDurationMs = elapsedMs;
            document.getElementById(`prompt-in-${cell.id}`).textContent = `In [${cell.executionCount}]`;
            updateCellExecMeta(cell.id, res, res.executedOn || 'auto', elapsedMs);
            renderOutputs(cell.id, res, cell.executionCount);
        });
        showToast(`Parallel run finished (${results.length} cell${results.length === 1 ? '' : 's'})`, 'success');
    } catch (err) {
        parallelError = true;
        console.error(err);
        showToast('Parallel execution failed', 'error');
    } finally {
        codeCells.forEach(c => setCellRunningState(c.id, false));
        setKernelBusy(false);
        stopToolbarRunTimer(parallelError, performance.now() - startedAt);
        saveBuffer();
    }
}

// 5. Cell Types & Markdown Rendering

function changeActiveCellType(type) {
    if (!activeCellId) return;
    const cell = cells.find(c => c.id === activeCellId);
    if (!cell) return;

    cell.type = type;
    const el = document.getElementById(activeCellId);
    const inPrompt = document.getElementById(`prompt-in-${activeCellId}`);
    const agentWrap = document.getElementById(`agent-wrap-${activeCellId}`);
    const typeTag = document.getElementById(`type-tag-${activeCellId}`);

    if (typeTag) typeTag.textContent = cellTypeShortLabel(type);
    const foldBtn = document.getElementById(`fold-btn-${activeCellId}`);
    if (foldBtn) foldBtn.classList.toggle('hidden', type !== 'markdown');
    if (el) {
        el.classList.toggle('cell-markdown', type === 'markdown');
        el.classList.toggle('cell-raw', type === 'raw');
    }

    if (type === 'markdown' || type === 'raw') {
        cell.editor.setOption('mode', 'markdown');
        if (inPrompt) inPrompt.classList.add('hidden');
        if (agentWrap) agentWrap.classList.add('hidden');
        document.getElementById(`output-row-${activeCellId}`).classList.add('hidden');
        document.getElementById(`md-render-${activeCellId}`).classList.add('hidden');
        document.getElementById(`editor-wrapper-${activeCellId}`).classList.remove('hidden');
    } else {
        cell.editor.setOption('mode', { name: 'python', version: 3 });
        if (inPrompt) inPrompt.classList.remove('hidden');
        if (agentWrap) agentWrap.classList.remove('hidden');
        document.getElementById(`md-render-${activeCellId}`).classList.add('hidden');
        document.getElementById(`editor-wrapper-${activeCellId}`).classList.remove('hidden');
    }

    syncCellTypeToolbar(type);
    cell.editor.refresh();
    updateStatusUI();
    logAction(`Cell type changed to ${type}`);
    saveBuffer();
}

function renderMarkdown(id, content) {
    const mdContainer = document.getElementById(`md-render-${id}`);
    const editorWrapper = document.getElementById(`editor-wrapper-${id}`);

    if (content.trim() === '') {
        mdContainer.innerHTML = '<span class="markdown-placeholder">Double-click to edit Markdown</span>';
    } else if (typeof renderMarkdownWithMath === 'function') {
        mdContainer.innerHTML = renderMarkdownWithMath(content);
    } else if (typeof marked !== 'undefined' && typeof DOMPurify !== 'undefined') {
        mdContainer.innerHTML = DOMPurify.sanitize(marked.parse(content));
    } else {
        mdContainer.innerHTML = `<pre>${escapeHtml(content)}</pre>`;
    }

    mdContainer.classList.remove('hidden');
    editorWrapper.classList.add('hidden');
    if (typeof refreshOutlineSidebar === 'function') refreshOutlineSidebar();
}

function editMarkdown(id) {
    document.getElementById(`md-render-${id}`).classList.add('hidden');
    document.getElementById(`editor-wrapper-${id}`).classList.remove('hidden');
    const cell = cells.find(c => c.id === id);
    if (cell && cell.editor) {
        cell.editor.refresh();
        cell.editor.focus();
    }
}

// 6. UI Toggles, File Actions & Utilities

function toggleElement(id) {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.toggle('hidden');
}

function toggleLineNumbers() {
    lineNumbersEnabled = !lineNumbersEnabled;
    localStorage.setItem('computefabric_line_numbers', String(lineNumbersEnabled));
    for (const cell of cells) {
        if (cell.editor) {
            cell.editor.setOption('lineNumbers', lineNumbersEnabled);
        }
    }
    showToast(`Line numbers ${lineNumbersEnabled ? 'enabled' : 'hidden'}`, 'info');
}

function toggleFullscreen() {
    if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen();
    } else if (document.exitFullscreen) {
        document.exitFullscreen();
    }
}

async function confirmActionModal(title, message, confirmLabel = 'Confirm', danger = true) {
    if (typeof showWorkbenchConfirm === 'function') {
        return showWorkbenchConfirm({ title, message, confirmLabel, danger });
    }
    return true;
}

async function actionNewNotebook() {
    const hasContent = cells.length > 1 || (cells[0] && cells[0].editor.getValue().trim() !== '');
    if (hasContent) {
        const ok = await confirmActionModal(
            'New Blank Notebook',
            'Create a new blank notebook? Unsaved changes on this canvas will be cleared.',
            'Create Blank',
            true
        );
        if (!ok) return;
    }
    resetNotebookCanvas('Untitled.ipynb');
    showToast('New notebook created', 'info');
}

async function actionCloseAndHalt() {
    const ok = await confirmActionModal(
        'Reset & Clear Session',
        'Reset the kernel and clear all cells in this session?',
        'Reset & Clear',
        true
    );
    if (!ok) return;
    await actionRestartKernel();
    sessionStorage.removeItem('computefabric_buffer');
    resetNotebookCanvas('Untitled.ipynb');
    showToast('Session cleared and kernel reset', 'info');
}

function resetNotebookCanvas(filename) {
    document.getElementById('notebook-container').innerHTML = '';
    cells = [];
    cellCounter = 0;
    execCounter = 0;
    activeCellId = null;
    currentFileHandle = null;
    selectedCells.clear();
    lastSelectedCellId = null;
    updateNotebookTitle(filename);
    addCell();
    updateStatusUI();
    saveBuffer();
}

async function actionRestartKernel() {
    try {
        const sessionId = typeof getActiveSessionId === 'function' ? getActiveSessionId() : 'default';
        const res = await fetch('/api/kernel/restart', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId })
        });
        if (!res.ok) throw new Error('Restart failed');
        logAction('Local and cluster kernel restarted');
        showToast('Kernel & cluster state reset', 'success');
        if (typeof refreshVariablesSidebar === 'function') refreshVariablesSidebar();
    } catch (err) {
        console.error(err);
        showToast('Failed to restart kernel', 'error');
    }
}

function actionRestartClear() {
    actionRestartKernel();
    for (const cell of cells) {
        document.getElementById(`output-row-${cell.id}`).classList.add('hidden');
        document.getElementById(`prompt-in-${cell.id}`).textContent = 'In [ ]';
        const metaEl = document.getElementById(`exec-meta-${cell.id}`);
        if (metaEl) metaEl.textContent = '';
        cell.executionCount = null;
        cell.lastResult = null;
        cell.lastDurationMs = null;
    }
    execCounter = 0;
    saveBuffer();
    showToast('Kernel restarted & outputs cleared', 'info');
}

function interruptActiveCell() {
    const targetId = currentlyRunningCellId || activeCellId;
    if (!targetId) return;
    const select = document.getElementById(`agent-select-${targetId}`);
    if (!select) return;
    const cell = cells.find(c => c.id === targetId);
    const nodeId = select.value;
    const sessionId = typeof getActiveSessionId === 'function' ? getActiveSessionId() : 'default';
    fetch('/api/interrupt/' + encodeURIComponent(nodeId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: cell ? cell.lastTaskId : null, sessionId })
    })
        .then(res => res.json())
        .then(res => {
            if (res.error) showToast(res.error, 'warning');
            else if (res.status === 'idle') showToast('Kernel is currently idle', 'info');
            else showToast('Interrupt signal sent to ' + (nodeId === 'current' ? 'Local Kernel' : nodeId), 'success');
        })
        .catch(() => showToast('Error sending interrupt', 'error'));
}

function shiftAgentSelect(direction) {
    const targets = selectedCells.size > 0 ? [...selectedCells] : (activeCellId ? [activeCellId] : []);
    if (targets.length === 0) return;

    const refSelect = document.getElementById(`agent-select-${targets[0]}`);
    if (!refSelect || refSelect.options.length <= 1) {
        showToast('No remote workers available', 'warning');
        return;
    }

    let idx = refSelect.selectedIndex;
    idx = direction === 'next'
        ? (idx + 1) % refSelect.options.length
        : (idx - 1 + refSelect.options.length) % refSelect.options.length;

    targets.forEach(cellId => {
        const sel = document.getElementById(`agent-select-${cellId}`);
        if (sel && sel.options[idx]) {
            sel.selectedIndex = idx;
            sel.value = sel.options[idx].value;
            syncAgentSelectStyle(sel);
            const cellState = cells.find(c => c.id === cellId);
            if (cellState) cellState.lastAgent = sel.value;
        }
    });

    const label = refSelect.options[idx].text;
    const isLocal = refSelect.options[idx].value === 'current';
    const prefix = targets.length > 1 ? `${targets.length} cells` : 'Target';
    showToast(`${prefix} → ${label}`, isLocal ? 'info' : 'success');
    saveBuffer();
}

// ── Multi-Cell Selection & Status Bar ──────────────────────────────────────

function toggleCellSelection(id, event) {
    event.stopPropagation();
    const el = document.getElementById(id);
    if (!el) return;

    if (event.shiftKey && lastSelectedCellId && lastSelectedCellId !== id) {
        const from = getCellIndex(lastSelectedCellId);
        const to = getCellIndex(id);
        if (from !== -1 && to !== -1) {
            const [lo, hi] = from < to ? [from, to] : [to, from];
            for (let i = lo; i <= hi; i++) {
                selectedCells.add(cells[i].id);
                document.getElementById(cells[i].id).classList.add('selected-cell');
            }
        } else {
            selectedCells.add(id);
            el.classList.add('selected-cell');
            lastSelectedCellId = id;
        }
    } else {
        if (selectedCells.has(id)) {
            selectedCells.delete(id);
            el.classList.remove('selected-cell');
            if (lastSelectedCellId === id) lastSelectedCellId = null;
        } else {
            selectedCells.add(id);
            el.classList.add('selected-cell');
            lastSelectedCellId = id;
        }
    }
    updateStatusUI();
}

function selectAllCells() {
    cells.forEach(c => {
        selectedCells.add(c.id);
        const el = document.getElementById(c.id);
        if (el) el.classList.add('selected-cell');
    });
    updateStatusUI();
}

function clearCellSelection() {
    selectedCells.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.classList.remove('selected-cell');
    });
    selectedCells.clear();
    lastSelectedCellId = null;
    updateStatusUI();
}

function updateStatusUI() {
    const countEl = document.getElementById('status-cell-count');
    if (countEl) {
        countEl.textContent = `${cells.length} cell${cells.length === 1 ? '' : 's'}`;
    }

    const badge = document.getElementById('selection-badge');
    const badgeText = document.getElementById('selection-count-text');
    const parallelBtn = document.getElementById('parallel-run-btn');
    const menuParallelBtn = document.getElementById('menu-parallel-run-btn');
    const statusSel = document.getElementById('status-selection-hint');

    const selCount = selectedCells.size;
    const selectedCodeCount = cells.filter(c => selectedCells.has(c.id) && c.type === 'code').length;
    const canDistribute = selCount > 0 && selectedCodeCount > 0;

    if (badge && badgeText) {
        badge.classList.toggle('hidden', selCount === 0);
        badgeText.textContent = `${selCount} selected`;
    }
    if (parallelBtn) {
        parallelBtn.disabled = !canDistribute;
        parallelBtn.setAttribute('aria-disabled', String(!canDistribute));
        parallelBtn.classList.toggle('has-selection', canDistribute);
    }
    if (menuParallelBtn) {
        menuParallelBtn.disabled = !canDistribute;
        menuParallelBtn.setAttribute('aria-disabled', String(!canDistribute));
    }
    if (statusSel) {
        if (selCount > 0) {
            statusSel.classList.remove('hidden');
            statusSel.textContent = `· ${selCount} selected (Esc to clear)`;
        } else {
            statusSel.classList.add('hidden');
            statusSel.textContent = '';
        }
    }
}

function markDirty() {
    const dot = document.getElementById('save-indicator');
    if (dot) {
        dot.classList.remove('saved');
        dot.classList.add('dirty');
        dot.title = 'Unsaved edits (buffered in session)';
    }
    if (typeof setActiveTabDirty === 'function') setActiveTabDirty(true);
}

function markSaved() {
    const dot = document.getElementById('save-indicator');
    if (dot) {
        dot.classList.remove('dirty');
        dot.classList.add('saved');
        dot.title = 'Saved to disk';
    }
    if (typeof setActiveTabDirty === 'function') setActiveTabDirty(false);
}

function cfJsArg(s) {
    return escapeHtml(JSON.stringify(String(s ?? '')));
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function logAction(msg) {
    console.log(`[ComputeFabric] ${new Date().toLocaleTimeString()} - ${msg}`);
}

function showToast(msg, type = 'info') {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const toastEl = document.createElement('div');
    toastEl.className = `toast toast-${type}`;
    toastEl.textContent = msg;
    container.appendChild(toastEl);
    requestAnimationFrame(() => toastEl.classList.add('show'));

    setTimeout(() => {
        toastEl.classList.remove('show');
        setTimeout(() => toastEl.remove(), 200);
    }, 2800);
}

function smartSaveActiveDocument() {
    if (typeof getActiveWorkspaceTab === 'function') {
        const activeTab = getActiveWorkspaceTab();
        if (activeTab && (activeTab.kind === 'file' || activeTab.workspacePath)) {
            saveActiveNotebookToWorkspace();
            return;
        }
    }
    saveNotebook();
}

function setupKeyboardShortcuts() {
    document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
            e.preventDefault();
            smartSaveActiveDocument();
            return;
        }
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'p') {
            e.preventDefault();
            if (typeof openQuickOpenModal === 'function') openQuickOpenModal();
            return;
        }
        if ((e.ctrlKey || e.metaKey) && e.key === '.') {
            e.preventDefault();
            e.stopPropagation();
            shiftAgentSelect('next');
        }
        if ((e.ctrlKey || e.metaKey) && e.key === ',') {
            e.preventDefault();
            e.stopPropagation();
            shiftAgentSelect('prev');
        }
        if (e.key === 'Escape') {
            if (document.getElementById('cloud-hooks-modal')) {
                document.getElementById('cloud-hooks-modal').remove();
                return;
            }
            if (document.getElementById('wb-quick-open-modal')) {
                closeWorkbenchModal('wb-quick-open-modal');
                return;
            }
            if (document.getElementById('wb-shortcuts-modal')) {
                closeWorkbenchModal('wb-shortcuts-modal');
                return;
            }
            if (document.getElementById('agents-modal')) {
                closeAgentsModal();
                return;
            }
            if (selectedCells.size > 0) {
                clearCellSelection();
                showToast('Selection cleared', 'info');
            }
        }
    });

    window.addEventListener('beforeunload', (e) => {
        const hasRunning = Boolean(currentlyRunningCellId);
        const hasDirtyTab = typeof hasAnyDirtyWorkspaceTab === 'function' && hasAnyDirtyWorkspaceTab();
        if (hasRunning || hasDirtyTab) {
            e.preventDefault();
            e.returnValue = '';
        }
    });
}

// 7. Cluster Workers Inspector Modal

let disconnectedAgents = [];
let savedCloudNodes = [];
let blockedClusterNodes = [];
let cloudPanelOpen = false;

async function fetchAndShowAgents(silent = false) {
    try {
        const [availRes, cloudRes, blockedRes] = await Promise.all([
            fetch('/api/available'),
            fetch('/api/cloud-nodes').catch(() => null),
            fetch('/api/nodes/blocked').catch(() => null)
        ]);
        if (!availRes.ok) throw new Error('Failed to fetch');
        const json = await availRes.json();

        const agents = (json.agents || []).filter(a => a.nodeId !== 'notebook-engine');
        disconnectedAgents = (json.disconnected || []).filter(a => a.nodeId !== 'notebook-engine');
        availableAgents = agents;

        if (cloudRes && cloudRes.ok) {
            const cJson = await cloudRes.json();
            savedCloudNodes = cJson.cloudNodes || [];
        }
        if (blockedRes && blockedRes.ok) {
            const bJson = await blockedRes.json();
            blockedClusterNodes = bJson.blocked || [];
        }

        updateClusterBadge();
        updateAllAgentDropdowns();
        showAgentsModal(agents, disconnectedAgents, savedCloudNodes, blockedClusterNodes);
    } catch (err) {
        console.error(err);
        if (!silent) {
            showAgentsModal(availableAgents, disconnectedAgents, savedCloudNodes, blockedClusterNodes);
            showToast('Could not reach CommServer for live cluster data', 'warning');
        }
    }
}

function toggleCloudAddPanel() {
    cloudPanelOpen = !cloudPanelOpen;
    const panel = document.getElementById('cloud-add-panel');
    if (panel) panel.classList.toggle('hidden', !cloudPanelOpen);
}

function toggleCloudBulkMode(isBulk) {
    const singleEl = document.getElementById('cloud-single-fields');
    const hookRowEl = document.getElementById('cloud-hook-section');
    const bulkEl = document.getElementById('cloud-bulk-fields');
    if (singleEl) singleEl.classList.toggle('hidden', isBulk);
    if (hookRowEl) hookRowEl.classList.toggle('hidden', isBulk);
    if (bulkEl) bulkEl.classList.toggle('hidden', !isBulk);
}

function toggleCloudHookProvider(provider, prefix = 'cloud') {
    const awsEl = document.getElementById(`${prefix}-hook-aws-fields`);
    const customEl = document.getElementById(`${prefix}-hook-custom-fields`);
    if (awsEl) awsEl.classList.toggle('hidden', provider !== 'aws-ec2');
    if (customEl) customEl.classList.toggle('hidden', provider !== 'custom');
}

function readCloudHooksForm(prefix = 'cloud') {
    const provider = document.getElementById(`${prefix}-hook-provider`)?.value || 'none';
    if (provider === 'aws-ec2') {
        return {
            provider: 'aws-ec2',
            instanceId: document.getElementById(`${prefix}-hook-instance-id`)?.value?.trim() || '',
            region: document.getElementById(`${prefix}-hook-region`)?.value?.trim() || '',
            securityGroupId: document.getElementById(`${prefix}-hook-sg-id`)?.value?.trim() || '',
            wsPort: Number(document.getElementById(`${prefix}-hook-port`)?.value || 8765) || 8765,
        };
    }
    if (provider === 'custom') {
        return {
            provider: 'custom',
            resolveCmd: document.getElementById(`${prefix}-hook-resolve-cmd`)?.value?.trim() || '',
            preConnectCmd: document.getElementById(`${prefix}-hook-preconnect-cmd`)?.value?.trim() || '',
            wsPort: Number(document.getElementById(`${prefix}-hook-port`)?.value || 8765) || 8765,
        };
    }
    return { provider: 'none' };
}

async function copyCloudCommand(text) {
    try {
        await navigator.clipboard.writeText(text);
        showToast('Cloud command copied', 'success');
    } catch {
        showToast('Copy failed — select text manually', 'warning');
    }
}

async function submitCloudServerForm(event) {
    event.preventDefault();
    const isBulk = document.getElementById('cloud-bulk-toggle')?.checked;
    const token = document.getElementById('cloud-token-input')?.value?.trim() || '';
    const submitBtn = document.getElementById('cloud-connect-btn');
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Connecting…';
    }

    try {
        if (isBulk) {
            const raw = document.getElementById('cloud-bulk-urls')?.value || '';
            const urls = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
            const labelPrefix = document.getElementById('cloud-bulk-prefix')?.value?.trim() || 'gpu-node';
            if (urls.length === 0) {
                showToast('Enter at least one WebSocket URL', 'warning');
                return;
            }
            const res = await fetch('/api/cloud-nodes/batch', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ urls, token, labelPrefix })
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Bulk connect failed');
            const connectedCount = (data.results || []).filter(r => r.cloudNode?.connected).length;
            showToast(`Cloud cluster: ${connectedCount}/${urls.length} connected`, connectedCount > 0 ? 'success' : 'warning');
        } else {
            const label = document.getElementById('cloud-label-input')?.value?.trim() || '';
            const wsUrl = document.getElementById('cloud-url-input')?.value?.trim() || '';
            const hooks = readCloudHooksForm('cloud');
            const hasHook = hooks.provider !== 'none';
            if (!wsUrl && !hasHook) {
                showToast('Enter a WebSocket URL or configure an Auto-Reconnect Hook', 'warning');
                return;
            }
            const res = await fetch('/api/cloud-nodes', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ label, wsUrl, token, hooks })
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Failed to connect cloud server');
            showToast(
                data.cloudNode?.connected ? `Connected cloud server: ${data.cloudNode.label}` : 'Cloud server saved; connecting in background',
                data.cloudNode?.connected ? 'success' : 'info'
            );
        }
        cloudPanelOpen = false;
        await fetchAndShowAgents();
    } catch (err) {
        showToast(err.message || 'Cloud connection failed', 'error');
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Connect';
        }
    }
}

async function runCloudNodeHookNow(cloudId, label) {
    showToast(`Running hook for ${label}…`, 'info');
    try {
        const res = await fetch(`/api/cloud-nodes/${encodeURIComponent(cloudId)}/run-hook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Hook failed');
        const msg = data.changed
            ? `Updated ${label} → ${data.wsUrl}${data.reconnected ? ' (connected)' : ''}`
            : (data.message || `Hook ran for ${label}`);
        showToast(msg, data.reconnected ? 'success' : 'info');
        await fetchAndShowAgents();
    } catch (err) {
        showToast(err.message || `Hook failed for ${label}`, 'error');
        await fetchAndShowAgents(true);
    }
}

function openCloudHooksModal(cloudId) {
    const cloud = (savedCloudNodes || []).find(c => c.id === cloudId);
    if (!cloud) {
        showToast('Cloud node configuration not found', 'warning');
        return;
    }
    const h = cloud.hooks || {};
    const provider = h.provider || 'none';
    const existing = document.getElementById('cloud-hooks-modal');
    if (existing) existing.remove();

    const modal = document.createElement('div');
    modal.id = 'cloud-hooks-modal';
    modal.className = 'modal-backdrop';
    modal.addEventListener('click', (e) => {
        if (e.target === modal) modal.remove();
    });
    modal.innerHTML = `
        <div class="modal-dialog wb-modal-dialog" role="dialog" aria-modal="true" aria-label="Cloud Hooks">
            <div class="modal-header">
                <div class="modal-title-group">
                    <h2 class="modal-title">Cloud Endpoint &amp; Reconnect Hooks</h2>
                    <span class="modal-subtitle">${escapeHtml(cloud.label)} (${escapeHtml(cloud.id)})</span>
                </div>
                <button type="button" class="icon-btn" onclick="document.getElementById('cloud-hooks-modal')?.remove()" aria-label="Close">
                    <svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
            </div>
            <form id="cloud-hooks-edit-form" class="modal-body wb-modal-body">
                <div class="wb-save-field">
                    <label class="form-label">WebSocket URL</label>
                    <input type="text" id="edit-cloud-url" class="cloud-input" value="${escapeHtml(cloud.wsUrl || '')}" placeholder="ws://cloud-ip:8765" />
                </div>
                <div class="wb-save-field">
                    <label class="form-label">Auto-Reconnect Hook Provider (Zero-Account / Free)</label>
                    <select id="edit-hook-provider" class="cloud-input" onchange="toggleCloudHookProvider(this.value, 'edit')">
                        <option value="none" ${provider === 'none' ? 'selected' : ''}>None (Static URL)</option>
                        <option value="aws-ec2" ${provider === 'aws-ec2' ? 'selected' : ''}>AWS EC2 (Resolve IP by Instance ID via AWS CLI)</option>
                        <option value="custom" ${provider === 'custom' ? 'selected' : ''}>Custom Shell Hook (Resolve Command)</option>
                    </select>
                </div>
                <div id="edit-hook-aws-fields" class="cloud-hook-grid ${provider === 'aws-ec2' ? '' : 'hidden'}">
                    <input type="text" id="edit-hook-instance-id" class="cloud-input" value="${escapeHtml(h.instanceId || '')}" placeholder="EC2 Instance ID (e.g. i-0051ebf23db0822d7)" />
                    <input type="text" id="edit-hook-region" class="cloud-input" value="${escapeHtml(h.region || '')}" placeholder="AWS Region (optional, e.g. us-east-1)" />
                    <input type="text" id="edit-hook-sg-id" class="cloud-input" value="${escapeHtml(h.securityGroupId || '')}" placeholder="Security Group ID (optional, auto-allow Head IP)" />
                    <input type="number" id="edit-hook-port" class="cloud-input" value="${escapeHtml(String(h.wsPort || 8765))}" placeholder="Worker Port (8765)" />
                </div>
                <div id="edit-hook-custom-fields" class="cloud-hook-grid ${provider === 'custom' ? '' : 'hidden'}">
                    <input type="text" id="edit-hook-resolve-cmd" class="cloud-input cloud-hook-full" value="${escapeHtml(h.resolveCmd || '')}" placeholder="Resolve command (prints new IP or ws://... to stdout)" />
                    <input type="text" id="edit-hook-preconnect-cmd" class="cloud-input cloud-hook-full" value="${escapeHtml(h.preConnectCmd || '')}" placeholder="Pre-connect command (optional, e.g. firewall sync or ssh -R)" />
                </div>
                ${h.lastHookResult ? `<div class="cloud-hook-status">Last hook: ${escapeHtml(h.lastHookResult)}</div>` : ''}
                <div class="wb-modal-footer">
                    ${h.hasResolveHook || h.hasPreConnectHook ? `<button type="button" class="worker-secondary-btn" onclick="document.getElementById('cloud-hooks-modal')?.remove(); runCloudNodeHookNow(${cfJsArg(cloud.id)}, ${cfJsArg(cloud.label)})">Run Hook Now</button>` : ''}
                    <button type="button" class="worker-secondary-btn" onclick="document.getElementById('cloud-hooks-modal')?.remove()">Cancel</button>
                    <button type="submit" class="worker-run-btn">Save &amp; Reconnect</button>
                </div>
            </form>
        </div>
    `;
    modal.querySelector('#cloud-hooks-edit-form')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const wsUrl = modal.querySelector('#edit-cloud-url')?.value?.trim() || '';
        const hooks = readCloudHooksForm('edit');
        try {
            const res = await fetch(`/api/cloud-nodes/${encodeURIComponent(cloud.id)}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ wsUrl: wsUrl || undefined, hooks, reconnect: true, runHook: true })
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Failed to update cloud node');
            modal.remove();
            showToast(`Updated ${cloud.label}; reconnecting…`, 'success');
            await fetchAndShowAgents();
        } catch (err) {
            showToast(err.message || 'Update failed', 'error');
        }
    });
    document.body.appendChild(modal);
    requestAnimationFrame(() => modal.classList.add('open'));
}

async function removeClusterNode(nodeId, nodeName, blockNode = false) {
    const actionLabel = blockNode ? 'Remove & Block' : 'Remove';
    const ok = await confirmActionModal(
        `${actionLabel} Worker`,
        `${actionLabel} "${nodeName}" from the cluster? Active tasks will fail over to remaining workers.`,
        actionLabel,
        true
    );
    if (!ok) return;

    try {
        const res = await fetch(`/api/nodes/${encodeURIComponent(nodeId)}/remove`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ block: blockNode, reason: blockNode ? 'Blocked from Head UI' : 'Removed from Head UI' })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to remove device');

        cells.forEach(c => {
            const sel = document.getElementById(`agent-select-${c.id}`);
            if ((sel && sel.value === nodeId) || c.lastAgent === nodeId) {
                const fallback = availableAgents.length > 1 ? 'auto' : 'current';
                c.lastAgent = fallback;
                if (sel) {
                    sel.value = fallback;
                    syncAgentSelectStyle(sel);
                }
            }
        });
        saveBuffer();
        showToast(blockNode ? `Removed & blocked ${nodeName}` : `Removed ${nodeName}`, 'success');
        await fetchAndShowAgents();
    } catch (err) {
        showToast(err.message || 'Could not remove node', 'error');
    }
}

async function removeCloudConfig(cloudId, label) {
    try {
        const res = await fetch(`/api/cloud-nodes/${encodeURIComponent(cloudId)}`, { method: 'DELETE' });
        if (!res.ok) throw new Error('Failed to remove cloud endpoint');
        showToast(`Removed cloud endpoint ${label}`, 'info');
        await fetchAndShowAgents();
    } catch (err) {
        showToast(err.message || 'Failed to remove cloud endpoint', 'error');
    }
}

async function reconnectClusterNode(nodeId, nodeName) {
    showToast(`Reconnecting ${nodeName}…`, 'info');
    try {
        const res = await fetch(`/api/nodes/${encodeURIComponent(nodeId)}/reconnect`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Reconnect failed');
        showToast(
            data.reconnected ? `Reconnected ${nodeName}` : (data.message || `Reconnect requested for ${nodeName}`),
            data.reconnected ? 'success' : 'info'
        );
        await fetchAndShowAgents();
    } catch (err) {
        showToast(err.message || `Could not reconnect ${nodeName}`, 'error');
        await fetchAndShowAgents(true);
    }
}

async function unblockClusterNode(nodeId) {
    try {
        const res = await fetch(`/api/nodes/${encodeURIComponent(nodeId)}/unblock`, { method: 'POST' });
        if (!res.ok) throw new Error('Failed to unblock node');
        showToast(`Unblocked ${nodeId}`, 'success');
        await fetchAndShowAgents();
    } catch (err) {
        showToast(err.message || 'Failed to unblock node', 'error');
    }
}

function renderWorkerCard(agent, isOffline = false) {
    const specs = agent.specs || {};
    const cpu = specs.CPU || {};
    const ram = specs.RAM || {};
    const os = specs.OS || {};
    const disk = (specs.Disk && specs.Disk.length > 0) ? specs.Disk[0] : {};
    const gpus = specs.GPU || [];

    const maxConcurrent = agent.maxConcurrent || 1;
    const isDraining = !isOffline && Boolean(agent.draining);
    let statusClass = 'idle';
    let statusLabel = `IDLE 0/${maxConcurrent}`;
    if (isOffline) {
        statusClass = agent.status === 'offline' ? 'offline' : 'reconnecting';
        const attempts = agent.retryAttempt ? ` #${agent.retryAttempt}` : '';
        statusLabel = agent.status === 'offline' ? 'OFFLINE' : `RETRYING${attempts}`;
    } else if (isDraining) {
        statusClass = 'reconnecting';
        statusLabel = `DRAINING ${agent.activeTasks || 0}/${maxConcurrent}`;
    } else if ((agent.activeTasks || 0) > 0) {
        statusClass = 'busy';
        statusLabel = `BUSY ${agent.activeTasks}/${maxConcurrent}`;
    }
    const rt = agent.runtime || specs.Runtime || null;
    const nodeTags = Array.isArray(agent.tags) ? agent.tags : [];

    const origin = agent.origin === 'cloud' ? 'cloud' : 'lan';
    const originLabel = origin === 'cloud' ? 'CLOUD' : 'LAN';

    const totalRamGb = ram.total ? (ram.total / (1024 ** 3)).toFixed(1) : 0;
    const freeRamGb = ram.free ? (ram.free / (1024 ** 3)).toFixed(1) : 0;
    const usedRamPct = ram.total > 0 ? Math.min(100, Math.max(0, Math.round(((ram.total - ram.free) / ram.total) * 100))) : 0;
    const diskTotalGb = disk.total || disk.size ? Math.round((disk.total || disk.size) / (1024 ** 3)) : 0;
    const diskFreeGb = disk.available != null ? Math.round(disk.available / (1024 ** 3)) : 0;
    const diskUsedPct = diskTotalGb > 0 ? Math.min(100, Math.max(0, Math.round(((diskTotalGb - diskFreeGb) / diskTotalGb) * 100))) : 0;
    const cpuLoad = cpu.loadPercent !== undefined ? Math.min(100, Math.max(0, Math.round(cpu.loadPercent))) : null;
    const lastSeen = new Date(agent.lastSeen || Date.now()).toLocaleTimeString();

    const cpuTitle = `${cpu.manufacturer || ''} ${cpu.brand || ''}`.trim() || (isOffline ? 'Reconnecting…' : 'Unknown CPU');
    const gpuTitle = gpus.length > 0 ? `${gpus.length}x ${gpus.map(g => g.name).join(', ')}` : 'No GPU (CPU-Only)';
    const gpuSub = isOffline && agent.lastError
        ? agent.lastError
        : (gpus.length > 0 && gpus[0].memoryFreeMB != null
            ? `${gpus.reduce((s, g) => s + (g.memoryFreeMB || 0), 0)} / ${gpus.reduce((s, g) => s + (g.memoryTotalMB || 0), 0)} MB VRAM free`
            : `${os.platform || 'Linux'} ${os.arch || ''} · ${os.hostname || 'Container'}`.trim());

    const safeId = escapeHtml(agent.nodeId);
    const safeName = escapeHtml(agent.nodeName || agent.nodeId);
    const safeCloudId = agent.cloudId ? escapeHtml(agent.cloudId) : '';
    const hookInfo = agent.hooks || null;
    const hookTag = hookInfo && hookInfo.provider && hookInfo.provider !== 'none'
        ? `<span class="ops-mini-pill" title="${escapeHtml(hookInfo.lastHookResult || hookInfo.instanceId || hookInfo.provider)}">HOOK: ${escapeHtml(hookInfo.provider)}</span>`
        : '';

    return `
        <div class="worker-card ${isOffline ? 'is-offline' : ''}">
            <div class="worker-card-header">
                <div class="worker-identity">
                    <span class="worker-dot ${statusClass}"></span>
                    <span class="worker-name">${safeName}</span>
                    <span class="worker-origin-tag ${origin}">${originLabel}</span>
                    ${gpus.length > 0 ? `<span class="worker-origin-tag gpu">${gpus.length} GPU</span>` : ''}
                    ${hookTag}
                    ${rt && rt.pythonMinor ? `<span class="ops-mini-pill">Py ${escapeHtml(rt.pythonMinor)}</span>` : ''}
                    ${nodeTags.map(t => `<span class="ops-mini-pill">@${escapeHtml(t)}</span>`).join('')}
                    <span class="worker-id">${safeId} &middot; ${escapeHtml(agent.ip || 'LAN')}</span>
                    <span class="worker-status-tag ${statusClass}">${statusLabel}</span>
                </div>
                <div class="worker-actions">
                    <span class="worker-ping">${isOffline ? 'Last' : 'Ping'} ${escapeHtml(lastSeen)}</span>
                    ${isOffline ? '' : `<button type="button" class="worker-run-btn" onclick="runRemoteOnNode(${cfJsArg(agent.nodeId)})">Run Active Cell</button>`}
                    ${isOffline ? '' : `<button type="button" class="worker-secondary-btn" onclick="opsToggleDrain(${cfJsArg(agent.nodeId)}, ${!isDraining})" title="${isDraining ? 'Resume scheduling tasks' : 'Drain worker (no new tasks)'}">${isDraining ? 'Resume' : 'Drain'}</button>`}
                    ${agent.cloudId ? `<button type="button" class="worker-secondary-btn" onclick="openCloudHooksModal(${cfJsArg(agent.cloudId)})" title="Configure auto-reconnect hooks or edit URL">Hooks</button>` : ''}
                    <button type="button" class="worker-reconnect-btn" onclick="reconnectClusterNode(${cfJsArg(agent.nodeId)}, ${cfJsArg(agent.nodeName || agent.nodeId)})" title="Reconnect worker (runs resolve hook if configured)">Reconnect</button>
                    <button type="button" class="worker-remove-btn" onclick="removeClusterNode(${cfJsArg(agent.nodeId)}, ${cfJsArg(agent.nodeName || agent.nodeId)}, false)" title="Evict device from cluster">Remove</button>
                    <button type="button" class="worker-block-btn" onclick="removeClusterNode(${cfJsArg(agent.nodeId)}, ${cfJsArg(agent.nodeName || agent.nodeId)}, true)" title="Evict and block device from reconnecting">Block</button>
                </div>
            </div>
            <div class="worker-spec-grid">
                <div class="worker-spec">
                    <div class="worker-spec-label">CPU</div>
                    <div class="worker-spec-primary" title="${escapeHtml(cpuTitle)}">${escapeHtml(cpuTitle)}</div>
                    <div class="worker-spec-secondary">${cpu.physicalCores || cpu.cores || '?'} vCPUs @ ${escapeHtml(cpu.speed || '?')}${cpuLoad !== null ? ` · ${cpuLoad}%` : ''}</div>
                    ${cpuLoad !== null ? `<div class="meter-track"><div class="meter-fill" style="width:${cpuLoad}%"></div></div>` : ''}
                </div>
                <div class="worker-spec">
                    <div class="worker-spec-label">RAM</div>
                    <div class="worker-spec-primary">${totalRamGb ? `${freeRamGb} / ${totalRamGb} GB free` : 'Unknown'}</div>
                    <div class="worker-spec-secondary">${usedRamPct}% used</div>
                    ${totalRamGb ? `<div class="meter-track"><div class="meter-fill" style="width:${usedRamPct}%"></div></div>` : ''}
                </div>
                <div class="worker-spec">
                    <div class="worker-spec-label">Storage</div>
                    <div class="worker-spec-primary">${diskTotalGb ? `${diskFreeGb} / ${diskTotalGb} GB free` : 'Unknown'}</div>
                    <div class="worker-spec-secondary">${escapeHtml(disk.mount || '/')} · ${diskUsedPct}% used</div>
                    ${diskTotalGb ? `<div class="meter-track"><div class="meter-fill" style="width:${diskUsedPct}%"></div></div>` : ''}
                </div>
                <div class="worker-spec">
                    <div class="worker-spec-label">GPU &amp; OS</div>
                    <div class="worker-spec-primary" title="${escapeHtml(gpuTitle)}">${escapeHtml(gpuTitle)}</div>
                    <div class="worker-spec-secondary">${escapeHtml(gpuSub)}</div>
                </div>
            </div>
        </div>
    `;
}

function showAgentsModal(agents, disconnected = [], cloudNodes = [], blockedNodes = []) {
    const totalCores = agents.reduce((sum, a) => sum + ((a.specs?.CPU?.physicalCores || a.specs?.CPU?.cores) || 0), 0);
    const totalGpus = agents.reduce((sum, a) => sum + ((a.specs?.GPU || []).length), 0);
    const totalFreeRamGb = (agents.reduce((sum, a) => sum + ((a.specs?.RAM?.free || 0) / (1024 ** 3)), 0)).toFixed(1);
    const subtitleText = `${agents.length} online${disconnected.length > 0 ? ` · ${disconnected.length} reconnecting` : ''}${totalGpus > 0 ? ` · ${totalGpus} GPU${totalGpus > 1 ? 's' : ''}` : ''}`;

    const pipCmd = 'pip install "git+https://github.com/sRiSh-JaNa-tech/ComputeFabric.git#subdirectory=computefabric" && cf-cloud-worker run --mode server --listen-port 8765 --token <YOUR_CLUSTER_TOKEN>';
    const showCloudPanel = cloudPanelOpen || (agents.length === 0 && disconnected.length === 0);
    const cloudPanelHtml = `
        <div id="cloud-add-panel" class="cloud-add-panel ${showCloudPanel ? '' : 'hidden'}">
            <div class="cloud-panel-header">
                <div>
                    <div class="cloud-panel-title">Connect Cloud Server or GPU Cluster</div>
                    <div class="cloud-panel-sub">Run the nonstop self-healing worker package on any cloud VM, then connect by WebSocket URL.</div>
                </div>
                <label class="cloud-bulk-switch">
                    <input type="checkbox" id="cloud-bulk-toggle" onchange="toggleCloudBulkMode(this.checked)">
                    <span>Bulk GPU Cluster</span>
                </label>
            </div>
            <div class="cloud-cmd-row">
                <code class="cloud-cmd-code">${escapeHtml(pipCmd)}</code>
                <button type="button" class="worker-secondary-btn" onclick="copyCloudCommand(${cfJsArg(pipCmd)})">Copy</button>
            </div>
            <form class="cloud-form" onsubmit="submitCloudServerForm(event)">
                <div id="cloud-single-fields" class="cloud-form-grid">
                    <input type="text" id="cloud-label-input" class="cloud-input" placeholder="Label (e.g. aws-t3micro-1)" />
                    <input type="text" id="cloud-url-input" class="cloud-input" placeholder="ws://cloud-ip:8765 (optional if hook set)" />
                </div>
                <div id="cloud-hook-section" class="cloud-hook-section">
                    <div class="cloud-hook-row">
                        <label class="form-label" for="cloud-hook-provider">Auto-Reconnect Hook</label>
                        <select id="cloud-hook-provider" class="cloud-input" onchange="toggleCloudHookProvider(this.value, 'cloud')">
                            <option value="none">None (Static URL)</option>
                            <option value="aws-ec2">AWS EC2 (Resolve IP by Instance ID)</option>
                            <option value="custom">Custom Command Hook</option>
                        </select>
                    </div>
                    <div id="cloud-hook-aws-fields" class="cloud-hook-grid hidden">
                        <input type="text" id="cloud-hook-instance-id" class="cloud-input" placeholder="Instance ID (e.g. i-0051ebf23db0822d7)" />
                        <input type="text" id="cloud-hook-region" class="cloud-input" placeholder="Region (optional)" />
                        <input type="text" id="cloud-hook-sg-id" class="cloud-input" placeholder="Security Group ID (optional, sync Head IP)" />
                        <input type="number" id="cloud-hook-port" class="cloud-input" value="8765" placeholder="Port (8765)" />
                    </div>
                    <div id="cloud-hook-custom-fields" class="cloud-hook-grid hidden">
                        <input type="text" id="cloud-hook-resolve-cmd" class="cloud-input cloud-hook-full" placeholder="Resolve command (prints new IP or ws://... to stdout)" />
                        <input type="text" id="cloud-hook-preconnect-cmd" class="cloud-input cloud-hook-full" placeholder="Pre-connect command (optional)" />
                    </div>
                </div>
                <div id="cloud-bulk-fields" class="cloud-bulk-fields hidden">
                    <input type="text" id="cloud-bulk-prefix" class="cloud-input" placeholder="Label prefix (e.g. gpu-cluster)" value="gpu-cluster" />
                    <textarea id="cloud-bulk-urls" class="cloud-textarea" rows="3" placeholder="One cloud worker URL per line:&#10;ws://10.0.1.11:8765&#10;ws://10.0.1.12:8765"></textarea>
                </div>
                <div class="cloud-form-actions">
                    <input type="password" id="cloud-token-input" class="cloud-input cloud-token-input" placeholder="Cluster Token (optional if matching Head)" />
                    <button type="submit" id="cloud-connect-btn" class="worker-run-btn">Connect</button>
                </div>
            </form>
        </div>
    `;

    let bodyHtml = '';

    if (agents.length === 0 && disconnected.length === 0) {
        bodyHtml = `
            <div class="modal-empty">
                <p class="modal-empty-title">No worker nodes connected</p>
                <p class="modal-empty-sub">Start a ComputeAgent container on your LAN or connect a cloud VM / GPU cluster above.</p>
                <pre class="modal-empty-code">docker compose -f docker-compose.worker.yml up --build -d</pre>
            </div>
        `;
    } else {
        bodyHtml = [
            ...agents.map(a => renderWorkerCard(a, false)),
            ...disconnected.map(d => renderWorkerCard(d, true))
        ].join('');
    }

    let extraSectionsHtml = '';
    if ((blockedNodes || []).length > 0) {
        extraSectionsHtml += `
            <div class="cluster-sublist">
                <div class="cluster-sublist-title">Blocked Devices</div>
                ${blockedNodes.map(b => `
                    <div class="cluster-sublist-row">
                        <span><strong>${escapeHtml(b.nodeName)}</strong> (<code>${escapeHtml(b.nodeId)}</code>) · ${escapeHtml(b.reason)}</span>
                        <button type="button" class="worker-secondary-btn" onclick="unblockClusterNode(${cfJsArg(b.nodeId)})">Unblock</button>
                    </div>
                `).join('')}
            </div>
        `;
    }

    // If modal is already open, update Cluster pane & header stats in-place so Patch/Systems tabs never flicker or lose typed input
    const existing = document.getElementById('agents-modal');
    if (existing) {
        const subEl = existing.querySelector('.modal-subtitle');
        if (subEl) subEl.textContent = subtitleText;
        const statVals = existing.querySelectorAll('.modal-stats-strip .stat-value');
        if (statVals.length >= 4) {
            statVals[0].textContent = String(agents.length);
            statVals[1].textContent = String(totalCores);
            statVals[2].textContent = String(totalGpus);
            statVals[3].textContent = `${totalFreeRamGb} GB`;
        }
        const clusterPane = existing.querySelector('#ops-pane-cluster');
        if (clusterPane) {
            clusterPane.innerHTML = `${cloudPanelHtml}${bodyHtml}${extraSectionsHtml}`;
            return;
        }
        existing.remove();
    }

    const modal = document.createElement('div');
    modal.id = 'agents-modal';
    modal.className = 'modal-backdrop';
    modal.addEventListener('click', (e) => {
        if (e.target === modal) closeAgentsModal();
    });

    const activeTab = window.activeClusterModalTab || 'cluster';
    const tabsBarHtml = typeof renderClusterModalTabsBar === 'function' ? renderClusterModalTabsBar(activeTab) : '';

    modal.innerHTML = `
        <div class="modal-dialog ops-modal-dialog" id="agents-modal-box" role="dialog" aria-modal="true" aria-label="Cluster, Patch & Systems Manager">
            <div class="modal-header">
                <div class="modal-title-group">
                    <h2 class="modal-title">Cluster Management</h2>
                    <span class="modal-subtitle">${subtitleText}</span>
                </div>
                <div class="modal-header-actions">
                    <button type="button" class="worker-run-btn" onclick="switchClusterModalTab('cluster'); toggleCloudAddPanel();">+ Add Cloud Server</button>
                    <button type="button" class="icon-btn" onclick="closeAgentsModal()" aria-label="Close">
                        <svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                    </button>
                </div>
            </div>
            ${tabsBarHtml}
            <div class="modal-stats-strip">
                <div class="stat-cell">
                    <div class="stat-label">Workers</div>
                    <div class="stat-value">${agents.length}</div>
                </div>
                <div class="stat-cell">
                    <div class="stat-label">CPU Cores</div>
                    <div class="stat-value">${totalCores}</div>
                </div>
                <div class="stat-cell">
                    <div class="stat-label">GPUs</div>
                    <div class="stat-value">${totalGpus}</div>
                </div>
                <div class="stat-cell">
                    <div class="stat-label">Free RAM</div>
                    <div class="stat-value">${totalFreeRamGb} GB</div>
                </div>
            </div>
            <div class="modal-body">
                <div id="ops-pane-cluster" class="ops-tab-pane ${activeTab === 'cluster' ? '' : 'hidden'}">${cloudPanelHtml}${bodyHtml}${extraSectionsHtml}</div>
                <div id="ops-pane-patch" class="ops-tab-pane ${activeTab === 'patch' ? '' : 'hidden'}"></div>
                <div id="ops-pane-systems" class="ops-tab-pane ${activeTab === 'systems' ? '' : 'hidden'}"></div>
            </div>
        </div>
    `;

    document.body.appendChild(modal);
    requestAnimationFrame(() => modal.classList.add('open'));
    if (activeTab === 'patch' && typeof loadPatchTabData === 'function') {
        loadPatchTabData(false);
    } else if (activeTab === 'systems' && typeof loadSystemsTabData === 'function') {
        loadSystemsTabData();
    }
}

function closeAgentsModal() {
    const modal = document.getElementById('agents-modal');
    if (!modal) return;
    modal.classList.remove('open');
    setTimeout(() => modal.remove(), 170);
}

function runRemoteOnNode(nodeId) {
    if (!activeCellId) {
        showToast('No active cell to run', 'error');
        return;
    }
    closeAgentsModal();
    const selectLabel = document.getElementById(`agent-select-${activeCellId}`);
    if (selectLabel) {
        selectLabel.value = nodeId;
        syncAgentSelectStyle(selectLabel);
    }
    runCell(activeCellId, true, nodeId);
}

function updateClusterBadge() {
    const badge = document.getElementById('cluster-count-badge');
    const offlineBadge = document.getElementById('cluster-offline-badge');
    const pill = document.getElementById('cluster-btn');
    const onlineCount = availableAgents.length;
    const offlineCount = (disconnectedAgents || []).length;
    if (badge) badge.textContent = String(onlineCount);
    if (offlineBadge) {
        offlineBadge.textContent = `${offlineCount} offline`;
        offlineBadge.classList.toggle('hidden', offlineCount === 0);
    }
    if (pill) {
        pill.classList.toggle('has-workers', onlineCount > 0);
        pill.classList.toggle('has-offline', offlineCount > 0);
        pill.title = offlineCount > 0
            ? `${onlineCount} worker${onlineCount === 1 ? '' : 's'} online, ${offlineCount} offline/reconnecting — click to inspect`
            : `${onlineCount} worker${onlineCount === 1 ? '' : 's'} online — click to inspect`;
    }
}

async function pollAgents() {
    try {
        const response = await fetch('/api/available');
        if (response.ok) {
            const json = await response.json();
            const nextOnline = (json.agents || []).filter(a => a.nodeId !== 'notebook-engine');
            const nextOffline = (json.disconnected || []).filter(a => a.nodeId !== 'notebook-engine');

            const nextOnlineIds = new Set(nextOnline.map(a => a.nodeId));
            if (_knownOnlineNodeIds !== null) {
                for (const a of nextOnline) {
                    if (!_knownOnlineNodeIds.has(a.nodeId)) {
                        showToast(`Worker connected: ${a.nodeName || a.nodeId}`, 'success');
                    }
                }
                for (const prevId of _knownOnlineNodeIds) {
                    if (!nextOnlineIds.has(prevId)) {
                        const off = nextOffline.find(d => d.nodeId === prevId);
                        showToast(`Worker offline: ${off?.nodeName || prevId}`, 'warning');
                    }
                }
            }
            _knownOnlineNodeIds = nextOnlineIds;
            availableAgents = nextOnline;
            disconnectedAgents = nextOffline;
            updateClusterBadge();
            updateAllAgentDropdowns();
        }
    } catch (e) {
        // silently fail
    }
}

function updateAllAgentDropdowns() {
    const hasAnyGpu = availableAgents.some(a => (a.specs?.GPU || []).length > 0);
    const dropdowns = document.querySelectorAll('.agent-dropdown');
    dropdowns.forEach(select => {
        const currentVal = select.value;
        select.innerHTML = '<option value="current">Local Kernel</option><option value="auto">Auto (Cluster)</option>';
        if (hasAnyGpu) {
            const gpuOpt = document.createElement('option');
            gpuOpt.value = 'auto-gpu';
            gpuOpt.textContent = 'Auto (GPU)';
            select.appendChild(gpuOpt);
        }
        availableAgents.forEach(agent => {
            const opt = document.createElement('option');
            opt.value = agent.nodeId;
            const label = agent.nodeName || agent.nodeId.substring(0, 12);
            const suffix = agent.nodeId.slice(-6);
            const gpus = agent.specs?.GPU || [];
            const prefix = agent.origin === 'cloud' ? 'Cloud' : 'Worker';
            const gpuBadge = gpus.length > 0 ? ` · ${gpus.length}x GPU` : '';
            opt.textContent = (label.includes(suffix) ? `${prefix}: ${label}` : `${prefix}: ${label} (${suffix})`) + gpuBadge;
            select.appendChild(opt);
        });

        const cellId = select.id.replace('agent-select-', '');
        const cellState = cells.find(c => c.id === cellId);
        const savedAgent = cellState?.lastAgent;

        const preferred = [currentVal, savedAgent].find(
            v => v && Array.from(select.options).some(o => o.value === v)
        );
        select.value = preferred || 'current';
        syncAgentSelectStyle(select);
    });
}

// 8. Persistence, Outputs & Export

function saveBuffer() {
    const state = {
        filename: currentFilename,
        cellCounter,
        execCounter,
        cells: cells.map(c => ({
            id: c.id,
            type: c.type,
            content: c.editor ? c.editor.getValue() : '',
            executionCount: c.executionCount,
            lastAgent: c.lastAgent,
            lastResult: c.lastResult,
            lastDurationMs: c.lastDurationMs
        }))
    };
    sessionStorage.setItem('computefabric_buffer', JSON.stringify(state));
}

function loadBuffer() {
    const raw = sessionStorage.getItem('computefabric_buffer');
    if (!raw) return false;
    try {
        const state = JSON.parse(raw);
        if (!state.cells || state.cells.length === 0) return false;

        if (state.filename) updateNotebookTitle(state.filename);
        state.cells.forEach(c => addCell(-1, c.type, c.content, c));
        cellCounter = state.cellCounter || cellCounter;
        execCounter = state.execCounter || execCounter;
        if (cells.length > 0) setActiveCell(cells[0].id, false);
        return true;
    } catch {
        return false;
    }
}

function jumpToCellLine(cellId, lineNum) {
    const cell = cells.find(c => c.id === cellId);
    if (!cell || !cell.editor) return;
    setActiveCell(cellId, true);
    const zeroLine = Math.max(0, Math.min(cell.editor.lineCount() - 1, Number(lineNum) - 1));
    cell.editor.setCursor({ line: zeroLine, ch: 0 });
    cell.editor.scrollIntoView({ line: zeroLine, ch: 0 }, 80);
    cell.editor.addLineClass(zeroLine, 'background', 'cm-error-flash-line');
    setTimeout(() => {
        try { cell.editor.removeLineClass(zeroLine, 'background', 'cm-error-flash-line'); } catch {}
    }, 1600);
}

async function quickInstallMissingModule(pkgName) {
    const safePkg = String(pkgName || '').replace(/[^a-zA-Z0-9._-]/g, '');
    if (!safePkg) return;
    if (typeof toggleTerminalDrawer === 'function' && typeof runTerminalCommand === 'function') {
        toggleTerminalDrawer(true);
        await runTerminalCommand(`pip install ${safePkg}`);
    } else {
        showToast(`Run: pip install ${safePkg}`, 'info');
    }
}

function renderEnhancedErrorHtml(cellId, rawError) {
    const text = String(rawError || '');
    const baseHtml = typeof ansiToHtml === 'function' ? ansiToHtml(text) : escapeHtml(text);
    const linkedHtml = baseHtml.replace(
        /\bline (\d+)\b/g,
        (match, ln) => `<button type="button" class="tb-line-link" onclick="jumpToCellLine('${escapeHtml(cellId)}', ${Number(ln)})" title="Jump to line ${Number(ln)} in cell">${match}</button>`
    );

    let quickFixHtml = '';
    const modMatch = text.match(/ModuleNotFoundError:\s+No module named ['"]([A-Za-z0-9_.-]+)['"]/);
    if (modMatch && modMatch[1]) {
        const rootPkg = modMatch[1].split('.')[0];
        const safePkg = escapeHtml(rootPkg);
        quickFixHtml = `
            <div class="error-quickfix-bar">
                <span>Missing Python package <code>${safePkg}</code></span>
                <button type="button" class="mini-btn" onclick="quickInstallMissingModule('${safePkg}')">Install in Terminal</button>
                <button type="button" class="mini-btn" onclick="fetchAndShowAgents().then(() => typeof switchClusterModalTab === 'function' && switchClusterModalTab('patch'))">Install Across Cluster</button>
            </div>
        `;
    }
    return `${quickFixHtml}<pre class="output-text">${linkedHtml}</pre>`;
}

function renderOutputs(id, data, executionCount) {
    const outputRow = document.getElementById(`output-row-${id}`);
    const outputArea = document.getElementById(`output-${id}`);
    const outPrompt = document.getElementById(`prompt-out-${id}`);

    outputArea.innerHTML = '';
    outputArea.className = 'output-area';

    const hasOutput = data.output && data.output.trim().length > 0;
    const hasImages = data.images && data.images.length > 0;
    const hasRich = Array.isArray(data.richOutputs) && data.richOutputs.length > 0;
    const hasError = !!data.error;

    if (hasError) {
        outputRow.classList.remove('hidden');
        outPrompt.textContent = 'Error';
        outputArea.classList.add('output-error');
        outputArea.innerHTML = renderEnhancedErrorHtml(id, data.error);
    } else if (hasOutput || hasImages || hasRich) {
        outputRow.classList.remove('hidden');
        outPrompt.textContent = executionCount != null ? `Out [${executionCount}]` : 'Out';

        if (hasOutput) {
            const textBlock = document.createElement('pre');
            textBlock.className = 'output-text';
            if (typeof ansiToHtml === 'function') {
                textBlock.innerHTML = ansiToHtml(data.output);
            } else {
                textBlock.textContent = stripAnsi(data.output);
            }
            outputArea.appendChild(textBlock);
        }

        if (hasRich && typeof renderRichOutputBundles === 'function') {
            renderRichOutputBundles(outputArea, data.richOutputs);
        }

        if (hasImages) {
            data.images.forEach((imgBase64) => {
                const imgWrapper = document.createElement('div');
                imgWrapper.className = 'output-image';
                const img = document.createElement('img');
                img.src = `data:image/png;base64,${imgBase64}`;
                img.alt = 'Plot output';
                imgWrapper.appendChild(img);
                outputArea.appendChild(imgWrapper);
            });
        }
    } else {
        outputRow.classList.add('hidden');
    }
}

function getCellTargetValue(cell) {
    const sel = document.getElementById(`agent-select-${cell.id}`);
    return (sel && sel.value) || cell.lastAgent || 'current';
}

function getTargetDisplayLabel(target, selEl = null) {
    if (target === 'current') return 'Local Kernel';
    if (target === 'auto') return 'Auto (Cluster)';
    if (target === 'auto-gpu') return 'Auto (GPU)';
    const matched = availableAgents.find(a => a.nodeId === target);
    if (matched) {
        return matched.nodeName ? `Worker: ${matched.nodeName} (${matched.nodeId})` : `Worker: ${matched.nodeId}`;
    }
    if (selEl) {
        const opt = Array.from(selEl.options).find(o => o.value === target);
        if (opt) return opt.textContent;
    }
    return `Worker: ${target}`;
}

function getAgentSpecsSummary(agent) {
    if (!agent || !agent.specs) return null;
    const cpu = agent.specs.CPU || {};
    const ram = agent.specs.RAM || {};
    const cores = cpu.physicalCores || cpu.cores || null;
    const ramTotalGB = ram.total ? Number((ram.total / (1024 ** 3)).toFixed(2)) : null;
    return {
        nodeId: agent.nodeId,
        nodeName: agent.nodeName || agent.nodeId,
        cores,
        ramTotalGB,
        maxConcurrent: agent.maxConcurrent ?? 1,
        ip: agent.ip || null
    };
}

function getCellConfiguration(cell, index) {
    const sel = document.getElementById(`agent-select-${cell.id}`);
    const target = cell.type === 'code' ? getCellTargetValue(cell) : null;
    const config = {
        index: index + 1,
        id: cell.id,
        type: cell.type
    };

    if (cell.type === 'code') {
        config.target = target;
        config.targetLabel = getTargetDisplayLabel(target, sel);

        const configuredAgent = availableAgents.find(a => a.nodeId === target);
        if (configuredAgent) {
            config.worker = getAgentSpecsSummary(configuredAgent);
        }

        if (cell.executionCount != null || cell.lastResult || cell.lastDurationMs != null) {
            const executedId = cell.lastResult?.executedOn || null;
            const executedName = cell.lastResult?.nodeName || executedId || (target === 'current' ? 'Local Kernel' : null);
            config.lastRun = {
                executionCount: cell.executionCount ?? null,
                executedOn: executedName,
                durationMs: cell.lastDurationMs != null ? Math.round(cell.lastDurationMs) : null
            };
            if (!config.worker && executedId) {
                const ranAgent = availableAgents.find(a => a.nodeId === executedId || a.nodeName === executedName);
                if (ranAgent) config.worker = getAgentSpecsSummary(ranAgent);
            }
        }
    }

    return config;
}

function formatCellConfigSummary(cfg) {
    if (cfg.type !== 'code') {
        return `type=${cfg.type}`;
    }
    const parts = [
        `target=${cfg.target}`,
        `label="${cfg.targetLabel}"`
    ];
    if (cfg.worker) {
        if (cfg.worker.cores != null) parts.push(`cores=${cfg.worker.cores}`);
        if (cfg.worker.ramTotalGB != null) parts.push(`ram=${cfg.worker.ramTotalGB}GB`);
        if (cfg.worker.maxConcurrent != null) parts.push(`maxConcurrent=${cfg.worker.maxConcurrent}`);
    }
    if (cfg.lastRun) {
        const runBits = [];
        if (cfg.lastRun.executedOn) runBits.push(cfg.lastRun.executedOn);
        if (cfg.lastRun.durationMs != null) runBits.push(`${cfg.lastRun.durationMs}ms`);
        if (cfg.lastRun.executionCount != null) runBits.push(`In [${cfg.lastRun.executionCount}]`);
        if (runBits.length > 0) parts.push(`lastRun=${runBits.join(', ')}`);
    }
    return parts.join(' | ');
}

function buildPythonExportContent() {
    const lines = [
        '# -*- coding: utf-8 -*-',
        `"""ComputeFabric Python Export: ${currentFilename || 'Untitled.py'}"""`,
        `# Exported: ${new Date().toISOString()}`
    ];

    if (availableAgents.length > 0) {
        const clusterSummary = availableAgents.map(a => {
            const s = getAgentSpecsSummary(a);
            return `${s.nodeName} [id=${s.nodeId}, cores=${s.cores ?? '?'}, ram=${s.ramTotalGB ?? '?'}GB, maxConcurrent=${s.maxConcurrent}]`;
        }).join('; ');
        lines.push(`# Cluster Workers: ${clusterSummary}`);
    } else {
        lines.push('# Cluster Workers: none connected (Local Kernel only)');
    }

    lines.push('');

    cells.forEach((c, idx) => {
        const cfg = getCellConfiguration(c, idx);
        const source = c.editor ? c.editor.getValue() : '';

        if (c.type === 'code') {
            lines.push(`# %% [cell ${cfg.index} | id=${cfg.id} | type=code]`);
        } else {
            lines.push(`# %% [${c.type}] [cell ${cfg.index} | id=${cfg.id}]`);
        }
        lines.push(`# Cell Configuration: ${formatCellConfigSummary(cfg)}`);
        lines.push(`# cf:config ${JSON.stringify(cfg)}`);

        if (c.type === 'code') {
            lines.push(source);
        } else {
            const commented = source
                .split('\n')
                .map(line => (line.length > 0 ? `# ${line}` : '#'))
                .join('\n');
            lines.push(commented);
        }
        lines.push('');
    });

    return lines.join('\n');
}

function parsePythonExportContent(text) {
    const rawLines = text.replace(/\r\n/g, '\n').split('\n');
    const markerRegex = /^# %%(?:\s+\[(markdown|raw)\])?(?:\s+\[cell\s+\d+\s*\|\s*id=([^\s|\]]+)(?:\s*\|\s*type=(code|markdown|raw))?\])?/;
    const parsedCells = [];
    let current = null;

    for (const line of rawLines) {
        const markerMatch = line.match(markerRegex);
        if (markerMatch) {
            if (current) parsedCells.push(current);
            const explicitType = markerMatch[1] || markerMatch[3] || 'code';
            current = {
                type: explicitType,
                lastAgent: 'current',
                executionCount: null,
                bodyLines: []
            };
            continue;
        }

        if (!current) {
            continue;
        }

        if (line.startsWith('# Cell Configuration:') && current.bodyLines.length === 0) {
            continue;
        }
        if (line.startsWith('# cf:config ') && current.bodyLines.length === 0) {
            try {
                const cfg = JSON.parse(line.slice('# cf:config '.length));
                if (cfg.type) current.type = cfg.type;
                if (cfg.target) current.lastAgent = cfg.target;
                if (cfg.worker && cfg.worker.nodeName) current.targetNodeName = cfg.worker.nodeName;
                if (cfg.lastRun && cfg.lastRun.executionCount != null) {
                    current.executionCount = cfg.lastRun.executionCount;
                }
            } catch {
                // ignore malformed config comment
            }
            continue;
        }

        current.bodyLines.push(line);
    }

    if (current) parsedCells.push(current);

    if (parsedCells.length === 0) {
        return [{
            type: 'code',
            lastAgent: 'current',
            executionCount: null,
            source: text
        }];
    }

    return parsedCells.map(cell => {
        while (cell.bodyLines.length > 0 && cell.bodyLines[cell.bodyLines.length - 1] === '') {
            cell.bodyLines.pop();
        }
        let bodyLines = cell.bodyLines;
        if (cell.type !== 'code') {
            bodyLines = bodyLines.map(l => (l.startsWith('# ') ? l.slice(2) : (l === '#' ? '' : l)));
        }
        return {
            type: cell.type,
            lastAgent: cell.lastAgent || 'current',
            targetNodeName: cell.targetNodeName || null,
            executionCount: cell.executionCount,
            source: bodyLines.join('\n')
        };
    });
}

async function saveNotebook(isSaveAs = false) {
    if (currentFilename && currentFilename.toLowerCase().endsWith('.py')) {
        return downloadPython(isSaveAs);
    }
    return downloadIpynb(isSaveAs);
}

async function downloadPython(isSaveAs = false) {
    const pyContent = buildPythonExportContent();
    const baseName = (currentFilename || 'ComputeFabric').replace(/\.(ipynb|py)$/i, '');
    const suggestedName = `${baseName}.py`;

    try {
        const canReuseHandle = !isSaveAs && currentFileHandle &&
            typeof currentFileHandle.name === 'string' &&
            currentFileHandle.name.toLowerCase().endsWith('.py');

        if ('showSaveFilePicker' in window) {
            let fileHandle = canReuseHandle ? currentFileHandle : null;
            if (!fileHandle) {
                fileHandle = await window.showSaveFilePicker({
                    suggestedName,
                    types: [{
                        description: 'Python Script',
                        accept: { 'text/x-python': ['.py'] }
                    }]
                });
                currentFileHandle = fileHandle;
                if (fileHandle.name) updateNotebookTitle(fileHandle.name);
            }
            const writable = await fileHandle.createWritable();
            await writable.write(pyContent);
            await writable.close();
            markSaved();
            logAction('Notebook exported with cell configurations to .py via FilePicker API.');
            showToast('Python file saved with cell configurations', 'success');
        } else {
            const blob = new Blob([pyContent], { type: 'text/x-python;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = suggestedName;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            markSaved();
            logAction('Notebook exported with cell configurations to .py via standard download.');
            showToast('Python file downloaded with cell configurations', 'success');
        }
    } catch (err) {
        if (err.name !== 'AbortError') {
            console.error(err);
            showToast('Failed to save Python file', 'error');
        }
    }
}

function buildNotebookJsonObject() {
    const notebook = {
        cells: [],
        metadata: {
            kernelspec: {
                display_name: 'Python 3',
                language: 'python',
                name: 'python3'
            },
            computefabric: {
                created_at: new Date().toISOString()
            }
        },
        nbformat: 4,
        nbformat_minor: 5
    };

    cells.forEach((c, idx) => {
        const cfg = getCellConfiguration(c, idx);
        const mergedMeta = {
            ...(c.metadata || {}),
            computefabric_agent: cfg.target || 'current',
            computefabric_config: cfg
        };
        const cellData = {
            cell_type: c.type === 'code' ? 'code' : (c.type === 'raw' ? 'raw' : 'markdown'),
            metadata: mergedMeta,
            source: c.editor.getValue().split('\n').map((l, i, a) => l + (i < a.length - 1 ? '\n' : ''))
        };

        if (c.type === 'code') {
            cellData.execution_count = c.executionCount || null;
            cellData.outputs = [];

            if (c.lastResult) {
                if (c.lastResult.error) {
                    cellData.outputs.push({
                        output_type: 'error',
                        ename: 'Error',
                        evalue: 'Execution Error',
                        traceback: c.lastResult.error.split('\n')
                    });
                }
                if (c.lastResult.output) {
                    cellData.outputs.push({
                        output_type: 'stream',
                        name: 'stdout',
                        text: c.lastResult.output.split('\n').map((l, i, a) => l + (i < a.length - 1 ? '\n' : ''))
                    });
                }
                if (Array.isArray(c.lastResult.richOutputs)) {
                    c.lastResult.richOutputs.forEach(ro => {
                        cellData.outputs.push({
                            output_type: ro.output_type || 'display_data',
                            data: ro.data || {},
                            metadata: ro.metadata || {}
                        });
                    });
                }
                if (c.lastResult.images && c.lastResult.images.length > 0) {
                    c.lastResult.images.forEach(img => {
                        cellData.outputs.push({
                            output_type: 'display_data',
                            data: { 'image/png': img },
                            metadata: {}
                        });
                    });
                }
            }
        }
        notebook.cells.push(cellData);
    });
    return notebook;
}

async function downloadIpynb(isSaveAs = false) {
    const notebook = buildNotebookJsonObject();
    const jsonString = JSON.stringify(notebook, null, 2);
    const baseName = (currentFilename || 'ComputeFabric').replace(/\.(ipynb|py)$/i, '');
    const suggestedName = `${baseName}.ipynb`;

    try {
        const canReuseHandle = !isSaveAs && currentFileHandle &&
            typeof currentFileHandle.name === 'string' &&
            currentFileHandle.name.toLowerCase().endsWith('.ipynb');

        if ('showSaveFilePicker' in window) {
            if (!canReuseHandle) {
                currentFileHandle = await window.showSaveFilePicker({
                    suggestedName,
                    types: [{
                        description: 'Jupyter Notebook',
                        accept: { 'application/x-ipynb+json': ['.ipynb'] }
                    }]
                });
                if (currentFileHandle.name) updateNotebookTitle(currentFileHandle.name);
            }
            const writable = await currentFileHandle.createWritable();
            await writable.write(jsonString);
            await writable.close();
            markSaved();
            logAction('Notebook exported and saved to disk via FilePicker API.');
            showToast('Notebook saved', 'success');
        } else {
            const blob = new Blob([jsonString], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = suggestedName;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            markSaved();
            logAction('Notebook exported to .ipynb via standard download.');
            showToast('Notebook downloaded', 'success');
        }
    } catch (err) {
        if (err.name !== 'AbortError') {
            console.error(err);
            showToast('Failed to save notebook', 'error');
        }
    }
}

async function processNotebookFile(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (event) => {
            try {
                const rawText = event.target.result;
                const isPythonFile = file.name.toLowerCase().endsWith('.py');

                document.getElementById('notebook-container').innerHTML = '';
                cells = [];
                cellCounter = 0;
                execCounter = 0;
                activeCellId = null;
                selectedCells.clear();
                lastSelectedCellId = null;

                if (isPythonFile) {
                    const parsedCells = parsePythonExportContent(rawText);
                    parsedCells.forEach(c => {
                        const cellState = {
                            id: `cell-${++cellCounter}`,
                            type: c.type,
                            content: c.source,
                            executionCount: c.executionCount,
                            lastAgent: c.lastAgent || 'current',
                            targetNodeName: c.targetNodeName || null,
                            lastResult: null
                        };
                        addCell(-1, c.type, c.source, cellState);
                    });
                } else {
                    const notebook = JSON.parse(rawText);
                    if (!notebook.cells) throw new Error('Invalid notebook format');

                    notebook.cells.forEach(c => {
                        const type = c.cell_type === 'markdown' ? 'markdown' : (c.cell_type === 'raw' ? 'raw' : 'code');
                        const source = Array.isArray(c.source) ? c.source.join('') : (c.source || '');
                        const executionCount = c.execution_count || null;
                        const lastAgent = (c.metadata && (c.metadata.computefabric_agent || c.metadata.computefabric_config?.target))
                            ? (c.metadata.computefabric_agent || c.metadata.computefabric_config.target)
                            : 'current';

                        const cellState = {
                            id: `cell-${++cellCounter}`,
                            type,
                            content: source,
                            executionCount,
                            lastAgent,
                            targetNodeName: c.metadata?.computefabric_config?.worker?.nodeName || null,
                            metadata: { ...(c.metadata || {}), tags: Array.isArray(c.metadata?.tags) ? c.metadata.tags : [] },
                            lastResult: null
                        };

                        if (type === 'code' && c.outputs && c.outputs.length > 0) {
                            cellState.lastResult = { output: '', error: null, images: [], richOutputs: [] };
                            c.outputs.forEach(out => {
                                if (out.output_type === 'error') {
                                    cellState.lastResult.error = (out.traceback || []).join('\n') || out.evalue;
                                } else if (out.output_type === 'stream') {
                                    cellState.lastResult.output += (Array.isArray(out.text) ? out.text.join('') : out.text);
                                } else if (out.output_type === 'execute_result' || out.output_type === 'display_data') {
                                    const d = out.data || {};
                                    const hasRichMime = d['text/html'] || d['text/latex'] || d['text/markdown'] || d['image/svg+xml'] || d['application/json'];
                                    if (hasRichMime) {
                                        cellState.lastResult.richOutputs.push({ output_type: out.output_type, data: d, metadata: out.metadata || {} });
                                    } else if (d['image/png']) {
                                        cellState.lastResult.images.push(d['image/png']);
                                    } else if (d['text/plain']) {
                                        cellState.lastResult.output += (Array.isArray(d['text/plain']) ? d['text/plain'].join('') : d['text/plain']) + '\n';
                                    }
                                }
                            });
                        }

                        addCell(-1, type, source, cellState);
                    });
                }

                if (cells.length === 0) addCell();
                if (cells.length > 0) setActiveCell(cells[0].id, false);
                const scrollArea = document.getElementById('main-scroll-area');
                if (scrollArea) scrollArea.scrollTop = 0;

                updateNotebookTitle(file.name);
                markSaved();
                updateStatusUI();
                saveBuffer();
                showToast(`Opened ${file.name}`, 'success');
                logAction(`Opened notebook: ${file.name}`);
                resolve();
            } catch (err) {
                console.error(err);
                showToast('Error loading notebook file', 'error');
                reject(err);
            }
        };
        reader.readAsText(file);
    });
}

async function openNotebook() {
    if (cells.length > 1 || (cells.length === 1 && cells[0].editor.getValue().trim() !== '')) {
        const ok = await confirmActionModal(
            'Open Local Notebook',
            'Open another notebook? Unsaved changes on this canvas will be replaced.',
            'Open File',
            false
        );
        if (!ok) return;
    }

    try {
        if ('showOpenFilePicker' in window) {
            const [fileHandle] = await window.showOpenFilePicker({
                types: [{
                    description: 'ComputeFabric Notebooks & Python Scripts',
                    accept: {
                        'application/x-ipynb+json': ['.ipynb'],
                        'text/x-python': ['.py']
                    }
                }]
            });
            currentFileHandle = fileHandle;
            const file = await fileHandle.getFile();
            await processNotebookFile(file);
        } else {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = '.ipynb,.py';
            input.onchange = async (e) => {
                const file = e.target.files[0];
                if (!file) return;
                currentFileHandle = null;
                await processNotebookFile(file);
            };
            input.click();
        }
    } catch (err) {
        if (err.name !== 'AbortError') {
            console.error(err);
            showToast('Failed to open notebook', 'error');
        }
    }
}

function updateNotebookTitle(fileName) {
    currentFilename = fileName || 'Untitled.ipynb';
    const input = document.getElementById('notebook-filename');
    if (input) {
        input.value = currentFilename;
        sizeFilenameInput(input);
    }
    document.title = `${currentFilename} — ComputeFabric`;
}
