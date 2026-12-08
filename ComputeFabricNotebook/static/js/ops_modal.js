/* ComputeFabric Patch Manager & Systems Manager Modal UI (zero emojis — inline 24x24 SVGs only) */

window.activeClusterModalTab = window.activeClusterModalTab || 'cluster';

const OPS_ICONS = {
    cluster: `<svg class="ops-tab-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="7" rx="1.5"/><rect x="2" y="14" width="20" height="7" rx="1.5"/><line x1="6" y1="6.5" x2="6.01" y2="6.5"/><line x1="6" y1="17.5" x2="6.01" y2="17.5"/></svg>`,
    patch: `<svg class="ops-tab-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/></svg>`,
    systems: `<svg class="ops-tab-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>`,
    refresh: `<svg class="ops-btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>`,
    upload: `<svg class="ops-btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`,
    sync: `<svg class="ops-btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>`,
    undo: `<svg class="ops-btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>`,
    lock: `<svg class="ops-btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`,
    play: `<svg class="ops-btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4"/></svg>`,
    pause: `<svg class="ops-btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>`,
    doctor: `<svg class="ops-btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>`,
    trash: `<svg class="ops-btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>`,
    tag: `<svg class="ops-btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>`,
    eye: `<svg class="ops-btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`,
    copy: `<svg class="ops-btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
};

const opsState = {
    patchCompliance: null,
    patchRuns: [],
    patchScanning: false,
    patchApplying: false,
    ssmInventory: null,
    ssmCommands: [],
    ssmParams: [],
    ssmCmdMode: 'shell',
    ssmCmdTarget: '@all',
    ssmCmdText: '',
    ssmLastCommand: null,
    ssmRunning: false,
    ssmLastActionBanner: null,
    revealedParams: {},
    patchTarget: '@all',
    patchCanary: true,
};

function opsEsc(s) {
    return typeof escapeHtml === 'function'
        ? escapeHtml(String(s ?? ''))
        : String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function opsJsArg(s) {
    return opsEsc(JSON.stringify(String(s ?? '')));
}

async function opsFetchJson(url, opts = undefined) {
    const res = await fetch(url, opts);
    const text = await res.text();
    let data = {};
    try {
        data = text ? JSON.parse(text) : {};
    } catch {
        data = { error: text.slice(0, 200) || `HTTP ${res.status}` };
    }
    return { ok: res.ok, status: res.status, data };
}

function opsToast(msg, type = 'info') {
    if (typeof showToast === 'function') showToast(msg, type);
}

function renderClusterModalTabsBar(activeTab) {
    const tabs = [
        { id: 'cluster', label: 'Cluster', icon: OPS_ICONS.cluster },
        { id: 'patch', label: 'Patch Manager', icon: OPS_ICONS.patch },
        { id: 'systems', label: 'Systems Manager', icon: OPS_ICONS.systems },
    ];
    return `
        <div class="ops-modal-tabs" role="tablist" aria-label="Cluster management sections">
            ${tabs.map(t => `
                <button type="button"
                    role="tab"
                    id="ops-tab-btn-${t.id}"
                    class="ops-modal-tab ${activeTab === t.id ? 'active' : ''}"
                    aria-selected="${activeTab === t.id ? 'true' : 'false'}"
                    onclick="switchClusterModalTab('${t.id}')">
                    ${t.icon}
                    <span>${t.label}</span>
                </button>
            `).join('')}
        </div>
    `;
}

function switchClusterModalTab(tabId) {
    if (!['cluster', 'patch', 'systems'].includes(tabId)) return;
    window.activeClusterModalTab = tabId;

    ['cluster', 'patch', 'systems'].forEach(id => {
        const btn = document.getElementById(`ops-tab-btn-${id}`);
        const pane = document.getElementById(`ops-pane-${id}`);
        if (btn) {
            btn.classList.toggle('active', id === tabId);
            btn.setAttribute('aria-selected', id === tabId ? 'true' : 'false');
        }
        if (pane) pane.classList.toggle('hidden', id !== tabId);
    });

    if (tabId === 'patch') {
        loadPatchTabData();
    } else if (tabId === 'systems') {
        loadSystemsTabData();
    }
}

function opsBuildTargetOptions(selectedVal) {
    const tags = opsState.ssmInventory?.allTags || [];
    const nodes = opsState.ssmInventory?.online || (typeof availableAgents !== 'undefined' ? availableAgents : []);
    const baseOpts = [
        { value: '@all', label: '@all (All online workers)' },
        { value: '@origin:lan', label: '@origin:lan (LAN workers)' },
        { value: '@origin:cloud', label: '@origin:cloud (Cloud workers)' },
        { value: '@gpu', label: '@gpu (GPU workers)' },
    ];
    const tagOpts = tags.map(t => ({ value: `@tag:${t}`, label: `@tag:${t}` }));
    const nodeOpts = nodes.map(n => ({ value: n.nodeId, label: `${n.nodeName || n.nodeId} (${n.nodeId.slice(0, 12)})` }));
    const all = [...baseOpts, ...tagOpts, ...nodeOpts];
    return all.map(o => `<option value="${opsEsc(o.value)}" ${selectedVal === o.value ? 'selected' : ''}>${opsEsc(o.label)}</option>`).join('');
}

/* ── PATCH MANAGER TAB ───────────────────────────────────────────────────── */

async function loadPatchTabData(forceScan = false) {
    const pane = document.getElementById('ops-pane-patch');
    if (!pane) return;

    if (forceScan || !opsState.patchCompliance) {
        opsState.patchScanning = true;
        renderPatchTab();
    }

    try {
        const [compRes, runsRes, invRes] = await Promise.all([
            fetch('/api/patch/compliance'),
            fetch('/api/patch/runs?limit=15'),
            fetch('/api/ssm/inventory'),
        ]);
        if (compRes.ok) opsState.patchCompliance = await compRes.json();
        if (runsRes.ok) {
            const rJson = await runsRes.json();
            opsState.patchRuns = rJson.runs || [];
        }
        if (invRes.ok) opsState.ssmInventory = await invRes.json();
    } catch (err) {
        opsToast(`Patch scan failed: ${err.message}`, 'error');
    } finally {
        opsState.patchScanning = false;
        renderPatchTab();
    }
}

function renderPatchStatusBadge(status) {
    const s = String(status || 'UNKNOWN').toUpperCase();
    const cls = s === 'COMPLIANT' || s === 'SUCCEEDED'
        ? 'ops-badge-ok'
        : s === 'OUTDATED_AGENT' || s === 'DRIFTED' || s === 'LOW_DISK' || s === 'PARTIAL' || s === 'HALTED_CANARY'
            ? 'ops-badge-warn'
            : 'ops-badge-danger';
    return `<span class="ops-badge ${cls}">${opsEsc(s.replace(/_/g, ' '))}</span>`;
}

function renderPatchTab() {
    const pane = document.getElementById('ops-pane-patch');
    if (!pane) return;

    const comp = opsState.patchCompliance;
    const head = comp?.head || {};
    const summary = comp?.summary || { total: 0, compliant: 0, drifted: 0, outdatedAgent: 0, lowDisk: 0, failed: 0 };
    const baseline = comp?.baseline || { id: 'default', name: 'Default Cluster Baseline', packages: [], minFreeDiskGB: 1.0, enforcePythonMinor: true };
    const nodes = comp?.nodes || [];

    const headHashShort = head.agentBuildHash ? `#${head.agentBuildHash.slice(0, 10)}` : 'N/A';
    const headPy = head.pythonMinor ? `Py ${head.pythonMinor}` : 'Py ?';

    const matrixHtml = opsState.patchScanning && !comp
        ? `<div class="ops-empty-state">Scanning connected worker nodes for Python version, agent build hash, and pip packages&hellip;</div>`
        : nodes.length === 0
            ? `<div class="ops-empty-state">No online workers to scan. Connect a LAN container or cloud worker in the Cluster tab.</div>`
            : `
                <div class="ops-table-wrap">
                    <table class="ops-table">
                        <thead>
                            <tr>
                                <th>Worker</th>
                                <th>Runtime</th>
                                <th>Agent Build</th>
                                <th>Disk Free</th>
                                <th>Compliance</th>
                                <th>Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${nodes.map(n => {
                                const scan = n.scan || {};
                                const c = n.compliance || {};
                                const pyText = scan.pythonVersion ? `Py ${scan.pythonVersion}` : 'Unknown';
                                const rtType = scan.runtimeType || 'unknown';
                                const hashShort = scan.agentBuildHash ? `#${scan.agentBuildHash.slice(0, 10)}` : 'N/A';
                                const diskTxt = typeof scan.freeDiskGB === 'number' ? `${scan.freeDiskGB} GB` : '—';
                                const issues = (c.issues || []).join(' · ');
                                return `
                                    <tr>
                                        <td>
                                            <div class="ops-cell-primary">${opsEsc(n.nodeName)}</div>
                                            <div class="ops-cell-sub">${opsEsc(n.nodeId)} · ${opsEsc(n.origin || 'lan')}${n.draining ? ' · DRAINING' : ''}</div>
                                        </td>
                                        <td>
                                            <div class="ops-cell-primary">${opsEsc(pyText)}</div>
                                            <div class="ops-cell-sub">${opsEsc(rtType)}</div>
                                        </td>
                                        <td>
                                            <code class="ops-code-pill ${c.agentOutdated ? 'is-drift' : ''}">${opsEsc(hashShort)}</code>
                                        </td>
                                        <td class="tabular">${opsEsc(diskTxt)}</td>
                                        <td>
                                            ${renderPatchStatusBadge(c.status)}
                                            ${issues ? `<div class="ops-issue-text" title="${opsEsc(issues)}">${opsEsc(issues)}</div>` : ''}
                                        </td>
                                        <td>
                                            <div class="ops-row-actions">
                                                <button type="button" class="worker-secondary-btn" ${opsState.patchApplying ? 'disabled' : ''} onclick="opsApplyPatch('pip_sync', [${opsJsArg(n.nodeId)}])" title="Sync baseline pip packages on this node">Sync Pip</button>
                                                <button type="button" class="worker-run-btn" ${opsState.patchApplying ? 'disabled' : ''} onclick="opsApplyPatch('agent_update', [${opsJsArg(n.nodeId)}])" title="Push Head ComputeAgent bundle and hot-respawn">Update</button>
                                            </div>
                                        </td>
                                    </tr>
                                `;
                            }).join('')}
                        </tbody>
                    </table>
                </div>
            `;

    const runsHtml = opsState.patchRuns.length === 0
        ? `<div class="ops-empty-mini">No patch rollouts recorded yet.</div>`
        : opsState.patchRuns.slice(0, 8).map(run => {
            const when = run.createdAt ? new Date(run.createdAt).toLocaleTimeString() : '';
            const hasRollback = run.rollback && Object.keys(run.rollback).length > 0;
            const nodeSummary = (run.results || []).map(r => {
                const detail = r.result?.error || r.result?.stderr || (r.result?.updatedFiles ? `Updated ${r.result.updatedFiles.length} files` : r.result?.stdout ? r.result.stdout.slice(0, 120) : '');
                return `<div class="ops-run-node-line">
                    <span class="ops-run-dot ${r.ok ? 'ok' : 'fail'}"></span>
                    <strong>${opsEsc(r.nodeName || r.nodeId)}</strong>
                    ${r.isCanary ? '<span class="ops-mini-pill">CANARY</span>' : ''}
                    <span class="ops-run-detail">${opsEsc(detail || (r.ok ? 'OK' : 'Failed'))}</span>
                </div>`;
            }).join('');
            return `
                <div class="ops-run-card">
                    <div class="ops-run-header">
                        <div class="ops-run-meta">
                            <code>${opsEsc(run.mode)}</code>
                            <span class="ops-cell-sub">target: ${opsEsc(run.target)}</span>
                            ${run.canary ? '<span class="ops-mini-pill">canary</span>' : ''}
                            ${renderPatchStatusBadge(run.status)}
                        </div>
                        <div class="ops-row-actions">
                            <span class="ops-cell-sub tabular">${opsEsc(when)}</span>
                            ${hasRollback ? `<button type="button" class="worker-secondary-btn ops-icon-label-btn" ${opsState.patchApplying ? 'disabled' : ''} onclick="opsRollbackRun(${opsJsArg(run.id)})">${OPS_ICONS.undo}<span>Rollback</span></button>` : ''}
                        </div>
                    </div>
                    ${nodeSummary ? `<div class="ops-run-nodes">${nodeSummary}</div>` : ''}
                </div>
            `;
        }).join('');

    pane.innerHTML = `
        <div class="ops-summary-bar">
            <div class="ops-head-meta">
                <span class="ops-meta-label">Head Runtime</span>
                <code class="ops-code-pill">${opsEsc(headPy)}</code>
                <code class="ops-code-pill">${opsEsc(headHashShort)}</code>
            </div>
            <div class="ops-summary-chips">
                <span class="ops-badge ops-badge-ok">${summary.compliant} Compliant</span>
                <span class="ops-badge ${summary.drifted > 0 ? 'ops-badge-warn' : 'ops-badge-muted'}">${summary.drifted} Drifted</span>
                <span class="ops-badge ${summary.outdatedAgent > 0 ? 'ops-badge-warn' : 'ops-badge-muted'}">${summary.outdatedAgent} Outdated Agent</span>
                ${summary.lowDisk > 0 ? `<span class="ops-badge ops-badge-danger">${summary.lowDisk} Low Disk</span>` : ''}
            </div>
        </div>

        <div class="ops-toolbar">
            <div class="ops-toolbar-left">
                <select id="ops-patch-target" class="ops-select" onchange="opsState.patchTarget = this.value">
                    ${opsBuildTargetOptions(opsState.patchTarget)}
                </select>
                <label class="ops-checkbox-label" title="Patch first node and halt rollout if it fails">
                    <input type="checkbox" id="ops-patch-canary" ${opsState.patchCanary ? 'checked' : ''} onchange="opsState.patchCanary = this.checked" />
                    <span>Canary first</span>
                </label>
            </div>
            <div class="ops-toolbar-right">
                <button type="button" class="worker-secondary-btn ops-icon-label-btn" ${opsState.patchScanning ? 'disabled' : ''} onclick="loadPatchTabData(true)">
                    ${OPS_ICONS.refresh}<span>${opsState.patchScanning ? 'Scanning…' : 'Scan Fleet'}</span>
                </button>
                <button type="button" class="worker-secondary-btn ops-icon-label-btn" ${opsState.patchApplying ? 'disabled' : ''} onclick="opsApplyPatch('pip_sync')">
                    ${OPS_ICONS.sync}<span>Sync Baseline</span>
                </button>
                <button type="button" class="worker-run-btn ops-icon-label-btn" ${opsState.patchApplying ? 'disabled' : ''} onclick="opsApplyPatch('agent_update')">
                    ${OPS_ICONS.upload}<span>${opsState.patchApplying ? 'Rolling out…' : 'Push Agent Update'}</span>
                </button>
            </div>
        </div>

        <div class="ops-section">
            <div class="ops-section-title">Fleet Compliance Matrix</div>
            ${matrixHtml}
        </div>

        <div class="ops-section">
            <div class="ops-section-header">
                <span class="ops-section-title">Active Baseline (${opsEsc(baseline.name || baseline.id)})</span>
                <span class="ops-cell-sub">Required pip packages &amp; runtime checks</span>
            </div>
            <form class="ops-baseline-form" onsubmit="opsSaveBaseline(event)">
                <input type="hidden" id="ops-baseline-id" value="${opsEsc(baseline.id || 'default')}" />
                <div class="ops-form-row">
                    <input type="text" id="ops-baseline-packages" class="cloud-input ops-flex-1" value="${opsEsc((baseline.packages || []).join(', '))}" placeholder="cloudpickle>=2.2.0, numpy>=1.24, psutil>=5.9" />
                    <input type="number" step="0.5" min="0.1" id="ops-baseline-disk" class="cloud-input ops-disk-input" value="${opsEsc(baseline.minFreeDiskGB ?? 1.0)}" title="Minimum free disk in GB" />
                    <label class="ops-checkbox-label">
                        <input type="checkbox" id="ops-baseline-pyminor" ${baseline.enforcePythonMinor !== false ? 'checked' : ''} />
                        <span>Match Py minor</span>
                    </label>
                    <button type="submit" class="worker-secondary-btn">Save Baseline</button>
                </div>
            </form>
        </div>

        <div class="ops-section">
            <div class="ops-section-title">Recent Patch Rollouts</div>
            <div class="ops-runs-list">${runsHtml}</div>
        </div>
    `;
}

async function opsSaveBaseline(event) {
    event.preventDefault();
    const id = document.getElementById('ops-baseline-id')?.value || 'default';
    const pkgsRaw = document.getElementById('ops-baseline-packages')?.value || '';
    const minDisk = parseFloat(document.getElementById('ops-baseline-disk')?.value || '1.0');
    const enforcePy = Boolean(document.getElementById('ops-baseline-pyminor')?.checked);
    const packages = pkgsRaw.split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean);

    try {
        const baselineName = opsState.patchCompliance?.baseline?.name || 'ComputeFabric Core Baseline';
        const { ok, data } = await opsFetchJson('/api/patch/baselines', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                id,
                name: baselineName,
                packages,
                minFreeDiskGB: Number.isFinite(minDisk) && minDisk >= 0 ? minDisk : 1.0,
                enforcePythonMinor: enforcePy,
                isActive: true,
            }),
        });
        if (!ok) throw new Error(data.error || 'Failed to save baseline');
        opsToast('Patch baseline saved — rescanning fleet', 'success');
        await loadPatchTabData(true);
    } catch (err) {
        opsToast(err.message || 'Could not save baseline', 'error');
    }
}

async function opsApplyPatch(mode, explicitNodeIds = null) {
    const target = opsState.patchTarget || '@all';
    const canary = Boolean(opsState.patchCanary);
    const label = mode === 'agent_update' ? 'Agent Update' : mode === 'pip_sync' ? 'Pip Baseline Sync' : mode;
    opsState.patchApplying = true;
    renderPatchTab();
    opsToast(`Starting ${label} (${explicitNodeIds ? explicitNodeIds.join(', ') : target})…`, 'info');

    try {
        const { ok, data } = await opsFetchJson('/api/patch/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                mode,
                target,
                nodeIds: explicitNodeIds || undefined,
                canary,
            }),
        });
        if (!ok) throw new Error(data.error || `${label} failed`);
        const st = data.run?.status || 'done';
        const toastType = st === 'succeeded' ? 'success' : st === 'halted_canary' || st === 'partial' ? 'warning' : 'error';
        opsToast(`${label} finished: ${st.replace(/_/g, ' ')}`, toastType);
        await loadPatchTabData(true);
        if (typeof pollAgents === 'function') pollAgents();
    } catch (err) {
        opsToast(err.message || `${label} failed`, 'error');
    } finally {
        opsState.patchApplying = false;
        renderPatchTab();
    }
}

async function opsRollbackRun(runId) {
    opsState.patchApplying = true;
    renderPatchTab();
    opsToast(`Rolling back ${runId}…`, 'info');
    try {
        const { ok, data } = await opsFetchJson(`/api/patch/rollback/${encodeURIComponent(runId)}`, { method: 'POST' });
        if (!ok) throw new Error(data.error || 'Rollback failed');
        opsToast(`Rollback completed: ${data.runStatus}`, data.runStatus === 'succeeded' ? 'success' : 'warning');
        await loadPatchTabData(true);
    } catch (err) {
        opsToast(err.message || 'Rollback failed', 'error');
    } finally {
        opsState.patchApplying = false;
        renderPatchTab();
    }
}

/* ── SYSTEMS MANAGER TAB ─────────────────────────────────────────────────── */

async function loadSystemsTabData() {
    const pane = document.getElementById('ops-pane-systems');
    if (!pane) return;

    try {
        const [invRes, cmdRes, paramRes] = await Promise.all([
            fetch('/api/ssm/inventory'),
            fetch('/api/ssm/commands?limit=12'),
            fetch('/api/ssm/params'),
        ]);
        if (invRes.ok) opsState.ssmInventory = await invRes.json();
        if (cmdRes.ok) {
            const cJson = await cmdRes.json();
            opsState.ssmCommands = cJson.commands || [];
        }
        if (paramRes.ok) {
            const pJson = await paramRes.json();
            opsState.ssmParams = pJson.params || [];
        }
    } catch (err) {
        opsToast(`Failed to load Systems Manager data: ${err.message}`, 'error');
    }
    renderSystemsTab();
}

function renderSystemsTab() {
    const pane = document.getElementById('ops-pane-systems');
    if (!pane) return;

    const online = opsState.ssmInventory?.online || [];
    const params = opsState.ssmParams || [];
    const lastCmd = opsState.ssmLastCommand || (opsState.ssmCommands[0] || null);

    const inventoryRows = online.length === 0
        ? `<div class="ops-empty-mini">No online worker nodes.</div>`
        : online.map(n => {
            const tags = n.tags || [];
            const rt = n.runtime || {};
            const draining = Boolean(n.draining);
            return `
                <div class="ops-node-row">
                    <div class="ops-node-row-top">
                        <div class="ops-node-info">
                            <span class="worker-dot ${draining ? 'reconnecting' : (n.activeTasks > 0 ? 'busy' : 'idle')}"></span>
                            <strong>${opsEsc(n.nodeName)}</strong>
                            <span class="worker-origin-tag ${n.origin === 'cloud' ? 'cloud' : 'lan'}">${opsEsc((n.origin || 'lan').toUpperCase())}</span>
                            ${draining ? '<span class="ops-badge ops-badge-warn">DRAINING</span>' : ''}
                            ${rt.pythonMinor ? `<span class="ops-mini-pill">Py ${opsEsc(rt.pythonMinor)}</span>` : ''}
                        </div>
                        <div class="ops-row-actions">
                            <button type="button" class="worker-secondary-btn ops-icon-label-btn" onclick="opsToggleDrain(${opsJsArg(n.nodeId)}, ${!draining})" title="${draining ? 'Resume scheduling tasks on this worker' : 'Drain worker (stop new tasks)'}">
                                ${draining ? OPS_ICONS.play : OPS_ICONS.pause}<span>${draining ? 'Resume' : 'Drain'}</span>
                            </button>
                            <button type="button" class="worker-secondary-btn ops-icon-label-btn" onclick="opsRunNodeAction(${opsJsArg(n.nodeId)}, 'doctor')" title="Run node health diagnostics">
                                ${OPS_ICONS.doctor}<span>Doctor</span>
                            </button>
                            <button type="button" class="worker-secondary-btn" onclick="opsRunNodeAction(${opsJsArg(n.nodeId)}, 'prune_storage')" title="Prune temp and pip cache">Prune</button>
                            <button type="button" class="worker-secondary-btn" onclick="opsRunNodeAction(${opsJsArg(n.nodeId)}, 'restart')" title="Hot-restart worker process via supervisor">Restart</button>
                        </div>
                    </div>
                    <div class="ops-tag-row">
                        <span class="ops-tag-icon">${OPS_ICONS.tag}</span>
                        ${tags.map(t => `
                            <span class="ops-tag-chip">
                                ${opsEsc(t)}
                                <button type="button" class="ops-tag-remove" onclick="opsRemoveNodeTag(${opsJsArg(n.nodeId)}, ${opsJsArg(t)})" aria-label="Remove tag">&times;</button>
                            </span>
                        `).join('')}
                        <input type="text" class="ops-tag-input" placeholder="+ add tag (Enter)" onkeydown="if(event.key==='Enter'){event.preventDefault();opsAddNodeTag(${opsJsArg(n.nodeId)}, this.value);this.value='';}" />
                    </div>
                </div>
            `;
        }).join('');

    const cmdOutputHtml = lastCmd
        ? `
            <div class="ops-cmd-results">
                <div class="ops-cmd-meta">
                    <code>${opsEsc(lastCmd.mode)}</code>
                    <span>${opsEsc(lastCmd.command)}</span>
                    <span class="ops-cell-sub">target: ${opsEsc(lastCmd.target)}</span>
                    ${renderPatchStatusBadge(lastCmd.status)}
                </div>
                ${(lastCmd.results || []).map(r => `
                    <div class="ops-cmd-node-out">
                        <div class="ops-cmd-node-head">
                            <strong>${opsEsc(r.nodeName || r.nodeId)}</strong>
                            <span class="ops-badge ${r.ok ? 'ops-badge-ok' : 'ops-badge-danger'}">exit ${opsEsc(r.exitCode)}</span>
                            <span class="ops-cell-sub tabular">${opsEsc(r.durationMs || 0)} ms</span>
                        </div>
                        ${r.stdout ? `<pre class="ops-pre">${opsEsc(r.stdout)}</pre>` : ''}
                        ${r.stderr ? `<pre class="ops-pre ops-pre-err">${opsEsc(r.stderr)}</pre>` : ''}
                        ${!r.stdout && !r.stderr ? `<div class="ops-cell-sub">(no output)</div>` : ''}
                    </div>
                `).join('')}
            </div>
        `
        : `<div class="ops-empty-mini">Run a shell or Python diagnostic command across targeted workers above.</div>`;

    const paramsHtml = params.length === 0
        ? `<div class="ops-empty-mini">No parameters stored yet. Add one below and read it anywhere via <code>cf.get_param("NAME")</code>.</div>`
        : `
            <div class="ops-table-wrap">
                <table class="ops-table">
                    <thead>
                        <tr>
                            <th>Name</th>
                            <th>Value</th>
                            <th>Scope</th>
                            <th>Actions</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${params.map(p => {
                            const revealed = opsState.revealedParams[p.name];
                            const displayVal = p.isSecret ? (revealed !== undefined ? revealed : '••••••••') : p.value;
                            return `
                                <tr>
                                    <td>
                                        <div class="ops-cell-primary ops-param-name">
                                            ${p.isSecret ? OPS_ICONS.lock : ''}
                                            <code>${opsEsc(p.name)}</code>
                                        </div>
                                        ${p.description ? `<div class="ops-cell-sub">${opsEsc(p.description)}</div>` : ''}
                                    </td>
                                    <td><code class="ops-code-pill">${opsEsc(displayVal)}</code></td>
                                    <td><span class="ops-mini-pill">${opsEsc(p.scope || 'global')}</span></td>
                                    <td>
                                        <div class="ops-row-actions">
                                            ${p.isSecret ? `<button type="button" class="worker-secondary-btn ops-icon-label-btn" onclick="opsRevealParam(${opsJsArg(p.name)})">${OPS_ICONS.eye}<span>${revealed !== undefined ? 'Hide' : 'Reveal'}</span></button>` : ''}
                                            <button type="button" class="worker-secondary-btn ops-icon-label-btn" onclick="opsCopyParamSnippet(${opsJsArg(p.name)})" title="Copy cf.get_param() snippet">${OPS_ICONS.copy}<span>Copy</span></button>
                                            <button type="button" class="worker-remove-btn ops-icon-label-btn" onclick="opsDeleteParam(${opsJsArg(p.name)})">${OPS_ICONS.trash}</button>
                                        </div>
                                    </td>
                                </tr>
                            `;
                        }).join('')}
                    </tbody>
                </table>
            </div>
        `;

    pane.innerHTML = `
        ${opsState.ssmLastActionBanner ? `
            <div class="ops-action-banner">
                <span>${opsEsc(opsState.ssmLastActionBanner)}</span>
                <button type="button" class="ops-tag-remove" onclick="opsState.ssmLastActionBanner=null;renderSystemsTab();">&times;</button>
            </div>
        ` : ''}

        <div class="ops-section">
            <div class="ops-section-header">
                <span class="ops-section-title">Fleet Inventory, Tags &amp; Maintenance</span>
                <button type="button" class="worker-secondary-btn ops-icon-label-btn" onclick="loadSystemsTabData()">${OPS_ICONS.refresh}<span>Refresh</span></button>
            </div>
            <div class="ops-node-list">${inventoryRows}</div>
        </div>

        <div class="ops-section">
            <div class="ops-section-header">
                <span class="ops-section-title">Fleet Run Command</span>
                <span class="ops-cell-sub">Parallel execution with SQLite audit log</span>
            </div>
            <form class="ops-cmd-form" onsubmit="opsRunFleetCommand(event)">
                <div class="ops-form-row">
                    <select id="ops-ssm-target" class="ops-select" onchange="opsState.ssmCmdTarget = this.value">
                        ${opsBuildTargetOptions(opsState.ssmCmdTarget)}
                    </select>
                    <div class="segmented-control ops-mode-seg">
                        <button type="button" class="seg-btn ${opsState.ssmCmdMode === 'shell' ? 'active' : ''}" onclick="opsState.ssmCmdMode='shell';renderSystemsTab();">Shell</button>
                        <button type="button" class="seg-btn ${opsState.ssmCmdMode === 'python' ? 'active' : ''}" onclick="opsState.ssmCmdMode='python';renderSystemsTab();">Python</button>
                    </div>
                    <input type="text" id="ops-ssm-command" class="cloud-input ops-flex-1" value="${opsEsc(opsState.ssmCmdText)}" oninput="opsState.ssmCmdText = this.value" placeholder="${opsState.ssmCmdMode === 'python' ? 'import platform; print(platform.node())' : 'hostname && df -h /'}" />
                    <button type="submit" class="worker-run-btn" ${opsState.ssmRunning ? 'disabled' : ''}>${opsState.ssmRunning ? 'Running…' : 'Run'}</button>
                </div>
            </form>
            ${cmdOutputHtml}
        </div>

        <div class="ops-section">
            <div class="ops-section-header">
                <span class="ops-section-title">Parameter Store</span>
                <span class="ops-cell-sub">Read in Head or workers via <code>cf.get_param("KEY")</code></span>
            </div>
            <form class="ops-param-form" onsubmit="opsSaveParam(event)">
                <div class="ops-form-row">
                    <input type="text" id="ops-param-name" class="cloud-input" placeholder="Parameter name (e.g. HF_TOKEN)" />
                    <input type="text" id="ops-param-value" class="cloud-input ops-flex-1" placeholder="Value" />
                    <label class="ops-checkbox-label" title="Encrypt at rest with AES-256-GCM">
                        <input type="checkbox" id="ops-param-secret" checked />
                        <span>Secret</span>
                    </label>
                    <button type="submit" class="worker-run-btn">Save</button>
                </div>
            </form>
            ${paramsHtml}
        </div>
    `;
}

async function opsToggleDrain(nodeId, drain) {
    try {
        const { ok, data } = await opsFetchJson(`/api/ssm/nodes/${encodeURIComponent(nodeId)}/drain`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ draining: drain }),
        });
        if (!ok) throw new Error(data.error || 'Failed to update drain state');
        opsToast(drain ? `Draining ${nodeId} (no new tasks)` : `Resumed ${nodeId}`, 'success');
        if (window.activeClusterModalTab === 'systems') await loadSystemsTabData();
        else if (window.activeClusterModalTab === 'patch') await loadPatchTabData(false);
        else if (typeof fetchAndShowAgents === 'function') await fetchAndShowAgents(true);
    } catch (err) {
        opsToast(err.message || 'Could not update drain state', 'error');
    }
}

async function opsAddNodeTag(nodeId, rawTag) {
    const clean = String(rawTag || '').trim();
    if (!clean) return;
    const node = (opsState.ssmInventory?.online || []).find(n => n.nodeId === nodeId);
    const next = Array.from(new Set([...(node?.tags || []), clean]));
    await opsSaveNodeTags(nodeId, next);
}

async function opsRemoveNodeTag(nodeId, tagToRemove) {
    const node = (opsState.ssmInventory?.online || []).find(n => n.nodeId === nodeId);
    const next = (node?.tags || []).filter(t => t !== tagToRemove);
    await opsSaveNodeTags(nodeId, next);
}

async function opsSaveNodeTags(nodeId, tags) {
    try {
        const { ok, data } = await opsFetchJson(`/api/ssm/nodes/${encodeURIComponent(nodeId)}/tags`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tags }),
        });
        if (!ok) throw new Error(data.error || 'Tag update failed');
        opsToast('Updated node tags', 'success');
        await loadSystemsTabData();
    } catch (err) {
        opsToast(err.message || 'Tag update failed', 'error');
    }
}

async function opsRunNodeAction(nodeId, action) {
    opsToast(`Running ${action} on ${nodeId}…`, 'info');
    try {
        const { ok, data } = await opsFetchJson(`/api/ssm/nodes/${encodeURIComponent(nodeId)}/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action }),
        });
        if (!ok) throw new Error(data.error || `Action ${action} failed`);
        const r = data.result || {};
        if (action === 'doctor') {
            const up = r.uptimeSeconds ?? r.runtime?.uptimeSec ?? 0;
            opsState.ssmLastActionBanner = `Doctor (${nodeId}): Py ${r.runtime?.pythonVersion || '?'} · RAM ${r.memoryUsedPercent ?? '?'}% · Free Disk ${r.freeDiskGB ?? '?'} GB · Uptime ${up}s`;
        } else if (action === 'prune_storage') {
            opsState.ssmLastActionBanner = `Pruned ${nodeId}: freed ${r.freedMB ?? 0} MB (${r.itemsRemoved ?? 0} items, ${r.freeDiskGB ?? '?'} GB free)`;
        } else {
            opsState.ssmLastActionBanner = `Restart scheduled on ${nodeId} (exit code 43 supervisor respawn)`;
        }
        opsToast(`${action} succeeded on ${nodeId}`, 'success');
        await loadSystemsTabData();
    } catch (err) {
        opsToast(err.message || `${action} failed`, 'error');
    }
}

