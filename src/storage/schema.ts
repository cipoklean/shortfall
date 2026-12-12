import { migrationRunner, sql } from '@forge/sql';
import { kvs } from '@forge/kvs';

const SCHEMA_VERSION = '032';
const SCHEMA_KVS_KEY = 'shortfall:schemaVersion';

let schemaVerifiedInMemory = false;
let sqlStatementCount = 0;

export function resetSqlStatementCount(): void {
  sqlStatementCount = 0;
}

export function getSqlStatementCount(): number {
  return sqlStatementCount;
}

export function recordSqlStatement(delta = 1): void {
  sqlStatementCount += delta;
}

/**
 * Versioned schema migrations, applied by the sync worker before it touches
 * any table. Each migration is applied at most once per installation
 * (migrationRunner tracks applied versions).
 */

// One row per FDA presentation. first_seen/last_seen bracket the period the
// presentation appeared on the FDA list; status_history is a JSON list of
// {status, from, to} transitions.
migrationRunner.enqueue(
  '001-shortage',
  `CREATE TABLE IF NOT EXISTS shortage (
    shortage_key   VARCHAR(64) PRIMARY KEY,
    generic_name   VARCHAR(512),
    status         VARCHAR(64),
    presentation   VARCHAR(512),
    package_ndc    VARCHAR(32),
    dosage_form    VARCHAR(128),
    therapeutic_category VARCHAR(512),
    company_name   VARCHAR(256),
    availability   VARCHAR(128),
    update_type    VARCHAR(64),
    update_date    VARCHAR(32),
    initial_posting_date VARCHAR(32),
    related_info   TEXT,
    discontinued_date VARCHAR(32),
    openfda_json   MEDIUMTEXT,
    status_history MEDIUMTEXT,
    first_seen     DATETIME,
    last_seen      DATETIME
  )`,
);

// The site's drug list, imported via paste/CSV or the sample hospital.
migrationRunner.enqueue(
  '002-formulary-item',
  `CREATE TABLE IF NOT EXISTS formulary_item (
    id              VARCHAR(64) PRIMARY KEY,
    display_name    VARCHAR(512),
    ingredient_names   MEDIUMTEXT,
    ingredient_rxcuis  MEDIUMTEXT,
    package_ndcs    MEDIUMTEXT,
    dosage_forms    MEDIUMTEXT,
    active          TINYINT DEFAULT 1
  )`,
);

// Why each shortage matched a formulary item.
migrationRunner.enqueue(
  '003-match',
  `CREATE TABLE IF NOT EXISTS \`match\` (
    id              BIGINT AUTO_INCREMENT PRIMARY KEY,
    shortage_key    VARCHAR(64),
    formulary_item_id VARCHAR(64),
    reason          VARCHAR(32),
    detail          VARCHAR(1024),
    created_at      DATETIME,
    superseded      TINYINT DEFAULT 0,
    INDEX idx_match_shortage (shortage_key),
    INDEX idx_match_item (formulary_item_id)
  )`,
);

// A Jira work item created for a shortage, plus lifecycle state.
migrationRunner.enqueue(
  '004-response',
  `CREATE TABLE IF NOT EXISTS response (
    id              BIGINT AUTO_INCREMENT PRIMARY KEY,
    shortage_key    VARCHAR(64),
    ingredient      VARCHAR(256),
    jira_issue_key  VARCHAR(32),
    jira_issue_id   VARCHAR(32),
    state           VARCHAR(32),
    opened_at       DATETIME,
    resolved_at     DATETIME,
    reversal_needed TINYINT DEFAULT 0,
    INDEX idx_response_shortage (shortage_key),
    INDEX idx_response_ingredient (ingredient)
  )`,
);

// A page or work item affected by a matched shortage.
migrationRunner.enqueue(
  '005-impact-item',
  `CREATE TABLE IF NOT EXISTS impact_item (
    id              BIGINT AUTO_INCREMENT PRIMARY KEY,
    shortage_key    VARCHAR(64),
    kind            VARCHAR(16),
    ref_id          VARCHAR(64),
    title           VARCHAR(1024),
    url             VARCHAR(1024),
    owner_account_id VARCHAR(64),
    owner_name      VARCHAR(256),
    team_name       VARCHAR(256),
    found_via       VARCHAR(64),
    detail          VARCHAR(1024),
    created_at      DATETIME,
    INDEX idx_impact_shortage (shortage_key),
    INDEX idx_impact_ref (ref_id)
  )`,
);

