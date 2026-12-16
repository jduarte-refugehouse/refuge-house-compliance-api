// services/knowbase-loader.js
// Fetches documents from the refuge-house-knowbase GitHub repo via the API.
// No git clone needed — reads files directly from GitHub into memory.
// The knowbase is the single source of truth for all policy documents.

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const matter = require('gray-matter');
const { normalizeAccess } = require('../utils/access');
const { githubFetch } = require('../utils/github-fetch');

// Parse owner/repo from the repo URL
const KNOWBASE_REPO_URL = process.env.KNOWBASE_REPO_URL || 'https://github.com/jduarte-refugehouse/refuge-house-knowbase.git';
const KNOWBASE_BRANCH = process.env.KNOWBASE_BRANCH || 'main';
// Default: check for updates once per day (1440 minutes). Override with KNOWBASE_REFRESH_MINUTES.
const REFRESH_INTERVAL_MS = parseInt(process.env.KNOWBASE_REFRESH_MINUTES || '1440', 10) * 60 * 1000;

// Extract owner/repo from URL (handles both .git and non-.git URLs)
function parseRepoUrl(url) {
    const match = url.match(/github\.com[/:]([^/]+)\/([^/.]+)/);
    if (!match) throw new Error(`Cannot parse GitHub repo from URL: ${url}`);
    return { owner: match[1], repo: match[2] };
}

const { owner: REPO_OWNER, repo: REPO_NAME } = parseRepoUrl(KNOWBASE_REPO_URL);

// In-memory document cache: { relativePath: { content, lastModified, sizeBytes, category } }
let _documentCache = {};
// Non-markdown asset index (metadata only): { repoPath: { sha, size, ext } }.
// The knowbase convention is that EVERY repo asset is link-addressable, so
// markdown docs link forms/PDFs/JSON by relative path. We index them on sync
// (path -> blob SHA + size) and stream bytes on demand — binaries never live in
// memory, only a small SHA-keyed LRU of recently-served bytes.
let _assetIndex = {};
// Document index: { relativePath: { summary, headings, topics, regulations, packages, tokenEstimate, contentHash } }
let _documentIndex = {};
// Static HTML pages cache: { pageName: { content, lastModified, sizeBytes, path } }
let _staticPages = {};
// Root README cache used by public About page rendering.
let _rootReadme = null;
let _lastRefresh = 0;
let _manifest = null;
// Review manifests (JSON) drive the manifest-rendered desk-review portals at
// /review/:reviewId. They are JSON (not .md/.html), so the normal document/page
// loaders skip them — we discover, fetch, and cache them explicitly during sync,
// the same way the AI-retrieval document-manifest.json is loaded.
//
// Discovery convention (knowbase = single source of truth): any blob whose
// filename ends with "-document-manifest.json" is a review manifest. This
// excludes the root AI-retrieval "document-manifest.json" (no prefix). Each
// manifest is keyed by its declared `reviewId`, falling back to a slug derived
// from its folder. To add a new review, drop a manifest in the knowbase — no
// code change here. The compliance route is a generic renderer of these.
let _reviewManifests = {};
const REVIEW_MANIFEST_SUFFIX = '-document-manifest.json';
// Legacy single-manifest path + id, retained so getDeskReviewManifest() keeps
// returning the FY-26 SSCC manifest for existing callers.
const DESK_REVIEW_MANIFEST_PATH =
    'temporary-reference/fy26-sscc-joint-monitoring/desk-review-document-manifest.json';
const LEGACY_DESK_REVIEW_ID = 'fy26-sscc';

// Collections registry (collections/collections.json) — the single source of
// truth for the SET of document collections (manuals/handbooks/compiled sets).
// Fetched + cached on sync like the desk-review manifest; consumers compile each
// collection dynamically from this registry + doc frontmatter. No collection set
// is hardcoded in this repo.
let _collectionsRegistry = null;
const COLLECTIONS_REGISTRY_PATH = 'collections/collections.json';

// Non-markdown asset serving. These extensions are indexed on sync and served at
// their repo-root path by routes/knowbase-assets.js. generated-pdf/** IS included
// (bot-rendered policy PDFs are useful to serve); README.md, dot-dirs,
// node_modules/, and source-pdfs/ are skipped (source-pdfs are pre-render inputs).
const ASSET_EXTENSIONS = ['.html', '.pdf', '.json', '.png', '.svg', '.jpg', '.jpeg'];
// Size-bounded LRU of served asset bytes, keyed by blob SHA (immutable per push).
// Cache invalidation is implicit: a changed asset gets a new SHA on re-sync.
const ASSET_CACHE_MAX_BYTES = parseInt(process.env.ASSET_CACHE_MAX_BYTES || String(64 * 1024 * 1024), 10);
const _assetBytesCache = new Map(); // sha -> Buffer (insertion order = LRU order)
let _assetBytesCacheTotal = 0;

// Persistent index cache — survives restarts, avoids re-indexing unchanged documents
const INDEX_CACHE_DIR = process.env.INDEX_CACHE_DIR || path.join(__dirname, '..', 'data');
const INDEX_CACHE_FILE = path.join(INDEX_CACHE_DIR, 'document-index-cache.json');

/**
 * Compute a content hash for a document (used to detect changes).
 */
function contentHash(content) {
    return crypto.createHash('sha256').update(content).digest('hex').substring(0, 16);
}

// Lifecycle status values from doc frontmatter. Anything in HIDDEN_STATUSES is
// removed from normal surfaces (site index, default chat context, compiled
// collections) but stays loaded and directly searchable. `legacy` is NOT hidden
// — legacy carry-forward docs still appear (grouped) until reconciled.
const HIDDEN_STATUSES = new Set(['superseded', 'retired', 'deprecated', 'archived']);

function normalizeStatus(value) {
    if (typeof value !== 'string') return null;
    const v = value.trim().toLowerCase();
    return v || null;
}

