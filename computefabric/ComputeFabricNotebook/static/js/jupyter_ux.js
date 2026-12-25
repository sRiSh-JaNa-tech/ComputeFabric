/**
 * Jupyter UX Controller for ComputeFabric Notebook:
 * - Command Mode vs. Edit Mode modal keyboard shortcuts
 * - Cell-level Undo / Redo stack
 * - Split Cell at Cursor, Merge Cell Above/Below/Selected
 * - Clear Cell Output & Clear All Outputs
 * - Stop-on-Error Run All setting
 * - Collapsible Code Inputs, Collapsible/Scrollable Outputs, Markdown Heading Folding
 * - Drag-and-Drop Cell Reordering
 * - Cell Metadata / Tags / Slideshow Editor
 * - Notebook-wide Find & Replace
 * - Command Palette (Ctrl+Shift+P)
 * - IPython Tab Autocomplete & Shift+Tab Object Inspection Popover
 * - Visual Line Breakpoints & Interactive Step Debugger
 */

let notebookMode = 'command'; // 'command' | 'edit'
let stopOnErrorEnabled = true;
let cellUndoStack = [];
let cellRedoStack = [];
let lastCommandKey = null;
let lastCommandKeyTime = 0;

let findMatches = [];
let findCurrentIdx = -1;

// Active debugger state
let activeDebugCellId = null;
let activeDebugLineHandle = null;

// ── Command Mode vs. Edit Mode ─────────────────────────────────────────────

function setNotebookMode(mode) {
    notebookMode = mode === 'edit' ? 'edit' : 'command';
    document.body.dataset.mode = notebookMode;
    const badge = document.getElementById('mode-indicator');
    if (badge) {
        badge.textContent = notebookMode === 'edit' ? 'EDIT' : 'COMMAND';
        badge.classList.toggle('mode-edit', notebookMode === 'edit');
        badge.classList.toggle('mode-command', notebookMode === 'command');
    }
}

function enterCommandMode() {
    if (document.activeElement && document.activeElement.blur) {
        document.activeElement.blur();
    }
    setNotebookMode('command');
}

function enterEditMode(cellId = activeCellId) {
    const cell = cells.find(c => c.id === cellId);
    if (!cell) return;
    if (cell.type === 'markdown') {
        editMarkdown(cell.id);
    } else if (cell.editor) {
        cell.editor.focus();
    }
    setNotebookMode('edit');
}

// ── Cell-Level Undo / Redo ─────────────────────────────────────────────────

function snapshotCellsState() {
    return {
        activeCellId,
        cells: cells.map(c => ({
            id: c.id,
            type: c.type,
            content: c.editor ? c.editor.getValue() : '',
            executionCount: c.executionCount,
            lastAgent: getCellTargetValue(c),
            lastResult: c.lastResult,
            lastDurationMs: c.lastDurationMs,
            metadata: JSON.parse(JSON.stringify(c.metadata || { tags: [] })),
            collapsedInput: !!c.collapsedInput,
            collapsedOutput: !!c.collapsedOutput,
            scrolledOutput: !!c.scrolledOutput,
            breakpoints: [...(c.breakpoints || [])],
        })),
    };
}

function pushCellUndoState(label = 'cell edit') {
    cellUndoStack.push({ label, snapshot: snapshotCellsState() });
    if (cellUndoStack.length > 40) cellUndoStack.shift();
    cellRedoStack = [];
}

function restoreCellsSnapshot(snap) {
    if (!snap || !Array.isArray(snap.cells) || snap.cells.length === 0) return;
    document.getElementById('notebook-container').innerHTML = '';
    cells = [];
    selectedCells.clear();
    lastSelectedCellId = null;
    activeCellId = null;

    snap.cells.forEach(item => {
        const id = addCell(-1, item.type, item.content, item);
        const c = cells.find(x => x.id === id);
        if (c) {
            c.metadata = item.metadata || { tags: [] };
            c.breakpoints = item.breakpoints || [];
            if (item.collapsedInput) setCellInputCollapsed(id, true);
            if (item.collapsedOutput) setCellOutputCollapsed(id, true);
            if (item.scrolledOutput) setCellOutputScrolled(id, true);
            renderCellTagsBadges(id);
            restoreCellBreakpoints(id);
        }
    });

    const target = snap.activeCellId && cells.some(c => c.id === snap.activeCellId)
        ? snap.activeCellId
        : cells[0].id;
    setActiveCell(target, false);
    updateStatusUI();
    saveBuffer();
    if (typeof refreshOutlineSidebar === 'function') refreshOutlineSidebar();
}

function undoCellAction() {
    if (cellUndoStack.length === 0) {
        showToast('Nothing to undo', 'info');
        return;
    }
    const prev = cellUndoStack.pop();
    cellRedoStack.push({ label: prev.label, snapshot: snapshotCellsState() });
    restoreCellsSnapshot(prev.snapshot);
    showToast(`Undid ${prev.label}`, 'info');
}

function redoCellAction() {
    if (cellRedoStack.length === 0) {
        showToast('Nothing to redo', 'info');
        return;
    }
    const next = cellRedoStack.pop();
    cellUndoStack.push({ label: next.label, snapshot: snapshotCellsState() });
    restoreCellsSnapshot(next.snapshot);
    showToast(`Redid ${next.label}`, 'info');
}

// ── Split, Merge & Clear Outputs ───────────────────────────────────────────

function splitActiveCellAtCursor() {
    const cell = cells.find(c => c.id === activeCellId);
    if (!cell || !cell.editor) return;
    pushCellUndoState('split cell');

    const cm = cell.editor;
    const cursor = cm.getCursor();
    const content = cm.getValue();
    const offset = cm.indexFromPos(cursor);
    const before = content.slice(0, offset).replace(/\n+$/, '');
    const after = content.slice(offset).replace(/^\n+/, '');

    cm.setValue(before);
    const idx = getCellIndex(cell.id);
    const newId = addCell(idx + 1, cell.type, after);
    setActiveCell(newId, true);
    showToast('Cell split at cursor', 'info');
    if (typeof refreshOutlineSidebar === 'function') refreshOutlineSidebar();
}

