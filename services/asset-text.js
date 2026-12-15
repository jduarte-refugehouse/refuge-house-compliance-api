// services/asset-text.js
// Readable text for non-markdown knowbase assets (HTML pages, PDFs) so Everest
// can answer from them without a companion markdown file.
//
//   - HTML: scripts/styles dropped, tags stripped, entities decoded.
//   - PDF with a text layer: text extracted locally (pdf-parse).
//   - Scanned PDF (little or no text layer): transcribed once by Claude, which
//     reads page images. Only when ANTHROPIC_COMPLIANCE_KEY is set and the file
//     is within the API's size limit.
//
// Results are cached by the asset's git SHA, so a changed file is re-read after
// the next knowbase sync and an unchanged one is never re-read.

const pdfParse = require('pdf-parse/lib/pdf-parse.js'); // lib path: skips the package's debug self-test
const { getAsset, fetchAssetBytes } = require('./knowbase-loader');

const MAX_TEXT_CHARS = 400000; // ~100k tokens; anything longer is truncated
const MIN_CHARS_PER_PAGE = 200; // below this a PDF is treated as scanned
const MAX_TRANSCRIBE_BYTES = 30 * 1024 * 1024;
const TRANSCRIBE_MODEL = process.env.ANTHROPIC_FAST_MODEL || 'claude-haiku-4-5-20251001';

const _cache = new Map();    // sha -> { content, method } | null
const _inflight = new Map(); // sha -> Promise

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

function htmlToText(html) {
    return String(html || '')
        .replace(/<(script|style|noscript|template|svg)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<(br|\/p|\/div|\/tr|\/h[1-6]|\/section|\/table)\b[^>]*>/gi, '\n')
        .replace(/<li\b[^>]*>/gi, '\n- ')
        .replace(/<\/t[dh]>/gi, ' | ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+\d*);/gi, (m, e) => {
            const key = e.toLowerCase();
            if (ENTITIES[key] != null) return ENTITIES[key];
            if (key.startsWith('#x')) return String.fromCodePoint(parseInt(key.slice(2), 16));
            if (key.startsWith('#')) return String.fromCodePoint(parseInt(key.slice(1), 10));
            return m;
        })
        .replace(/[ \t\f\v ]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function looksScanned(text, pages) {
    const n = Math.max(1, pages || 1);
    return String(text || '').replace(/\s+/g, '').length < MIN_CHARS_PER_PAGE * n * 0.5;
}

async function transcribePdf(buffer, repoPath) {
    if (!process.env.ANTHROPIC_COMPLIANCE_KEY || buffer.length > MAX_TRANSCRIBE_BYTES) return null;
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_COMPLIANCE_KEY });
    const response = await client.messages.create({
        model: TRANSCRIBE_MODEL,
        max_tokens: 16000,
        messages: [{
            role: 'user',
            content: [
                { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buffer.toString('base64') } },
                { type: 'text', text: 'Transcribe this document as plain text, preserving headings, lists and table rows. Output only the transcription.' }
            ]
        }]
    });
    const text = (response.content || []).map((b) => b.text || '').join('').trim();
    console.log(`[ASSET-TEXT] Transcribed scanned PDF ${repoPath} (${text.length} chars)`);
    return text || null;
}

async function extract(repoPath, asset) {
    const got = await fetchAssetBytes(repoPath);
    if (!got) return null;
    const ext = String(asset.ext || got.ext || '').toLowerCase();

    if (ext === '.html' || ext === 'html') {
        const content = htmlToText(got.buffer.toString('utf8'));
        return content ? { content, method: 'html' } : null;
    }

    if (ext === '.pdf' || ext === 'pdf') {
        let text = '';
        let pages = 1;
        try {
            const parsed = await pdfParse(got.buffer);
            text = String(parsed.text || '').trim();
            pages = parsed.numpages || 1;
        } catch (err) {
            console.warn(`[ASSET-TEXT] PDF parse failed for ${repoPath}: ${err.message}`);
        }
        if (!looksScanned(text, pages)) return { content: text, method: 'pdf-text' };
        try {
            const transcribed = await transcribePdf(got.buffer, repoPath);
            if (transcribed) return { content: transcribed, method: 'pdf-transcribed' };
        } catch (err) {
            console.warn(`[ASSET-TEXT] Transcription failed for ${repoPath}: ${err.message}`);
        }
        return text ? { content: text, method: 'pdf-text' } : null;
    }

    return null;
}

/**
 * Readable text for an indexed HTML/PDF asset, or null if it can't be read.
 * @returns {Promise<{ content: string, method: string }|null>}
 */
async function getAssetText(repoPath) {
    const asset = getAsset(repoPath);
    if (!asset) return null;
    if (_cache.has(asset.sha)) return _cache.get(asset.sha);
    if (_inflight.has(asset.sha)) return _inflight.get(asset.sha);

    const p = extract(repoPath, asset)
        .then((r) => {
            const result = r && r.content
                ? { content: r.content.slice(0, MAX_TEXT_CHARS), method: r.method }
                : null;
            _cache.set(asset.sha, result);
            return result;
        })
        .catch((err) => {
            console.warn(`[ASSET-TEXT] ${repoPath}: ${err.message}`);
            return null; // not cached: retry next time
        })
        .finally(() => _inflight.delete(asset.sha));
    _inflight.set(asset.sha, p);
    return p;
}

function isReadableAssetPath(repoPath) {
    return /\.(html?|pdf)$/i.test(String(repoPath || ''));
}

module.exports = { getAssetText, htmlToText, looksScanned, isReadableAssetPath };
