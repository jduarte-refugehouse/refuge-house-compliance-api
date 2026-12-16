// routes/health.js - Health check endpoint (mirrors Pulse's /health pattern)
const express = require('express');
const router = express.Router();
const { getAllDocuments, getSyncStatus, getCategorySummary, getManifest, estimateTokens, getAllStaticPages } = require('../services/knowbase-loader');
const cookbook = require('../services/content-cookbook');
const { getRestoreStatus } = require('../services/registry-false-removals');

router.get('/health', async (req, res) => {
    const docs = getAllDocuments();
    const docCount = Object.keys(docs).length;

    // Check database connectivity
    let dbStatus = 'not configured';
    try {
        if (process.env.COMPLIANCE_DB_PASSWORD || process.env.COMPLIANCE_DB_SERVER) {
            const { poolPromise } = require('../services/db');
            const pool = await poolPromise;
            await pool.request().query('SELECT 1');
            dbStatus = 'connected';
        }
    } catch (err) {
        dbStatus = `error: ${err.message}`;
    }

    res.json({
        status: 'ok',
        service: 'refuge-house-compliance-api',
        timestamp: new Date().toISOString(),
        knowbase: {
            documentsLoaded: docCount,
            documentsExpected: getSyncStatus().expected,
            complete: getSyncStatus().complete,
            estimatedTokens: estimateTokens(docs),
            categories: getCategorySummary(),
            manifestLoaded: !!getManifest(),
            status: docCount > 0 ? 'ready' : 'empty'
        },
        database: {
            status: dbStatus,
            name: process.env.COMPLIANCE_DB_NAME || 'RadiusCompliance',
            falseRemovals: getRestoreStatus()
        },
        endpoints: {
            chat: 'POST /api/chat',
            generate: 'POST /api/generate/service-plan',
            evaluate: 'POST /api/evaluate/:type',
            documents: 'GET /api/documents',
            documents_directory: 'GET /api/documents/directory',
            compliance_documents: 'GET /api/compliance/documents',
            compliance_regulations: 'GET /api/compliance/regulations',
            compliance_reviews: 'GET /api/compliance/reviews',
            compliance_dashboard: 'GET /api/compliance/dashboard',
            compliance_timeline: 'GET /api/compliance/timeline',
            ai_review: 'POST /api/compliance/reviews/:id/ai-analysis',
            impact_analysis: 'POST /api/compliance/regulations/impact-analysis',
            version_history: 'GET /api/compliance/documents/:id/versions',
            document_diff: 'GET /api/compliance/documents/:id/diff',
            webhooks_sync: 'POST /api/compliance/webhooks/sync',
            webhooks_reminders: 'POST /api/compliance/webhooks/reminder-check',
            webhooks_status: 'GET /api/compliance/webhooks/status',
            static_pages: 'GET /pages/:pageName (public, no auth)',
            static_pages_list: 'GET /pages',
            cookbook_list: 'GET /api/content-cookbook',
            cookbook_resolve: 'GET /api/content-cookbook/resolve',
            cookbook_entry: 'GET /api/content-cookbook/:slug',
            cookbook_html: 'GET /api/content-cookbook/:slug/html',
            cookbook_status: 'GET /api/content-cookbook/_status'
        },
        staticPages: {
            count: Object.keys(getAllStaticPages()).length,
            pages: Object.keys(getAllStaticPages())
        },
        cookbook: (() => {
            const s = cookbook.getStatus();
            return {
                entryCount: s.entryCount,
                htmlCount: s.htmlCount,
                lastSyncAt: s.lastSyncAt,
                sourceRef: s.sourceRef,
                validation: {
                    total: s.validation.total,
                    valid: s.validation.valid,
                    invalidCount: s.validation.invalid.length,
                    warningCount: s.validation.warnings.length
                }
            };
        })(),
        pulse_integration: {
            webhook_configured: !!process.env.PULSE_WEBHOOK_URL,
            auto_sync: true
        },
        anthropic: {
            configured: !!process.env.ANTHROPIC_COMPLIANCE_KEY,
            model: process.env.ANTHROPIC_COMPLIANCE_MODEL || 'claude-sonnet-4-5'
        }
    });
});

module.exports = router;