/**
 * Normalize a frontmatter `collections` value into [{ code, category?, order? }].
 * Accepts a bare string, an array of strings, or an array of objects. A bare
 * string ⇒ { code }.
 */
function normalizeCollections(value) {
    if (!value) return [];
    const arr = Array.isArray(value) ? value : [value];
    const out = [];
    for (const item of arr) {
        if (typeof item === 'string') {
            const code = item.trim();
            if (code) out.push({ code });
        } else if (item && typeof item === 'object' && item.code != null) {
            const code = String(item.code).trim();
            if (!code) continue;
            const entry = { code };
            if (item.category != null && String(item.category).trim()) entry.category = String(item.category).trim();
            if (item.order != null && !Number.isNaN(Number(item.order))) entry.order = Number(item.order);
            out.push(entry);
        }
    }
    return out;
}

/**
 * Normalize the frontmatter `authority` key (the knowledge-stratum marker). Only
 * lowercased strings; 'practice-wisdom' is the sanctioned value for knowledge
 * catalogs. Absent ⇒ null (treated as binding policy stratum).
 */
function normalizeAuthority(value) {
    if (typeof value !== 'string') return null;
    const v = value.trim().toLowerCase();
    return v || null;
}

/**
 * Normalize the frontmatter `contributors` key into a string[] (attribution for
 * practice-wisdom entries — surfaced on "who says so?" requests, never invented).
 */
function normalizeContributors(value) {
    if (!value) return [];
    const arr = Array.isArray(value) ? value : [value];
    return arr
        .map((c) => (c == null ? '' : String(c).trim()))
        .filter(Boolean);
}

// Citation strata (roadmap §2). Every retrieved doc carries one so the answer
// model can cite with explicit authority and subordinate wisdom to policy:
//   policy   — binding policy/regulation           → [policy: …]
//   playbook — operational rule                     → [playbook: …]
//   knowledge— attributed practice wisdom           → [knowledge: <topic>]
const KNOWLEDGE_CATALOGS_PREFIX = 'knowledge-catalogs/';
const PRACTICE_WISDOM_AUTHORITY = 'practice-wisdom';

/**
 * Derive a doc's citation stratum from its path + `authority`. Knowledge-catalog
 * entries (or anything explicitly tagged practice-wisdom) are 'knowledge';
 * playbook/cookbook assets are 'playbook'; everything else is binding 'policy'.
 */
function deriveStratum(filePath, authority) {
    const p = String(filePath || '').toLowerCase();
    if (authority === PRACTICE_WISDOM_AUTHORITY || p.startsWith(KNOWLEDGE_CATALOGS_PREFIX)) {
        return 'knowledge';
    }
    if (p.startsWith('cookbook/') || p.includes('/cookbook/') || p.includes('playbook')) {
        return 'playbook';
    }
    return 'policy';
}

/**
 * Surfaceable predicate: a doc is hidden from normal surfaces when it is
 * explicitly unlisted (`listed: false`) or its lifecycle status is one of the
 * hidden states. Used by the site index, default chat context, and compiled
 * collections. Hidden docs remain loaded (and directly searchable).
 *
 * Practice-wisdom (knowledge-catalog) entries carry a stricter gate: they only
 * surface when fully activated — `authority: practice-wisdom` AND `status:
 * active`. Draft/reviewed knowledge stays loaded and directly searchable but is
 * kept out of default retrieval, exactly as unlisted/superseded docs are.
 */
function isSurfaceable(doc) {
    if (!doc) return false;
    if (doc.listed === false) return false;
    if (doc.status && HIDDEN_STATUSES.has(doc.status)) return false;
    if (doc.stratum === 'knowledge') {
        if (doc.authority !== PRACTICE_WISDOM_AUTHORITY) return false;
        if (doc.status !== 'active') return false;
    }
    return true;
}

/**
 * Load the persistent index cache from disk.
 */
function loadIndexCache() {
    try {
        if (fs.existsSync(INDEX_CACHE_FILE)) {
            const data = JSON.parse(fs.readFileSync(INDEX_CACHE_FILE, 'utf-8'));
            console.log(`[KNOWBASE] Loaded index cache with ${Object.keys(data).length} entries`);
            return data;
        }
    } catch (err) {
        console.warn(`[KNOWBASE] Failed to load index cache: ${err.message}`);
    }
    return {};
}

/**
 * Save the document index to the persistent cache on disk.
 */
function saveIndexCache() {
    try {
        if (!fs.existsSync(INDEX_CACHE_DIR)) {
            fs.mkdirSync(INDEX_CACHE_DIR, { recursive: true });
        }
        fs.writeFileSync(INDEX_CACHE_FILE, JSON.stringify(_documentIndex, null, 2));
        console.log(`[KNOWBASE] Saved index cache (${Object.keys(_documentIndex).length} entries)`);
    } catch (err) {
        console.warn(`[KNOWBASE] Failed to save index cache: ${err.message}`);
    }
}

// Outcome of the last sync. `complete` is false until every markdown file in the
// tree has loaded; anything that treats "not in the cache" as "deleted from the
// knowbase" must check it first (see knowbase-sync.js).
let _syncStatus = { complete: false, expected: 0, loaded: 0, missing: [], stale: [], completedAt: null };
let _inFlightSync = null;
let _syncQueued = false;
let _retryTimer = null;
const RETRY_INCOMPLETE_MS = 2 * 60 * 1000;

function getSyncStatus() {
    return _syncStatus;
}

/**
 * Sync the knowbase. Only one sync runs at a time: a call made while one is
 * running (a second push, say) gets one more pass after it, so the newest
 * commit is always picked up without two syncs competing.
 */
function syncKnowbase() {
    if (_inFlightSync) {
        _syncQueued = true;
        return _inFlightSync;
    }
    _inFlightSync = (async () => {
        try {
            do {
                _syncQueued = false;
                await runKnowbaseSync();
            } while (_syncQueued);
        } catch (err) {
            // Nothing was swapped in, so the previous documents keep serving.
            scheduleIncompleteRetry();
            throw err;
        } finally {
            _inFlightSync = null;
        }
    })();
    return _inFlightSync;
}