function mergeCellWith(direction = 'below') {
    const idx = getCellIndex(activeCellId);
    if (idx === -1) return;

    // If multiple cells are selected, merge all selected cells
    if (selectedCells.size > 1) {
        mergeSelectedCells();
        return;
    }

    const otherIdx = direction === 'above' ? idx - 1 : idx + 1;
    if (otherIdx < 0 || otherIdx >= cells.length) {
        showToast(`No cell ${direction} to merge`, 'warning');
        return;
    }

    pushCellUndoState(`merge cell ${direction}`);
    const firstIdx = Math.min(idx, otherIdx);
    const secondIdx = Math.max(idx, otherIdx);
    const first = cells[firstIdx];
    const second = cells[secondIdx];

    const combined = `${first.editor.getValue()}\n\n${second.editor.getValue()}`;
    first.editor.setValue(combined);
    deleteCell(second.id, null, true);
    setActiveCell(first.id, false);
    enterCommandMode();
    showToast('Cells merged', 'success');
    if (typeof refreshOutlineSidebar === 'function') refreshOutlineSidebar();
}

function mergeSelectedCells() {
    const ordered = cells.filter(c => selectedCells.has(c.id));
    if (ordered.length < 2) {
        mergeCellWith('below');
        return;
    }
    pushCellUndoState('merge selected cells');
    const target = ordered[0];
    const combined = ordered.map(c => c.editor.getValue()).join('\n\n');
    target.editor.setValue(combined);
    ordered.slice(1).forEach(c => deleteCell(c.id, null, true));
    clearCellSelection();
    setActiveCell(target.id, false);
    enterCommandMode();
    showToast(`Merged ${ordered.length} cells`, 'success');
    if (typeof refreshOutlineSidebar === 'function') refreshOutlineSidebar();
}

function clearCellOutput(id = activeCellId) {
    const cell = cells.find(c => c.id === id);
    if (!cell) return;
    const outRow = document.getElementById(`output-row-${id}`);
    const outArea = document.getElementById(`output-${id}`);
    const inPrompt = document.getElementById(`prompt-in-${id}`);
    const metaEl = document.getElementById(`exec-meta-${id}`);
    if (outArea) {
        outArea.innerHTML = '';
        outArea.className = 'output-area';
    }
    if (outRow) outRow.classList.add('hidden');
    if (inPrompt) inPrompt.textContent = 'In [ ]';
    if (metaEl) metaEl.textContent = '';
    cell.lastResult = null;
    cell.executionCount = null;
    cell.lastDurationMs = null;
    saveBuffer();
    showToast('Cell output cleared', 'info');
}

function clearAllOutputs() {
    for (const cell of cells) {
        const outRow = document.getElementById(`output-row-${cell.id}`);
        const outArea = document.getElementById(`output-${cell.id}`);
        const inPrompt = document.getElementById(`prompt-in-${cell.id}`);
        const metaEl = document.getElementById(`exec-meta-${cell.id}`);
        if (outArea) {
            outArea.innerHTML = '';
            outArea.className = 'output-area';
        }
        if (outRow) outRow.classList.add('hidden');
        if (inPrompt) inPrompt.textContent = 'In [ ]';
        if (metaEl) metaEl.textContent = '';
        cell.lastResult = null;
        cell.executionCount = null;
        cell.lastDurationMs = null;
    }
    saveBuffer();
    showToast('All outputs cleared (kernel state preserved)', 'info');
}

function toggleStopOnError() {
    stopOnErrorEnabled = !stopOnErrorEnabled;
    const label = document.getElementById('menu-stop-on-error-check');
    if (label) label.textContent = stopOnErrorEnabled ? '✓' : '';
    showToast(`Run All Stop-on-Error: ${stopOnErrorEnabled ? 'ON' : 'OFF'}`, 'info');
}

// ── Collapsible Inputs, Outputs & Markdown Heading Sections ────────────────

function setCellInputCollapsed(id, collapsed) {
    const cell = cells.find(c => c.id === id);
    const el = document.getElementById(id);
    if (!cell || !el) return;
    cell.collapsedInput = !!collapsed;
    el.classList.toggle('input-collapsed', cell.collapsedInput);
    const btn = document.getElementById(`collapse-in-${id}`);
    if (btn) btn.title = cell.collapsedInput ? 'Expand input' : 'Collapse input';
}

function toggleCellInputCollapse(id, event) {
    if (event) event.stopPropagation();
    const cell = cells.find(c => c.id === id);
    if (!cell) return;
    setCellInputCollapsed(id, !cell.collapsedInput);
}

function setCellOutputCollapsed(id, collapsed) {
    const cell = cells.find(c => c.id === id);
    const outRow = document.getElementById(`output-row-${id}`);
    if (!cell || !outRow) return;
    cell.collapsedOutput = !!collapsed;
    outRow.classList.toggle('output-collapsed', cell.collapsedOutput);
}

function toggleCellOutputCollapse(id = activeCellId, event = null) {
    if (event) event.stopPropagation();
    const cell = cells.find(c => c.id === id);
    if (!cell) return;
    setCellOutputCollapsed(id, !cell.collapsedOutput);
}

function setCellOutputScrolled(id, scrolled) {
    const cell = cells.find(c => c.id === id);
    const outRow = document.getElementById(`output-row-${id}`);
    if (!cell || !outRow) return;
    cell.scrolledOutput = !!scrolled;
    outRow.classList.toggle('output-scrolled', cell.scrolledOutput);
}

function toggleCellOutputScroll(id = activeCellId, event = null) {
    if (event) event.stopPropagation();
    const cell = cells.find(c => c.id === id);
    if (!cell) return;
    setCellOutputScrolled(id, !cell.scrolledOutput);
}

