/**
 * The database is the v1 `tabot.db`, unchanged in shape: v2 runs against the
 * same file so a cutover keeps every account, chat and ledger row. Everything
 * here is additive. Tables v2 does not touch (grading, records, ...) are
 * left exactly as v1 created them.
 */

/** v1 core tables, verbatim, so a fresh v2 database is also a valid v1 database. */
export const V1_CORE_SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS auth_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS chats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    parent_chat_id INTEGER REFERENCES chats(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT 'New chat',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    inherited_from_chat_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    stored_path TEXT NOT NULL,
    extracted_text TEXT
  );

  CREATE TABLE IF NOT EXISTS chat_prefs (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    pinned INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER,
    PRIMARY KEY (user_id, chat_id)
  );

  CREATE TABLE IF NOT EXISTS usage_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    chat_id INTEGER,
    model TEXT,
    effort TEXT,
    duration_ms INTEGER,
    reply_chars INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_usage_user_time ON usage_log (user_id, created_at);

  -- v1's spending budgets (Admin -> AI spending), verbatim and unseeded: v1 seeds
  -- its defaults on boot. v2 only reads them, for an institute whose
  -- perStudentMonthlyUsd is \`v1\` (usage/allowances.ts).
  CREATE TABLE IF NOT EXISTS cost_budget_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    timezone TEXT NOT NULL DEFAULT 'Asia/Hong_Kong',
    renewal_day INTEGER NOT NULL DEFAULT 1 CHECK (renewal_day BETWEEN 1 AND 28),
    metering_start_at TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS affiliation_cost_budgets (
    affiliation TEXT PRIMARY KEY,
    monthly_limit_microusd INTEGER CHECK (
      monthly_limit_microusd IS NULL OR monthly_limit_microusd BETWEEN 0 AND 9007199254740991
    ),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS student_cost_budget_overrides (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    monthly_limit_microusd INTEGER CHECK (
      monthly_limit_microusd IS NULL OR monthly_limit_microusd BETWEEN 0 AND 9007199254740991
    ),
    unlimited INTEGER NOT NULL DEFAULT 0 CHECK (unlimited IN (0, 1)),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS feature_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- GitHub connector (v1 tables, verbatim). Identities are verified through the
  -- GitHub App OAuth flow; no long-lived GitHub user token is retained.
  CREATE TABLE IF NOT EXISTS github_accounts (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    github_user_id INTEGER NOT NULL UNIQUE,
    github_login TEXT NOT NULL,
    github_avatar_url TEXT,
    org_membership_state TEXT NOT NULL DEFAULT 'pending',
    org_role TEXT,
    linked_at TEXT NOT NULL DEFAULT (datetime('now')),
    checked_at TEXT,
    last_error TEXT
  );

  CREATE TABLE IF NOT EXISTS github_oauth_states (
    state_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS github_repositories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    github_repo_id INTEGER NOT NULL UNIQUE,
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    full_name TEXT NOT NULL UNIQUE,
    html_url TEXT NOT NULL,
    clone_url TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'private',
    kind TEXT NOT NULL DEFAULT 'project',
    default_branch TEXT NOT NULL DEFAULT 'main',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS github_repository_users (
    repository_id INTEGER NOT NULL REFERENCES github_repositories(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    permission TEXT NOT NULL DEFAULT 'maintain',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (repository_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS chat_repositories (
    chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
    repository_id INTEGER NOT NULL REFERENCES github_repositories(id) ON DELETE CASCADE,
    branch_name TEXT NOT NULL,
    last_commit_sha TEXT,
    last_sync_at TEXT,
    last_error TEXT
  );

  -- v2: course staff given read access to a student repository on GitHub for
  -- grading (institute TAs for their institute's students, admins for all), kept
  -- in step with ranks and linked accounts by the server (docs/connectors.md,
  -- "Staff read access"). The login is kept so the grant can be revoked after
  -- the account is unlinked. Not an entitlement: these rows never make the
  -- repository the staff member's own (github_repository_users does that).
  CREATE TABLE IF NOT EXISTS github_repository_readers (
    repository_id INTEGER NOT NULL REFERENCES github_repositories(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    github_login TEXT NOT NULL,
    permission TEXT NOT NULL DEFAULT 'pull',
    granted_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (repository_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_github_repository_readers_user ON github_repository_readers (user_id);

  -- Project groups (v1 tables, verbatim): a named set of students, their membership,
  -- and the invitations between classmates. A chat with chats.group_id set is shared
  -- by the group's members (docs/groups.md).
  CREATE TABLE IF NOT EXISTS groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS group_members (
    group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (group_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS group_invitations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    from_user INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    to_user INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending', -- pending | accepted | declined
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Library (v1 tables, verbatim). An item is a named bundle of files or a cloned
  -- public repository; 'course' items are shared, 'personal' ones private.
  CREATE TABLE IF NOT EXISTS library_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'material',
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    stored_path TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS library_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id INTEGER NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    stored_path TEXT NOT NULL
  );

  -- Items are active by default; a row here means this user switched one off.
  CREATE TABLE IF NOT EXISTS library_deactivations (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id INTEGER NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, item_id)
  );

  -- Course info (v1 table, verbatim): one row per named Markdown tab.
  CREATE TABLE IF NOT EXISTS course_sections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT
  );

  -- Announcements (v1 tables, verbatim). One row per published announcement; it is
  -- delivered as the opening message of a chat per recipient (chats.announcement_id).
  CREATE TABLE IF NOT EXISTS announcements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    ai_enabled INTEGER NOT NULL DEFAULT 1 CHECK (ai_enabled IN (0, 1)),
    email_notification INTEGER NOT NULL DEFAULT 0 CHECK (email_notification IN (0, 1)),
    reminder_email INTEGER NOT NULL DEFAULT 0 CHECK (reminder_email IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- One physical upload per announcement; every delivery references the same file.
  CREATE TABLE IF NOT EXISTS announcement_attachments (
    id TEXT PRIMARY KEY,
    announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    stored_path TEXT NOT NULL,
    extracted_text TEXT,
    sha256 TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0
  );

  -- Delivery ledger: which account received which announcement in which chat.
  CREATE TABLE IF NOT EXISTS announcement_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'delivered',
    attempts INTEGER NOT NULL DEFAULT 0,
    delivered_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (announcement_id, user_id, chat_id)
  );

  -- Assignments (v1 tables, verbatim, from assignment-service.js). v2 releases
  -- assignments and takes submissions against these rows; the grading tables
  -- (grades, rubric scores, grading AI threads, audit log) stay v1's and are not
  -- created here. rubric_criteria is kept because v1 rows reference it.
  CREATE TABLE IF NOT EXISTS assignments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_by INTEGER NOT NULL REFERENCES users(id),
    announcement_id INTEGER REFERENCES announcements(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    instructions TEXT NOT NULL,
    ai_instructions TEXT,
    state TEXT NOT NULL DEFAULT 'draft'
      CHECK (state IN ('draft', 'published', 'closed', 'grading', 'released', 'archived')),
    release_at TEXT NOT NULL,
    due_at TEXT NOT NULL,
    late_due_at TEXT,
    allow_late INTEGER NOT NULL DEFAULT 0 CHECK (allow_late IN (0, 1)),
    allow_resubmission INTEGER NOT NULL DEFAULT 0 CHECK (allow_resubmission IN (0, 1)),
    audience_json TEXT NOT NULL,
    max_points_milli INTEGER NOT NULL CHECK (max_points_milli BETWEEN 0 AND 9007199254740991),
    definition_version INTEGER NOT NULL DEFAULT 1,
    published_at TEXT,
    closed_at TEXT,
    released_at TEXT,
    archived_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE TABLE IF NOT EXISTS assignment_questions (
    id TEXT PRIMARY KEY,
    assignment_id INTEGER NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    max_points_milli INTEGER NOT NULL CHECK (max_points_milli BETWEEN 0 AND 9007199254740991),
    sort_order INTEGER NOT NULL,
    UNIQUE (assignment_id, sort_order)
  );

  CREATE TABLE IF NOT EXISTS rubric_criteria (
    id TEXT PRIMARY KEY,
    assignment_id INTEGER NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES assignment_questions(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    max_points_milli INTEGER NOT NULL CHECK (max_points_milli BETWEEN 0 AND 9007199254740991),
    sort_order INTEGER NOT NULL,
    UNIQUE (question_id, sort_order)
  );

  CREATE TABLE IF NOT EXISTS assignment_extensions (
    assignment_id INTEGER NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    extension_millis INTEGER NOT NULL CHECK (extension_millis BETWEEN 0 AND 9007199254740991),
    updated_by INTEGER NOT NULL REFERENCES users(id),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (assignment_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS assignment_submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    assignment_id INTEGER NOT NULL REFERENCES assignments(id) ON DELETE RESTRICT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    version INTEGER NOT NULL,
    root_chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE RESTRICT,
    status TEXT NOT NULL CHECK (status IN ('on_time', 'late')),
    note TEXT,
    submitted_at TEXT NOT NULL,
    effective_due_at TEXT,
    effective_late_due_at TEXT,
    superseded_at TEXT,
    repository_id INTEGER REFERENCES github_repositories(id) ON DELETE SET NULL,
    repository_full_name TEXT,
    branch_name TEXT,
    commit_sha TEXT,
    snapshot_dir TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (assignment_id, user_id, version)
  );

  CREATE TABLE IF NOT EXISTS submission_snapshot_chats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    submission_id INTEGER NOT NULL REFERENCES assignment_submissions(id) ON DELETE CASCADE,
    source_chat_id INTEGER NOT NULL,
    parent_source_chat_id INTEGER,
    title TEXT NOT NULL,
    sort_order INTEGER NOT NULL,
    UNIQUE (submission_id, source_chat_id)
  );

  CREATE TABLE IF NOT EXISTS submission_snapshot_messages (
    id TEXT PRIMARY KEY,
    submission_id INTEGER NOT NULL REFERENCES assignment_submissions(id) ON DELETE CASCADE,
    snapshot_chat_id INTEGER NOT NULL REFERENCES submission_snapshot_chats(id) ON DELETE CASCADE,
    source_message_id INTEGER NOT NULL,
    role TEXT NOT NULL,
    author_type TEXT NOT NULL CHECK (author_type IN ('student', 'ai', 'system', 'staff')),
    author_user_id INTEGER,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    sort_order INTEGER NOT NULL,
    UNIQUE (submission_id, source_message_id, snapshot_chat_id)
  );

  CREATE TABLE IF NOT EXISTS submission_artifacts (
    id TEXT PRIMARY KEY,
    submission_id INTEGER NOT NULL REFERENCES assignment_submissions(id) ON DELETE CASCADE,
    snapshot_message_id TEXT REFERENCES submission_snapshot_messages(id) ON DELETE CASCADE,
    source_attachment_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('attachment', 'repository_file', 'repository_commit')),
    name TEXT NOT NULL,
    mime TEXT,
    size INTEGER NOT NULL DEFAULT 0,
    stored_path TEXT,
    extracted_text TEXT,
    sha256 TEXT,
    repository_path TEXT,
    sort_order INTEGER NOT NULL,
    UNIQUE (submission_id, source_attachment_id),
    UNIQUE (submission_id, repository_path)
  );

  CREATE INDEX IF NOT EXISTS idx_assignment_state_release ON assignments (state, release_at);
  CREATE INDEX IF NOT EXISTS idx_assignment_questions_assignment ON assignment_questions (assignment_id, sort_order);
  CREATE INDEX IF NOT EXISTS idx_rubric_question ON rubric_criteria (question_id, sort_order);
  CREATE INDEX IF NOT EXISTS idx_submissions_assignment_user ON assignment_submissions (assignment_id, user_id, version DESC);
  CREATE INDEX IF NOT EXISTS idx_submissions_active ON assignment_submissions (assignment_id, user_id, superseded_at);
  CREATE INDEX IF NOT EXISTS idx_snapshot_messages_submission ON submission_snapshot_messages (submission_id, snapshot_chat_id, sort_order);
  CREATE INDEX IF NOT EXISTS idx_artifacts_submission ON submission_artifacts (submission_id, sort_order);
`;

