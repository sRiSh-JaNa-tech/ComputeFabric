/**
 * Reusable End-to-End Browser Test Suite for ComputeFabric Notebook UI.
 * Execute in the browser context against http://localhost:8000/ (via Chrome DevTools MCP or Playwright).
 */
async function runComputeFabricBrowserE2E() {
    const results = [];
    const assert = (cond, msg) => {
        if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
    };
    const test = async (name, fn) => {
        try {
            await fn();
            results.push({ name, status: 'PASS' });
        } catch (err) {
            results.push({ name, status: 'FAIL', error: err.message || String(err) });
        }
    };

    const wait = (ms) => new Promise(r => setTimeout(r, ms));

    // Clean start
    await fetch('/api/kernel/restart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'default' }),
    });

    await test('01_initial_ui_and_mode_badge', async () => {
        assert(typeof renderRichOutputBundles === 'function', 'rich_output.js loaded');
        assert(typeof initJupyterKeyboardShortcuts === 'function', 'jupyter_ux.js loaded');
        assert(typeof initWorkbench === 'function', 'workbench.js loaded');
        const badge = document.getElementById('mode-indicator');
        assert(badge && ['COMMAND', 'EDIT'].includes(badge.textContent.trim()), 'mode indicator present');
        enterCommandMode();
        assert(badge.textContent.trim() === 'COMMAND', 'entered command mode');
    });

    await test('02_markdown_katex_and_outline_toc', async () => {
        document.getElementById('notebook-container').innerHTML = '';
        cells = [];
        cellCounter = 0;
        execCounter = 0;
        activeCellId = null;

        const mdId = addCell(-1, 'markdown', '# Section Alpha\nInline $a^2+b^2=c^2$ and $$\\int_0^1 x^2 dx$$');
        renderMarkdown(mdId, cells[0].editor.getValue());
        const mdHtml = document.getElementById(`md-render-${mdId}`).innerHTML;
        assert(mdHtml.includes('Section Alpha'), 'heading rendered');
        assert(mdHtml.includes('katex') || mdHtml.includes('math-fallback'), 'math rendered');

        openSidebarPanel('outline');
        await wait(50);
        const outlineText = document.getElementById('outline-list').textContent;
        assert(outlineText.includes('Section Alpha'), 'outline TOC populated');
    });

    await test('03_rich_outputs_dataframe_svg_json_latex_ansi_cr', async () => {
        const c1 = addCell(-1, 'code', "import pandas as pd\npd.DataFrame({'colA': [10, 20], 'colB': ['u', 'v']})");
        await runCell(c1, false, 'current');
        assert(document.querySelector(`#output-${c1} .output-html table`) !== null, 'Pandas HTML table rendered');

        const c2 = addCell(-1, 'code',
            "from IPython.display import display, SVG, JSON, Latex\n" +
            "print('\\x1b[32mANSI_OK\\x1b[0m')\n" +
            "print('progress 10%\\rprogress 100%')\n" +
            "display(SVG('<svg width=\"12\" height=\"12\"><circle cx=\"6\" cy=\"6\" r=\"5\"/></svg>'))\n" +
            "display(JSON({'k': [1, 2]}))\n" +
            "display(Latex(r'$$E=mc^2$$'))"
        );
        await runCell(c2, false, 'current');
        const outEl = document.getElementById(`output-${c2}`);
        assert(outEl.innerHTML.includes('color:#34d399'), 'ANSI green span rendered');
        assert(outEl.textContent.includes('progress 100%') && !outEl.textContent.includes('progress 10%'), 'CR overwrote line');
        assert(outEl.querySelector('.output-svg svg') !== null, 'SVG rendered');
        assert(outEl.querySelector('.output-json details') !== null, 'JSON tree rendered');
        assert(outEl.querySelector('.output-latex') !== null, 'LaTeX display rendered');
    });

    await test('04_clear_output_preserves_kernel_state', async () => {
        const c = addCell(-1, 'code', 'persist_var = 987\nprint(persist_var)');
        await runCell(c, false, 'current');
        assert(!document.getElementById(`output-row-${c}`).classList.contains('hidden'), 'output visible before clear');
        clearCellOutput(c);
        assert(document.getElementById(`output-row-${c}`).classList.contains('hidden'), 'output hidden after clear');
        const cCheck = addCell(-1, 'code', 'print(persist_var + 1)');
        await runCell(cCheck, false, 'current');
        assert(document.getElementById(`output-${cCheck}`).textContent.includes('988'), 'kernel variable preserved');
    });

    await test('05_run_all_stop_on_error', async () => {
        document.getElementById('notebook-container').innerHTML = '';
        cells = [];
        cellCounter = 0;
        execCounter = 0;
        activeCellId = null;

        const c1 = addCell(-1, 'code', 'print("step_one")');
        const c2 = addCell(-1, 'code', 'raise ValueError("boom_stop")');
        const c3 = addCell(-1, 'code', 'print("step_three_should_not_run")');
        stopOnErrorEnabled = true;
        await runAllCells();

        assert(document.getElementById(`output-${c1}`).textContent.includes('step_one'), 'cell 1 ran');
        assert(document.getElementById(`output-${c2}`).textContent.includes('boom_stop'), 'cell 2 errored');
        assert(cells.find(x => x.id === c3).executionCount === null, 'cell 3 skipped due to stop-on-error');
    });

    await test('06_command_mode_shortcuts_undo_redo_split_merge', async () => {
        const startCount = cells.length;
        setActiveCell(cells[0].id, false);
        enterCommandMode();

        // B inserts cell below
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true }));
        assert(cells.length === startCount + 1, 'B shortcut inserted cell below');

        // M converts to markdown, Y back to code, R to raw
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', bubbles: true }));
        assert(cells.find(c => c.id === activeCellId).type === 'markdown', 'M converted to markdown');
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
        assert(cells.find(c => c.id === activeCellId).type === 'raw', 'R converted to raw');
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', bubbles: true }));
        assert(cells.find(c => c.id === activeCellId).type === 'code', 'Y converted to code');

        // Split cell at cursor then merge back
        const active = cells.find(c => c.id === activeCellId);
        active.editor.setValue('line_one = 1\nline_two = 2');
        active.editor.setCursor({ line: 1, ch: 0 });
        const preSplit = cells.length;
        splitActiveCellAtCursor();
        assert(cells.length === preSplit + 1, 'split cell created new cell');
        mergeCellWith('above');
        assert(cells.length === preSplit, 'merge cell above combined cells');

        // Delete with DD and restore with Z (Undo)
        const preDel = cells.length;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', bubbles: true }));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', bubbles: true }));
        assert(cells.length === preDel - 1, 'DD deleted cell');
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', bubbles: true }));
        assert(cells.length === preDel, 'Z undid cell deletion');
    });

    await test('07_folding_collapse_scroll_drag_and_metadata_tags', async () => {
        const mdId = addCell(0, 'markdown', '# Fold Heading');
        renderMarkdown(mdId, '# Fold Heading');
        toggleHeadingSectionCollapse(mdId);
        assert(document.getElementById(cells[1].id).classList.contains('folded-by-heading'), 'child cell folded under heading');
        toggleHeadingSectionCollapse(mdId);
        assert(!document.getElementById(cells[1].id).classList.contains('folded-by-heading'), 'child cell unfolded');

        const codeCell = cells.find(c => c.type === 'code');
        toggleCellInputCollapse(codeCell.id);
        assert(document.getElementById(codeCell.id).classList.contains('input-collapsed'), 'input collapsed');
        toggleCellInputCollapse(codeCell.id);

        toggleCellOutputScroll(codeCell.id);
        assert(document.getElementById(`output-row-${codeCell.id}`).classList.contains('output-scrolled'), 'output scroll toggled');
        toggleCellOutputCollapse(codeCell.id);
        assert(document.getElementById(`output-row-${codeCell.id}`).classList.contains('output-collapsed'), 'output collapsed');

        // Drag reorder
        const idA = cells[0].id;
        const idB = cells[1].id;
        reorderCellByDrag(idB, idA, true);
        assert(cells[0].id === idB, 'drag reorder moved cell to index 0');

        // Metadata modal + tag pills
        openCellMetadataModal(codeCell.id);
        document.getElementById('meta-tags-input').value = 'parameters, gpu';
        document.getElementById('meta-slide-select').value = 'slide';
        document.getElementById('meta-save-btn').click();
        const tagsHtml = document.getElementById(`cell-tags-${codeCell.id}`).textContent;
        assert(tagsHtml.includes('parameters') && tagsHtml.includes('slide:slide'), 'metadata tags & slide pill rendered');
    });

    await test('08_find_replace_and_command_palette', async () => {
        const cA = addCell(-1, 'code', 'needle_token = 1');
        const cB = addCell(-1, 'code', 'print(needle_token)');
        openFindReplace(true);
        document.getElementById('find-input').value = 'needle_token';
        runFindQuery();
        assert(findMatches.length === 2, `expected 2 find matches, got ${findMatches.length}`);
        document.getElementById('replace-input').value = 'replaced_token';
        replaceAllMatches();
        assert(cells.find(c => c.id === cA).editor.getValue().includes('replaced_token'), 'replaced in cell A');
        assert(cells.find(c => c.id === cB).editor.getValue().includes('replaced_token'), 'replaced in cell B');
        closeFindReplace();

        openCommandPalette();
        const palInput = document.getElementById('palette-search');
        palInput.value = 'export';
        palInput.dispatchEvent(new Event('input'));
        assert(document.querySelectorAll('#palette-list .palette-item').length >= 4, 'command palette filtered export commands');
        closeCommandPalette();
    });

    await test('09_inspect_popover_and_step_debugger', async () => {
        const c = addCell(-1, 'code', 'len(');
        setActiveCell(c, false);
        const cm = cells.find(x => x.id === c).editor;
        cm.setCursor({ line: 0, ch: 4 });
        await triggerKernelInspect(cm);
        const pop = document.getElementById('cf-inspect-popover');
        assert(pop !== null && pop.textContent.includes('len'), 'Shift+Tab inspect popover rendered for len');
        closeInspectPopover();

        // Breakpoint & step debugger
        const dbgCell = addCell(-1, 'code', 'dx = 5\ndy = 7\ndz = dx + dy\nprint("dbg", dz)');
        setActiveCell(dbgCell, false);
        toggleBreakpoint(dbgCell, 2); // line 3
        assert(cells.find(x => x.id === dbgCell).breakpoints.includes(3), 'breakpoint registered on line 3');
        await startDebugActiveCell(dbgCell);
        assert(!document.getElementById('debugger-bar').classList.contains('hidden'), 'debugger bar visible');
        assert(document.getElementById('debugger-status-text').textContent.includes('line 3'), 'paused at line 3');
        await sendDebugCommand('step_over');
        assert(document.getElementById('debugger-status-text').textContent.includes('line 4'), 'stepped to line 4');
        await sendDebugCommand('continue');
        assert(document.getElementById('debugger-bar').classList.contains('hidden'), 'debugger finished cleanly');
        assert(document.getElementById(`output-${dbgCell}`).textContent.includes('dbg 12'), 'debugger captured output');
    });

    await test('10_sidebar_files_variables_sessions_checkpoints_tabs_split_terminal', async () => {
        // Workspace Files + CSV viewer + Split View
        await fetch('/api/files/content', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: 'e2e_sample.csv', content: 'name,score\nalpha,99\nbeta,88\n' }),
        });
        openSidebarPanel('files');
        await wait(250);
        assert(document.getElementById('file-browser-list').textContent.includes('e2e_sample.csv'), 'workspace file listed');

        await openWorkspaceFileInSplit('e2e_sample.csv');
        assert(!document.getElementById('split-pane-right').classList.contains('hidden'), 'split pane opened');
        assert(document.querySelector('#split-pane-right .csv-table') !== null, 'CSV table rendered in split pane');
        toggleSplitPane();

        // Variable Inspector
        openSidebarPanel('variables');
        await wait(250);
        assert(document.getElementById('variables-list').textContent.includes('dz'), 'variable inspector shows dz');

        // Sessions & Kernelspecs
        openSidebarPanel('sessions');
        await wait(250);
        assert(document.getElementById('kernelspec-select').options.length >= 2, 'kernelspecs loaded');
        assert(document.getElementById('sessions-list').textContent.includes('python3'), 'running session listed');

        // Checkpoints: save, mutate, revert
        const firstTabId = currentTabId;
        const origCount = cells.length;
        await createNotebookCheckpoint();
        openSidebarPanel('checkpoints');
        await wait(250);
        const cpBtn = document.querySelector('#checkpoints-list button.mini-btn');
        assert(cpBtn !== null, 'checkpoint created and listed');
        addCell(-1, 'code', 'temp_extra = 1');
        assert(cells.length === origCount + 1, 'added extra cell before revert');
        cpBtn.click();
        await wait(400);
        assert(cells.length === origCount, 'checkpoint revert restored cell count');

        // Multi-tab isolation
        const tabCountBefore = workspaceTabs.length;
        await createNewNotebookTab();
        assert(workspaceTabs.length === tabCountBefore + 1, 'new notebook tab created');
        switchWorkspaceTab(firstTabId);
        assert(currentTabId === firstTabId, 'switched back to first tab');

        // Integrated Terminal
        toggleTerminalDrawer(true);
        await runTerminalCommand('echo e2e_terminal_verified');
        assert(document.getElementById('terminal-output').textContent.includes('e2e_terminal_verified'), 'terminal executed command');

        // Clean up temp workspace file
        await fetch('/api/files?path=e2e_sample.csv', { method: 'DELETE' });
    });

    const passed = results.filter(r => r.status === 'PASS').length;
    const failed = results.filter(r => r.status === 'FAIL').length;
    return { total: results.length, passed, failed, results };
}
