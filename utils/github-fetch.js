// utils/github-fetch.js
// Shared GitHub API client for the knowbase and cookbook loaders.
//
// A sync reads several hundred blobs. Firing them all at once trips GitHub's
// secondary (concurrency) rate limit, and every refused request used to become
// a document silently missing from the site. Requests here share one small
// concurrency pool and transient refusals are retried.

const MAX_CONCURRENT = Math.max(1, parseInt(process.env.GITHUB_MAX_CONCURRENT || '8', 10) || 8);
const MAX_ATTEMPTS = 3;
// Startup awaits the first sync, so never sit on a long Retry-After here; the
// loader schedules a later pass for whatever is still missing.
const MAX_WAIT_MS = 10 * 1000;

let _active = 0;
const _queue = [];

function acquire() {
    if (_active < MAX_CONCURRENT) {
        _active++;
        return Promise.resolve();
    }
    return new Promise((resolve) => _queue.push(resolve));
}

function release() {
    const next = _queue.shift();
    if (next) next(); // hand the slot straight to the next waiter
    else _active--;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isRetryable(status) {
    return status === 403 || status === 429 || status >= 500;
}

async function attemptFetch(apiPath) {
    const headers = {
        'Accept': 'application/vnd.github.v3+json',
        'User-Agent': 'refuge-house-compliance-api'
    };
    const token = process.env.GITHUB_TOKEN;
    if (token) headers['Authorization'] = `token ${token}`;

    const res = await fetch(`https://api.github.com${apiPath}`, { headers });
    if (res.ok) return res.json();

    const body = await res.text();
    const err = new Error(`GitHub API ${res.status}: ${body}`);
    err.status = res.status;
    const header = (name) => (res.headers && res.headers.get ? res.headers.get(name) : null);
    const retryAfter = Number(header('retry-after'));
    if (retryAfter > 0) err.retryAfterMs = retryAfter * 1000;
    // Hourly quota spent: retrying within seconds cannot help.
    err.retryable = isRetryable(res.status) && header('x-ratelimit-remaining') !== '0';
    throw err;
}

async function githubFetch(apiPath) {
    for (let attempt = 1; ; attempt++) {
        let failure;
        await acquire();
        try {
            return await attemptFetch(apiPath);
        } catch (err) {
            failure = err;
        } finally {
            release();
        }
        // A thrown error with no status is a network failure: retry it too.
        const retryable = failure.status === undefined || failure.retryable;
        const wait = failure.retryAfterMs || 1000 * attempt * attempt;
        if (!retryable || attempt >= MAX_ATTEMPTS || wait > MAX_WAIT_MS) throw failure;
        await sleep(wait);
    }
}

module.exports = { githubFetch, MAX_CONCURRENT };