/** Columns v1 added over time with ensureColumn(); repeated here so both apps agree. */
export const V1_COLUMNS: Array<[table: string, column: string, ddl: string]> = [
  ['users', 'nickname', 'nickname TEXT'],
  ['users', 'legal_name', 'legal_name TEXT'],
  ['users', 'student_number', 'student_number TEXT'],
  ['users', 'department', 'department TEXT'],
  ['users', 'entrance_year', 'entrance_year TEXT'],
  ['users', 'role', 'role TEXT'],
  ['users', 'github', 'github TEXT'],
  ['users', 'avatar', 'avatar TEXT'],
  ['users', 'affiliation', 'affiliation TEXT'],
  ['users', 'research_consent', 'research_consent INTEGER'],
  ['users', 'research_consent_at', 'research_consent_at INTEGER'],
  ['users', 'research_consent_version', 'research_consent_version TEXT'],
  ['users', 'email_notifications', 'email_notifications INTEGER NOT NULL DEFAULT 1'],
  ['users', 'disabled', 'disabled INTEGER NOT NULL DEFAULT 0'],
  ['users', 'staff_role', "staff_role TEXT NOT NULL DEFAULT 'student'"],
  ['users', 'enrollment_status', "enrollment_status TEXT NOT NULL DEFAULT 'confirmed'"],
  ['chats', 'announcement_id', 'announcement_id INTEGER'],
  ['chats', 'announcement_ai_enabled', 'announcement_ai_enabled INTEGER'],
  ['chats', 'group_id', 'group_id INTEGER'],
  ['chats', 'is_public', 'is_public INTEGER NOT NULL DEFAULT 0'],
  ['chats', 'parent_chat_id', 'parent_chat_id INTEGER'],
  ['chats', 'audience_affiliation', 'audience_affiliation TEXT'],
  ['chats', 'pinned_global', 'pinned_global INTEGER NOT NULL DEFAULT 0'],
  ['chats', 'locked', 'locked INTEGER NOT NULL DEFAULT 0'],
  ['chats', 'moderated_by_admin', 'moderated_by_admin INTEGER NOT NULL DEFAULT 0'],
  ['chats', 'title_auto', 'title_auto INTEGER NOT NULL DEFAULT 0'],
  ['chats', 'assignment_id', 'assignment_id INTEGER'],
  ['messages', 'user_id', 'user_id INTEGER'],
  ['messages', 'quoted_id', 'quoted_id INTEGER'],
  ['messages', 'endorsed', 'endorsed INTEGER NOT NULL DEFAULT 0'],
  ['messages', 'deleted', 'deleted INTEGER NOT NULL DEFAULT 0'],
  ['messages', 'edited_at', 'edited_at TEXT'],
  ['messages', 'moderated_by_admin', 'moderated_by_admin INTEGER NOT NULL DEFAULT 0'],
  ['messages', 'inherited_from_chat_id', 'inherited_from_chat_id INTEGER'],
  ['messages', 'page_context_label', 'page_context_label TEXT'],
  ['usage_log', 'attempt_id', 'attempt_id TEXT'],
  ['usage_log', 'backend', 'backend TEXT'],
  ['usage_log', 'source', "source TEXT NOT NULL DEFAULT 'chat'"],
  ['usage_log', 'status', 'status TEXT'],
  ['usage_log', 'counts_as_reply', 'counts_as_reply INTEGER NOT NULL DEFAULT 1'],
  ['usage_log', 'quota_interrupted', 'quota_interrupted INTEGER NOT NULL DEFAULT 0'],
  ['usage_log', 'started_at', 'started_at TEXT'],
  ['usage_log', 'completed_at', 'completed_at TEXT'],
  ['usage_log', 'input_tokens', 'input_tokens INTEGER'],
  ['usage_log', 'cached_input_tokens', 'cached_input_tokens INTEGER'],
  ['usage_log', 'output_tokens', 'output_tokens INTEGER'],
  ['usage_log', 'reasoning_output_tokens', 'reasoning_output_tokens INTEGER'],
  ['usage_log', 'total_tokens', 'total_tokens INTEGER'],
  ['usage_log', 'reported_total_tokens', 'reported_total_tokens INTEGER'],
  ['usage_log', 'cost_microusd', 'cost_microusd INTEGER'],
  ['usage_log', 'affiliation', 'affiliation TEXT'],
  ['usage_log', 'provider', 'provider TEXT'],
  ['usage_log', 'canonical_model', 'canonical_model TEXT'],
  ['usage_log', 'provider_model', 'provider_model TEXT'],
  ['usage_log', 'pricing_uncached_input_microusd_per_million', 'pricing_uncached_input_microusd_per_million INTEGER'],
  ['usage_log', 'pricing_cached_input_microusd_per_million', 'pricing_cached_input_microusd_per_million INTEGER'],
  ['usage_log', 'pricing_output_microusd_per_million', 'pricing_output_microusd_per_million INTEGER'],
  ['usage_log', 'pricing_multiplier_ppm', 'pricing_multiplier_ppm INTEGER'],
  ['usage_log', 'pricing_profile_id', 'pricing_profile_id TEXT'],
  ['groups', 'created_by', 'created_by INTEGER'],
  ['library_items', 'kind', "kind TEXT NOT NULL DEFAULT 'files'"],
  ['library_items', 'source_url', 'source_url TEXT'],
  ['library_items', 'category', "category TEXT NOT NULL DEFAULT 'material'"],
  ['library_items', 'upload_key', 'upload_key TEXT'],
  ['library_items', 'upload_fingerprint', 'upload_fingerprint TEXT'],
  ['course_sections', 'title', "title TEXT NOT NULL DEFAULT ''"],
  ['announcements', 'deadline', 'deadline TEXT'],
  ['announcements', 'reminded', 'reminded INTEGER NOT NULL DEFAULT 0'],
  ['announcements', 'archived', 'archived INTEGER NOT NULL DEFAULT 0'],
  ['announcements', 'pin_until', 'pin_until TEXT'],
  ['announcements', 'assignment_id', 'assignment_id INTEGER'],
  ['announcements', 'backend_instruction', 'backend_instruction TEXT'],
  ['announcements', 'metric_instruction', 'metric_instruction TEXT'],
  ['announcements', 'ai_enabled', 'ai_enabled INTEGER NOT NULL DEFAULT 1'],
  ['announcements', 'email_notification', 'email_notification INTEGER NOT NULL DEFAULT 0'],
  ['announcements', 'reminder_email', 'reminder_email INTEGER NOT NULL DEFAULT 0'],
  ['announcements', 'audience', 'audience TEXT'],
  ['announcements', 'idempotency_key', 'idempotency_key TEXT'],
  ['announcements', 'idempotency_fingerprint', 'idempotency_fingerprint TEXT'],
  ['announcements', 'harvested_at', 'harvested_at TEXT'],
  ['announcements', 'moderated_by_admin', 'moderated_by_admin INTEGER NOT NULL DEFAULT 0'],
  ['announcements', 'harvest_summary', 'harvest_summary TEXT'],
  ['assignment_submissions', 'submission_manifest_path', 'submission_manifest_path TEXT'],
  ['assignment_submissions', 'preprocessing_status', 'preprocessing_status TEXT'],
  ['assignment_submissions', 'repository_capture_mode', "repository_capture_mode TEXT NOT NULL DEFAULT 'snapshot'"],
];