// Files that failed to load are tried again shortly. Unchanged files are reused
// by blob SHA, so the retry only requests what is missing.
function scheduleIncompleteRetry() {
    if (_retryTimer) return;
    _retryTimer = setTimeout(() => {
        _retryTimer = null;
        syncKnowbase().catch((err) => {
            console.error('[KNOWBASE] Retry sync failed:', err.message);
        });
    }, RETRY_INCOMPLETE_MS);
    if (_retryTimer.unref) _retryTimer.unref();
}

/**
 * Recursively fetch the repo tree and load all .md files into memory.
 */
async function runKnowbaseSync() {
    console.log(`[KNOWBASE] Fetching from GitHub: ${REPO_OWNER}/${REPO_NAME} (${KNOWBASE_BRANCH})`);

    // Get the full repo tree recursively in one API call
    const tree = await githubFetch(`/repos/${REPO_OWNER}/${REPO_NAME}/git/trees/${KNOWBASE_BRANCH}?recursive=1`);

    // Build the new cache beside the live one and swap it in when done, so the
    // site never serves a half-loaded manual.
    const previousCache = _documentCache;
    const nextCache = {};
    const missing = [];
    const stale = [];
    _rootReadme = null;

    // Index non-markdown assets (metadata only) from the same tree. The route
    // serves bytes on demand; we only keep path -> { sha, size, ext } here.
    _assetIndex = {};
    for (const item of tree.tree) {
        if (item.type !== 'blob') continue;
        if (isSkippableAssetPath(item.path)) continue;
        const ext = path.extname(item.path).toLowerCase();
        if (!ASSET_EXTENSIONS.includes(ext)) continue;
        _assetIndex[item.path] = { sha: item.sha, size: item.size || 0, ext };
    }
    console.log(`[KNOWBASE] Indexed ${Object.keys(_assetIndex).length} servable assets (${ASSET_EXTENSIONS.join(', ')})`);

    // Filter for .md files, skip README.md, hidden dirs, node_modules, source-pdfs
    const mdFiles = tree.tree.filter(item => {
        if (item.type !== 'blob') return false;
        if (!item.path.endsWith('.md')) return false;
        if (path.basename(item.path) === 'README.md') return false;

        const parts = item.path.split('/');
        for (const part of parts) {
            if (part.startsWith('.') || part === 'node_modules' || part === 'source-pdfs') {
                return false;
            }
        }
        return true;
    });

    console.log(`[KNOWBASE] Found ${mdFiles.length} documents, fetching content...`);

    // Fetch all file contents in parallel
    const fetchPromises = mdFiles.map(async (file) => {
        const previous = previousCache[file.path];
        if (previous && previous.blobSha === file.sha) {
            nextCache[file.path] = previous;
            return;
        }
        try {
            const blob = await githubFetch(`/repos/${REPO_OWNER}/${REPO_NAME}/git/blobs/${file.sha}`);
            const raw = Buffer.from(blob.content, 'base64').toString('utf-8');

            // Parse optional YAML frontmatter. `access` controls who may view the
            // document on the human-facing surfaces (default-restrictive = staff,
            // resolved in normalizeAccess). The frontmatter is stripped from the
            // served/indexed body so it never appears in rendered docs or chat.
            let content = raw;
            let access;
            let manualGroup = null;
            let frontTitle = null;
            let status = null;
            let listed = true;
            let collections = [];
            // CQI / governance metadata carried in frontmatter (review cycle,
            // ownership, reconciliation state). Stored verbatim so downstream
            // surfaces (policy manual, collections) can display it.
            let review = null;
            let reconciliation = null;
            // Knowledge-stratum metadata (practice wisdom). `authority` marks the
            // stratum; `topic` is the citation slug (`[knowledge: <topic>]`);
            // `contributors` is the attribution surfaced on "who says so?".
            let authority = null;
            let topic = null;
            let contributors = [];
            try {
                const parsed = matter(raw);
                content = parsed.content;
                access = parsed.data && parsed.data.access;
                manualGroup = (parsed.data && parsed.data.manualGroup) || null;
                frontTitle = (parsed.data && parsed.data.title) || null;
                status = normalizeStatus(parsed.data && parsed.data.status);
                listed = !(parsed.data && parsed.data.listed === false);
                collections = normalizeCollections(parsed.data && parsed.data.collections);
                review = (parsed.data && parsed.data.review) || null;
                reconciliation = (parsed.data && parsed.data.reconciliation) || null;
                authority = normalizeAuthority(parsed.data && parsed.data.authority);
                topic = (parsed.data && parsed.data.topic) ? String(parsed.data.topic).trim() : null;
                contributors = normalizeContributors(parsed.data && parsed.data.contributors);
            } catch (parseErr) {
                console.warn(`[KNOWBASE] Frontmatter parse failed for ${file.path}: ${parseErr.message}`);
                content = raw;
            }

            const topDir = file.path.split('/')[0];
            const category = categorize(topDir, file.path);
            const stratum = deriveStratum(file.path, authority);

            nextCache[file.path] = {
                blobSha: file.sha,
                content,
                access: normalizeAccess(access),
                manualGroup,
                frontTitle,
                status,
                listed,
                collections,
                review,
                reconciliation,
                authority,
                topic,
                contributors,
                stratum,
                lastModified: new Date().toISOString(),
                sizeBytes: Buffer.byteLength(content, 'utf-8'),
                category
            };
        } catch (err) {
            // Keep serving the last good copy rather than dropping the document.
            if (previous) {
                nextCache[file.path] = previous;
                stale.push(file.path);
            } else {
                missing.push(file.path);
            }
            console.warn(`[KNOWBASE] Failed to fetch ${file.path}: ${err.message}`);
        }
    });

    await Promise.all(fetchPromises);
    _documentCache = nextCache;
    _syncStatus = {
        complete: missing.length === 0 && stale.length === 0,
        expected: mdFiles.length,
        loaded: Object.keys(nextCache).length,
        missing,
        stale,
        completedAt: new Date().toISOString()
    };
    if (!_syncStatus.complete) {
        console.error(`[KNOWBASE] INCOMPLETE SYNC: ${missing.length} documents missing, ${stale.length} serving an older copy, of ${mdFiles.length}. Retrying in ${RETRY_INCOMPLETE_MS / 1000}s.`);
        scheduleIncompleteRetry();
    }

    // Load root README for /public/documents/about rendering.
    const readmeFile = tree.tree.find(item => item.type === 'blob' && item.path === 'README.md');
    if (readmeFile) {
        try {
            const blob = await githubFetch(`/repos/${REPO_OWNER}/${REPO_NAME}/git/blobs/${readmeFile.sha}`);
            const content = Buffer.from(blob.content, 'base64').toString('utf-8');
            _rootReadme = {
                content,
                lastModified: new Date().toISOString(),
                sizeBytes: Buffer.byteLength(content, 'utf-8'),
                path: readmeFile.path
            };
            console.log('[KNOWBASE] Loaded root README for About page');
        } catch (err) {
            console.warn(`[KNOWBASE] Failed to fetch root README.md: ${err.message}`);
        }
    }

    // Load static HTML pages from static-pages/ directory
    _staticPages = {};
    const htmlFiles = tree.tree.filter(item => {
        if (item.type !== 'blob') return false;
        if (!item.path.endsWith('.html')) return false;
        // Only load from the static-pages/ directory
        return item.path.startsWith('static-pages/');
    });

    if (htmlFiles.length > 0) {
        console.log(`[KNOWBASE] Found ${htmlFiles.length} static HTML pages, fetching...`);
        const htmlPromises = htmlFiles.map(async (file) => {
            try {
                const blob = await githubFetch(`/repos/${REPO_OWNER}/${REPO_NAME}/git/blobs/${file.sha}`);
                const content = Buffer.from(blob.content, 'base64').toString('utf-8');
                const pageName = path.basename(file.path, '.html');

                _staticPages[pageName] = {
                    content,
                    lastModified: new Date().toISOString(),
                    sizeBytes: Buffer.byteLength(content, 'utf-8'),
                    path: file.path
                };
            } catch (err) {
                console.warn(`[KNOWBASE] Failed to fetch static page ${file.path}: ${err.message}`);
            }
        });
        await Promise.all(htmlPromises);
        console.log(`[KNOWBASE] Loaded ${Object.keys(_staticPages).length} static pages: ${Object.keys(_staticPages).join(', ')}`);
    }

    // Load manifest if it exists, and build the document index
    await loadManifest(tree);
    await loadReviewManifests(tree);
    await loadCollectionsRegistry(tree);
    buildDocumentIndex();
    _lastRefresh = Date.now();

    const categories = getCategorySummary();
    console.log(`[KNOWBASE] Loaded ${Object.keys(_documentCache).length} documents into cache`);
    for (const [cat, count] of Object.entries(categories)) {
        console.log(`[KNOWBASE]   ${cat}: ${count} documents`);
    }
    const access = getAccessSummary();
    console.log(`[KNOWBASE] Access tiers — public: ${access.public}, reviewer: ${access.reviewer}, staff: ${access.staff} (untagged defaults to staff)`);
    if (_manifest) {
        console.log(`[KNOWBASE] Document manifest loaded with ${Object.keys(_manifest).filter(k => k !== '_comment').length} evaluation types`);
    } else {
        console.log('[KNOWBASE] No document-manifest.json found (chat will use all docs, evaluations will use all docs)');
    }
    const reviewIds = Object.keys(_reviewManifests);
    if (reviewIds.length) {
        console.log(`[KNOWBASE] Loaded ${reviewIds.length} review manifest(s): ${reviewIds.map((id) => `${id} (${(_reviewManifests[id].items || []).length} items)`).join(', ')}`);
    } else {
        console.log(`[KNOWBASE] No review manifests found (files ending in ${REVIEW_MANIFEST_SUFFIX}); /review/:reviewId portals will be unavailable`);
    }
    if (_collectionsRegistry && Array.isArray(_collectionsRegistry.collections)) {
        console.log(`[KNOWBASE] Collections registry loaded with ${_collectionsRegistry.collections.length} collections`);
    } else {
        console.log(`[KNOWBASE] No collections registry found at ${COLLECTIONS_REGISTRY_PATH} (/collections will be empty)`);
    }

    // Sync with compliance document registry (Phase 6)
    // Runs in background — doesn't block the sync response
    try {
        const { syncComplianceRegistry } = require('./knowbase-sync');
        syncComplianceRegistry().catch(err => {
            console.error('[KNOWBASE] Compliance registry sync failed:', err.message);
        });
    } catch (err) {
        // knowbase-sync may not be available if db isn't configured yet
        console.warn('[KNOWBASE] Compliance registry sync not available:', err.message);
    }
}

