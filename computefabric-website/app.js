/* ==========================================================================
   ComputeFabric Website — Default Light Theme, Tabs, Clipboard,
   Notebook Preview Simulator, Docs Filter & Scroll-Spy TOC
   ========================================================================== */

(function () {
    'use strict';

    // ── 1. Theme (Default Light, Optional Dark Toggle) ────────────────────
    const html = document.documentElement;
    const themeToggle = document.getElementById('theme-toggle');
    const iconSun = document.getElementById('icon-sun');
    const iconMoon = document.getElementById('icon-moon');

    function applyTheme(theme) {
        const next = theme === 'dark' ? 'dark' : 'light';
        html.setAttribute('data-theme', next);
        try { localStorage.setItem('cf_site_theme_v2', next); } catch {}
        if (iconSun && iconMoon) {
            iconSun.style.display = next === 'dark' ? 'block' : 'none';
            iconMoon.style.display = next === 'light' ? 'block' : 'none';
        }
    }

    let savedTheme = 'light';
    try { savedTheme = localStorage.getItem('cf_site_theme_v2') || 'light'; } catch {}
    applyTheme(savedTheme);

    if (themeToggle) {
        themeToggle.addEventListener('click', () => {
            const current = html.getAttribute('data-theme') || 'light';
            applyTheme(current === 'light' ? 'dark' : 'light');
        });
    }

    // ── 2. Mobile Nav Toggle ──────────────────────────────────────────────
    const mobileBtn = document.getElementById('mobile-menu-btn');
    const navLinks = document.getElementById('site-nav-links');
    if (mobileBtn && navLinks) {
        mobileBtn.addEventListener('click', () => navLinks.classList.toggle('open'));
        navLinks.querySelectorAll('a').forEach((a) => {
            a.addEventListener('click', () => navLinks.classList.remove('open'));
        });
    }

    // ── 3. Copy-to-Clipboard (Code Blocks + Copy Full Docs Markdown) ──────
    document.querySelectorAll('[data-copy-target]').forEach((btn) => {
        btn.addEventListener('click', async () => {
            const target = document.getElementById(btn.dataset.copyTarget);
            if (!target) return;
            try {
                await navigator.clipboard.writeText(target.textContent || '');
                const prev = btn.textContent;
                btn.textContent = 'Copied';
                btn.classList.add('copied');
                setTimeout(() => {
                    btn.textContent = prev;
                    btn.classList.remove('copied');
                }, 1600);
            } catch {
                const range = document.createRange();
                range.selectNodeContents(target);
                const sel = window.getSelection();
                sel.removeAllRanges();
                sel.addRange(range);
            }
        });
    });

    // ── 4. Generic Scoped Tab Groups (Hero Install & Docs OS Tabs) ────────
    document.querySelectorAll('[data-tab-group]').forEach((group) => {
        const tabs = Array.from(group.querySelectorAll('[data-tab-btn]'));
        const panels = group.querySelectorAll('[data-tab-panel]');

        function selectTab(tab) {
            tabs.forEach((item) => {
                const selected = item === tab;
                item.classList.toggle('active', selected);
                item.setAttribute('aria-selected', String(selected));
                item.tabIndex = selected ? 0 : -1;
            });
            panels.forEach((panel) => {
                const selected = panel.dataset.tabPanel === tab.dataset.tabBtn;
                panel.classList.toggle('active', selected);
                panel.hidden = !selected;
            });
        }

        tabs.forEach((tab, index) => {
            tab.addEventListener('click', () => selectTab(tab));
            tab.addEventListener('keydown', (event) => {
                let nextIndex;
                switch (event.key) {
                    case 'ArrowLeft':
                        nextIndex = (index + tabs.length - 1) % tabs.length;
                        break;
                    case 'ArrowRight':
                        nextIndex = (index + 1) % tabs.length;
                        break;
                    case 'Home':
                        nextIndex = 0;
                        break;
                    case 'End':
                        nextIndex = tabs.length - 1;
                        break;
                    default:
                        return;
                }
                event.preventDefault();
                selectTab(tabs[nextIndex]);
                tabs[nextIndex].focus();
            });
        });
    });

    // ── 5. Docs Sidebar Search Filter & Scroll-Spy TOC ────────────────────
    const docsSearch = document.getElementById('docs-search-input');
    if (docsSearch) {
        const navItems = Array.from(document.querySelectorAll('.docs-nav-list li'));
        docsSearch.addEventListener('input', () => {
            const q = (docsSearch.value || '').trim().toLowerCase();
            navItems.forEach((li) => {
                const text = (li.textContent || '').toLowerCase();
                const keywords = (li.dataset.keywords || '').toLowerCase();
                li.style.display = (!q || text.includes(q) || keywords.includes(q)) ? '' : 'none';
            });
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === '/' && !['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) {
                e.preventDefault();
                docsSearch.focus();
            }
        });
    }

    const docsSections = Array.from(document.querySelectorAll('.docs-main section[id]'));
    if (docsSections.length > 0) {
        const tocLinks = Array.from(document.querySelectorAll('.docs-nav-list a, .toc-list a'));
        const onScroll = () => {
            let currentId = docsSections[0].id;
            for (const sec of docsSections) {
                if (sec.getBoundingClientRect().top <= 110) {
                    currentId = sec.id;
                }
            }
            tocLinks.forEach((a) => {
                a.classList.toggle('active', a.getAttribute('href') === `#${currentId}`);
            });
        };
        window.addEventListener('scroll', onScroll, { passive: true });
        onScroll();
    }

    // ── 6. Interactive Notebook Preview (Homepage) ────────────────────────
    const nbLog = document.getElementById('nb-log');
    const nbRunning = document.getElementById('nb-running');
    const baseLoad = { 'alice-laptop': 12, 'lab-workstation': 8, 'aws-gpu-01': 5 };
    let activeRuns = 0;
    let execCount = 3;

    function setWorker(id, pct, busy) {
        const card = document.getElementById(`nb-worker-${id}`);
        const bar = document.getElementById(`nb-bar-${id}`);
        const txt = document.getElementById(`nb-pct-${id}`);
        if (card) card.classList.toggle('busy', Boolean(busy));
        if (bar) bar.style.width = `${pct}%`;
        if (txt) txt.textContent = `${pct}%`;
    }

    const wait = (ms) => new Promise((r) => setTimeout(r, ms));

    async function runPreviewCell(idx) {
        const prompt = document.getElementById(`nb-prompt-${idx}`);
        const meta = document.getElementById(`nb-meta-${idx}`);
        const out = document.getElementById(`nb-out-${idx}`);
        const sel = document.getElementById(`nb-target-${idx}`);
        if (!prompt || !out) return;

        const target = sel ? sel.value : 'auto';
        document.querySelectorAll('.nb-cell').forEach((c) => {
            c.classList.toggle('active', Number(c.dataset.nbCell) === idx);
        });

        activeRuns++;
        if (nbRunning) nbRunning.textContent = `${activeRuns} active`;
        prompt.textContent = 'In [*]:';
        if (meta) meta.textContent = 'running…';

        if (idx === 0) {
            if (nbLog) nbLog.textContent = 'Querying connected workers…';
            out.innerHTML = '<span class="out-info">Fetching worker list…</span>';
            Object.keys(baseLoad).forEach((k) => setWorker(k, 22, true));
            await wait(360);
            out.innerHTML =
                '<span class="out-ok">3 workers online (40 cores, 112 GB RAM, 1× NVIDIA T4)</span>\n' +
                'alice-laptop      | 16 cores | 26.4 GB free | LAN\n' +
                'lab-workstation   | 16 cores | 54.8 GB free | LAN\n' +
                'aws-gpu-01        |  8 cores | 15.1 GB VRAM | Cloud GPU';
            if (meta) meta.textContent = `0.04s · ${target}`;
        } else if (idx === 1) {
            const workers = (target === 'auto' || target === 'local')
                ? ['alice-laptop', 'lab-workstation', 'aws-gpu-01']
                : [target];
            if (nbLog) nbLog.textContent = `cf.map(): 24 tasks → ${workers.join(', ')}`;
            out.innerHTML = '<span class="out-info">Running 24 trials… [ 0 / 24 ]</span>';
            workers.forEach((w) => setWorker(w, 86, true));
            await wait(350);
            out.innerHTML = '<span class="out-info">Running 24 trials… [ 14 / 24 ]</span>';
            await wait(350);
            const node = workers[workers.length - 1];
            out.innerHTML =
                `<span class="out-ok">Best AUC=0.9660 on ${node} (24 trials completed across ${workers.length} worker${workers.length > 1 ? 's' : ''})</span>\n` +
                `Elapsed: ${workers.length > 1 ? '0.72s' : '1.94s'} · 0 errors`;
            if (meta) meta.textContent = `${workers.length > 1 ? '0.72s' : '1.94s'} · ${target}`;
        } else {
            const gpu = target === 'auto' ? 'aws-gpu-01' : target;
            if (nbLog) nbLog.textContent = `cf.submit(require_gpu=True) → ${gpu}`;
            out.innerHTML = `<span class="out-info">Executing GPU job on ${gpu}…</span>`;
            setWorker(gpu in baseLoad ? gpu : 'aws-gpu-01', 94, true);
            await wait(480);
            out.innerHTML = `<span class="out-ok">{'node': '${gpu}', 'gpu': 'NVIDIA Tesla T4', 'elapsed_ms': 14.2}</span>`;
            if (meta) meta.textContent = `0.48s · ${gpu}`;
        }

        execCount++;
        prompt.textContent = `In [${execCount}]:`;
        activeRuns = Math.max(0, activeRuns - 1);
        if (nbRunning) nbRunning.textContent = `${activeRuns} active`;
        if (activeRuns === 0) {
            Object.entries(baseLoad).forEach(([k, v]) => setWorker(k, v, false));
            if (nbLog) nbLog.textContent = 'Cluster idle';
        }
    }

    document.querySelectorAll('[data-nb-run]').forEach((btn) => {
        btn.addEventListener('click', () => runPreviewCell(Number(btn.dataset.nbRun)));
    });

    const nbRunAll = document.getElementById('nb-run-all');
    if (nbRunAll) {
        nbRunAll.addEventListener('click', async () => {
            await runPreviewCell(0);
            await runPreviewCell(1);
            await runPreviewCell(2);
        });
    }

    const nbParallel = document.getElementById('nb-parallel');
    if (nbParallel) {
        nbParallel.addEventListener('click', () => {
            if (nbLog) nbLog.textContent = 'Running cells [1, 2, 3] in parallel…';
            Promise.all([runPreviewCell(0), runPreviewCell(1), runPreviewCell(2)]);
        });
    }
})();
