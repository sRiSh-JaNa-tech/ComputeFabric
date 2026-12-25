/**
 * Rich Output, ANSI Color, Carriage Return (\r), KaTeX Math, and MIME Bundle Renderer
 * for ComputeFabric Notebook.
 */

const ANSI_FG_COLORS = {
    30: '#4b5563', 31: '#f87171', 32: '#34d399', 33: '#fbbf24',
    34: '#60a5fa', 35: '#c084fc', 36: '#22d3ee', 37: '#e5e7eb',
    90: '#6b7280', 91: '#fca5a5', 92: '#6ee7b7', 93: '#fde68a',
    94: '#93c5fd', 95: '#d8b4fe', 96: '#67e8f9', 97: '#ffffff',
};

const ANSI_BG_COLORS = {
    40: '#1f2937', 41: '#7f1d1d', 42: '#064e3b', 43: '#78350f',
    44: '#1e3a8a', 45: '#581c87', 46: '#164e63', 47: '#d1d5db',
};

/**
 * Emulate terminal carriage returns (\r) so tqdm / in-place progress bars
 * overwrite the current line instead of duplicating lines.
 */
function applyCarriageReturns(text) {
    if (!text) return '';
    const normalized = String(text).replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    const resolved = lines.map(line => {
        if (!line.includes('\r')) return line;
        const segments = line.split('\r');
        let buf = '';
        for (const seg of segments) {
            if (seg.length === 0) continue;
            if (seg.length >= buf.length) {
                buf = seg;
            } else {
                buf = seg + buf.slice(seg.length);
            }
        }
        return buf;
    });
    return resolved.join('\n');
}

/**
 * Safely convert ANSI SGR escape sequences into styled HTML spans.
 */
