// Collection-scoped Everest: scope resolution, access, rate limit, input checks.
const test = require('node:test');
const assert = require('node:assert/strict');

const { _test } = require('./collections');
const { takeChatSlot, chatDocPaths, validHistory, CHAT_LIMIT } = _test;
const { resolveScope, systemPromptFor } = require('../services/chat');

test('resolveScope with docPaths scopes to exactly those (known) paths', () => {
    const scope = resolveScope({ docPaths: ['does/not/exist.md'] });
    assert.equal(scope.label, 'collection');
    assert.equal(Object.keys(scope.docs).length, 0, 'unknown paths are dropped');
    assert.equal(scope.allowedPaths.size, 0);
    assert.equal(scope.publicOnly, false);
});

test('resolveScope without docPaths keeps public/full behavior', () => {
    assert.equal(resolveScope({ audience: 'public' }).label, 'public');
    assert.equal(resolveScope({}).label, 'full');
    assert.equal(resolveScope({}).allowedPaths, null);
});

test('systemPromptFor appends the scope note only when given', () => {
    const base = systemPromptFor({});
    const scoped = systemPromptFor({ scopeNote: 'SCOPE: one collection' });
    assert.ok(scoped.startsWith(base));
    assert.match(scoped, /SCOPE: one collection$/);
});

test('rate limit allows CHAT_LIMIT questions per hour, then refuses', () => {
    const key = `test|${Math.random()}`;
    const t0 = 1_000_000;
    for (let i = 0; i < CHAT_LIMIT; i++) assert.equal(takeChatSlot(key, t0 + i), true);
    assert.equal(takeChatSlot(key, t0 + CHAT_LIMIT), false);
    assert.equal(takeChatSlot(key, t0 + 60 * 60 * 1000 + CHAT_LIMIT + 1), true, 'window slides');
});

test('chatDocPaths skips members without a loaded markdown doc', () => {
    const model = { groups: [{ items: [
        { path: null, access: 'public' },
        { path: 'not/loaded.pdf', access: 'public' }
    ] }] };
    assert.deepEqual(chatDocPaths({ caller: null }, model, true), []);
});

test('validHistory accepts empty/valid, rejects malformed, caps length', () => {
    assert.deepEqual(validHistory(undefined), []);
    assert.equal(validHistory('nope'), null);
    assert.equal(validHistory([{ role: 'system', content: 'x' }]), null);
    const long = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x' }));
    assert.equal(validHistory(long).length, 20);
});