/** v2 additions. All nullable or defaulted so v1 keeps working on the same file. */
export const V2_COLUMNS: Array<[table: string, column: string, ddl: string]> = [
  // The ordered parts (text, reasoning, tool cards) an assistant reply was built from.
  ['messages', 'parts_json', 'parts_json TEXT'],
  ['messages', 'attempt_id', 'attempt_id TEXT'],
  ['messages', 'status', "status TEXT NOT NULL DEFAULT 'complete'"],
  // Where a file sent with a chat message was placed in the chat workspace (uploads/<name>); null on v1-era rows.
  ['attachments', 'workspace_path', 'workspace_path TEXT'],
  // Which harness drove the attempt, alongside v1's provider/model columns.
  ['usage_log', 'harness', 'harness TEXT'],
  ['usage_log', 'route_id', 'route_id TEXT'],
  ['usage_log', 'cache_write_input_tokens', 'cache_write_input_tokens INTEGER'],
  // Last route a chat used, so the picker reopens where the student left it.
  ['chats', 'last_route_id', 'last_route_id TEXT'],
  ['chats', 'last_effort', 'last_effort TEXT'],
  // ISO time after which an announcement counts as archived for every recipient (docs/announcements.md).
  ['announcements', 'auto_archive_at', 'auto_archive_at TEXT'],
  // Set on an attendance check: JSON { venue: { latitude, longitude, accuracyM } | null, radiusM } (docs/announcements.md).
  ['announcements', 'attendance', 'attendance TEXT'],
  // ISO time staff last edited a published announcement (docs/announcements.md).
  ['announcements', 'edited_at', 'edited_at TEXT'],
  // A bonus question's points count toward a student's score but not the assignment's maximum (docs/grading.md).
  ['assignment_questions', 'is_bonus', 'is_bonus INTEGER NOT NULL DEFAULT 0'],
  // The exam this chat belongs to (docs/exams.md); null on every other chat. v1 ignores it and lists the chat as an ordinary one.
  ['chats', 'exam_id', 'exam_id INTEGER'],
  // Null on the exam's own chat (the rules and the list of problems); on a problem's session, the place of that problem
  // on the owner's paper (exam_items.position).
  ['chats', 'exam_item', 'exam_item INTEGER'],
];