/**
 * Load the optional document-manifest.json from the repo tree.
 */
async function loadManifest(tree) {
    const manifestFile = tree.tree.find(item => item.path === 'document-manifest.json');
    if (manifestFile) {
        try {
            const blob = await githubFetch(`/repos/${REPO_OWNER}/${REPO_NAME}/git/blobs/${manifestFile.sha}`);
            const content = Buffer.from(blob.content, 'base64').toString('utf-8');
            _manifest = JSON.parse(content);
        } catch (err) {
            console.warn('[KNOWBASE] Failed to parse document-manifest.json:', err.message);
            _manifest = null;
        }
    } else {
        _manifest = null;
    }
}

// Derive a stable reviewId for a manifest: its own `reviewId` if declared, else
// a slug from the containing folder with common suffixes trimmed (so
// ".../fy26-sscc-joint-monitoring/..." -> "fy26-sscc"). Always lowercased.
function reviewIdForManifest(filePath, manifest) {
    if (manifest && typeof manifest.reviewId === 'string' && manifest.reviewId.trim()) {
        return manifest.reviewId.trim().toLowerCase();
    }
    const parts = String(filePath || '').split('/').filter(Boolean);
    const folder = parts.length >= 2 ? parts[parts.length - 2] : (parts[0] || 'review');
    return folder
        .replace(/-joint-monitoring$|-monitoring$|-desk-review$|-review$/i, '')
        .toLowerCase();
}

