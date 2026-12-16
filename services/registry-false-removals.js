// services/registry-false-removals.js
// Undoes "removed from knowbase" flags on documents that are in the knowbase.
//
// A partial knowbase load used to look like a mass deletion: each document that
// failed to download got a pending relevance review and status 'under-review'.
// This runs on every complete sync, so it also covers a document that really
// was removed and later came back.

// Only reviews the sync itself opened, untouched since: no requester, assignee,
// due date or trigger, no approval chain, and no 'review-initiated' entry (the
// review workflow always writes one).
const SYSTEM_REMOVAL_REVIEWS = `
    SELECT r.id AS review_id, r.document_id, d.document_path
    FROM compliance_reviews r
    JOIN compliance_documents d ON d.id = r.document_id
    WHERE r.review_type = 'relevance-review'
      AND r.status = 'pending'
      AND r.requested_by IS NULL
      AND r.assigned_to IS NULL
      AND r.due_date IS NULL
      AND r.decision_notes IS NULL
      AND r.triggered_by_regulatory_source_id IS NULL
      AND r.triggered_by_document_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM compliance_review_approvals a WHERE a.review_id = r.id)
      AND NOT EXISTS (SELECT 1 FROM compliance_review_history h
                      WHERE h.review_id = r.id AND h.action = 'review-initiated')`;

// Closes one review and puts the document's status back. The earlier status was
// not recorded, so it is derived: another open review keeps 'under-review', an
// open revision request means 'revision-pending', a document with a review or
// effective date was 'current', and anything else was still 'draft'.
const RESTORE_ONE = `
    SET NOCOUNT ON;
    SET XACT_ABORT ON;
    BEGIN TRANSACTION;

    DECLARE @closed INT = 0;
    UPDATE compliance_reviews
    SET status = 'rejected', completed_at = GETDATE(), decision_notes = @note
    WHERE id = @reviewId AND status = 'pending';
    SET @closed = @@ROWCOUNT;

    IF @closed = 1
    BEGIN
        UPDATE d
        SET status = CASE
                WHEN EXISTS (SELECT 1 FROM compliance_reviews r
                             WHERE r.document_id = d.id AND r.status IN ('pending', 'in-progress')) THEN 'under-review'
                WHEN EXISTS (SELECT 1 FROM compliance_reviews r
                             WHERE r.document_id = d.id AND r.status = 'revision-requested') THEN 'revision-pending'
                WHEN d.last_reviewed_date IS NOT NULL OR d.effective_date IS NOT NULL THEN 'current'
                ELSE 'draft'
            END,
            updated_at = GETDATE()
        FROM compliance_documents d
        WHERE d.id = @documentId AND d.status = 'under-review';

        INSERT INTO compliance_review_history (document_id, review_id, action, details)
        VALUES (@documentId, @reviewId, 'status-changed', @details);
    END

    COMMIT TRANSACTION;
    SELECT @closed AS closed;`;

const NOTE = 'Closed automatically: the document is present in the knowbase. It was flagged as removed because it had not loaded.';

// Counts only, shown on /health. `restored` is since startup.
let _status = { lastRunAt: null, restored: 0, errors: 0 };

function getRestoreStatus() {
    return _status;
}

/**
 * @param {Set<string>} knowbasePaths - every path in a COMPLETE knowbase load
 * @returns {Promise<{ restored: string[], errors: number }>}
 */
async function restoreFalseRemovals(knowbasePaths) {
    // Loaded here so /health can read the counts without opening the database.
    const { poolPromise, sql } = require('./db');
    const pool = await poolPromise;
    const flagged = await pool.request().query(SYSTEM_REMOVAL_REVIEWS);
    const present = flagged.recordset.filter((row) => knowbasePaths.has(row.document_path));

    const restored = [];
    let errors = 0;
    for (const row of present) {
        try {
            const result = await pool.request()
                .input('reviewId', sql.Int, row.review_id)
                .input('documentId', sql.Int, row.document_id)
                .input('note', sql.NVarChar(sql.MAX), NOTE)
                .input('details', sql.NVarChar(sql.MAX), JSON.stringify({
                    reason: 'false-removal-cleared', document_path: row.document_path
                }))
                .query(RESTORE_ONE);
            if (result.recordset[0] && result.recordset[0].closed === 1) restored.push(row.document_path);
        } catch (err) {
            errors++;
            console.error(`[KNOWBASE-SYNC] Could not clear false removal for ${row.document_path}:`, err.message);
        }
    }

    _status = {
        lastRunAt: new Date().toISOString(),
        restored: _status.restored + restored.length,
        errors
    };
    if (present.length) console.log(`[KNOWBASE-SYNC] Cleared ${restored.length} of ${present.length} false removal flags`);
    return { restored, errors };
}

module.exports = { restoreFalseRemovals, getRestoreStatus };