function getMarkdownHeadingLevel(cell) {
    if (!cell || cell.type !== 'markdown' || !cell.editor) return 0;
    const firstLine = cell.editor.getValue().trim().split('\n')[0] || '';
    const m = firstLine.match(/^(#{1,6})\s+/);
    return m ? m[1].length : 0;
}

function toggleHeadingSectionCollapse(id, event) {
    if (event) event.stopPropagation();
    const idx = getCellIndex(id);
    if (idx === -1) return;
    const cell = cells[idx];
    const lvl = getMarkdownHeadingLevel(cell);
    if (lvl === 0) return;

    cell.sectionCollapsed = !cell.sectionCollapsed;
    const el = document.getElementById(id);
    if (el) el.classList.toggle('section-collapsed', cell.sectionCollapsed);

    let hiddenCount = 0;
    for (let i = idx + 1; i < cells.length; i++) {
        const nextLvl = getMarkdownHeadingLevel(cells[i]);
        if (nextLvl > 0 && nextLvl <= lvl) break;
        const nextEl = document.getElementById(cells[i].id);
        if (nextEl) nextEl.classList.toggle('folded-by-heading', cell.sectionCollapsed);
        hiddenCount++;
    }
    const badge = document.getElementById(`fold-count-${id}`);
    if (badge) {
        badge.textContent = cell.sectionCollapsed && hiddenCount > 0 ? `${hiddenCount} cell${hiddenCount === 1 ? '' : 's'} hidden` : '';
        badge.classList.toggle('hidden', !(cell.sectionCollapsed && hiddenCount > 0));
    }
}

// ── Drag-and-Drop Cell Reordering ──────────────────────────────────────────

let draggingCellId = null;

function initCellDragDrop(id) {
    const el = document.getElementById(id);
    const handle = document.getElementById(`drag-handle-${id}`);
    if (!el || !handle) return;

    handle.setAttribute('draggable', 'true');
    handle.addEventListener('dragstart', (e) => {
        draggingCellId = id;
        el.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', id);
    });

    handle.addEventListener('dragend', () => {
        draggingCellId = null;
        document.querySelectorAll('.cell-container.dragging, .cell-container.drag-over-top, .cell-container.drag-over-bottom')
            .forEach(n => n.classList.remove('dragging', 'drag-over-top', 'drag-over-bottom'));
    });

    el.addEventListener('dragover', (e) => {
        if (!draggingCellId || draggingCellId === id) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        const rect = el.getBoundingClientRect();
        const isTop = e.clientY < rect.top + rect.height / 2;
        el.classList.toggle('drag-over-top', isTop);
        el.classList.toggle('drag-over-bottom', !isTop);
    });

    el.addEventListener('dragleave', () => {
        el.classList.remove('drag-over-top', 'drag-over-bottom');
    });

    el.addEventListener('drop', (e) => {
        e.preventDefault();
        const srcId = draggingCellId || e.dataTransfer.getData('text/plain');
        el.classList.remove('drag-over-top', 'drag-over-bottom');
        if (!srcId || srcId === id) return;

        const rect = el.getBoundingClientRect();
        const insertBefore = e.clientY < rect.top + rect.height / 2;
        reorderCellByDrag(srcId, id, insertBefore);
    });
}

function reorderCellByDrag(srcId, targetId, insertBefore) {
    const srcIdx = getCellIndex(srcId);
    const targetIdx = getCellIndex(targetId);
    if (srcIdx === -1 || targetIdx === -1 || srcIdx === targetIdx) return;

    pushCellUndoState('reorder cell');
    const [moved] = cells.splice(srcIdx, 1);
    let newIdx = getCellIndex(targetId);
    if (!insertBefore) newIdx += 1;
    cells.splice(newIdx, 0, moved);

    const srcEl = document.getElementById(srcId);
    const targetEl = document.getElementById(targetId);
    if (srcEl && targetEl && targetEl.parentNode) {
        if (insertBefore) {
            targetEl.parentNode.insertBefore(srcEl, targetEl);
        } else {
            targetEl.parentNode.insertBefore(srcEl, targetEl.nextSibling);
        }
    }
    if (moved.editor) moved.editor.refresh();
    saveBuffer();
    if (typeof refreshOutlineSidebar === 'function') refreshOutlineSidebar();
}

// ── Cell Metadata, Tags & Slideshow Modal ──────────────────────────────────

function renderCellTagsBadges(id) {
    const cell = cells.find(c => c.id === id);
    const host = document.getElementById(`cell-tags-${id}`);
    if (!cell || !host) return;
    const tags = (cell.metadata && Array.isArray(cell.metadata.tags)) ? cell.metadata.tags : [];
    const slideType = cell.metadata?.slideshow?.slide_type;
    const badges = [];
    tags.forEach(t => badges.push(`<span class="cell-tag-pill">${escapeHtml(t)}</span>`));
    if (slideType && slideType !== 'none') {
        badges.push(`<span class="cell-tag-pill cell-slide-pill">slide:${escapeHtml(slideType)}</span>`);
    }
    host.innerHTML = badges.join('');
    host.classList.toggle('hidden', badges.length === 0);
}

function openCellMetadataModal(id = activeCellId, event = null) {
    if (event) event.stopPropagation();
    const cell = cells.find(c => c.id === id);
    if (!cell) return;
    closeSimpleModal();

    const meta = cell.metadata || { tags: [] };
    const tagsStr = Array.isArray(meta.tags) ? meta.tags.join(', ') : '';
    const slideType = meta.slideshow?.slide_type || 'none';
    const customJson = JSON.stringify(meta, null, 2);

    const overlay = document.createElement('div');
    overlay.id = 'cf-simple-modal';
    overlay.className = 'modal-overlay';
    overlay.onclick = (e) => { if (e.target === overlay) closeSimpleModal(); };
    overlay.innerHTML = `
        <div class="modal-dialog modal-sm">
            <div class="modal-header">
                <div class="modal-title-block">
                    <h2>Cell Metadata &amp; Tags</h2>
                    <span class="modal-subtitle">${escapeHtml(id)} (${escapeHtml(cell.type)})</span>
                </div>
                <button type="button" class="icon-btn" onclick="closeSimpleModal()" aria-label="Close">&times;</button>
            </div>
            <div class="modal-body-pad">
                <label class="form-label">Tags (comma-separated, e.g. <code>parameters, hide-input</code>)</label>
                <input type="text" id="meta-tags-input" class="cloud-input" value="${escapeHtml(tagsStr)}" placeholder="parameters, gpu, skip" />
                <label class="form-label" style="margin-top:10px;">Slideshow Slide Type</label>
                <select id="meta-slide-select" class="cloud-input">
                    <option value="none" ${slideType === 'none' ? 'selected' : ''}>None</option>
                    <option value="slide" ${slideType === 'slide' ? 'selected' : ''}>Slide (new slide)</option>
                    <option value="subslide" ${slideType === 'subslide' ? 'selected' : ''}>Sub-Slide</option>
                    <option value="fragment" ${slideType === 'fragment' ? 'selected' : ''}>Fragment</option>
                    <option value="skip" ${slideType === 'skip' ? 'selected' : ''}>Skip</option>
                </select>
                <label class="form-label" style="margin-top:10px;">Raw JSON Metadata</label>
                <textarea id="meta-json-input" class="cloud-input" rows="6" style="font-family:'JetBrains Mono',monospace;">${escapeHtml(customJson)}</textarea>
                <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
                    <button type="button" class="tb-btn" onclick="closeSimpleModal()">Cancel</button>
                    <button type="button" class="worker-run-btn" id="meta-save-btn">Save Metadata</button>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);
    document.getElementById('meta-save-btn').onclick = () => {
        try {
            const parsed = JSON.parse(document.getElementById('meta-json-input').value || '{}');
            const rawTags = document.getElementById('meta-tags-input').value
                .split(',')
                .map(t => t.trim())
                .filter(Boolean);
            const slideVal = document.getElementById('meta-slide-select').value;
            parsed.tags = rawTags;
            if (slideVal !== 'none') {
                parsed.slideshow = { slide_type: slideVal };
            } else {
                delete parsed.slideshow;
            }
            cell.metadata = parsed;
            renderCellTagsBadges(id);
            saveBuffer();
            markDirty();
            closeSimpleModal();
            showToast('Cell metadata saved', 'success');
        } catch (err) {
            showToast(`Invalid JSON metadata: ${err.message}`, 'error');
        }
    };
}

function closeSimpleModal() {
    const m = document.getElementById('cf-simple-modal');
    if (m) m.remove();
}

// ── Find & Replace Across All Cells ────────────────────────────────────────

function openFindReplace(showReplace = false) {
    const bar = document.getElementById('find-replace-bar');
    if (!bar) return;
    bar.classList.remove('hidden');
    const repRow = document.getElementById('replace-row');
    if (repRow) repRow.classList.toggle('hidden', !showReplace);
    const input = document.getElementById('find-input');
    if (input) {
        input.focus();
        input.select();
    }
    runFindQuery();
}

function closeFindReplace() {
    const bar = document.getElementById('find-replace-bar');
    if (bar) bar.classList.add('hidden');
    clearFindHighlights();
}

function clearFindHighlights() {
    cells.forEach(c => {
        if (c._findMarks) {
            c._findMarks.forEach(m => m.clear());
            c._findMarks = [];
        }
    });
    findMatches = [];
    findCurrentIdx = -1;
    const countEl = document.getElementById('find-match-count');
    if (countEl) countEl.textContent = '0 / 0';
}

function runFindQuery() {
    clearFindHighlights();
    const query = document.getElementById('find-input')?.value || '';
    const caseSensitive = !!document.getElementById('find-case-chk')?.checked;
    const useRegex = !!document.getElementById('find-regex-chk')?.checked;
    const countEl = document.getElementById('find-match-count');
    if (!query) {
        if (countEl) countEl.textContent = '0 / 0';
        return;
    }

    let regex;
    try {
        const pattern = useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        regex = new RegExp(pattern, caseSensitive ? 'g' : 'gi');
    } catch {
        if (countEl) countEl.textContent = 'Invalid regex';
        return;
    }

    cells.forEach(cell => {
        if (!cell.editor) return;
        const text = cell.editor.getValue();
        cell._findMarks = [];
        let m;
        while ((m = regex.exec(text)) !== null) {
            if (m[0].length === 0) {
                regex.lastIndex++;
                continue;
            }
            const from = cell.editor.posFromIndex(m.index);
            const to = cell.editor.posFromIndex(m.index + m[0].length);
            const mark = cell.editor.markText(from, to, { className: 'cf-find-highlight' });
            cell._findMarks.push(mark);
            findMatches.push({ cellId: cell.id, from, to, text: m[0] });
        }
    });

    if (findMatches.length > 0) {
        findCurrentIdx = 0;
        focusFindMatch(0);
    } else if (countEl) {
        countEl.textContent = '0 / 0';
    }
}

function focusFindMatch(idx) {
    if (findMatches.length === 0) return;
    findCurrentIdx = ((idx % findMatches.length) + findMatches.length) % findMatches.length;
    const match = findMatches[findCurrentIdx];
    const cell = cells.find(c => c.id === match.cellId);
    if (cell && cell.editor) {
        if (cell.type === 'markdown') editMarkdown(cell.id);
        setActiveCell(cell.id, false);
        cell.editor.setSelection(match.from, match.to);
        const el = document.getElementById(cell.id);
        if (el) el.scrollIntoView({ block: 'nearest' });
    }
    const countEl = document.getElementById('find-match-count');
    if (countEl) countEl.textContent = `${findCurrentIdx + 1} / ${findMatches.length}`;
}

function findNextMatch() { focusFindMatch(findCurrentIdx + 1); }
function findPrevMatch() { focusFindMatch(findCurrentIdx - 1); }

function replaceCurrentMatch() {
    if (findCurrentIdx < 0 || findCurrentIdx >= findMatches.length) return;
    const replacement = document.getElementById('replace-input')?.value ?? '';
    const match = findMatches[findCurrentIdx];
    const cell = cells.find(c => c.id === match.cellId);
    if (cell && cell.editor) {
        cell.editor.replaceRange(replacement, match.from, match.to);
        runFindQuery();
        showToast('Replaced match', 'info');
    }
}

function replaceAllMatches() {
    const query = document.getElementById('find-input')?.value || '';
    const replacement = document.getElementById('replace-input')?.value ?? '';
    const caseSensitive = !!document.getElementById('find-case-chk')?.checked;
    const useRegex = !!document.getElementById('find-regex-chk')?.checked;
    if (!query) return;

    let regex;
    try {
        const pattern = useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        regex = new RegExp(pattern, caseSensitive ? 'g' : 'gi');
    } catch {
        showToast('Invalid regex', 'error');
        return;
    }

    let total = 0;
    cells.forEach(cell => {
        if (!cell.editor) return;
        const oldVal = cell.editor.getValue();
        const matches = oldVal.match(regex);
        if (matches && matches.length > 0) {
            total += matches.length;
            cell.editor.setValue(oldVal.replace(regex, replacement));
        }
    });
    runFindQuery();
    showToast(`Replaced ${total} occurrence${total === 1 ? '' : 's'}`, 'success');
}

// ── IPython Tab Autocomplete & Shift+Tab Inspection ────────────────────────

function getActiveSessionId() {
    return (typeof currentTabSessionId === 'string' && currentTabSessionId) ? currentTabSessionId : 'default';
}

function triggerKernelAutocomplete(cm) {
    if (typeof CodeMirror.showHint !== 'function') return;
    const cursor = cm.getCursor();
    const code = cm.getValue();
    const cursorPos = cm.indexFromPos(cursor);

    CodeMirror.showHint(cm, async () => {
        try {
            const res = await fetch('/api/complete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ code, cursorPos, sessionId: getActiveSessionId() }),
            });
            const data = await res.json();
            const items = data.items || [];
            if (items.length === 0) return null;
            const from = cm.posFromIndex(data.cursorStart);
            const to = cm.posFromIndex(data.cursorEnd);
            return {
                list: items.map(it => ({
                    text: it.text,
                    displayText: it.text,
                    className: `cm-hint-kind-${it.type || 'symbol'}`,
                    render: (el, _self, item) => {
                        el.innerHTML = `<span class="hint-text">${escapeHtml(item.displayText)}</span><span class="hint-kind">${escapeHtml(it.type || '')}</span>`;
                    },
                })),
                from,
                to,
            };
        } catch {
            return null;
        }
    }, { completeSingle: false });
}

async function triggerKernelInspect(cm) {
    const cursor = cm.getCursor();
    const code = cm.getValue();
    const cursorPos = cm.indexFromPos(cursor);

    try {
        const res = await fetch('/api/inspect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code, cursorPos, sessionId: getActiveSessionId() }),
        });
        const data = await res.json();
        showInspectPopover(cm, data);
    } catch {
        showToast('Could not inspect object', 'warning');
    }
}

function closeInspectPopover() {
    const pop = document.getElementById('cf-inspect-popover');
    if (pop) pop.remove();
}

function showInspectPopover(cm, info) {
    closeInspectPopover();
    if (!info || !info.found) {
        showToast(info?.name ? `No docstring found for "${info.name}"` : 'Place cursor on a symbol to inspect', 'info');
        return;
    }
    const coords = cm.cursorCoords(true, 'window');
    const pop = document.createElement('div');
    pop.id = 'cf-inspect-popover';
    pop.className = 'inspect-popover';
    pop.style.left = `${Math.min(window.innerWidth - 440, Math.max(12, coords.left))}px`;
    pop.style.top = `${Math.min(window.innerHeight - 280, coords.bottom + 6)}px`;
    pop.innerHTML = `
        <div class="inspect-header">
            <span class="inspect-name">${escapeHtml(info.name)}</span>
            <span class="inspect-type">${escapeHtml(info.typeName || '')}</span>
            <button type="button" class="inspect-close" onclick="closeInspectPopover()">&times;</button>
        </div>
        ${info.signature ? `<pre class="inspect-sig">${escapeHtml(info.signature)}</pre>` : ''}
        <pre class="inspect-doc">${escapeHtml(info.docstring || 'No docstring available.')}</pre>
    `;
    document.body.appendChild(pop);
}

// ── Visual Breakpoints & Interactive Step Debugger ─────────────────────────

function toggleBreakpoint(cellId, lineIndex) {
    const cell = cells.find(c => c.id === cellId);
    if (!cell || !cell.editor) return;
    const cm = cell.editor;
    if (!Array.isArray(cell.breakpoints)) cell.breakpoints = [];
    const lineNum = lineIndex + 1;
    const existingIdx = cell.breakpoints.indexOf(lineNum);
    if (existingIdx >= 0) {
        cell.breakpoints.splice(existingIdx, 1);
        cm.setGutterMarker(lineIndex, 'cf-breakpoints', null);
    } else {
        cell.breakpoints.push(lineNum);
        cell.breakpoints.sort((a, b) => a - b);
        const marker = document.createElement('div');
        marker.className = 'breakpoint-dot';
        marker.title = `Breakpoint on line ${lineNum}`;
        cm.setGutterMarker(lineIndex, 'cf-breakpoints', marker);
    }
}

function restoreCellBreakpoints(cellId) {
    const cell = cells.find(c => c.id === cellId);
    if (!cell || !cell.editor || !Array.isArray(cell.breakpoints)) return;
    cell.breakpoints.forEach(lineNum => {
        const lineIndex = lineNum - 1;
        if (lineIndex >= 0 && lineIndex < cell.editor.lineCount()) {
            const marker = document.createElement('div');
            marker.className = 'breakpoint-dot';
            marker.title = `Breakpoint on line ${lineNum}`;
            cell.editor.setGutterMarker(lineIndex, 'cf-breakpoints', marker);
        }
    });
}

function clearDebugLineHighlight() {
    if (activeDebugCellId && activeDebugLineHandle != null) {
        const prevCell = cells.find(c => c.id === activeDebugCellId);
        if (prevCell && prevCell.editor) {
            prevCell.editor.removeLineClass(activeDebugLineHandle, 'background', 'debug-current-line');
        }
    }
    activeDebugLineHandle = null;
}

function applyDebugStateUI(cellId, state) {
    clearDebugLineHighlight();
    const bar = document.getElementById('debugger-bar');
    if (bar) bar.classList.toggle('hidden', !!state.finished);

    if (typeof renderDebugSidebarState === 'function') {
        renderDebugSidebarState(state);
    }

    if (state.paused && state.line) {
        activeDebugCellId = cellId;
        const cell = cells.find(c => c.id === cellId);
        if (cell && cell.editor) {
            const lineIdx = state.line - 1;
            if (lineIdx >= 0 && lineIdx < cell.editor.lineCount()) {
                activeDebugLineHandle = cell.editor.addLineClass(lineIdx, 'background', 'debug-current-line');
            }
        }
        const statusEl = document.getElementById('debugger-status-text');
        if (statusEl) statusEl.textContent = `Paused at line ${state.line}`;
    } else if (state.finished) {
        activeDebugCellId = null;
        const cell = cells.find(c => c.id === cellId);
        if (cell && (state.output || state.error)) {
            renderOutputs(cellId, { output: state.output, error: state.error, images: [] }, cell.executionCount);
        }
        if (typeof refreshVariablesSidebar === 'function') refreshVariablesSidebar();
        showToast(state.error ? 'Debug finished with error' : 'Debug session finished', state.error ? 'warning' : 'success');
    }
}

async function startDebugActiveCell(cellId = activeCellId) {
    const cell = cells.find(c => c.id === cellId);
    if (!cell || cell.type !== 'code') {
        showToast('Select a Python code cell to debug', 'warning');
        return;
    }
    if (typeof openSidebarPanel === 'function') openSidebarPanel('variables');
    try {
        const res = await fetch('/api/debug/start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                sessionId: getActiveSessionId(),
                code: cell.editor.getValue(),
                breakpoints: cell.breakpoints || [],
            }),
        });
        const state = await res.json();
        applyDebugStateUI(cell.id, state);
    } catch {
        showToast('Failed to start debugger', 'error');
    }
}

async function sendDebugCommand(command) {
    if (!activeDebugCellId) return;
    const cellId = activeDebugCellId;
    try {
        const res = await fetch('/api/debug/command', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: getActiveSessionId(), command }),
        });
        const state = await res.json();
        applyDebugStateUI(cellId, state);
    } catch {
        showToast('Debugger command failed', 'error');
    }
}

async function stopDebugSession() {
    const cellId = activeDebugCellId;
    clearDebugLineHighlight();
    activeDebugCellId = null;
    const bar = document.getElementById('debugger-bar');
    if (bar) bar.classList.add('hidden');
    await fetch('/api/debug/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: getActiveSessionId() }),
    }).catch(() => {});
    if (typeof renderDebugSidebarState === 'function') {
        renderDebugSidebarState({ paused: false, finished: true, stack: [], locals: [] });
    }
    if (cellId) showToast('Debugger stopped', 'info');
}

// ── Command Palette (Ctrl+Shift+P) ─────────────────────────────────────────

function getCommandPaletteCommands() {
    return [
        { name: 'Quick Open Workspace File', shortcut: 'Ctrl+P', run: () => typeof openQuickOpenModal === 'function' && openQuickOpenModal() },
        { name: 'Keyboard Shortcuts Reference', shortcut: '?', run: () => typeof openShortcutsModal === 'function' && openShortcutsModal() },
        { name: 'Run All Cells', shortcut: 'Toolbar Run', run: () => runAllCells() },
        { name: 'Run Selected Cell', shortcut: 'Shift+Enter', run: () => runActiveCell() },
        { name: 'Run All Above', shortcut: '', run: () => runAllAbove() },
        { name: 'Run Selected & Below', shortcut: '', run: () => runAllBelow() },
        { name: 'Distribute Selected Cells in Parallel', shortcut: '', run: () => runSelectedParallel() },
        { name: 'Toggle Run All Stop-on-Error', shortcut: '', run: () => toggleStopOnError() },
        { name: 'Insert Cell Above', shortcut: 'A', run: () => { pushCellUndoState('insert cell'); const i = getCellIndex(activeCellId); addCell(i === -1 ? 0 : i, 'code'); } },
        { name: 'Insert Cell Below', shortcut: 'B', run: () => { pushCellUndoState('insert cell'); addCellBelow('code'); } },
        { name: 'Split Cell at Cursor', shortcut: 'Ctrl+Shift+-', run: () => splitActiveCellAtCursor() },
        { name: 'Merge Cell Below / Selected', shortcut: 'Shift+M', run: () => mergeCellWith('below') },
        { name: 'Merge Cell Above', shortcut: '', run: () => mergeCellWith('above') },
        { name: 'Undo Cell Operation', shortcut: 'Z', run: () => undoCellAction() },
        { name: 'Redo Cell Operation', shortcut: 'Shift+Z', run: () => redoCellAction() },
        { name: 'Clear Active Cell Output', shortcut: '', run: () => clearCellOutput() },
        { name: 'Clear All Outputs', shortcut: '', run: () => clearAllOutputs() },
        { name: 'Toggle Collapse Cell Output', shortcut: 'O', run: () => toggleCellOutputCollapse() },
        { name: 'Toggle Scrollable Cell Output', shortcut: '', run: () => toggleCellOutputScroll() },
        { name: 'Toggle Collapse Cell Input', shortcut: '', run: () => toggleCellInputCollapse(activeCellId) },
        { name: 'Edit Cell Metadata & Tags', shortcut: '', run: () => openCellMetadataModal() },
        { name: 'Find & Replace in Notebook', shortcut: 'Ctrl+F', run: () => openFindReplace(true) },
        { name: 'Debug Active Cell', shortcut: '', run: () => startDebugActiveCell() },
        { name: 'Interrupt Kernel', shortcut: 'I, I', run: () => interruptActiveCell() },
        { name: 'Restart Kernel', shortcut: '0, 0', run: () => actionRestartKernel() },
        { name: 'Restart & Clear All Outputs', shortcut: '', run: () => actionRestartClear() },
        { name: 'Save & Create Checkpoint', shortcut: '', run: () => typeof createNotebookCheckpoint === 'function' && createNotebookCheckpoint() },
        { name: 'Toggle Left Sidebar (Files / TOC / Vars)', shortcut: 'Ctrl+B', run: () => typeof toggleSidebar === 'function' && toggleSidebar() },
        { name: 'Toggle Integrated Terminal', shortcut: 'Ctrl+`', run: () => typeof toggleTerminalDrawer === 'function' && toggleTerminalDrawer() },
        { name: 'Toggle Split View', shortcut: '', run: () => typeof toggleSplitPane === 'function' && toggleSplitPane() },
        { name: 'Switch Kernel / Manage Sessions', shortcut: '', run: () => typeof openSidebarPanel === 'function' && openSidebarPanel('sessions') },
        { name: 'Export Notebook as HTML', shortcut: '', run: () => typeof exportNotebookAs === 'function' && exportNotebookAs('html') },
        { name: 'Export Notebook as Markdown (.md)', shortcut: '', run: () => typeof exportNotebookAs === 'function' && exportNotebookAs('markdown') },
        { name: 'Export Notebook as LaTeX (.tex)', shortcut: '', run: () => typeof exportNotebookAs === 'function' && exportNotebookAs('latex') },
        { name: 'Export Notebook as Reveal Slides', shortcut: '', run: () => typeof exportNotebookAs === 'function' && exportNotebookAs('slides') },
        { name: 'Export / Print Notebook as PDF', shortcut: '', run: () => typeof exportNotebookAs === 'function' && exportNotebookAs('pdf_html') },
        { name: 'Toggle Line Numbers', shortcut: 'L', run: () => toggleLineNumbers() },
        { name: 'Switch Color Theme (Dark / Light)', shortcut: '', run: () => toggleTheme() },
        { name: 'Inspect Cluster Workers', shortcut: '', run: () => fetchAndShowAgents() },
        { name: 'Open Workspace Folder…', shortcut: '', run: () => typeof promptSwitchWorkspaceRoot === 'function' && promptSwitchWorkspaceRoot() },
        { name: 'Shut Down Local Server', shortcut: '', run: () => typeof actionShutdownServer === 'function' && actionShutdownServer() },
    ];
}

function openCommandPalette() {
    closeCommandPalette();
    const commands = getCommandPaletteCommands();
    let selectedIdx = 0;

    const overlay = document.createElement('div');
    overlay.id = 'cf-command-palette';
    overlay.className = 'modal-overlay palette-overlay';
    overlay.onclick = (e) => { if (e.target === overlay) closeCommandPalette(); };
    overlay.innerHTML = `
        <div class="palette-box">
            <input type="text" id="palette-search" class="palette-input" placeholder="Type a command (e.g. split, export, terminal, debug)…" autocomplete="off" />
            <div id="palette-list" class="palette-list"></div>
        </div>
    `;
    document.body.appendChild(overlay);

    const input = document.getElementById('palette-search');
    const listEl = document.getElementById('palette-list');
    let filtered = commands;

    const renderList = () => {
        const q = (input.value || '').trim().toLowerCase();
        filtered = q ? commands.filter(c => c.name.toLowerCase().includes(q)) : commands;
        if (selectedIdx >= filtered.length) selectedIdx = Math.max(0, filtered.length - 1);
        listEl.innerHTML = filtered.map((c, idx) => `
            <button type="button" class="palette-item ${idx === selectedIdx ? 'selected' : ''}" data-idx="${idx}">
                <span>${escapeHtml(c.name)}</span>
                ${c.shortcut ? `<kbd>${escapeHtml(c.shortcut)}</kbd>` : ''}
            </button>
        `).join('') || '<div class="palette-empty">No matching commands</div>';

        listEl.querySelectorAll('.palette-item').forEach(btn => {
            btn.onclick = () => {
                const cmd = filtered[Number(btn.dataset.idx)];
                closeCommandPalette();
                if (cmd) cmd.run();
            };
        });
    };

    input.addEventListener('input', () => { selectedIdx = 0; renderList(); });
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            closeCommandPalette();
        } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            selectedIdx = Math.min(filtered.length - 1, selectedIdx + 1);
            renderList();
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            selectedIdx = Math.max(0, selectedIdx - 1);
            renderList();
        } else if (e.key === 'Enter') {
            e.preventDefault();
            const cmd = filtered[selectedIdx];
            closeCommandPalette();
            if (cmd) cmd.run();
        }
    });

    renderList();
    input.focus();
}