/**
 * Discover, fetch, and cache every review manifest in the repo tree. A review
 * manifest is any blob whose filename ends with "-document-manifest.json"
 * (this excludes the root AI-retrieval "document-manifest.json", which has no
 * prefix). Each is keyed by its reviewId. Cached in memory and exposed via
 * getReviewManifest()/listReviews() (and getDeskReviewManifest() for the legacy
 * FY-26 caller).
 */
async function loadReviewManifests(tree) {
    _reviewManifests = {};
    const files = tree.tree.filter(
        (item) => item.type === 'blob' &&
            item.path.toLowerCase().endsWith(REVIEW_MANIFEST_SUFFIX)
    );
    await Promise.all(files.map(async (file) => {
        try {
            const blob = await githubFetch(`/repos/${REPO_OWNER}/${REPO_NAME}/git/blobs/${file.sha}`);
            const content = Buffer.from(blob.content, 'base64').toString('utf-8');
            const parsed = JSON.parse(content);
            const id = reviewIdForManifest(file.path, parsed);
            // Stamp source path + resolved id so consumers can introspect.
            parsed._sourcePath = file.path;
            parsed.reviewId = id;
            _reviewManifests[id] = parsed;
        } catch (err) {
            console.warn(`[KNOWBASE] Failed to parse review manifest ${file.path}: ${err.message}`);
        }
    }));
}

/**
 * Get a review manifest by id (case-insensitive), or null if not loaded.
 */
function getReviewManifest(reviewId) {
    if (!reviewId) return null;
    return _reviewManifests[String(reviewId).trim().toLowerCase()] || null;
}

/**
 * List available reviews: [{ reviewId, title, itemCount, sourcePath }].
 */
function listReviews() {
    return Object.entries(_reviewManifests).map(([reviewId, m]) => ({
        reviewId,
        title: (m && m.title) || reviewId,
        itemCount: m && Array.isArray(m.items) ? m.items.length : 0,
        sourcePath: (m && m._sourcePath) || null
    }));
}

/**
 * Get the FY-26 SSCC desk-review manifest (or null). Back-compat shim over the
 * generalized review-manifest cache.
 */
function getDeskReviewManifest() {
    return getReviewManifest(LEGACY_DESK_REVIEW_ID);
}

/**
 * Load the collections registry from the repo tree. Cached in memory and exposed
 * via getCollectionsRegistry() for the /collections routes.
 */
async function loadCollectionsRegistry(tree) {
    const file = tree.tree.find(
        (item) => item.type === 'blob' && item.path === COLLECTIONS_REGISTRY_PATH
    );
    if (!file) {
        _collectionsRegistry = null;
        return;
    }
    try {
        const blob = await githubFetch(`/repos/${REPO_OWNER}/${REPO_NAME}/git/blobs/${file.sha}`);
        const content = Buffer.from(blob.content, 'base64').toString('utf-8');
        _collectionsRegistry = JSON.parse(content);
    } catch (err) {
        console.warn('[KNOWBASE] Failed to parse collections registry:', err.message);
        _collectionsRegistry = null;
    }
}

/**
 * Get the collections registry (or null if not loaded).
 */
function getCollectionsRegistry() {
    return _collectionsRegistry;
}

/**
 * Derive a human-readable category from the file path.
 */
function categorize(topDir, relativePath) {
    const lower = topDir.toLowerCase();
    if (lower.includes('knowledge')) return 'knowledge';
    if (lower.includes('polic') || lower.includes('procedure')) return 'policy';
    if (lower.includes('regulat') || lower.includes('reference')) return 'regulatory';
    if (lower.includes('model') || lower.includes('framework')) return 'treatment-model';
    if (lower.includes('guide') || lower.includes('ai-dev')) return 'guide';
    if (lower.includes('template') || lower.includes('form')) return 'template';
    if (lower.includes('training')) return 'training';
    return 'general';
}

/**
 * Build an index entry for a single document by extracting structured metadata
 * from its markdown content. This runs during sync and powers the two-pass
 * retrieval in chat.
 */
