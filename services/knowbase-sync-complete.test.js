// A sync must load every document or say that it did not. Network is mocked.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');

process.env.INDEX_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-index-'));
require.cache[require.resolve('./knowbase-sync')] = {
    id: 'stub', loaded: true, exports: { syncComplianceRegistry: async () => ({ skipped: true }) }
};
const { MAX_CONCURRENT } = require('../utils/github-fetch');
const KB = require('./knowbase-loader');

const N = 300;
let files;
let active = 0;
let peak = 0;
let blobCalls = 0;
let refuse = () => null;

const reply = (status, data, headers = {}) => ({
    ok: status === 200, status,
    headers: { get: (k) => headers[k] || null },
    json: async () => data, text: async () => JSON.stringify(data)
});

global.fetch = async (url) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 1));
    active--;
    if (url.includes('/git/trees/')) {
        return reply(200, { tree: files.map((f) => ({ type: 'blob', path: f.path, sha: f.sha, size: 10 })) });
    }
    blobCalls++;
    const sha = url.split('/').pop();
    const refused = refuse(sha);
    if (refused) return refused;
    return reply(200, { content: Buffer.from(`---\ntitle: T ${sha}\n---\nBody ${sha}`).toString('base64') });
};

test('every document loads, within the concurrency cap, despite transient refusals', async () => {
    files = Array.from({ length: N }, (_, i) => ({ path: `policies-procedures/Policy/Doc ${i}.md`, sha: `s${i}` }));
    const seen = new Set();
    refuse = (sha) => {
        if (Number(sha.slice(1)) % 10 || seen.has(sha)) return null;
        seen.add(sha);
        return reply(403, { message: 'secondary rate limit' });
    };
    await KB.syncKnowbase();
    assert.equal(Object.keys(KB.getAllDocuments()).length, N);
    assert.equal(KB.getSyncStatus().complete, true);
    assert.ok(peak <= MAX_CONCURRENT, `peak ${peak}`);
});

test('an unchanged repo re-sync fetches no document blobs', async () => {
    blobCalls = 0;
    await KB.syncKnowbase();
    assert.equal(blobCalls, 0);
    assert.equal(Object.keys(KB.getAllDocuments()).length, N);
});

test('a lasting failure keeps the old copy, reports what is missing, and recovers', async () => {
    files[0].sha = 's0b';
    files.push({ path: 'policies-procedures/Policy/New.md', sha: 'new' });
    refuse = (sha) => (['s0b', 'new'].includes(sha)
        ? reply(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' }) : null);
    await KB.syncKnowbase();
    const s = KB.getSyncStatus();
    assert.equal(s.complete, false);
    assert.deepEqual(s.missing, ['policies-procedures/Policy/New.md']);
    assert.deepEqual(s.stale, [files[0].path]);
    assert.match(KB.getAllDocuments()[files[0].path].content, /Body s0\b/);

    refuse = () => null;
    await KB.syncKnowbase();
    assert.equal(KB.getSyncStatus().complete, true);
    assert.match(KB.getAllDocuments()[files[0].path].content, /Body s0b/);
});

test('a deleted file leaves the cache, and overlapping syncs pick up the newest tree', async () => {
    const first = KB.syncKnowbase();
    files = files.slice(1);
    await Promise.all([first, KB.syncKnowbase()]);
    assert.equal(Object.keys(KB.getAllDocuments()).length, files.length);
});

test('a sync that cannot read the tree leaves the current documents serving', async () => {
    const before = Object.keys(KB.getAllDocuments()).length;
    const realFetch = global.fetch;
    global.fetch = async () => reply(404, { message: 'Not Found' });
    await assert.rejects(KB.syncKnowbase());
    global.fetch = realFetch;
    assert.equal(Object.keys(KB.getAllDocuments()).length, before);
});