function closeCommandPalette() {
    const el = document.getElementById('cf-command-palette');
    if (el) el.remove();
}

// ── Modal Keyboard Shortcuts Dispatcher ────────────────────────────────────

function initJupyterKeyboardShortcuts() {
    setNotebookMode('command');
    document.addEventListener('click', (e) => {
        if (!e.target.closest('#cf-inspect-popover')) closeInspectPopover();
    });

    document.addEventListener('keydown', (e) => {
        const mod = e.ctrlKey || e.metaKey;
        const tag = (document.activeElement?.tagName || '').toLowerCase();
        const inRegularInput = (tag === 'input' || tag === 'select' || (tag === 'textarea' && !document.activeElement.closest('.CodeMirror')));

        // Global shortcuts working in both modes
        if (mod && e.shiftKey && e.key.toLowerCase() === 'p') {
            e.preventDefault();
            openCommandPalette();
            return;
        }
        if (mod && e.key.toLowerCase() === 'f') {
            e.preventDefault();
            openFindReplace(false);
            return;
        }
        if (mod && e.key.toLowerCase() === 'h') {
            e.preventDefault();
            openFindReplace(true);
            return;
        }
        if (mod && e.key === '`') {
            e.preventDefault();
            if (typeof toggleTerminalDrawer === 'function') toggleTerminalDrawer();
            return;
        }
        if (mod && e.key.toLowerCase() === 'b' && !inRegularInput) {
            e.preventDefault();
            if (typeof toggleSidebar === 'function') toggleSidebar();
            return;
        }
        if (mod && e.shiftKey && (e.key === '-' || e.key === '_')) {
            e.preventDefault();
            splitActiveCellAtCursor();
            return;
        }

        if (e.key === 'Escape') {
            if (document.getElementById('cf-command-palette')) { closeCommandPalette(); return; }
            if (document.getElementById('cf-simple-modal')) { closeSimpleModal(); return; }
            if (document.getElementById('cf-inspect-popover')) { closeInspectPopover(); return; }
            if (!document.getElementById('find-replace-bar')?.classList.contains('hidden')) { closeFindReplace(); return; }
            if (notebookMode === 'edit') {
                enterCommandMode();
                return;
            }
        }

        // Ignore Command Mode shortcuts when typing inside inputs, modals, or CodeMirror Edit Mode
        if (inRegularInput || notebookMode === 'edit' || document.getElementById('cf-command-palette') || document.getElementById('cf-simple-modal')) {
            return;
        }

        const key = e.key;
        const lower = key.toLowerCase();
        const now = Date.now();
        const isDouble = (target) => lastCommandKey === target && (now - lastCommandKeyTime) < 600;

        if (!mod && !e.altKey) {
            if (key === 'Enter') {
                e.preventDefault();
                enterEditMode(activeCellId);
                return;
            }
            if (lower === 'a') {
                e.preventDefault();
                pushCellUndoState('insert cell above');
                const idx = getCellIndex(activeCellId);
                addCell(idx === -1 ? 0 : idx, 'code');
                enterCommandMode();
                return;
            }
            if (lower === 'b') {
                e.preventDefault();
                pushCellUndoState('insert cell below');
                addCellBelow('code');
                enterCommandMode();
                return;
            }
            if (lower === 'd') {
                e.preventDefault();
                if (isDouble('d')) {
                    lastCommandKey = null;
                    pushCellUndoState('delete cell');
                    actionDeleteCell();
                } else {
                    lastCommandKey = 'd';
                    lastCommandKeyTime = now;
                }
                return;
            }
            if (lower === 'i') {
                e.preventDefault();
                if (isDouble('i')) {
                    lastCommandKey = null;
                    interruptActiveCell();
                } else {
                    lastCommandKey = 'i';
                    lastCommandKeyTime = now;
                }
                return;
            }
            if (key === '0') {
                e.preventDefault();
                if (isDouble('0')) {
                    lastCommandKey = null;
                    actionRestartKernel();
                } else {
                    lastCommandKey = '0';
                    lastCommandKeyTime = now;
                }
                return;
            }
            if (lower === 'z') {
                e.preventDefault();
                if (e.shiftKey) redoCellAction();
                else undoCellAction();
                return;
            }
            if (lower === 'm' && !e.shiftKey) {
                e.preventDefault();
                pushCellUndoState('change cell type');
                changeActiveCellType('markdown');
                return;
            }
            if (lower === 'm' && e.shiftKey) {
                e.preventDefault();
                mergeCellWith('below');
                return;
            }
            if (lower === 'y') {
                e.preventDefault();
                pushCellUndoState('change cell type');
                changeActiveCellType('code');
                return;
            }
            if (lower === 'r') {
                e.preventDefault();
                pushCellUndoState('change cell type');
                changeActiveCellType('raw');
                return;
            }
            if (lower === 'x') {
                e.preventDefault();
                pushCellUndoState('cut cell');
                actionCutCell();
                return;
            }
            if (lower === 'c') {
                e.preventDefault();
                actionCopyCell();
                return;
            }
            if (lower === 'v') {
                e.preventDefault();
                pushCellUndoState('paste cell');
                if (e.shiftKey && clipboardCell) {
                    const idx = getCellIndex(activeCellId);
                    addCell(Math.max(0, idx), clipboardCell.type, clipboardCell.content);
                } else {
                    actionPasteCell();
                }
                return;
            }
            if (lower === 'l') {
                e.preventDefault();
                toggleLineNumbers();
                return;
            }
            if (key === '?') {
                e.preventDefault();
                if (typeof openShortcutsModal === 'function') openShortcutsModal();
                return;
            }
            if (lower === 'o') {
                e.preventDefault();
                toggleCellOutputCollapse(activeCellId);
                return;
            }
            if (key === 'ArrowDown' || lower === 'j') {
                e.preventDefault();
                const idx = getCellIndex(activeCellId);
                if (idx >= 0 && idx < cells.length - 1) {
                    if (e.shiftKey) {
                        selectedCells.add(cells[idx].id);
                        selectedCells.add(cells[idx + 1].id);
                        document.getElementById(cells[idx].id)?.classList.add('selected-cell');
                        document.getElementById(cells[idx + 1].id)?.classList.add('selected-cell');
                        updateStatusUI();
                    }
                    setActiveCell(cells[idx + 1].id, false);
                    document.getElementById(cells[idx + 1].id)?.scrollIntoView({ block: 'nearest' });
                }
                return;
            }
            if (key === 'ArrowUp' || lower === 'k') {
                e.preventDefault();
                const idx = getCellIndex(activeCellId);
                if (idx > 0) {
                    if (e.shiftKey) {
                        selectedCells.add(cells[idx].id);
                        selectedCells.add(cells[idx - 1].id);
                        document.getElementById(cells[idx].id)?.classList.add('selected-cell');
                        document.getElementById(cells[idx - 1].id)?.classList.add('selected-cell');
                        updateStatusUI();
                    }
                    setActiveCell(cells[idx - 1].id, false);
                    document.getElementById(cells[idx - 1].id)?.scrollIntoView({ block: 'nearest' });
                }
                return;
            }
        }
        lastCommandKey = null;
    });
}