function indexDocument(docPath, doc) {
    const content = doc.content;

    // Extract markdown headings
    const headings = [];
    const headingRegex = /^#{1,4}\s+(.+)$/gm;
    let match;
    while ((match = headingRegex.exec(content)) !== null) {
        headings.push(match[1].trim());
    }

    // Extract the first meaningful paragraph as a summary
    const paragraphs = content
        .replace(/^#{1,6}\s+.+$/gm, '') // strip headings
        .split(/\n{2,}/)
        .map(p => p.trim())
        .filter(p => p.length > 30 && !p.startsWith('|') && !p.startsWith('-'));
    const summary = paragraphs[0]
        ? paragraphs[0].replace(/\n/g, ' ').substring(0, 300)
        : '';

    // Extract regulation references — comprehensive Texas child welfare patterns
    const regulations = [];
    const regPatterns = [
        // TAC (Texas Administrative Code) — multiple formats
        /TAC\s*§?\s*\d+\.\d+/gi,
        /(?:26\s+)?TAC\s+(?:Chapter\s+)?\d+/gi,
        /Texas\s+Administrative\s+Code\s+(?:Chapter\s+)?\d+/gi,
        /§\s*\d+\.\d+/g,
        // DFPS — broad matching for compound phrases
        /DFPS\s+(?:Minimum\s+Standards?|rules?|policy|standards?|handbook|manual)\b/gi,
        /DFPS\s+\w+/gi,
        // HHSC / HHS
        /HHSC\s+(?:rules?|standards?|requirements?|policy|minimum\s+standards?)\b/gi,
        /HHSC/g,
        // Minimum Standards (standalone or with qualifiers)
        /Minimum\s+Standards?\s+(?:for\s+)?(?:RCC|CPA|GRO|Child[- ]?Placing|Residential|General)/gi,
        /Minimum\s+Standards?\s+§?\s*\d+/gi,
        // RCC — broader matching
        /RCC\s+(?:contract|section|requirement|standard|rule|minimum\s+standard)/gi,
        /RCC\s+§?\s*\d+/gi,
        // T3C — broader matching
        /T3C\s+(?:Blueprint|contract|requirement|standard|guideline|scope\s+of\s+work)/gi,
        // Texas codes
        /Texas\s+Family\s+Code\s+§?\s*[\d.]+/gi,
        /Texas\s+Health\s+(?:and|&)\s+Safety\s+Code\s+§?\s*[\d.]+/gi,
        /Texas\s+Human\s+Resources\s+Code\s+§?\s*[\d.]+/gi,
        /Texas\s+Family\s+Code/gi,
        // Federal references
        /Title\s+IV-[BE]/gi,
        /ICPC/g,
        /ICWA/g,
        /MEPA/g,
        // Common assessment/system acronyms
        /CANS/g,
        /ISP/g,
        /FSFN/g,
        /IMPACT/g,
        /CLASS/g
    ];
    for (const pattern of regPatterns) {
        let m;
        while ((m = pattern.exec(content)) !== null) {
            const ref = m[0].trim();
            if (!regulations.includes(ref)) regulations.push(ref);
        }
    }

    // Extract service package references
    const packages = [];
    const packagePatterns = [
        { pattern: /IDD|Autism|intellectual\s+disabilit/gi, name: 'IDD/Autism' },
        { pattern: /Mental\s+Health|MH\s+package/gi, name: 'Mental Health' },
        { pattern: /Kinship/gi, name: 'Kinship' },
        { pattern: /SIL|Supervised\s+Independent\s+Living/gi, name: 'SIL' },
        { pattern: /HCS|Home\s+and\s+Community/gi, name: 'HCS' },
        { pattern: /STAR\s+Health/gi, name: 'STAR Health' },
        { pattern: /T3C/gi, name: 'T3C' },
        { pattern: /FFCC|Foster\s+Family/gi, name: 'Foster Family' },
        { pattern: /PAL|Preparation\s+for\s+Adult\s+Living/gi, name: 'PAL' },
        { pattern: /FBSS|Family[- ]Based\s+Safety/gi, name: 'FBSS' },
        { pattern: /CPS/gi, name: 'CPS' }
    ];
    for (const { pattern, name } of packagePatterns) {
        if (pattern.test(content) && !packages.includes(name)) {
            packages.push(name);
        }
    }

    // Extract key topics from headings and content
    const topicPatterns = [
        /discharge|transition/gi, /intake|admission|placement/gi,
        /medication|prescription|OTC|psychotropic/gi, /assessment|evaluation|CANS/gi,
        /training|orientation/gi, /supervision|monitoring/gi,
        /incident|reporting|abuse|neglect/gi, /contact|visitation|family/gi,
        /case\s*management|case\s*plan/gi, /medical|health|dental/gi,
        /education|school/gi, /behavior|crisis|restraint/gi,
        /documentation|record|file/gi, /background\s*check|clearance/gi,
        /staffing|personnel|employee/gi, /rights|grievance|complaint/gi,
        /safety|emergency|evacuation/gi, /nutrition|meal|diet/gi,
        /transportation/gi, /clothing|allowance|personal/gi,
        /court|legal|hearing/gi, /permanency|adoption|reunification/gi,
        /ISP|service\s*plan|treatment\s*plan/gi,
        /foster\s*(?:parent|home|care)/gi, /respite/gi,
        // Regulatory/compliance-specific topics
        /licens/gi, /minimum\s*standard/gi, /compliance|audit|review/gi,
        /contract\s*(?:requirement|obligation|provision)/gi,
        /corrective\s*action/gi, /deficiency|violation|finding/gi,
        /renewal|expiration/gi, /notification|reporting\s*requirement/gi,
        /consent|authorization/gi, /confidential/gi,
        /investigation/gi, /screening/gi
    ];

    const topics = [];
    for (const pattern of topicPatterns) {
        if (pattern.test(content)) {
            // Use the first match as the topic label
            pattern.lastIndex = 0;
            const m = pattern.exec(content);
            if (m) {
                const topic = m[0].toLowerCase().trim();
                if (!topics.includes(topic)) topics.push(topic);
            }
        }
    }

    return {
        summary,
        headings: headings.slice(0, 15), // cap at 15 to keep index compact
        topics,
        regulations: regulations.slice(0, 30),
        packages,
        tokenEstimate: Math.ceil(content.length / 4),
        category: doc.category,
        contentHash: contentHash(content)
    };
}

/**
 * Build the document index for all cached documents.
 * Uses a persistent cache on disk — only re-indexes documents whose content has changed.
 * Regulatory/external docs that don't change get indexed once and cached indefinitely.
 *
 * @param {boolean} forceReindex - If true, ignore cache and re-index everything
 * @returns {{ total: number, reused: number, reindexed: number, changed: string[] }}
 */
function buildDocumentIndex(forceReindex = false) {
    const cachedIndex = forceReindex ? {} : loadIndexCache();
    const newIndex = {};
    let reused = 0;
    let reindexed = 0;
    const changed = [];

    for (const [docPath, doc] of Object.entries(_documentCache)) {
        const hash = contentHash(doc.content);
        const cached = cachedIndex[docPath];

        if (cached && cached.contentHash === hash) {
            // Content unchanged — reuse cached index entry
            newIndex[docPath] = cached;
            reused++;
        } else {
            // New or changed document — index it
            newIndex[docPath] = indexDocument(docPath, doc);
            reindexed++;
            changed.push(docPath);
        }
    }

    _documentIndex = newIndex;
    const total = Object.keys(newIndex).length;
    console.log(`[KNOWBASE] Document index: ${reused} cached, ${reindexed} re-indexed (${total} total)`);
    if (changed.length > 0) {
        console.log(`[KNOWBASE] Changed documents: ${changed.join(', ')}`);
    }

    // Persist to disk for next startup
    saveIndexCache();

    return { total, reused, reindexed, changed };
}

/**
 * Get the document index.
 */
function getDocumentIndex() {
    return _documentIndex;
}

/**
 * Get the manifest (if it exists in the knowbase).
 */
function getManifest() {
    return _manifest;
}

/**
 * Get a single document by its relative path.
 */
function getDocument(relativePath) {
    return _documentCache[relativePath] || null;
}

/**
 * URL-safe slug for a document path — basename without extension, lowercased,
 * with non-alphanumerics collapsed to single hyphens. Deterministic:
 *   "temporary-reference/.../SSCC-variance-matrix.md" -> "sscc-variance-matrix"
 */
function pathToSlug(docPath) {
    const basename = String(docPath || '').split('/').pop().replace(/\.md$/i, '');
    return basename
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
}

/**
 * Resolve a loaded markdown document by EITHER its exact repo-relative path or
 * its slug. Direct addressing works for ANY loaded .md regardless of `listed`
 * or `status` — segregation (CLAUDE.md §9) governs listings/nav/default
 * retrieval, not direct slug/path retrieval. Slug collisions resolve
 * deterministically (shortest path, then lexical) so a given slug is stable.
 *
 * @param {string} idOrPath - a slug, a repo path, or a repo path without `.md`
 * @returns {{ path: string, doc: object }|null}
 */
function findDocBySlugOrPath(idOrPath) {
    if (!idOrPath) return null;
    let id = String(idOrPath).trim();
    try { id = decodeURIComponent(id); } catch (_e) { /* keep raw on bad encoding */ }
    id = id.replace(/^\.?\//, '').replace(/^\/+/, '');
    if (!id) return null;

    // 1) Exact repo path (with or without the .md extension).
    if (_documentCache[id]) return { path: id, doc: _documentCache[id] };
    if (!/\.md$/i.test(id) && _documentCache[`${id}.md`]) {
        return { path: `${id}.md`, doc: _documentCache[`${id}.md`] };
    }

    // 2) Slug match across all loaded docs (deterministic on collision).
    const want = pathToSlug(id);
    if (!want) return null;
    const matches = Object.keys(_documentCache)
        .filter((p) => pathToSlug(p) === want)
        .sort((a, b) => a.length - b.length || a.localeCompare(b));
    return matches.length ? { path: matches[0], doc: _documentCache[matches[0]] } : null;
}

/**
 * Get all documents matching a directory prefix.
 */
function getDocumentsByPath(pathPrefix) {
    const results = {};
    for (const [key, value] of Object.entries(_documentCache)) {
        if (key.startsWith(pathPrefix)) {
            results[key] = value;
        }
    }
    return results;
}

/**
 * Get all documents matching a category.
 */
function getDocumentsByCategory(category) {
    const results = {};
    for (const [key, value] of Object.entries(_documentCache)) {
        if (value.category === category) {
            results[key] = value;
        }
    }
    return results;
}

/**
 * Whether a repo path should be skipped when indexing servable assets:
 * dot-dirs, node_modules/, source-pdfs/ (pre-render inputs), and README.md.
 * generated-pdf/ is intentionally NOT skipped.
 */
function isSkippableAssetPath(repoPath) {
    if (path.basename(repoPath) === 'README.md') return true;
    for (const part of String(repoPath).split('/')) {
        if (part.startsWith('.') || part === 'node_modules' || part === 'source-pdfs') {
            return true;
        }
    }
    return false;
}

/**
 * Look up an indexed asset by its repo-relative path.
 * @returns {{ sha: string, size: number, ext: string }|null}
 */
function getAsset(repoPath) {
    if (!repoPath) return null;
    return _assetIndex[repoPath] || null;
}

/**
 * The full asset index (repoPath -> { sha, size, ext }). Metadata only.
 */
function getAssetIndex() {
    return _assetIndex;
}

// Evict least-recently-used entries until the byte cache is within its cap.
function _trimAssetBytesCache() {
    while (_assetBytesCacheTotal > ASSET_CACHE_MAX_BYTES && _assetBytesCache.size > 0) {
        const oldestSha = _assetBytesCache.keys().next().value;
        const buf = _assetBytesCache.get(oldestSha);
        _assetBytesCache.delete(oldestSha);
        _assetBytesCacheTotal -= buf ? buf.length : 0;
    }
}

/**
 * Fetch the raw bytes for an indexed asset, pinned to the SHA captured on the
 * last sync. Served bytes are memoized in a size-bounded, SHA-keyed LRU; because
 * a changed asset gets a new SHA on re-sync, stale bytes are never served.
 *
 * @param {string} repoPath - repo-relative path of an indexed asset
 * @returns {Promise<{ buffer: Buffer, ext: string, sha: string, size: number }|null>}
 */
async function fetchAssetBytes(repoPath) {
    const entry = getAsset(repoPath);
    if (!entry) return null;

    const cached = _assetBytesCache.get(entry.sha);
    if (cached) {
        // Mark as most-recently-used.
        _assetBytesCache.delete(entry.sha);
        _assetBytesCache.set(entry.sha, cached);
        return { buffer: cached, ext: entry.ext, sha: entry.sha, size: cached.length };
    }

    // Blob API returns base64 content for any file type (binary-safe).
    const blob = await githubFetch(`/repos/${REPO_OWNER}/${REPO_NAME}/git/blobs/${entry.sha}`);
    const buffer = Buffer.from(blob.content, blob.encoding === 'base64' ? 'base64' : 'utf-8');

    // Only cache reasonably-sized assets; very large blobs stream through without
    // evicting the whole cache.
    if (buffer.length <= ASSET_CACHE_MAX_BYTES) {
        _assetBytesCache.set(entry.sha, buffer);
        _assetBytesCacheTotal += buffer.length;
        _trimAssetBytesCache();
    }

    return { buffer, ext: entry.ext, sha: entry.sha, size: buffer.length };
}

/**
 * Get all cached documents.
 */
function getAllDocuments() {
    return _documentCache;
}

/**
 * Get only documents whose access tier is `public`. Used to scope the public
 * (ungated) chat console so it cannot be used to extract gated content.
 */
function getPublicDocuments() {
    const results = {};
    for (const [key, value] of Object.entries(_documentCache)) {
        if (normalizeAccess(value.access) === 'public') {
            results[key] = value;
        }
    }
    return results;
}

/**
 * Count documents per access tier (public/reviewer/staff).
 */
function getAccessSummary() {
    const summary = { public: 0, reviewer: 0, staff: 0 };
    for (const doc of Object.values(_documentCache)) {
        const tier = normalizeAccess(doc.access);
        summary[tier] = (summary[tier] || 0) + 1;
    }
    return summary;
}

/**
 * Get root knowbase README markdown for About rendering.
 */
function getKnowbaseReadme() {
    return _rootReadme;
}

/**
 * Get a count of documents per category.
 */
function getCategorySummary() {
    const summary = {};
    for (const doc of Object.values(_documentCache)) {
        summary[doc.category] = (summary[doc.category] || 0) + 1;
    }
    return summary;
}

/**
 * Refresh if stale. Called before evaluations and chat.
 */
async function refreshIfStale() {
    if (Date.now() - _lastRefresh > REFRESH_INTERVAL_MS) {
        console.log('[KNOWBASE] Cache stale, refreshing...');
        await syncKnowbase();

        // Keep the cookbook mirror aligned with the same interval refresh that
        // the document cache uses, so startup/webhook/interval all yield the same
        // surface. Non-fatal: a cookbook failure must not fail the doc refresh.
        // Lazily required to avoid a load-time cycle.
        try {
            const cookbook = require('./content-cookbook');
            await cookbook.syncCookbook();
            cookbook.logValidationReport('KNOWBASE');
        } catch (cookbookErr) {
            console.warn('[KNOWBASE] Cookbook refresh failed (serving stale):', cookbookErr.message);
        }
    }
}

/**
 * Build a formatted context string from a set of documents.
 * Used by both chat and evaluations.
 */
function formatDocumentsAsContext(documents, preamble) {
    let context = '';
    if (preamble) {
        context += preamble + '\n\n';
    }

    for (const [docPath, doc] of Object.entries(documents)) {
        const fileName = path.basename(docPath, '.md');
        const stratum = (doc && doc.stratum) || 'policy';
        context += `--- BEGIN DOCUMENT: ${fileName} ---\n`;
        context += `Source: ${docPath}\n`;
        context += `Stratum: ${stratum}\n`;
        context += `Category: ${doc.category}\n`;
        // Practice wisdom is attributed, non-binding guidance. Surface its topic
        // (citation slug) and contributors so the model can cite [knowledge: …]
        // and answer "who says so?" — and remind it this is never a requirement.
        if (stratum === 'knowledge') {
            context += `Authority: practice-wisdom (NON-BINDING guidance — never a requirement; subordinate to policy)\n`;
            context += `Cite as: [knowledge: ${(doc && doc.topic) || fileName}]\n`;
            if (doc && Array.isArray(doc.contributors) && doc.contributors.length) {
                context += `Contributors: ${doc.contributors.join('; ')}\n`;
            }
        }
        context += `\n`;
        context += doc.content;
        context += `\n--- END DOCUMENT: ${fileName} ---\n\n`;
    }

    return context;
}

/**
 * Estimate token count for a set of documents.
 * Rough approximation: 1 token ≈ 4 characters.
 */
function estimateTokens(documents) {
    let totalChars = 0;
    for (const doc of Object.values(documents)) {
        totalChars += doc.content.length;
    }
    return Math.ceil(totalChars / 4);
}

/**
 * Get a static HTML page by name (without .html extension).
 */
function getStaticPage(pageName) {
    return _staticPages[pageName] || null;
}

/**
 * Get all static HTML pages.
 */
function getAllStaticPages() {
    return _staticPages;
}

/**
 * Search documents by keyword (simple text search).
 */
function searchDocuments(keywords) {
    const lowerKeywords = keywords.map(k => k.toLowerCase());
    const results = {};

    for (const [key, value] of Object.entries(_documentCache)) {
        const lowerPath = key.toLowerCase();
        const lowerContent = value.content.toLowerCase();

        const matches = lowerKeywords.some(kw =>
            lowerPath.includes(kw) || lowerContent.includes(kw)
        );

        if (matches) {
            results[key] = value;
        }
    }

    return results;
}

module.exports = {
    syncKnowbase,
    getSyncStatus,
    buildDocumentIndex,
    getManifest,
    getDeskReviewManifest,
    getReviewManifest,
    listReviews,
    getCollectionsRegistry,
    isSurfaceable,
    deriveStratum,
    HIDDEN_STATUSES,
    getDocument,
    pathToSlug,
    findDocBySlugOrPath,
    getDocumentsByPath,
    getDocumentsByCategory,
    getAllDocuments,
    getAsset,
    getAssetIndex,
    fetchAssetBytes,
    getPublicDocuments,
    getAccessSummary,
    getDocumentIndex,
    getKnowbaseReadme,
    getCategorySummary,
    refreshIfStale,
    formatDocumentsAsContext,
    estimateTokens,
    searchDocuments,
    getStaticPage,
    getAllStaticPages
};
