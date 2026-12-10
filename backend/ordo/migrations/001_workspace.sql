CREATE TABLE spaces (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, slug TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK(kind IN ('course','topic')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE modules (
    id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id),
    title TEXT NOT NULL, position INTEGER NOT NULL,
    UNIQUE(space_id,position)
);
CREATE TABLE deadlines (
    id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces(id),
    module_id TEXT REFERENCES modules(id), title TEXT NOT NULL, due_at TEXT NOT NULL
);
CREATE INDEX deadlines_space_date ON deadlines(space_id,due_at);
CREATE TABLE jobs (
    id TEXT PRIMARY KEY, operation TEXT NOT NULL, state TEXT NOT NULL,
    progress TEXT, result TEXT, error TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE job_events (
    job_id TEXT NOT NULL REFERENCES jobs(id), seq INTEGER NOT NULL,
    kind TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(job_id,seq)
);
