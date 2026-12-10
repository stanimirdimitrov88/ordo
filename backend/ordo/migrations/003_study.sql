CREATE TABLE notes (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    module_id TEXT REFERENCES modules(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    relative_path TEXT NOT NULL UNIQUE,
    markdown_snapshot TEXT,
    version INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX notes_space ON notes(space_id, updated_at DESC);

CREATE TABLE note_revisions (
    id TEXT PRIMARY KEY,
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind = 'simplify'),
    original TEXT NOT NULL,
    replacement TEXT NOT NULL,
    start INTEGER,
    end INTEGER,
    version INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    reverted_at TEXT
);
CREATE INDEX note_revisions_note ON note_revisions(note_id, version DESC);

-- Committed before modifying the Markdown file. Recovery replays or finalizes the write.
CREATE TABLE pending_note_writes (
    note_id TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    markdown TEXT,
    revision_json TEXT,
    revert_id TEXT
);

CREATE TABLE study_artifacts (
    kind TEXT NOT NULL,
    cache_key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (kind, cache_key)
);

CREATE TABLE study_summary_notes (
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    cache_key TEXT NOT NULL,
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    PRIMARY KEY (space_id, cache_key)
);

CREATE TABLE chat_messages (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK (mode IN ('direct', 'socratic')),
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    citations TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    handoff_from TEXT REFERENCES chat_messages(id) ON DELETE SET NULL
);
CREATE INDEX chat_space_mode ON chat_messages(space_id, mode);