export const V2_SQL = `
  CREATE TABLE IF NOT EXISTS platform_admins (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    granted_by INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  -- One row per student per attendance check, written with their first reply and never updated.
  -- Withdrawing the announcement removes its check-ins with it.
  CREATE TABLE IF NOT EXISTS announcement_checkins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
    message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    accuracy_m REAL,
    ip TEXT,
    ip_country TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (announcement_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages (chat_id, id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_attempt ON usage_log (attempt_id) WHERE attempt_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_chats_announcement ON chats (announcement_id) WHERE announcement_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_announcement_deliveries_user ON announcement_deliveries (user_id, announcement_id);
  -- v1's index, created here because chats.assignment_id is an added column.
  CREATE INDEX IF NOT EXISTS idx_chats_assignment ON chats (assignment_id);
  CREATE INDEX IF NOT EXISTS idx_chats_group ON chats (group_id) WHERE group_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_group_invitations_to ON group_invitations (to_user, status);
  -- Personal API keys for course staff (docs/grading.md): a grading agent downloads
  -- submissions and uploads scores with one. The table holds a sha256, as auth_tokens does.
  CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    key_prefix TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys (user_id);
  -- One score per student per assignment, uploaded by course staff through the grading
  -- API and replaced on every upload (docs/grading.md). Separate from v1's grades
  -- tables, whose rows depend on rubric criteria v2 never had.
  CREATE TABLE IF NOT EXISTS assignment_scores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    assignment_id INTEGER NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    submission_id INTEGER REFERENCES assignment_submissions(id) ON DELETE SET NULL,
    score_milli INTEGER NOT NULL CHECK (score_milli BETWEEN 0 AND 9007199254740991),
    feedback TEXT,
    questions_json TEXT NOT NULL DEFAULT '[]',
    graded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    api_key_id INTEGER REFERENCES api_keys(id) ON DELETE SET NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (assignment_id, user_id)
  );
  -- Which students may see their scores: one row per assignment and institute code,
  -- or '*' for the whole course (docs/grading.md). Withdrawing deletes the row.
  CREATE TABLE IF NOT EXISTS assignment_grade_releases (
    assignment_id INTEGER NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
    institute TEXT NOT NULL,
    released_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    released_at TEXT NOT NULL,
    PRIMARY KEY (assignment_id, institute)
  );
  -- Until when a release's students may ask for a regrade, keyed like the release it belongs to.
  CREATE TABLE IF NOT EXISTS assignment_regrade_windows (
    assignment_id INTEGER NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
    institute TEXT NOT NULL,
    due_at TEXT NOT NULL,
    set_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    set_at TEXT NOT NULL,
    PRIMARY KEY (assignment_id, institute)
  );
  -- One regrade request per student and assignment: editable while open, locked once staff resolve it.
  CREATE TABLE IF NOT EXISTS assignment_regrade_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    assignment_id INTEGER NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
    response TEXT,
    resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    resolved_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (assignment_id, user_id)
  );
  -- Exams (docs/exams.md). An exam owns a question bank; publishing delivers one chat per
  -- recipient (chats.exam_id), and a student who starts gets a session: a paper drawn from
  -- the bank, in their own order, with their own lettering of every multiple-choice question,
  -- and one chat per problem (chats.exam_item) in which they answer it and talk to the assistant.
  CREATE TABLE IF NOT EXISTS exams (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'published', 'closed')),
    opens_at TEXT NOT NULL,
    closes_at TEXT NOT NULL,
    question_count INTEGER NOT NULL CHECK (question_count > 0),
    audience_json TEXT NOT NULL,
    clarification_limit INTEGER NOT NULL DEFAULT 30,
    clarification_routes_json TEXT NOT NULL DEFAULT '[]',
    published_at TEXT,
    closed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  -- The bank as parsed at import. qid is the bank's own identifier (Q17) and is what students
  -- see and name in a correction. answer_key is the keyed choice in the bank's lettering;
  -- fixed_order keeps a question's choices in that lettering on every paper.
  CREATE TABLE IF NOT EXISTS exam_questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    qid TEXT NOT NULL,
    number INTEGER NOT NULL,
    section TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('mcq', 'short')),
    concept TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    prompt TEXT NOT NULL,
    choices_json TEXT NOT NULL DEFAULT '[]',
    answer_key TEXT,
    fixed_order INTEGER NOT NULL DEFAULT 0 CHECK (fixed_order IN (0, 1)),
    answer TEXT NOT NULL DEFAULT '',
    rubric TEXT NOT NULL DEFAULT '',
    explanation TEXT NOT NULL DEFAULT '',
    points_milli INTEGER NOT NULL CHECK (points_milli BETWEEN 0 AND 9007199254740991),
    sort_order INTEGER NOT NULL,
    UNIQUE (exam_id, qid),
    UNIQUE (exam_id, number)
  );
  -- One per student who started. The seed reproduces the draw; the items are the record.
  CREATE TABLE IF NOT EXISTS exam_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
    seed TEXT NOT NULL,
    started_at TEXT NOT NULL,
    UNIQUE (exam_id, user_id)
  );
  -- A student's paper, one row per question in the order it is listed for them, each with the
  -- chat that is its session. choice_order_json lists the bank's choice keys in the order this
  -- student sees them: their letter A is element 0.
  -- answer_choice is the letter the student sent, answer_key the bank choice it stands for;
  -- grading compares answer_key with exam_questions.answer_key and never reads the letter.
  CREATE TABLE IF NOT EXISTS exam_items (
    session_id INTEGER NOT NULL REFERENCES exam_sessions(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    question_id INTEGER NOT NULL REFERENCES exam_questions(id),
    choice_order_json TEXT NOT NULL DEFAULT '[]',
    chat_id INTEGER REFERENCES chats(id) ON DELETE SET NULL,
    answer_text TEXT,
    answer_choice TEXT,
    answer_key TEXT,
    answered_at TEXT,
    revisions INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session_id, position),
    UNIQUE (session_id, question_id)
  );
  -- Append-only: every message a student sent in a problem's session and what the server made
  -- of it, so an answer that was later replaced can always be shown.
  CREATE TABLE IF NOT EXISTS exam_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL REFERENCES exam_sessions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    position INTEGER,
    answer_text TEXT,
    answer_choice TEXT,
    answer_key TEXT,
    user_message_id INTEGER,
    assistant_message_id INTEGER,
    created_at TEXT NOT NULL
  );
  -- What the exam page reported about itself (tab hidden, window unfocused, page left).
  CREATE TABLE IF NOT EXISTS exam_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chats_exam ON chats (exam_id) WHERE exam_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_exam_questions_exam ON exam_questions (exam_id, sort_order);
  CREATE INDEX IF NOT EXISTS idx_exam_log_session ON exam_log (session_id, id);
  CREATE INDEX IF NOT EXISTS idx_exam_events_exam_user ON exam_events (exam_id, user_id, id);
`;