function ansiToHtml(rawText) {
    const text = applyCarriageReturns(rawText);
    const esc = (s) => String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

    const ansiRegex = /\x1b\[([0-9;]*)m/g;
    let out = '';
    let lastIndex = 0;
    let state = { fg: null, bg: null, bold: false, italic: false, underline: false };

    const openSpan = () => {
        const styles = [];
        if (state.fg) styles.push(`color:${state.fg}`);
        if (state.bg) styles.push(`background-color:${state.bg}`);
        if (state.bold) styles.push('font-weight:600');
        if (state.italic) styles.push('font-style:italic');
        if (state.underline) styles.push('text-decoration:underline');
        return styles.length ? `<span style="${styles.join(';')}">` : '';
    };

    let spanOpen = false;
    let match;
    while ((match = ansiRegex.exec(text)) !== null) {
        const chunk = text.slice(lastIndex, match.index);
        if (chunk) out += esc(chunk);

        if (spanOpen) {
            out += '</span>';
            spanOpen = false;
        }

        const codes = (match[1] || '0').split(';').map(n => parseInt(n || '0', 10));
        for (const code of codes) {
            if (code === 0) {
                state = { fg: null, bg: null, bold: false, italic: false, underline: false };
            } else if (code === 1) {
                state.bold = true;
            } else if (code === 3) {
                state.italic = true;
            } else if (code === 4) {
                state.underline = true;
            } else if (code === 22) {
                state.bold = false;
            } else if (code === 39) {
                state.fg = null;
            } else if (code === 49) {
                state.bg = null;
            } else if (ANSI_FG_COLORS[code]) {
                state.fg = ANSI_FG_COLORS[code];
            } else if (ANSI_BG_COLORS[code]) {
                state.bg = ANSI_BG_COLORS[code];
            }
        }

        const opener = openSpan();
        if (opener) {
            out += opener;
            spanOpen = true;
        }
        lastIndex = ansiRegex.lastIndex;
    }

    const tail = text.slice(lastIndex);
    if (tail) out += esc(tail);
    if (spanOpen) out += '</span>';
    return out;
}

/**
 * Render Markdown with KaTeX inline ($...$) and block ($$...$$) LaTeX math support.
 */
function renderMarkdownWithMath(mdSource) {
    const raw = String(mdSource || '');
    const mathPlaceholders = [];

    const stashMath = (tex, displayMode) => {
        const idx = mathPlaceholders.length;
        let rendered;
        if (typeof katex !== 'undefined') {
            try {
                rendered = katex.renderToString(tex.trim(), {
                    displayMode,
                    throwOnError: false,
                    strict: false,
                    trust: false,
                });
            } catch (e) {
                rendered = `<code class="math-fallback">${escapeHtml(tex)}</code>`;
            }
        } else {
            rendered = `<code class="math-fallback">${escapeHtml(tex)}</code>`;
        }
        mathPlaceholders.push(displayMode ? `<div class="math-block">${rendered}</div>` : rendered);
        return `@@CFMATH_${idx}@@`;
    };

    // Protect fenced code blocks from math parsing
    const codePlaceholders = [];
    let working = raw.replace(/```[\s\S]*?```/g, (block) => {
        const idx = codePlaceholders.length;
        codePlaceholders.push(block);
        return `@@CFCODE_${idx}@@`;
    });

    // Display math $$...$$
    working = working.replace(/\$\$([\s\S]+?)\$\$/g, (_, tex) => stashMath(tex, true));
    // Inline math $...$ (avoid matching currency like $5 and $10 across lines)
    working = working.replace(/(^|[^\\$])\$([^\n$]+?)\$/g, (m, pre, tex) => {
        if (/^\s|\s$/.test(tex)) return m;
        return pre + stashMath(tex, false);
    });

    // Restore code blocks before marked.parse
    working = working.replace(/@@CFCODE_(\d+)@@/g, (_, idx) => codePlaceholders[Number(idx)]);

    let html = typeof marked !== 'undefined' ? marked.parse(working) : `<pre>${escapeHtml(working)}</pre>`;
    if (typeof DOMPurify !== 'undefined') {
        html = DOMPurify.sanitize(html);
    } else {
        html = `<pre>${escapeHtml(working)}</pre>`;
    }
    html = html.replace(/@@CFMATH_(\d+)@@/g, (_, idx) => mathPlaceholders[Number(idx)]);
    return html;
}

/**
 * Build a collapsible interactive JSON tree DOM element for application/json outputs.
 */
function buildJsonTreeNode(val, key = null, depth = 0) {
    const prefix = key !== null ? `<span class="json-key">"${escapeHtml(key)}"</span>: ` : '';
    if (val === null) {
        const el = document.createElement('div');
        el.className = 'json-leaf';
        el.innerHTML = `${prefix}<span class="json-null">null</span>`;
        return el;
    }
    if (typeof val !== 'object') {
        const el = document.createElement('div');
        el.className = 'json-leaf';
        const cls = typeof val === 'string' ? 'json-string' : (typeof val === 'number' ? 'json-number' : 'json-bool');
        const formatted = typeof val === 'string' ? `"${escapeHtml(val)}"` : String(val);
        el.innerHTML = `${prefix}<span class="${cls}">${formatted}</span>`;
        return el;
    }

    const isArr = Array.isArray(val);
    const entries = isArr ? val.map((v, i) => [i, v]) : Object.entries(val);
    const details = document.createElement('details');
    details.className = 'json-branch';
    if (depth < 2) details.open = true;

    const summary = document.createElement('summary');
    summary.innerHTML = `${prefix}<span class="json-meta">${isArr ? `Array(${entries.length})` : `Object{${entries.length}}`}</span>`;
    details.appendChild(summary);

    const children = document.createElement('div');
    children.className = 'json-children';
    entries.slice(0, 100).forEach(([k, v]) => {
        children.appendChild(buildJsonTreeNode(v, isArr ? null : k, depth + 1));
    });
    if (entries.length > 100) {
        const more = document.createElement('div');
        more.className = 'json-leaf json-meta';
        more.textContent = `… ${entries.length - 100} more items`;
        children.appendChild(more);
    }
    details.appendChild(children);
    return details;
}

/**
 * Render an array of rich MIME output objects ({ output_type, data, metadata }) into outputArea.
 */
function renderRichOutputBundles(outputArea, richOutputs) {
    if (!Array.isArray(richOutputs) || richOutputs.length === 0) return false;
    let renderedAny = false;

    for (const item of richOutputs) {
        const data = item && item.data;
        if (!data || typeof data !== 'object') continue;

        if (data['text/html']) {
            const rawHtml = Array.isArray(data['text/html']) ? data['text/html'].join('') : String(data['text/html']);
            const wrapper = document.createElement('div');
            wrapper.className = 'output-rich output-html';

            // Interactive HTML with <script>, <iframe>, or embedded objects runs inside a sandboxed iframe
            if (/<(script|iframe|object|embed)\b/i.test(rawHtml)) {
                const iframe = document.createElement('iframe');
                iframe.className = 'output-html-iframe';
                iframe.setAttribute('sandbox', 'allow-scripts');
                iframe.srcdoc = `<!DOCTYPE html><html><head><style>body{margin:8px;background:transparent;color:#e2e6ef;font-family:sans-serif;}</style></head><body>${rawHtml}</body></html>`;
                wrapper.appendChild(iframe);
            } else if (typeof DOMPurify !== 'undefined') {
                wrapper.innerHTML = DOMPurify.sanitize(rawHtml);
            } else {
                wrapper.textContent = rawHtml;
            }
            outputArea.appendChild(wrapper);
            renderedAny = true;
        } else if (data['image/svg+xml']) {
            const svg = Array.isArray(data['image/svg+xml']) ? data['image/svg+xml'].join('') : String(data['image/svg+xml']);
            const wrapper = document.createElement('div');
            wrapper.className = 'output-rich output-svg';
            if (typeof DOMPurify !== 'undefined') {
                wrapper.innerHTML = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } });
            } else {
                wrapper.textContent = svg;
            }
            outputArea.appendChild(wrapper);
            renderedAny = true;
        } else if (data['text/latex']) {
            let tex = Array.isArray(data['text/latex']) ? data['text/latex'].join('') : String(data['text/latex']);
            tex = tex.replace(/^\$\$|\$\$$/g, '').replace(/^\$|\$$/g, '').trim();
            const wrapper = document.createElement('div');
            wrapper.className = 'output-rich output-latex';
            if (typeof katex !== 'undefined') {
                try {
                    wrapper.innerHTML = katex.renderToString(tex, { displayMode: true, throwOnError: false });
                } catch {
                    wrapper.textContent = tex;
                }
            } else {
                wrapper.textContent = tex;
            }
            outputArea.appendChild(wrapper);
            renderedAny = true;
        } else if (data['text/markdown']) {
            const md = Array.isArray(data['text/markdown']) ? data['text/markdown'].join('') : String(data['text/markdown']);
            const wrapper = document.createElement('div');
            wrapper.className = 'output-rich markdown-body';
            wrapper.innerHTML = renderMarkdownWithMath(md);
            outputArea.appendChild(wrapper);
            renderedAny = true;
        } else if (data['image/png'] || data['image/jpeg']) {
            const mime = data['image/png'] ? 'image/png' : 'image/jpeg';
            const b64 = data[mime];
            const wrapper = document.createElement('div');
            wrapper.className = 'output-image';
            const img = document.createElement('img');
            img.src = `data:${mime};base64,${b64}`;
            img.alt = 'Rich image output';
            wrapper.appendChild(img);
            outputArea.appendChild(wrapper);
            renderedAny = true;
        } else if (data['application/json'] !== undefined) {
            const wrapper = document.createElement('div');
            wrapper.className = 'output-rich output-json';
            wrapper.appendChild(buildJsonTreeNode(data['application/json']));
            outputArea.appendChild(wrapper);
            renderedAny = true;
        } else if (data['text/plain']) {
            const txt = Array.isArray(data['text/plain']) ? data['text/plain'].join('') : String(data['text/plain']);
            const pre = document.createElement('pre');
            pre.className = 'output-text output-exec-result';
            pre.innerHTML = ansiToHtml(txt);
            outputArea.appendChild(pre);
            renderedAny = true;
        }
    }
    return renderedAny;
}