// A temporary change made for a response, needing reversal on resolution.
migrationRunner.enqueue(
  '006-temporary-change',
  `CREATE TABLE IF NOT EXISTS temporary_change (
    id              BIGINT AUTO_INCREMENT PRIMARY KEY,
    response_id     BIGINT,
    description     VARCHAR(1024),
    impact_item_id  BIGINT,
    reversal_issue_key VARCHAR(32),
    state           VARCHAR(32) DEFAULT 'open',
    created_at      DATETIME,
    reversed_at     DATETIME,
    INDEX idx_temp_response (response_id)
  )`,
);

// Audit log of every sync run.
migrationRunner.enqueue(
  '007-sync-run',
  `CREATE TABLE IF NOT EXISTS sync_run (
    id              BIGINT AUTO_INCREMENT PRIMARY KEY,
    kind            VARCHAR(32),
    state           VARCHAR(32),
    resume_cursor   VARCHAR(128),
    progress        MEDIUMTEXT,
    started_at      DATETIME,
    finished_at     DATETIME,
    result          MEDIUMTEXT
  )`,
);

// App-level settings mirror (the authoritative store is KVS; the table backs
// reporting queries such as dashboard rollups).
migrationRunner.enqueue(
  '008-settings',
  `CREATE TABLE IF NOT EXISTS settings (
    k               VARCHAR(128) PRIMARY KEY,
    v               MEDIUMTEXT,
    updated_at      DATETIME
  )`,
);

// Repair: an early version inserted a new match row per sync, duplicating
// pairs. Keep the lowest-id row per active (shortage, formulary item) pair.
migrationRunner.enqueue(
  '009-match-dedupe',
  `DELETE m1 FROM \`match\` m1
   INNER JOIN \`match\` m2
     ON m1.shortage_key = m2.shortage_key
    AND m1.formulary_item_id = m2.formulary_item_id
    AND m2.superseded = 0
    AND m1.id > m2.id
   WHERE m1.superseded = 0`,
);

// Track 1st-hop vs 2nd-hop Teamwork Graph blast-radius impact items.
migrationRunner.enqueue(
  '010-impact-hop',
  `ALTER TABLE impact_item ADD COLUMN hop TINYINT DEFAULT 1`,
);

// Record the Confluence space key on impacted pages for space-level grouping.
migrationRunner.enqueue(
  '011-impact-space',
  `ALTER TABLE impact_item ADD COLUMN space_key VARCHAR(64)`,
);

// Capture P&T / clinical decision summary on shortage responses for institutional memory.
migrationRunner.enqueue(
  '012-response-decision',
  `ALTER TABLE response ADD COLUMN decision_summary TEXT`,
);

// Persist manufacturer contact info from openFDA shortage records.
migrationRunner.enqueue(
  '013-shortage-contact',
  `ALTER TABLE shortage ADD COLUMN contact_info VARCHAR(512)`,
);

// Clean legacy 10-digit ndc:XXXXXXXXXX keys so 11-digit normalized keys replace them cleanly.
migrationRunner.enqueue(
  '014-match-unique-clean',
  `DELETE FROM shortage WHERE shortage_key LIKE 'ndc:%' AND CHAR_LENGTH(shortage_key) = 14`,
);

migrationRunner.enqueue(
  '015-match-clean-10digit',
  `DELETE FROM \`match\` WHERE shortage_key LIKE 'ndc:%' AND CHAR_LENGTH(shortage_key) = 14`,
);

migrationRunner.enqueue(
  '016-impact-clean-10digit',
  `DELETE FROM impact_item WHERE shortage_key LIKE 'ndc:%' AND CHAR_LENGTH(shortage_key) = 14`,
);

// Track per-owner Jira review tasks so at most one task is created per owner
// per shorted ingredient response (idempotent across runs, cleanable).
migrationRunner.enqueue(
  '017-owner-task',
  `CREATE TABLE IF NOT EXISTS owner_task (
    id                BIGINT AUTO_INCREMENT PRIMARY KEY,
    response_id       BIGINT,
    ingredient_key    VARCHAR(256),
    owner_key         VARCHAR(128),
    owner_account_id  VARCHAR(64),
    owner_name        VARCHAR(256),
    jira_issue_key    VARCHAR(32),
    jira_issue_id     VARCHAR(32),
    created_at        DATETIME,
    UNIQUE KEY uq_owner_task_ing_owner (ingredient_key, owner_key),
    INDEX idx_owner_task_response (response_id)
  )`,
);


// Forge SQL executes TiDB DDL asynchronously; IF [NOT] EXISTS makes retries
// reconcile cleanly when the DDL API deadline expires after the schema change lands.
// Persist who approved the clinical decision and when.
migrationRunner.enqueue(
  '018-response-decision-by',
  `ALTER TABLE response ADD COLUMN IF NOT EXISTS decision_approved_by VARCHAR(256)`,
);

