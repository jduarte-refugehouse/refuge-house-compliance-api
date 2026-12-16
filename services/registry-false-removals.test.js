// False "removed" flags are cleared only for documents present in the knowbase.
const test = require('node:test');
const assert = require('node:assert/strict');

let rows = [];
let closedIds;
const pool = {
    request() {
        const inputs = {};
        return {
            input(k, _t, v) { inputs[k] = v; return this; },
            async query(q) {
                if (q.includes('SELECT r.id AS review_id')) return { recordset: rows };
                if (inputs.reviewId === 99) throw new Error('db error');
                const first = !closedIds.has(inputs.reviewId);
                closedIds.add(inputs.reviewId);
                return { recordset: [{ closed: first ? 1 : 0 }] };
            }
        };
    }
};
const T = () => 't';
require.cache[require.resolve('./db')] = {
    id: 'db', loaded: true,
    exports: { poolPromise: Promise.resolve(pool), sql: { Int: 't', NVarChar: T, MAX: 'max' } }
};
const { restoreFalseRemovals, getRestoreStatus } = require('./registry-false-removals');

test('clears present documents, leaves genuinely removed ones, survives an error', async () => {
    closedIds = new Set();
    rows = [
        { review_id: 1, document_id: 10, document_path: 'a.md' },
        { review_id: 2, document_id: 20, document_path: 'deleted.md' },
        { review_id: 99, document_id: 30, document_path: 'b.md' },
        { review_id: 3, document_id: 40, document_path: 'c.md' }
    ];
    const r = await restoreFalseRemovals(new Set(['a.md', 'b.md', 'c.md']));
    assert.deepEqual(r, { restored: ['a.md', 'c.md'], errors: 1 });
    assert.ok(!closedIds.has(2));
    assert.equal(getRestoreStatus().restored, 2);
});

test('a second overlapping run does not count the same review twice', async () => {
    rows = [{ review_id: 1, document_id: 10, document_path: 'a.md' }];
    const r = await restoreFalseRemovals(new Set(['a.md']));
    assert.deepEqual(r, { restored: [], errors: 0 });
    assert.equal(getRestoreStatus().restored, 2);
});
