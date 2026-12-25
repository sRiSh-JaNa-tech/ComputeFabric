# Vendored Frontend Libraries

All frontend libraries below are bundled locally for offline operation and verified by SHA-256 checksum.

| Library | Version | Files | Purpose |
| --- | --- | --- | --- |
| CodeMirror | 5.65.13 | `codemirror/*` | Syntax-highlighted notebook & workspace file editor + hint addons |
| Marked | 12.0.2 | `marked/marked.min.js` | Markdown parser for notebook cells and rich output |
| KaTeX | 0.16.11 | `katex/katex.min.js`, `katex/katex.min.css`, `katex/fonts/*.woff2` | Local LaTeX math typesetting |
| DOMPurify | 3.2.4 | `dompurify/purify.min.js` | XSS sanitization for rendered Markdown, HTML, tables, and SVG output |

## Key SHA-256 Checksums

```text
C5223C38C0CD8EA5095BDEF9E1C9EAE412E3623440D06A412BA11BDE39779138  codemirror/codemirror.min.js
11077112AB6955D29FE41085C62365C7D4A2F00A570C7475E2AEC2A8CBC85FC4  codemirror/codemirror.min.css
15FABCE5B65898B32B03F5ED25E9F891A729AD4C0D6D877110A7744AA847A894  marked/marked.min.js
E6BFE5DEEBD4C7CCD272055BAB63BD3AB2C73B907B6E6A22D352740A81381FD4  katex/katex.min.js
717BC9AE7853B61F0F76455DDDF0ECD4F527A783F42DE2AC24684899C1C46258  katex/katex.min.css
8EB41B658831FAB175FAD9BCD00FCB2D84E0ED3A25A55053D4ECD4444B8B43A0  dompurify/purify.min.js
```
