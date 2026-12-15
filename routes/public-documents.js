// routes/public-documents.js - Public (unauthenticated) document endpoints
// Serves rendered HTML versions of knowbase documents for sharing, embedding,
// and linking from external apps (e.g., foster parent portal).
const { backToCollection } = require('../services/collections');
const express = require('express');
const { marked } = require('marked');
const router = express.Router();
const { getAllDocuments, getDocumentIndex, getKnowbaseReadme, refreshIfStale } = require('../services/knowbase-loader');
const { allows, deny } = require('../middleware/human-auth');
const { accessForDoc } = require('../utils/access');
const { shareCoversPath, grantsDocument, documentShareLink, DOCUMENT_COOKIE_NAME, WINDOW_DAYS } = require('../services/collection-share');
const { isValidDocumentShareKey } = require('../services/reviewer-key');
const { rewriteServedLinks } = require('../utils/link-rewrite');

const BRAND = {
    primary: '#5E3989',
    primaryDark: '#3c2556',
    secondary: '#7b4ba5',
    accent: '#A90533',
    bg: '#f8fafc',
    lightPurple: '#f3e9fa',
    surface: '#ffffff',
    border: '#e2e8f0',
    text: '#1e293b',
    muted: '#475569'
};

// These documents are rendered live from the synced knowbase and must always
// reflect the latest push to main. Forbid CDN/Front Door caching so external
// reviewers never see a stale policy. (A short max-age would still risk serving
// outdated compliance documents during a review window.)
function noStore(res) {
    res.setHeader('Cache-Control', 'no-store, max-age=0, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
}

/**
 * Generate a URL-safe slug from a document path.
 * "plans/Emergency Response Disaster Recovery and Business Continuity Plan.md"
 *   -> "emergency-response-disaster-recovery-and-business-continuity-plan"
 */
function pathToSlug(docPath) {
    const basename = docPath.split('/').pop().replace(/\.md$/i, '');
    return basename
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
}

/**
 * Find a document by its slug (matches against all loaded documents).
 * Returns { path, doc } or null.
 */
function findBySlug(slug) {
    const docs = getAllDocuments();
    for (const [docPath, doc] of Object.entries(docs)) {
        if (pathToSlug(docPath) === slug) {
            return { path: docPath, doc };
        }
    }
    return null;
}

function getDocumentFamily(docPath) {
    if (docPath === 'README.md') {
        return { label: 'About', theme: 'about' };
    }
    if (docPath.startsWith('policies-procedures/Policy/')) {
        return { label: 'Policy', theme: 'policy' };
    }
    if (docPath.startsWith('policies-procedures/Procedure/')) {
        return { label: 'Procedure', theme: 'procedure' };
    }
    if (docPath.startsWith('policies-procedures/Policy-and-Procedure/')) {
        return { label: 'Policy and Procedure', theme: 'policy' };
    }
    return { label: 'Reference Document', theme: 'default' };
}

/**
 * GFM tables can't hold block-level lists, so authors often write numbered
 * steps inline inside a cell ("1. ... 2. ... 3. ..."), which renders as a
 * run-on paragraph. Detect that pattern in <td> cells and rewrite it as a
 * real ordered list so each step starts on its own line. Conservative: only
 * fires when a cell has both "1." and "2." step markers and contains no
 * existing block markup, and original step numbers are preserved.
 */
function formatNumberedListsInTableCells(html) {
    return html.replace(/<td([^>]*)>([\s\S]*?)<\/td>/gi, (full, attrs, inner) => {
        if (/<(?:ol|ul|li|p|br|div)\b/i.test(inner)) return full;
        if (!/(?:^|\s)1\.\s/.test(inner) || !/(?:^|\s)2\.\s/.test(inner)) return full;

        const m = inner.match(/(^|\s)1\.\s/);
        const startIdx = m.index + m[1].length;
        const prefix = inner.slice(0, startIdx).trim();
        const listText = inner.slice(startIdx);

        const items = [];
        const re = /(\d+)\.\s+([\s\S]*?)(?=\s+\d+\.\s|$)/g;
        let step;
        while ((step = re.exec(listText)) !== null) {
            const content = step[2].trim();
            if (content) items.push({ n: step[1], text: content });
        }
        if (items.length < 2) return full;

        const ol = `<ol class="cell-steps">${items.map((s) => `<li value="${s.n}">${s.text}</li>`).join('')}</ol>`;
        return `<td${attrs}>${prefix ? `${prefix} ${ol}` : ol}</td>`;
    });
}

/**
 * Render a self-contained, branded HTML page from markdown content.
 */
function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function renderHtmlPage(title, markdownContent, docPath, lastModified, allDocs, options) {
    const renderedHtml = marked.parse(markdownContent);
    // Resolve repo-relative links against this document's own path so they
    // become absolute /public/... URLs (markdown -> /public/documents/<slug>,
    // anything else -> /public/files/<path>).
    let htmlBody = rewriteServedLinks(renderedHtml, docPath, {
        docSet: new Set(Object.keys(allDocs || {}))
    });
    htmlBody = formatNumberedListsInTableCells(htmlBody);
    const year = new Date().getFullYear();
    const modifiedDate = lastModified
        ? new Date(lastModified).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
        : '';
    const family = getDocumentFamily(docPath);
    const share = options || {};
    const backLink = share.backLink
        ? `<a class="back-link" href="${escapeHtml(share.backLink.href)}">\u2190 Back to ${escapeHtml(share.backLink.title)}</a>`
        : '';
    const shareButton = share.shareLink
        ? `<button type="button" class="copy-share" data-link="${escapeHtml(share.shareLink)}">Copy share link</button>`
        : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${title} - Refuge House</title>
    <link rel="icon" type="image/png" href="/favicon.png">
    <style>
        :root {
            --rh-primary: ${BRAND.primary};
            --rh-primary-dark: ${BRAND.primaryDark};
            --rh-secondary: ${BRAND.secondary};
            --rh-accent: ${BRAND.accent};
            --rh-bg: ${BRAND.bg};
            --rh-light-purple: ${BRAND.lightPurple};
            --rh-surface: ${BRAND.surface};
            --rh-border: ${BRAND.border};
            --rh-text: ${BRAND.text};
            --rh-muted: ${BRAND.muted};
        }
        *, *::before, *::after { box-sizing: border-box; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
            line-height: 1.7;
            color: var(--rh-text);
            background: var(--rh-bg);
            margin: 0;
            padding: 0;
        }
        .header {
            background: linear-gradient(135deg, var(--rh-primary), var(--rh-primary-dark));
            color: white;
            padding: 1.15rem 1.5rem;
            border-bottom: 4px solid rgba(255,255,255,0.12);
        }
        .header-inner {
            max-width: 900px;
            margin: 0 auto;
            padding: 0 2.2rem;
        }
        .eyebrow {
            display: inline-block;
            font-size: 0.72rem;
            text-transform: uppercase;
            letter-spacing: 0.07em;
            font-weight: 600;
            border: 1px solid rgba(255,255,255,0.35);
            border-radius: 999px;
            padding: 0.2rem 0.55rem;
            margin-bottom: 0.5rem;
        }
        .header h1 {
            margin: 0;
            font-size: 1.2rem;
            font-weight: 650;
            letter-spacing: 0.01em;
        }
        .back-link {
            display: table;
            color: #fff;
            text-decoration: none;
            font-size: 0.82rem;
            font-weight: 600;
            background: rgba(255,255,255,0.15);
            border: 1px solid rgba(255,255,255,0.35);
            border-radius: 8px;
            padding: 0.3rem 0.7rem;
            margin-bottom: 0.65rem;
        }
        .back-link:hover { background: rgba(255,255,255,0.25); }
        .header .org-name {
            font-size: 0.84rem;
            opacity: 0.9;
            margin-top: 0.35rem;
        }
        .container {
            max-width: 900px;
            margin: 1.4rem auto;
            background: var(--rh-surface);
            padding: 2rem 2.2rem;
            border-radius: 10px;
            border: 1px solid var(--rh-border);
            box-shadow: 0 2px 6px rgba(15, 23, 42, 0.05);
        }
        .meta {
            font-size: 0.84rem;
            color: var(--rh-muted);
            border-bottom: 1px solid var(--rh-border);
            padding-bottom: 0.9rem;
            margin-bottom: 1.4rem;
        }
        .content h1 { font-size: 1.5rem; margin-top: 1.65rem; color: var(--rh-primary); }
        .content h2 { font-size: 1.22rem; margin-top: 1.45rem; color: var(--rh-primary); border-bottom: 1px solid var(--rh-border); padding-bottom: 0.28rem; }
        .content h3 { font-size: 1.06rem; margin-top: 1.25rem; color: var(--rh-accent); }
        .content h4 { font-size: 0.98rem; margin-top: 1rem; color: var(--rh-accent); }
        .content p { margin: 0.78rem 0; }
        .content ul, .content ol { padding-left: 1.4rem; }
        .content li { margin: 0.27rem 0; }
        .content table { border-collapse: collapse; width: 100%; margin: 1rem 0; }
        .content th, .content td { border: 1px solid var(--rh-border); padding: 0.5rem 0.72rem; text-align: left; }
        .content th { background: var(--rh-light-purple); font-weight: 620; }
        .content td ol.cell-steps { margin: 0; padding-left: 1.25rem; }
        .content td ol.cell-steps li { margin: 0.2rem 0; }
        .content blockquote { border-left: 3px solid var(--rh-accent); margin: 1rem 0; padding: 0.5rem 1rem; background: #faf5ff; }
        .content code { background: #f5f0fa; padding: 0.12rem 0.35rem; border-radius: 3px; font-size: 0.9em; }
        .content pre { background: #f5f0fa; padding: 0.9rem; border-radius: 4px; overflow-x: auto; }
        .content pre code { background: none; padding: 0; }
        .content a { color: var(--rh-accent); }
        .footer {
            text-align: center;
            font-size: 0.79rem;
            color: #97a0ad;
            padding: 1.6rem;
        }
        @media print {
            body { background: white; }
            .header { background: var(--rh-primary); -webkit-print-color-adjust: exact; print-color-adjust: exact; }
            .container { box-shadow: none; margin: 0; border: none; padding: 1rem 0; }
        }
        @media (max-width: 700px) {
            .container { padding: 1.2rem 1rem; margin: 0.7rem; }
        }
        /* Section pager (progressive enhancement — injected by the script below) */
        .doc-pager { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; margin: 0 0 1.3rem; padding: 0.55rem 0.7rem; background: var(--rh-light-purple); border: 1px solid #d4b5e4; border-radius: 10px; }
        .doc-pager.bottom { margin: 1.5rem 0 0; }
        .doc-pager button { background: var(--rh-primary); color: #fff; border: none; border-radius: 8px; padding: 0.4rem 0.8rem; font-size: 0.85rem; font-weight: 600; cursor: pointer; }
        .doc-pager button:hover { background: var(--rh-primary-dark); }
        .doc-pager button:disabled { opacity: 0.4; cursor: default; }
        .doc-pager select { flex: 1 1 200px; min-width: 160px; max-width: 460px; padding: 0.4rem 0.5rem; border: 1px solid var(--rh-border); border-radius: 8px; font-size: 0.85rem; background: #fff; color: var(--rh-text); }
        .doc-pager .pos { font-size: 0.82rem; color: var(--rh-muted); font-weight: 600; white-space: nowrap; }
        .doc-pager .toggle { background: #fff; color: var(--rh-primary); border: 1px solid #d4b5e4; }
        .doc-pager .toggle:hover { background: #ead8f4; }
        .doc-page { scroll-margin-top: 1rem; }
        .doc-page[hidden] { display: none; }
        .copy-share { margin-top: 0.75rem; background: ${BRAND.accent}; color: #fff; border: none; border-radius: 8px; padding: 0.4rem 0.75rem; font-size: 0.82rem; font-weight: 600; cursor: pointer; }
        .copy-share:hover { filter: brightness(1.08); }
        .copy-share.copied { background: #166534; }
        @media print {
            .doc-pager { display: none !important; }
            .doc-page, .doc-page[hidden] { display: block !important; }
            .copy-share { display: none !important; }
        }
    </style>
</head>
<body>
    <div class="header">
        <div class="header-inner">
            ${backLink}
            <span class="eyebrow">${family.label}</span>
            <h1>${title}</h1>
            <div class="org-name">Refuge House, Inc.</div>
            ${shareButton}
        </div>
    </div>
    <div class="container">
        <div class="meta">
            ${modifiedDate ? `Last updated: ${modifiedDate}` : ''}
            ${docPath ? ` &middot; Source: ${docPath}` : ''}
        </div>
        <div class="content">
            ${htmlBody}
        </div>
    </div>
    <div class="footer">
        &copy; ${year} Refuge House, Inc. &middot; This is a controlled document. Always refer to the current version.
    </div>
    <script>
    document.addEventListener('click', function (e) {
        var btn = e.target.closest && e.target.closest('.copy-share');
        if (!btn) return;
        var value = btn.getAttribute('data-link');
        if (!value || !navigator.clipboard) return;
        navigator.clipboard.writeText(value).then(function () {
            var prev = btn.textContent;
            btn.textContent = 'Copied';
            btn.classList.add('copied');
            setTimeout(function () { btn.textContent = prev; btn.classList.remove('copied'); }, 1500);
        });
    });
    </script>
    <script>
    /* Lightweight section pager: splits a long document into pages by heading
       (H1 if there are several, otherwise H2), gives Prev/Next + a jump-to
       dropdown, assigns slug ids to headings (which also makes deep links like
       #drug-testing-and-substance-abuse-policy resolve), routes in-page anchor
       links through the pager, and reveals every section when printing.
       Progressive enhancement: with JS off, the full document still renders. */
    (function () {
        var content = document.querySelector('.content');
        if (!content) return;

        var children = Array.prototype.slice.call(content.children);
        var h1 = children.filter(function (n) { return n.tagName === 'H1'; }).length;
        var h2 = children.filter(function (n) { return n.tagName === 'H2'; }).length;
        var splitTag = h1 > 1 ? 'H1' : (h2 >= 2 ? 'H2' : null);
        if (!splitTag) return; // short or flat document — leave as one page

        function slugify(t) {
            return String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        }
        var usedIds = {};
        function ensureId(el) {
            if (el.id) { usedIds[el.id] = true; return; }
            var base = slugify(el.textContent) || 'section';
            var id = base, n = 2;
            while (usedIds[id]) { id = base + '-' + n; n++; }
            usedIds[id] = true; el.id = id;
        }

        var pages = [];
        var current = null;
        children.forEach(function (node) {
            if (/^H[1-6]$/.test(node.tagName)) ensureId(node);
            if (node.tagName === splitTag || !current) {
                current = document.createElement('section');
                current.className = 'doc-page';
                current.dataset.title = /^H[1-6]$/.test(node.tagName) ? node.textContent : 'Introduction';
                pages.push(current);
            }
            current.appendChild(node);
        });
        if (pages.length < 2) {
            pages.forEach(function (p) { while (p.firstChild) content.appendChild(p.firstChild); });
            return;
        }
        pages.forEach(function (p) { content.appendChild(p); });

        var idx = 0;
        var bars = [];
        // View mode: 'paged' (one section at a time) or 'full' (whole document).
        // The reader's choice is remembered across documents.
        var mode = 'paged';
        try { if (localStorage.getItem('rh_doc_view') === 'full') mode = 'full'; } catch (e) {}

        function sync() {
            var full = mode === 'full';
            bars.forEach(function (bar) {
                bar.prev.disabled = full || idx === 0;
                bar.next.disabled = full || idx === pages.length - 1;
                bar.sel.value = idx;
                bar.pos.textContent = full ? ('All ' + pages.length + ' sections') : ((idx + 1) + ' / ' + pages.length);
                bar.toggle.textContent = full ? 'View by section' : 'View full document';
                bar.toggle.setAttribute('aria-pressed', full ? 'true' : 'false');
            });
        }
        function applyMode() {
            pages.forEach(function (p, k) { p.hidden = mode === 'full' ? false : (k !== idx); });
            sync();
        }
        function setMode(m, persist) {
            mode = m;
            if (persist) { try { localStorage.setItem('rh_doc_view', m); } catch (e) {} }
            applyMode();
            if (mode === 'paged') window.scrollTo(0, 0);
        }
        function show(i, toTop) {
            if (i < 0 || i >= pages.length) return;
            idx = i;
            pages.forEach(function (p, k) { p.hidden = k !== idx; });
            sync();
            if (toTop) window.scrollTo(0, 0);
        }
        // Navigate to a section honoring the current mode: page in 'paged',
        // scroll to it in 'full'.
        function goToSection(i, toTop) {
            if (i < 0 || i >= pages.length) return;
            if (mode === 'full') {
                idx = i; sync();
                if (pages[i].scrollIntoView) pages[i].scrollIntoView({ block: 'start' });
            } else {
                show(i, toTop);
            }
        }
        function pageIndexOf(id) {
            var el = id ? document.getElementById(id) : null;
            if (!el) return -1;
            for (var i = 0; i < pages.length; i++) { if (pages[i].contains(el)) return i; }
            return -1;
        }
        function jumpToId(id, push) {
            var i = pageIndexOf(id);
            if (i < 0) return false;
            idx = i;
            if (mode === 'paged') show(i, false); else sync();
            var el = document.getElementById(id);
            if (el && el.scrollIntoView) el.scrollIntoView();
            if (push && history.replaceState) history.replaceState(null, '', '#' + id);
            return true;
        }

        function buildPager(position) {
            var bar = document.createElement('div');
            bar.className = 'doc-pager' + (position === 'bottom' ? ' bottom' : '');
            var prev = document.createElement('button'); prev.type = 'button'; prev.textContent = '\u2190 Prev'; prev.setAttribute('aria-label', 'Previous section');
            var next = document.createElement('button'); next.type = 'button'; next.textContent = 'Next \u2192'; next.setAttribute('aria-label', 'Next section');
            var sel = document.createElement('select'); sel.setAttribute('aria-label', 'Jump to section');
            pages.forEach(function (p, i) {
                var o = document.createElement('option');
                o.value = i; o.textContent = (i + 1) + '. ' + (p.dataset.title || ('Section ' + (i + 1)));
                sel.appendChild(o);
            });
            var pos = document.createElement('span'); pos.className = 'pos';
            var toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'toggle';
            prev.addEventListener('click', function () { goToSection(idx - 1, true); });
            next.addEventListener('click', function () { goToSection(idx + 1, true); });
            sel.addEventListener('change', function () { goToSection(parseInt(sel.value, 10), true); });
            toggle.addEventListener('click', function () { setMode(mode === 'full' ? 'paged' : 'full', true); });
            bar.appendChild(prev); bar.appendChild(sel); bar.appendChild(next); bar.appendChild(pos); bar.appendChild(toggle);
            bars.push({ prev: prev, next: next, sel: sel, pos: pos, toggle: toggle });
            return bar;
        }

        content.parentNode.insertBefore(buildPager('top'), content);
        content.parentNode.insertBefore(buildPager('bottom'), content.nextSibling);

        content.addEventListener('click', function (e) {
            var a = e.target.closest ? e.target.closest('a[href^="#"]') : null;
            if (!a) return;
            var id = decodeURIComponent(a.getAttribute('href').slice(1));
            if (id && pageIndexOf(id) >= 0) { e.preventDefault(); jumpToId(id, true); }
        });
        window.addEventListener('hashchange', function () {
            jumpToId(decodeURIComponent((location.hash || '').replace(/^#/, '')), false);
        });

        var restore = [];
        window.addEventListener('beforeprint', function () {
            restore = pages.map(function (p) { return p.hidden; });
            pages.forEach(function (p) { p.hidden = false; });
        });
        window.addEventListener('afterprint', function () {
            pages.forEach(function (p, k) { p.hidden = restore[k]; });
        });

        setMode(mode, false);
        var hashId = decodeURIComponent((location.hash || '').replace(/^#/, ''));
        if (hashId) jumpToId(hashId, false);
    })();
    </script>
</body>
</html>`;
}

// GET /public/documents - List all publicly available documents with their slugs
router.get('/', (req, res) => {
    noStore(res);
    const docs = getAllDocuments();
    const index = getDocumentIndex();
    const listing = [];

    for (const [docPath, doc] of Object.entries(docs)) {
        // Only list documents the caller is allowed to open, so the index can't be
        // used to enumerate gated content.
        const tier = accessForDoc(doc);
        if (!allows(req, tier)) continue;

        const slug = pathToSlug(docPath);
        const family = getDocumentFamily(docPath);
        const entry = {
            slug,
            path: docPath,
            title: docPath.split('/').pop().replace(/\.md$/i, ''),
            category: doc.category,
            access: tier,
            family: family.label,
            lastModified: doc.lastModified,
            url: `/public/documents/${slug}`
        };
        // Include summary if indexed
        if (index[docPath]?.summary) {
            entry.summary = index[docPath].summary;
        }
        listing.push(entry);
    }

    listing.sort((a, b) => a.title.localeCompare(b.title));

    res.json({
        count: listing.length,
        documents: listing
    });
});

// GET /public/documents/about - Render knowbase root README as branded About page
router.get('/about', async (req, res) => {
    noStore(res);
    await refreshIfStale();
    const readme = getKnowbaseReadme();
    if (!readme) {
        return res.status(404).send(`
            <html><body style="font-family:sans-serif;text-align:center;padding:4rem;">
                <h2>About Page Not Available</h2>
                <p>Knowbase README has not been loaded yet.</p>
                <a href="/public/documents">View all documents</a>
            </body></html>
        `);
    }

    const title = 'Refuge House Knowledge Base';
    const format = req.query.format || 'html';

    if (format === 'json') {
        return res.json({
            slug: 'about',
            path: readme.path,
            title,
            family: 'About',
            lastModified: readme.lastModified,
            content: readme.content
        });
    }

    if (format === 'markdown') {
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        return res.send(readme.content);
    }

    const html = renderHtmlPage(title, readme.content, readme.path, readme.lastModified, getAllDocuments());
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(html);
});

// GET /public/documents/:slug - Render a document as a branded HTML page
// Query params:
//   ?format=json     — return JSON instead of HTML (for app embedding)
//   ?format=markdown — return raw markdown text (inline)
//   ?download=1      — download the raw markdown as a .md attachment
//   (branded policy PDFs are served as static files via /public/files)
router.get('/:slug', (req, res) => {
    noStore(res);
    const { slug } = req.params;
    const format = req.query.format || 'html';

    const result = findBySlug(slug);
    if (!result) {
        if (format === 'json' || format === 'markdown') {
            return res.status(404).json({ error: `Document not found: ${slug}` });
        }
        return res.status(404).send(`
            <html><body style="font-family:sans-serif;text-align:center;padding:4rem;">
                <h2>Document Not Found</h2>
                <p>The document "${slug}" was not found.</p>
                <a href="/public/documents">View all documents</a>
            </body></html>
        `);
    }

    const { path: docPath, doc } = result;

    const presentedPass = req.query && typeof req.query.pass === 'string' ? req.query.pass : null;
    if (presentedPass && isValidDocumentShareKey(slug, presentedPass)) {
        res.cookie(DOCUMENT_COOKIE_NAME, `${slug}.${presentedPass}`, {
            httpOnly: true,
            sameSite: 'lax',
            secure: process.env.NODE_ENV === 'production',
            maxAge: WINDOW_DAYS * 24 * 60 * 60 * 1000,
            path: '/'
        });
        if (format === 'html' && req.query.download !== '1' && req.query.download !== 'true') {
            const full = new URL(req.originalUrl, `${req.protocol}://${req.get('host')}`);
            full.searchParams.delete('pass');
            const next = full.pathname + (full.search || '');
            return res.redirect(302, next);
        }
    }

    // Enforce the document's own access tier (default-restrictive = staff).
    // A collection share pass may open members of that collection. A document
    // pass may open only this document.
    const tier = accessForDoc(doc);
    if (!allows(req, tier) && !shareCoversPath(req, docPath) && !grantsDocument(req, slug)) {
        return deny(req, res, tier);
    }

    const title = docPath.split('/').pop().replace(/\.md$/i, '');

    if (format === 'json') {
        return res.json({
            slug,
            path: docPath,
            title,
            category: doc.category,
            family: getDocumentFamily(docPath).label,
            lastModified: doc.lastModified,
            content: doc.content
        });
    }

    // Raw markdown — inline, or a .md attachment with ?download=1. Branded
    // policy PDFs are pre-generated by the cookbook (ReportLab V6) and served
    // as static files via /public/files; the desk-review portal links there.
    const wantsDownload = req.query.download === '1' || req.query.download === 'true';
    if (format === 'markdown' || wantsDownload) {
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        if (wantsDownload) {
            const fname = String(slug).replace(/[^a-z0-9._-]+/gi, '-') + '.md';
            res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
        }
        return res.send(doc.content);
    }

    // Default: render as branded HTML page. The copy control is for staff.
    // Once the gate is enforced, a visitor who arrived with only this document's
    // pass does not get a button that mints another link.
    const locked = req.caller && req.caller.mode === 'enforce';
    const staff = req.caller && req.caller.isStaff;
    const showShare = !locked || staff;
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const html = renderHtmlPage(title, doc.content, docPath, doc.lastModified, getAllDocuments(), {
        shareLink: showShare ? documentShareLink(baseUrl, slug) : '',
        backLink: backToCollection(req.query)
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
});

module.exports = router;
// Reused by the authenticated /documents portal and the /review collection view
// so all knowbase markdown renders through one branded renderer.
module.exports.renderHtmlPage = renderHtmlPage;
module.exports.getDocumentFamily = getDocumentFamily;
