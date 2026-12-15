const test = require('node:test');
const assert = require('node:assert');
const { resolveSafeRepoPath } = require('./public-files');
const { accessForFilePath } = require('../utils/access');

test('cookbook HTML pages listed in collections can be served', () => {
    const r = resolveSafeRepoPath('cookbook/forms/basic-logic-model.html');
    assert.deepStrictEqual(r, { ok: true, path: 'cookbook/forms/basic-logic-model.html', ext: '.html' });
    assert.strictEqual(accessForFilePath('cookbook/forms/basic-logic-model.html'), 'reviewer');
});

test('cookbook registry and notes stay unserved', () => {
    assert.strictEqual(resolveSafeRepoPath('cookbook/index.json').ok, false);
    assert.strictEqual(resolveSafeRepoPath('cookbook/README.md').ok, false);
    assert.strictEqual(resolveSafeRepoPath('cookbook/../governance/x.pdf').ok, false);
});