async function opsRunFleetCommand(event) {
    event.preventDefault();
    const cmdInput = document.getElementById('ops-ssm-command');
    const command = (cmdInput?.value || opsState.ssmCmdText || '').trim();
    opsState.ssmCmdText = command;
    if (!command) {
        opsToast('Enter a command to execute', 'warning');
        return;
    }
    opsState.ssmRunning = true;
    renderSystemsTab();
    try {
        const { ok, data } = await opsFetchJson('/api/ssm/command', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                target: opsState.ssmCmdTarget || '@all',
                mode: opsState.ssmCmdMode || 'shell',
                command,
                timeoutSec: 30,
            }),
        });
        if (!ok) throw new Error(data.error || 'Command execution failed');
        opsState.ssmLastCommand = data.command;
        opsToast(`Fleet command finished: ${data.command?.status || 'done'}`, data.command?.status === 'succeeded' ? 'success' : 'warning');
        await loadSystemsTabData();
    } catch (err) {
        opsToast(err.message || 'Fleet command failed', 'error');
    } finally {
        opsState.ssmRunning = false;
        renderSystemsTab();
    }
}

async function opsSaveParam(event) {
    event.preventDefault();
    const name = (document.getElementById('ops-param-name')?.value || '').trim();
    const value = document.getElementById('ops-param-value')?.value ?? '';
    const isSecret = Boolean(document.getElementById('ops-param-secret')?.checked);
    if (!name) {
        opsToast('Parameter name is required', 'warning');
        return;
    }
    try {
        const { ok, data } = await opsFetchJson('/api/ssm/params', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, value, isSecret, scope: 'global' }),
        });
        if (!ok) throw new Error(data.error || 'Failed to save parameter');
        delete opsState.revealedParams[name];
        opsToast(`Saved parameter "${name}"`, 'success');
        await loadSystemsTabData();
    } catch (err) {
        opsToast(err.message || 'Failed to save parameter', 'error');
    }
}

