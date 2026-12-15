// routes/collections.js
// Registry-driven collections surface:
//   GET /collections        -> list of collections (from collections.json)
//   GET /collections/:code  -> a single compiled, grouped collection
// Public routes; each collection and each item is access-gated per caller tier
// (collection audience / item access). Hidden-lifecycle members are already
// dropped by the collections service.
const express = require('express');
const router = express.Router();
const { listCollections, compileCollection } = require('../services/collections');
const { getDocument } = require('../services/knowbase-loader');
const PM = require('../services/policy-manual');
const { allows, deny, wantsJson } = require('../middleware/human-auth');
const {
    COOKIE_NAME: SHARE_COOKIE,
    WINDOW_DAYS: SHARE_WINDOW_DAYS,
    isShareView,
    cookieValue,
    grantsCollection,
    shareLink
} = require('../services/collection-share');
const { isValidShareKey, isConfigured: sharePassConfigured } = require('../services/reviewer-key');

function escapeHtml(value) {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function searchKey(...parts) {
    return parts.filter(Boolean).join(' ').toLowerCase().replace(/"/g, '');
}

function noStore(res) {
    res.setHeader('Cache-Control', 'no-store, max-age=0, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
}

const PAGE_HEAD = `<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" type="image/png" href="/favicon.png" />
  <style>
    :root {
      --rh-primary:#5E3989; --rh-primary-dark:#3c2556; --rh-accent:#A90533;
      --rh-bg:#f8fafc; --rh-light-purple:#f3e9fa; --rh-surface:#ffffff;
      --rh-border:#e2e8f0; --rh-text:#1e293b; --rh-muted:#64748b;
    }
    * { box-sizing:border-box; }
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; background:var(--rh-bg); color:var(--rh-text); line-height:1.55; }
    a { color:inherit; text-decoration:none; }
    .rh-header { background:linear-gradient(135deg,var(--rh-primary-dark) 0%,var(--rh-primary) 55%,var(--rh-accent) 100%); color:#fff; padding:1.3rem 1.6rem 1.15rem; }
    .rh-header .eyebrow { font-size:.72rem; text-transform:uppercase; letter-spacing:.1em; opacity:.9; font-weight:600; }
    .rh-header h1 { margin:.25rem 0 .35rem; font-size:1.5rem; }
    .rh-header p { margin:0; font-size:.9rem; opacity:.95; max-width:70ch; }
    .crumb { display:inline-block; font-size:.8rem; color:#fff; background:rgba(255,255,255,.15); border:1px solid rgba(255,255,255,.35); border-radius:8px; padding:5px 10px; margin-bottom:.7rem; }
    .main { padding:1.2rem 1.6rem 3rem; }
    .toolbar { display:flex; gap:.7rem; align-items:center; flex-wrap:wrap; margin-bottom:.9rem; }
    .search { flex:1 1 280px; }
    .search input { width:100%; padding:.6rem .8rem; border:1px solid var(--rh-border); border-radius:10px; font-size:.95rem; background:#fff; }
    .summary { font-size:.82rem; color:var(--rh-muted); margin:.1rem 0 1.1rem; }
    .summary strong { color:var(--rh-text); }
    .section { margin:0 0 1.8rem; }
    .section-head { display:flex; align-items:center; gap:.6rem; margin:.2rem 0 .8rem; }
    .section-head h2 { font-size:1.12rem; color:var(--rh-primary-dark); margin:0; }
    .section-count { font-size:.72rem; font-weight:700; color:var(--rh-primary); background:var(--rh-light-purple); border:1px solid #d4b5e4; border-radius:999px; padding:.05rem .55rem; }
    .cards { display:grid; grid-template-columns:repeat(auto-fill,minmax(320px,1fr)); gap:.9rem; }
    .card { background:var(--rh-surface); border:1px solid var(--rh-border); border-radius:12px; padding:.9rem 1rem 1rem; display:flex; flex-direction:column; gap:.5rem; box-shadow:0 1px 2px rgba(15,23,42,.04); }
    .card-top { display:flex; align-items:center; gap:.45rem; flex-wrap:wrap; }
    .code { display:inline-block; white-space:nowrap; font-size:.72rem; font-weight:700; letter-spacing:.02em; color:#fff; background:var(--rh-primary); border-radius:6px; padding:.12rem .45rem; }
    .pill { font-size:.66rem; font-weight:700; text-transform:uppercase; letter-spacing:.04em; border-radius:999px; padding:.08rem .5rem; color:var(--rh-primary); background:var(--rh-light-purple); border:1px solid #d4b5e4; }
    .date { font-size:.72rem; font-weight:700; color:#166534; background:#dcfce7; border:1px solid #bbf7d0; border-radius:6px; padding:.06rem .4rem; }
    .card-title { font-size:1rem; margin:.1rem 0 0; color:var(--rh-text); }
    .desc { font-size:.85rem; color:var(--rh-muted); margin:0; }
    .links { display:flex; flex-wrap:wrap; gap:.4rem; margin-top:auto; padding-top:.3rem; }
    .chip { font-size:.78rem; font-weight:600; border-radius:8px; padding:.32rem .6rem; border:1px solid transparent; color:#fff; background:var(--rh-primary); }
    .chip:hover { background:var(--rh-primary-dark); }
    .chip-policy { color:#fff; background:var(--rh-primary); }
    .chip-policy:hover { background:var(--rh-primary-dark); }
    .chip-proc { color:var(--rh-primary); background:var(--rh-light-purple); border:1px solid #d4b5e4; }
    .chip-proc:hover { background:#ead8f4; }
    .chip-combined { color:#fff; background:var(--rh-accent); }
    .chip-open { color:var(--rh-primary); background:var(--rh-light-purple); border:1px solid #d4b5e4; }
    .chip-open:hover { background:#ead8f4; }
    .chip-stack { display:flex; flex-wrap:wrap; gap:.3rem; }
    /* ---- tabular layout ---- */
    .panel { background:var(--rh-surface); border:1px solid var(--rh-border); border-radius:12px; overflow:hidden; box-shadow:0 1px 2px rgba(15,23,42,.04); margin-bottom:1.3rem; }
    .table-wrap { overflow-x:auto; }
    table { width:100%; border-collapse:collapse; font-size:.88rem; }
    thead th { position:sticky; top:0; background:#faf7fd; text-align:left; font-size:.66rem; text-transform:uppercase; letter-spacing:.05em; color:var(--rh-primary-dark); font-weight:700; padding:.55rem .75rem; border-bottom:1px solid var(--rh-border); white-space:nowrap; }
    tbody td { padding:.55rem .75rem; border-bottom:1px solid #eef2f7; vertical-align:top; }
    tbody tr:last-child td { border-bottom:none; }
    tbody tr:hover { background:#fcfaff; }
    tr.paired td:first-child { box-shadow:inset 3px 0 0 #16a34a; }
    tr.partial td:first-child { box-shadow:inset 3px 0 0 #f59e0b; }
    .topic { font-weight:600; color:var(--rh-text); }
    .dash { color:#cbd5e1; font-weight:600; font-size:.8rem; }
    .tie { text-align:center; color:#16a34a; font-size:1rem; }
    .tie.none { color:#e2e8f0; }
    .owner { font-size:.8rem; color:var(--rh-muted); }
    .status { font-size:.64rem; font-weight:700; text-transform:uppercase; letter-spacing:.04em; border-radius:999px; padding:.08rem .5rem; white-space:nowrap; }
    .status.paired { color:#166534; background:#dcfce7; border:1px solid #bbf7d0; }
    .status.partial { color:#9a3412; background:#ffedd5; border:1px solid #fed7aa; }
    .status.doc { color:var(--rh-primary); background:var(--rh-light-purple); border:1px solid #d4b5e4; }
    .rev { display:flex; flex-direction:column; gap:.15rem; }
    .rchip { display:inline-block; width:fit-content; font-size:.64rem; font-weight:700; text-transform:uppercase; letter-spacing:.03em; border-radius:999px; padding:.05rem .45rem; }
    .rchip.ok { color:#166534; background:#dcfce7; border:1px solid #bbf7d0; }
    .rchip.due-soon { color:#92400e; background:#fef3c7; border:1px solid #fde68a; }
    .rchip.overdue { color:#991b1b; background:#fee2e2; border:1px solid #fecaca; }
    .rchip.unknown { color:#475569; background:#f1f5f9; border:1px solid var(--rh-border); }
    .rmeta { font-size:.72rem; color:var(--rh-muted); white-space:nowrap; }
    .rmeta.muted { opacity:.8; }
    .recon { font-size:.7rem; font-weight:700; border-radius:6px; padding:.08rem .45rem; white-space:nowrap; cursor:default; }
    .recon.ok { color:#166534; background:#dcfce7; border:1px solid #bbf7d0; }
    .recon.pending { color:#9a3412; background:#ffedd5; border:1px solid #fed7aa; }
    .cat-row td { background:var(--rh-light-purple); color:var(--rh-primary-dark); font-weight:700; font-size:.72rem; text-transform:uppercase; letter-spacing:.05em; padding:.45rem .75rem; }
    .type-pill { font-size:.64rem; font-weight:700; text-transform:uppercase; letter-spacing:.04em; color:var(--rh-primary); background:var(--rh-light-purple); border:1px solid #d4b5e4; border-radius:999px; padding:.06rem .5rem; white-space:nowrap; }
    .open-link { font-size:.82rem; font-weight:600; color:var(--rh-primary); }
    .open-link:hover { color:var(--rh-primary-dark); text-decoration:underline; }
    .copy-share { font-size:.82rem; font-weight:600; color:#fff; background:var(--rh-accent); border:none; border-radius:8px; padding:.55rem .8rem; cursor:pointer; white-space:nowrap; }
    .copy-share:hover { filter:brightness(1.08); }
    .copy-share.copied { background:#166534; }
    .share-note { flex:1 1 100%; margin:0; font-size:.78rem; color:var(--rh-muted); }
    #empty { display:none; color:var(--rh-muted); font-size:.9rem; padding:1rem 0; }
  </style>
</head>`;

// ---- shared CQI cells (mirrors the /manual workspace) ----
function reviewStateLabel(state) {
    if (state === 'overdue') return 'Overdue';
    if (state === 'due-soon') return 'Due soon';
    if (state === 'ok') return 'On track';
    return '\u2014';
}
function reviewCell(review, state) {
    if (!review || !review.nextReviewDue) return '<span class="dash">\u2014</span>';
    return `<div class="rev">
      <span class="rchip ${escapeHtml(state)}">${reviewStateLabel(state)}</span>
      <span class="rmeta">due ${escapeHtml(review.nextReviewDue)}${review.cycle ? ` \u00b7 ${escapeHtml(review.cycle)}` : ''}</span>
      ${review.lastReviewed ? `<span class="rmeta muted">last ${escapeHtml(review.lastReviewed)}</span>` : ''}
    </div>`;
}
function reconCell(recon) {
    if (!recon || !recon.status) return '<span class="dash">\u2014</span>';
    const ok = String(recon.status).toLowerCase() === 'reconciled';
    const title = recon.note ? ` title="${escapeHtml(recon.note)}"` : '';
    return `<span class="recon ${ok ? 'ok' : 'pending'}"${title}>${escapeHtml(recon.status)}${recon.note ? ' \u24d8' : ''}</span>`;
}
function ownerCell(owner) {
    return owner ? `<span class="owner">${escapeHtml(owner)}</span>` : '<span class="dash">\u2014</span>';
}
function headerCrumb(share) {
    if (share) return '';
    return '<a class="crumb" href="/collections">\u2190 All collections</a>';
}

function shareExpiredPage() {
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Share link expired — Refuge House Compliance</title>
<link rel="icon" type="image/png" href="/favicon.png">
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;max-width:640px;margin:3rem auto;padding:0 1.5rem;color:#1e293b;line-height:1.6}
  h1{color:#5E3989}
  .card{background:#f3e9fa;border:1px solid #d4b5e4;border-radius:12px;padding:1.1rem 1.25rem}
</style></head>
<body>
  <h1>This share link has expired</h1>
  <div class="card">
    <p>Ask your Refuge House contact for a fresh link. A share link works for
    ${SHARE_WINDOW_DAYS} days, then it stops.</p>
  </div>
</body></html>`;
}

function shareAuthorized(req, code) {
    if (req.caller && req.caller.isStaff) return true;
    if (!req.caller || req.caller.mode !== 'enforce') return true;
    return grantsCollection(req, code);
}

function openLink(m) {
    const target = m.external ? ' target="_blank" rel="noopener"' : '';
    return `<a class="open-link" href="${escapeHtml(m.href)}"${target}>Open \u2192</a>`;
}

// Augment a compiled member with its doc kind (policy/procedure/combined) and
// CQI metadata so collection rows can pair and display the same governance data
// as the policy manual.
function enrichMember(m) {
    let kind = null;
    let code = '';
    let cqi = null;
    if (m.path) {
        kind = PM.kindForPath(m.path);
        const doc = getDocument(m.path);
        if (doc) {
            const meta = PM.parseDocMeta(doc.content);
            cqi = PM.extractCqiMeta(doc, meta);
            code = meta.number || '';
        }
    }
    return { ...m, kind, code, cqi };
}

// Pair policy/procedure/combined members within a group into one row per topic.
function pairTopics(docItems) {
    const map = new Map();
    const topicFor = (key) => {
        if (!map.has(key)) map.set(key, { code: '', title: '', policy: null, procedures: [], combined: [], cqi: null, reviewState: 'unknown' });
        return map.get(key);
    };
    for (const it of docItems) {
        // Pair on the shared code base first (policy FC-BC-01 ↔ procedure
        // FC-BC-01.1 both reduce to FC-BC-01), falling back to the title.
        const key = it.code || PM.titleKey(it.title) || it.title.toLowerCase();
        const topic = topicFor(key);
        if (it.kind === 'policy') { topic.policy = it; if (it.code && !topic.code) topic.code = it.code; }
        else if (it.kind === 'procedure') { topic.procedures.push(it); }
        else { topic.combined.push(it); if (it.code && !topic.code) topic.code = it.code; }
        if (!topic.title) topic.title = PM.stripKindSuffix(it.title) || it.title;
    }
    return [...map.values()].map((t) => {
        const lead = t.policy || t.combined[0] || t.procedures[0] || {};
        t.cqi = lead.cqi || null;
        t.reviewState = (lead.cqi && lead.cqi.reviewState) || 'unknown';
        t.code = t.code || lead.code || '';
        const leadTitle = (t.policy && t.policy.title) || (t.combined[0] && t.combined[0].title) || lead.title || t.title;
        t.title = PM.stripKindSuffix(leadTitle) || leadTitle;
        return t;
    }).sort((a, b) => (a.code || a.title).localeCompare(b.code || b.title, undefined, { numeric: true }));
}

const DETAIL_HEAD = `<thead><tr>
  <th style="width:84px">Code</th>
  <th>Topic / Item</th>
  <th style="width:140px">Policy</th>
  <th style="width:30px"></th>
  <th style="width:200px">Procedure(s)</th>
  <th style="width:140px">Owner</th>
  <th style="width:150px">Review</th>
  <th style="width:116px">Reconciliation</th>
  <th style="width:100px">Status</th>
</tr></thead>`;

function docChip(label, m, cls) {
    const target = m.external ? ' target="_blank" rel="noopener"' : '';
    return `<a class="chip ${cls}" href="${escapeHtml(m.href)}"${target}>${escapeHtml(label)} \u2192</a>`;
}

function renderTopicRow(t) {
    const policyCell = t.policy
        ? docChip('Policy', t.policy, 'chip-policy')
        : (t.combined.length ? '<span class="dash">\u2014 combined \u2014</span>' : '<span class="dash">\u2014 no policy \u2014</span>');
    const procChips = [
        ...t.combined.map((c) => docChip('Policy & Procedure', c, 'chip-combined')),
        ...t.procedures.map((p, i) => docChip(t.procedures.length > 1 ? `Procedure ${i + 1}` : 'Procedure', p, 'chip-proc'))
    ].join('');
    const procCell = procChips || '<span class="dash">\u2014 no companion procedure \u2014</span>';
    const paired = t.policy && (t.procedures.length || t.combined.length);
    const rowCls = paired ? 'paired' : 'partial';
    const tieCls = paired ? 'tie' : 'tie none';
    const statusPill = paired
        ? '<span class="status paired">Paired</span>'
        : (t.policy ? '<span class="status partial">Policy only</span>' : '<span class="status partial">Procedure only</span>');
    const cqi = t.cqi || {};
    const search = searchKey(t.title, t.code, cqi.owner, cqi.nextReviewDue, cqi.lastReviewed, cqi.reconciledStatus,
        t.policy && t.policy.path, ...t.procedures.map((p) => p.path));
    return `<tr class="${rowCls}" data-row data-search="${escapeHtml(search)}">
      <td>${t.code ? `<span class="code">${escapeHtml(t.code)}</span>` : '<span class="code muted">\u2014</span>'}</td>
      <td><div class="topic">${escapeHtml(t.title)}</div></td>
      <td>${policyCell}</td>
      <td class="${tieCls}">\u2194</td>
      <td><div class="chip-stack">${procCell}</div></td>
      <td>${ownerCell(cqi.owner)}</td>
      <td>${reviewCell(cqi.review, t.reviewState)}</td>
      <td>${reconCell(cqi.reconciliation)}</td>
      <td>${statusPill}</td>
    </tr>`;
}

function renderAssetRow(m) {
    const cqi = m.cqi || {};
    const search = searchKey(m.title, m.type, m.path, m.category, m.date, cqi.owner, cqi.reconciledStatus);
    return `<tr data-row data-search="${escapeHtml(search)}">
      <td>${m.code ? `<span class="code">${escapeHtml(m.code)}</span>` : `<span class="type-pill">${escapeHtml(m.type)}</span>`}</td>
      <td><div class="topic">${escapeHtml(m.title)}</div></td>
      <td colspan="3">${docChip('Open', m, 'chip-open')}</td>
      <td>${ownerCell(cqi.owner)}</td>
      <td>${reviewCell(cqi.review, cqi.reviewState)}</td>
      <td>${reconCell(cqi.reconciliation)}</td>
      <td><span class="status doc">${escapeHtml(m.type)}</span></td>
    </tr>`;
}

// Review-assets collections stay a simple dated list (newest first).
function renderReviewAssetsTable(groups) {
    const sections = groups.map((g) => {
        const rows = g.items.map((m) => {
            const search = searchKey(m.title, m.type, m.path, m.category, m.date);
            return `<tr data-row data-search="${escapeHtml(search)}">
              <td><span class="type-pill">${escapeHtml(m.type)}</span></td>
              <td><div class="topic">${escapeHtml(m.title)}</div></td>
              <td>${m.date ? `<span class="date">${escapeHtml(m.date)}</span>` : '<span class="dash">\u2014</span>'}</td>
              <td>${openLink(m)}</td>
            </tr>`;
        }).join('');
        return `<tr class="cat-row" id="${groupAnchor(g.category)}"><td colspan="4">${escapeHtml(g.category)}</td></tr>${rows}`;
    }).join('');
    return `<div class="panel table-wrap"><table>
      <thead><tr><th style="width:150px">Type</th><th>Item</th><th style="width:110px">Date</th><th style="width:90px">Open</th></tr></thead>
      <tbody>${sections}</tbody>
    </table></div>`;
}

// Doc-centric collections: pair policy/procedure rows + show CQI columns.
function renderDocCollectionTable(groups) {
    const body = groups.map((g) => {
        const items = g.items.map(enrichMember);
        const docItems = items.filter((m) => m.kind === 'policy' || m.kind === 'procedure' || m.kind === 'combined');
        const assetItems = items.filter((m) => !(m.kind === 'policy' || m.kind === 'procedure' || m.kind === 'combined'));
        const topicRows = pairTopics(docItems).map(renderTopicRow).join('');
        const assetRows = assetItems.map(renderAssetRow).join('');
        return `<tr class="cat-row" id="${groupAnchor(g.category)}"><td colspan="9">${escapeHtml(g.category)}</td></tr>${topicRows}${assetRows}`;
    }).join('');
    return `<div class="panel table-wrap"><table>${DETAIL_HEAD}<tbody>${body}</tbody></table></div>`;
}

// GET /collections — list every collection the caller may see.
router.get('/', (req, res) => {
    const all = listCollections().filter((c) => allows(req, c.access));
    noStore(res);

    if (wantsJson(req)) {
        return res.json({ generatedAt: new Date().toISOString(), count: all.length, collections: all });
    }

    const rows = all.map((c) => {
        const search = searchKey(c.title, c.code, c.description, c.type);
        return `<tr data-row data-search="${escapeHtml(search)}">
          <td><span class="code">${escapeHtml(c.code)}</span></td>
          <td><div class="topic">${escapeHtml(c.title)}</div>${c.description ? `<div class="excerpt">${escapeHtml(c.description)}</div>` : ''}</td>
          <td><span class="type-pill">${escapeHtml(c.type)}</span></td>
          <td>${c.resourceCount ? `<span class="owner">${c.resourceCount} resource${c.resourceCount === 1 ? '' : 's'}</span>` : '<span class="dash">\u2014</span>'}</td>
          <td><a class="open-link" href="${escapeHtml(c.url)}">Open \u2192</a></td>
        </tr>`;
    }).join('');
    res.type('html').send(`<!doctype html>
<html lang="en">
${PAGE_HEAD.replace('<head>', '<head>\n  <title>Collections - Refuge House Compliance</title>')}
<body>
  <header class="rh-header">
    <a class="crumb" href="/">\u2190 Compliance Library</a>
    <span class="eyebrow">Refuge House, Inc. · Compliance</span>
    <h1>Collections</h1>
    <p>Compiled manuals, handbooks, and curated sets. Each collection is assembled automatically from the knowbase registry and document metadata.</p>
  </header>
  <main class="main">
    <div class="toolbar"><div class="search"><input type="search" id="q" placeholder="Search collections\u2026" autocomplete="off" /></div></div>
    <p class="summary"><strong>${all.length}</strong> collection${all.length === 1 ? '' : 's'} available <span id="filtered"></span></p>
    <p id="empty">No collections match your search.</p>
    <div class="panel table-wrap"><table>
      <thead><tr><th style="width:96px">Code</th><th>Collection</th><th style="width:130px">Type</th><th style="width:120px">Contents</th><th style="width:90px">Open</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
  </main>
  <script>
    (function () {
      var q = document.getElementById('q');
      var rows = Array.prototype.slice.call(document.querySelectorAll('[data-row]'));
      var empty = document.getElementById('empty');
      var filtered = document.getElementById('filtered');
      q.addEventListener('input', function () {
        var term = (q.value || '').trim().toLowerCase();
        var shown = 0;
        rows.forEach(function (row) {
          var match = !term || row.dataset.search.indexOf(term) !== -1;
          row.style.display = match ? '' : 'none';
          if (match) shown++;
        });
        empty.style.display = shown ? 'none' : 'block';
        filtered.textContent = term ? '· ' + shown + ' shown' : '';
      });
    })();
  </script>
</body>
</html>`);
});

function groupAnchor(category) {
    return 'group-' + String(category || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// "Jump to" links for each group, so a section like "Logic Models" is one
// click away instead of a scroll through the table.
function jumpBar(groups) {
    if (!groups || groups.length < 2) return '';
    const links = groups.map((g) =>
        `<a class="jump-link" href="#${groupAnchor(g.category)}">${escapeHtml(g.category)} <span>${g.items.length}</span></a>`
    ).join('');
    return `<nav class="jump" aria-label="Jump to a group">
      <style>
        .jump { display:flex; flex-wrap:wrap; gap:.35rem; align-items:center; margin:-.2rem 0 .9rem; font-size:.78rem; }
        .jump-label { color:var(--rh-muted); font-weight:600; margin-right:.2rem; }
        .jump-link { border:1px solid var(--rh-border); background:#fff; border-radius:999px; padding:.2rem .6rem; color:var(--rh-primary-dark); }
        .jump-link:hover { border-color:var(--rh-primary); background:var(--rh-light-purple); }
        .jump-link span { color:var(--rh-muted); margin-left:.15rem; }
        .cat-row { scroll-margin-top:1rem; }
      </style>
      <span class="jump-label">Jump to:</span>${links}
    </nav>`;
}

// "Ask Everest" panel: answers only from this collection's documents
// (POST /collections/:code/chat/stream, below).
function askPanel(model) {
    return `<section class="ask" id="ask" data-code="${escapeHtml(model.code)}">
      <style>
        .ask { background:linear-gradient(135deg,#f3e9fa 0%,#ffffff 70%); border:2px solid var(--rh-primary); border-radius:14px; padding:1.15rem 1.25rem 1.1rem; margin:0 0 1.3rem; box-shadow:0 6px 20px rgba(94,57,137,.14); }
        .ask-head { display:flex; align-items:center; gap:.7rem; margin-bottom:.35rem; }
        .ask-badge { flex:none; width:2.3rem; height:2.3rem; border-radius:50%; background:var(--rh-primary); color:#fff; display:grid; place-items:center; font-size:1.15rem; }
        .ask h2 { margin:0; font-size:1.2rem; color:var(--rh-primary-dark); }
        .ask .ask-sub { margin:0 0 .8rem; font-size:.86rem; color:var(--rh-muted); }
        .ask form { display:flex; gap:.55rem; }
        .ask textarea { flex:1; resize:vertical; min-height:3.1rem; max-height:12rem; font:inherit; font-size:1rem; padding:.7rem .85rem; border:1.5px solid #c9b3e0; border-radius:10px; background:#fff; }
        .ask textarea:focus { outline:none; border-color:var(--rh-primary); box-shadow:0 0 0 3px rgba(94,57,137,.18); }
        .ask .ask-send { background:var(--rh-primary); color:#fff; border:0; border-radius:10px; padding:0 1.4rem; font-size:1rem; font-weight:700; cursor:pointer; }
        .ask .ask-send:hover { background:var(--rh-primary-dark); }
        .ask .ask-send:disabled { opacity:.55; cursor:default; }
        .ask-tools { display:flex; justify-content:flex-end; margin-top:.6rem; }
        .ask-tools[hidden] { display:none; }
        .ask-link { background:none; border:0; color:var(--rh-primary); font:inherit; font-size:.8rem; font-weight:600; cursor:pointer; padding:.15rem .35rem; border-radius:6px; }
        .ask-link:hover { background:rgba(94,57,137,.1); }
        .ask-log { margin-top:.5rem; display:flex; flex-direction:column; gap:.75rem; }
        .ask-item { background:#fff; border:1px solid var(--rh-border); border-radius:10px; overflow:hidden; }
        .ask-item-head { display:flex; align-items:center; gap:.5rem; padding:.55rem .7rem .55rem .9rem; }
        .ask-q { flex:1; font-weight:600; font-size:.92rem; }
        .ask-item-body { padding:0 .9rem .8rem; }
        .ask-item.collapsed .ask-item-body { display:none; }
        .ask-a { background:var(--rh-light-purple); border-radius:8px; padding:.7rem .9rem; font-size:.92rem; overflow-wrap:anywhere; }
        .ask-a p:first-child { margin-top:0; } .ask-a p:last-child { margin-bottom:0; }
        .ask-a.err { background:#fef3c7; color:#92400e; font-weight:600; }
        .ask-meta { font-size:.75rem; color:var(--rh-muted); margin-top:.3rem; }
        .ask-x { background:none; border:0; color:var(--rh-muted); font-size:1.15rem; line-height:1; cursor:pointer; padding:.15rem .4rem; border-radius:6px; }
        .ask-x:hover { background:#fee2e2; color:#991b1b; }
      </style>
      <div class="ask-head"><span class="ask-badge" aria-hidden="true">✦</span><h2>Ask Everest about this collection</h2></div>
      <p class="ask-sub">Type a question and Everest answers only from the documents in ${escapeHtml(model.title)}, with citations. Verify against the source documents before acting.</p>
      <form id="askForm"><textarea id="askInput" rows="2" aria-label="Question for Everest" placeholder="e.g. What does this collection say about grievance procedures?"></textarea><button type="submit" class="ask-send" id="askBtn">Ask</button></form>
      <div class="ask-tools" id="askTools" hidden><button type="button" class="ask-link" id="askClear">Clear all answers</button></div>
      <div class="ask-log" id="askLog"></div>
    </section>
  <script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/dompurify@3.1.6/dist/purify.min.js"></script>`;
}

const ASK_SCRIPT = `
      (function () {
        var box = document.getElementById('ask');
        if (!box) return;
        var code = box.getAttribute('data-code');
        var form = document.getElementById('askForm');
        var input = document.getElementById('askInput');
        var btn = document.getElementById('askBtn');
        var log = document.getElementById('askLog');
        var tools = document.getElementById('askTools');
        // Each finished exchange keeps its own turn, so closing one drops it
        // from the follow-up context and Clear all starts fresh.
        var turns = [];
        function history() {
          var h = [];
          turns.forEach(function (t) { if (t.answer) h.push({ role: 'user', content: t.q }, { role: 'assistant', content: t.answer }); });
          return h.slice(-20);
        }
        function syncTools() { tools.hidden = !log.children.length; }
        function esc(t) { var d = document.createElement('div'); d.textContent = t; return d.innerHTML; }
        function md(t) { return (window.marked && window.DOMPurify) ? DOMPurify.sanitize(marked.parse(t, { gfm: true, breaks: true })) : esc(t); }
        input.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
        document.getElementById('askClear').addEventListener('click', function () {
          log.innerHTML = ''; turns = []; syncTools(); input.focus();
        });
        log.addEventListener('click', function (e) {
          var item = e.target.closest('.ask-item'); if (!item) return;
          if (e.target.closest('.ask-x')) {
            turns = turns.filter(function (t) { return t.el !== item; });
            item.remove(); syncTools();
          } else if (e.target.closest('.ask-toggle')) {
            var c = item.classList.toggle('collapsed');
            var b = item.querySelector('.ask-toggle');
            b.textContent = c ? 'Expand' : 'Collapse';
            b.setAttribute('aria-expanded', String(!c));
          }
        });
        form.addEventListener('submit', async function (e) {
          e.preventDefault();
          var q = input.value.trim(); if (!q || btn.disabled) return;
          input.value = ''; btn.disabled = true;
          var item = document.createElement('div');
          item.className = 'ask-item';
          item.innerHTML = '<div class="ask-item-head"><div class="ask-q"></div>'
            + '<button type="button" class="ask-link ask-toggle" aria-expanded="true">Collapse</button>'
            + '<button type="button" class="ask-x" aria-label="Close this answer" title="Close">\\u00d7</button></div>'
            + '<div class="ask-item-body"><div class="ask-a">Thinking\\u2026</div><div class="ask-meta" hidden></div></div>';
          item.querySelector('.ask-q').textContent = q;
          log.prepend(item); syncTools();
          var turn = { el: item, q: q, answer: '' };
          var prior = history();
          turns.push(turn);
          var a = item.querySelector('.ask-a'), meta = item.querySelector('.ask-meta');
          function fail(t) { a.classList.add('err'); a.textContent = t; }
          var answer = '', docs = '?';
          try {
            var res = await fetch('/collections/' + encodeURIComponent(code) + '/chat/stream', {
              method: 'POST', credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ message: q, history: prior })
            });
            if (!res.ok) { var j = {}; try { j = await res.json(); } catch (_e) {} fail(j.message || j.error || ('Error ' + res.status)); btn.disabled = false; return; }
            var reader = res.body.getReader(), dec = new TextDecoder(), buf = '';
            while (true) {
              var r = await reader.read(); if (r.done) break;
              buf += dec.decode(r.value, { stream: true });
              var lines = buf.split('\\n'); buf = lines.pop();
              lines.forEach(function (line) {
                if (line.indexOf('data: ') !== 0) return;
                var p = line.slice(6); if (p === '[DONE]') return;
                try {
                  var ev = JSON.parse(p);
                  if (ev.type === 'text') { answer += ev.data; a.textContent = answer; }
                  else if (ev.type === 'meta') { docs = ev.data.documentsInContext || '?'; }
                  else if (ev.type === 'error') { fail(ev.data); }
                } catch (_e) {}
              });
            }
            if (answer) {
              a.classList.remove('err'); a.innerHTML = md(answer);
              meta.hidden = false; meta.textContent = docs + ' documents referenced';
              turn.answer = answer;
            } else if (!a.classList.contains('err')) { fail('No response received.'); }
          } catch (err) { fail('Network error: ' + err.message); }
          btn.disabled = false; input.focus();
        });
      })();`;

// GET /collections/:code — a single compiled, grouped collection.
router.get('/:code', (req, res) => {
    const model = compileCollection(req.params.code);
    noStore(res);

    if (!model) {
        if (wantsJson(req)) return res.status(404).json({ error: 'Collection not found', code: req.params.code });
        return res.status(404).type('html').send('<!doctype html><h1>Collection not found</h1><p><a href="/collections">All collections</a></p>');
    }

    const share = isShareView(req.query);
    const presentedPass = req.query && typeof req.query.pass === 'string' ? req.query.pass : null;
    if (presentedPass && isValidShareKey(model.code, presentedPass)) {
        res.cookie(SHARE_COOKIE, cookieValue(model.code, presentedPass), {
            httpOnly: true,
            sameSite: 'lax',
            secure: process.env.NODE_ENV === 'production',
            maxAge: SHARE_WINDOW_DAYS * 24 * 60 * 60 * 1000,
            path: '/'
        });
        const full = new URL(req.originalUrl, `${req.protocol}://${req.get('host')}`);
        full.searchParams.delete('pass');
        full.searchParams.set('view', 'share');
        return res.redirect(302, full.pathname + full.search);
    }

    // A share link opens this collection only. The ordinary page keeps the
    // collection's own audience gate.
    if (share) {
        if (!shareAuthorized(req, model.code)) {
            if (wantsJson(req)) return res.status(401).json({ error: 'A current share link is required' });
            return res.status(401).type('html').send(shareExpiredPage());
        }
    } else if (!allows(req, model.access)) {
        return deny(req, res, model.access);
    }

    // Share view shows the collection's members. The ordinary page filters each
    // item by the caller's tier and drops now-empty groups.
    const groups = model.groups
        .map((g) => ({
            category: g.category,
            items: share ? g.items : g.items.filter((m) => allows(req, m.access))
        }))
        .filter((g) => g.items.length);
    const visibleCount = groups.reduce((n, g) => n + g.items.length, 0);

    if (wantsJson(req)) {
        return res.json({
            generatedAt: new Date().toISOString(),
            code: model.code,
            title: model.title,
            type: model.type,
            counts: { members: visibleCount, groups: groups.length },
            groups
        });
    }

    const body = model.isReviewAssets
        ? renderReviewAssetsTable(groups)
        : renderDocCollectionTable(groups);

    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const link = shareLink(baseUrl, model.code);
    const shareNote = sharePassConfigured()
        ? `Anyone with this link can open this collection for ${SHARE_WINDOW_DAYS} days. It does not open the rest of the site.`
        : 'This link opens this collection without All collections. A pass is added once reviewer links are turned on.';
    const shareTools = share
        ? ''
        : `<button type="button" class="copy-share" data-link="${escapeHtml(link)}">Copy share link</button><p class="share-note">${escapeHtml(shareNote)}</p>`;
    const headExtra = share ? '\n  <meta name="robots" content="noindex">' : '';

    res.type('html').send(`<!doctype html>
<html lang="en">
${PAGE_HEAD.replace('<head>', `<head>\n  <title>${escapeHtml(model.title)} - Refuge House Compliance</title>${headExtra}`)}
<body>
  <header class="rh-header">
    ${headerCrumb(share)}
    <span class="eyebrow">Refuge House, Inc. · Compliance · ${escapeHtml(model.type)}</span>
    <h1>${escapeHtml(model.title)}</h1>
    ${model.description ? `<p>${escapeHtml(model.description)}</p>` : ''}
  </header>
  <main class="main">
    ${askPanel(model)}
    <div class="toolbar"><div class="search"><input type="search" id="q" placeholder="Search this collection\u2026" autocomplete="off" /></div>${shareTools}</div>
    ${jumpBar(groups)}
    <p class="summary"><strong>${visibleCount}</strong> item${visibleCount === 1 ? '' : 's'} in <strong>${groups.length}</strong> group${groups.length === 1 ? '' : 's'} <span id="filtered"></span></p>
    <p id="empty">No items match your search.</p>
    ${visibleCount ? body : '<p class="summary">No items are available to you in this collection yet.</p>'}
  </main>
  <script>
    (function () {
      var q = document.getElementById('q');
      var rows = Array.prototype.slice.call(document.querySelectorAll('[data-row]'));
      var catRows = Array.prototype.slice.call(document.querySelectorAll('.cat-row'));
      var empty = document.getElementById('empty');
      var filtered = document.getElementById('filtered');
      q.addEventListener('input', function () {
        var term = (q.value || '').trim().toLowerCase();
        var shown = 0;
        rows.forEach(function (row) {
          var match = !term || row.dataset.search.indexOf(term) !== -1;
          row.style.display = match ? '' : 'none';
          if (match) shown++;
        });
        // Hide a category header when all its rows below it are hidden.
        catRows.forEach(function (cat) {
          var any = false;
          var n = cat.nextElementSibling;
          while (n && !n.classList.contains('cat-row')) {
            if (n.hasAttribute('data-row') && n.style.display !== 'none') { any = true; break; }
            n = n.nextElementSibling;
          }
          cat.style.display = any ? '' : 'none';
        });
        empty.style.display = shown ? 'none' : 'block';
        filtered.textContent = term ? '· ' + shown + ' shown' : '';
      });
${ASK_SCRIPT}
      // Opened documents get a "Back to this collection" link.
      (function () {
        var params = new URLSearchParams(location.search);
        var from = ${JSON.stringify(model.code)};
        Array.prototype.forEach.call(document.querySelectorAll('table a[href^="/"]'), function (a) {
          var u = new URL(a.getAttribute('href'), location.origin);
          u.searchParams.set('from', from);
          if (params.get('view') === 'share') u.searchParams.set('fromView', 'share');
          a.setAttribute('href', u.pathname + u.search + u.hash);
        });
      })();
      document.addEventListener('click', function (e) {
        var btn = e.target.closest('.copy-share');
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
    })();
  </script>
</body>
</html>`);
});

// ---------------------------------------------------------------------------
// Collection-scoped Everest: POST /collections/:code/chat/stream
// Answers only from this collection's markdown members. Open to anyone who can
// open the collection: staff/reviewer via its audience gate, or a holder of
// this collection's share pass. Rate-limited per caller, since a share link
// can be passed around.
// ---------------------------------------------------------------------------
const { chatStream } = require('../services/chat');
const { getDocument: getCachedDoc } = require('../services/knowbase-loader');
const { getAssetText, isReadableAssetPath } = require('../services/asset-text');

const CHAT_LIMIT = Number(process.env.COLLECTION_CHAT_LIMIT_PER_HOUR) || 40;
const CHAT_WINDOW_MS = 60 * 60 * 1000;
const _chatHits = new Map(); // key -> [timestamps]

function chatRateKey(req, code) {
    const who = (req.caller && req.caller.principal && (req.caller.principal.id || req.caller.principal.name))
        || req.ip || 'anon';
    return `${String(code).toLowerCase()}|${who}`;
}

function takeChatSlot(key, now = Date.now()) {
    const hits = (_chatHits.get(key) || []).filter((t) => now - t < CHAT_WINDOW_MS);
    if (hits.length >= CHAT_LIMIT) {
        _chatHits.set(key, hits);
        return false;
    }
    hits.push(now);
    _chatHits.set(key, hits);
    return true;
}

// Repo paths of the collection's members Everest can read (markdown loaded in
// the cache). Share-pass holders get every member (the pass covers them);
// everyone else gets members their tier allows.
function chatDocPaths(req, model, viaShare) {
    const out = [];
    for (const g of model.groups) {
        for (const m of g.items) {
            if (!m.path || !getCachedDoc(m.path)) continue;
            if (!viaShare && !allows(req, m.access)) continue;
            out.push(m.path);
        }
    }
    return out;
}

// HTML/PDF members the caller may see, converted to text (cached by SHA).
async function chatAssetDocs(req, model, viaShare) {
    const wanted = [];
    for (const g of model.groups) {
        for (const m of g.items) {
            if (!m.path || m.external || getCachedDoc(m.path) || !isReadableAssetPath(m.path)) continue;
            if (!viaShare && !allows(req, m.access)) continue;
            wanted.push(m);
        }
    }
    const docs = {};
    const results = await Promise.all(wanted.map((m) => getAssetText(m.path)));
    wanted.forEach((m, i) => {
        const r = results[i];
        if (!r) return;
        docs[m.path] = {
            content: `Title: ${m.title}\n(Converted from ${r.method === 'html' ? 'an HTML page' : 'a PDF'}.)\n\n${r.content}`,
            category: m.category || 'collection-asset',
            stratum: 'policy',
            title: m.title
        };
    });
    return docs;
}

function collectionChatAccess(req, model) {
    if (allows(req, model.access)) return { ok: true, viaShare: false };
    if (grantsCollection(req, model.code)) return { ok: true, viaShare: true };
    return { ok: false };
}

function scopeNoteFor(model) {
    return [
        `SCOPE: You are answering questions about one Refuge House collection: "${model.title}" (${model.code}).`,
        'The documents provided are the members of this collection and nothing else.',
        'Answer only from these documents and cite them. If the collection does not address the question,',
        'say plainly that this collection does not cover it; do not answer from general knowledge or other Refuge House material.'
    ].join(' ');
}

function validHistory(history) {
    if (history == null) return [];
    if (!Array.isArray(history)) return null;
    for (const m of history) {
        if (!m || !['user', 'assistant'].includes(m.role) || typeof m.content !== 'string' || !m.content) return null;
    }
    return history.slice(-20);
}

router.post('/:code/chat/stream', async (req, res) => {
    noStore(res);
    const model = compileCollection(req.params.code);
    if (!model) return res.status(404).json({ error: 'Collection not found' });

    const access = collectionChatAccess(req, model);
    if (!access.ok) {
        return res.status(401).json({
            error: 'A current link or sign-in is required',
            code: 'AUTH_REQUIRED',
            message: 'Open this collection from a current share link, or sign in with your Refuge House account.'
        });
    }

    const { message } = req.body || {};
    if (!message || typeof message !== 'string' || !message.trim()) {
        return res.status(400).json({ error: 'Missing required field: message' });
    }
    if (message.length > 4000) return res.status(400).json({ error: 'Question is too long' });
    const history = validHistory(req.body.history);
    if (!history) return res.status(400).json({ error: 'Invalid history format' });

    if (!takeChatSlot(chatRateKey(req, model.code))) {
        return res.status(429).json({ error: 'Question limit reached', message: 'Too many questions in the last hour. Please try again later.' });
    }

    const docPaths = chatDocPaths(req, model, access.viaShare);
    let extraDocs = {};
    try {
        extraDocs = await chatAssetDocs(req, model, access.viaShare);
    } catch (err) {
        console.warn('[COLLECTION-CHAT] Could not read collection assets:', err.message);
    }

    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
    });
    try {
        for await (const event of chatStream(message.trim(), history, { docPaths, extraDocs, scopeNote: scopeNoteFor(model) })) {
            res.write(`data: ${JSON.stringify(event)}\n\n`);
        }
    } catch (err) {
        console.error('[COLLECTION-CHAT] Stream error:', err);
        res.write(`data: ${JSON.stringify({ type: 'error', data: 'Something went wrong answering that question.' })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
});

module.exports = router;
module.exports.headerCrumb = headerCrumb;
module.exports._test = { takeChatSlot, chatDocPaths, chatAssetDocs, collectionChatAccess, validHistory, CHAT_LIMIT };