migrationRunner.enqueue(
  '019-response-decision-at',
  `ALTER TABLE response ADD COLUMN IF NOT EXISTS decision_approved_at DATETIME`,
);

migrationRunner.enqueue(
  '020-response-decision-src-url',
  `ALTER TABLE response ADD COLUMN IF NOT EXISTS decision_source_url VARCHAR(1024)`,
);

migrationRunner.enqueue(
  '021-response-decision-src-title',
  `ALTER TABLE response ADD COLUMN IF NOT EXISTS decision_source_title VARCHAR(512)`,
);

// Single active response slot per ingredient, atomically reserved in InnoDB.
migrationRunner.enqueue(
  '022-response-active-slot',
  `ALTER TABLE response ADD COLUMN IF NOT EXISTS active_slot VARCHAR(256)`,
);

migrationRunner.enqueue(
  '023-response-active-slot-uq',
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_response_active_slot ON response (active_slot)`,
);

// Bind temporary workarounds to the exact protocol page / owner they changed.
migrationRunner.enqueue(
  '024-temp-change-target-page',
  `ALTER TABLE temporary_change ADD COLUMN IF NOT EXISTS target_page_id VARCHAR(64)`,
);

migrationRunner.enqueue(
  '025-temp-change-target-title',
  `ALTER TABLE temporary_change ADD COLUMN IF NOT EXISTS target_page_title VARCHAR(512)`,
);

migrationRunner.enqueue(
  '026-temp-change-target-url',
  `ALTER TABLE temporary_change ADD COLUMN IF NOT EXISTS target_page_url VARCHAR(1024)`,
);

migrationRunner.enqueue(
  '027-temp-change-target-owner',
  `ALTER TABLE temporary_change ADD COLUMN IF NOT EXISTS target_owner_account_id VARCHAR(64)`,
);

migrationRunner.enqueue(
  '028-temp-change-target-owner-name',
  `ALTER TABLE temporary_change ADD COLUMN IF NOT EXISTS target_owner_name VARCHAR(256)`,
);

// Owner review tasks are scoped per response episode, not globally per ingredient.
migrationRunner.enqueue(
  '029-owner-task-drop-old-uq',
  `ALTER TABLE owner_task DROP INDEX IF EXISTS uq_owner_task_ing_owner`,
);

migrationRunner.enqueue(
  '030-owner-task-uq-response',
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_owner_task_resp_owner ON owner_task (response_id, owner_key)`,
);

// Singleton sync lock: only one queued/running sync can hold this non-null value.
migrationRunner.enqueue(
  '031-sync-run-lock',
  `ALTER TABLE sync_run ADD COLUMN IF NOT EXISTS active_lock VARCHAR(32)`,
);

migrationRunner.enqueue(
  '032-sync-run-lock-uq',
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_sync_run_active_lock ON sync_run (active_lock)`,
);

/** Execute a parameterized SELECT query and return its rows. */
export async function query<T = Record<string, unknown>>(
  statement: string,
  params: unknown[] = [],
): Promise<T[]> {
  sqlStatementCount++;
  const safeParams = params.map((p) => (p === undefined ? null : p));
  const res = await sql.prepare<T>(statement).bindParams(...safeParams).execute();
  return Array.isArray(res.rows) ? (res.rows as T[]) : [];
}

/** Execute a parameterized INSERT / UPDATE / DELETE statement. */
export async function execute(statement: string, params: unknown[] = []): Promise<void> {
  sqlStatementCount++;
  const safeParams = params.map((p) => (p === undefined ? null : p));
  await sql.prepare(statement).bindParams(...safeParams).execute();
}

/**
 * Apply pending migrations at most once per schema version per installation.
 * Checking KVS + in-process memory avoids running 2 DDL statements on every
 * resolver/action/sync invocation once migrations are already applied.
 */
export async function runMigrations(): Promise<string[]> {
  if (schemaVerifiedInMemory) return [];
  try {
    const appliedVersion = (await kvs.get(SCHEMA_KVS_KEY)) as string | undefined;
    if (appliedVersion === SCHEMA_VERSION) {
      schemaVerifiedInMemory = true;
      return [];
    }
  } catch {
    // Fall through to migrationRunner if KVS read fails.
  }
  // migrationRunner.run() executes at least 2 DDL statements (init + list) plus 2 per pending migration.
  const ran = await migrationRunner.run();
  sqlStatementCount += 2 + ran.length * 2;
  schemaVerifiedInMemory = true;
  try {
    await kvs.set(SCHEMA_KVS_KEY, SCHEMA_VERSION);
  } catch {
    // Non-fatal; will re-verify on cold start.
  }
  return ran;
}

export { sql };