async function opsRevealParam(name) {
    if (opsState.revealedParams[name] !== undefined) {
        delete opsState.revealedParams[name];
        renderSystemsTab();
        return;
    }
    try {
        const { ok, data } = await opsFetchJson(`/api/ssm/params/value?name=${encodeURIComponent(name)}`);
        if (!ok) throw new Error(data.error || 'Could not reveal value');
        opsState.revealedParams[name] = data.value;
        renderSystemsTab();
    } catch (err) {
        opsToast(err.message || 'Reveal failed', 'error');
    }
}

async function opsCopyParamSnippet(name) {
    const snippet = `cf.get_param(${JSON.stringify(name)})`;
    try {
        await navigator.clipboard.writeText(snippet);
        opsToast(`Copied ${snippet}`, 'success');
    } catch {
        opsToast(snippet, 'info');
    }
}

async function opsDeleteParam(name) {
    try {
        const { ok, data } = await opsFetchJson(`/api/ssm/params?name=${encodeURIComponent(name)}`, { method: 'DELETE' });
        if (!ok) throw new Error(data.error || 'Delete failed');
        delete opsState.revealedParams[name];
        opsToast(`Deleted parameter "${name}"`, 'info');
        await loadSystemsTabData();
    } catch (err) {
        opsToast(err.message || 'Delete failed', 'error');
    }
}
