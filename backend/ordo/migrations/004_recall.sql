CREATE TABLE concepts (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    title_key TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (space_id, title_key)
);

CREATE TABLE concept_evidence (
    concept_id TEXT NOT NULL REFERENCES concepts(id) ON DELETE CASCADE,
    chunk_id TEXT NOT NULL REFERENCES chunks(id),
    PRIMARY KEY (concept_id, chunk_id)
);

CREATE TABLE practice_items (
    id TEXT PRIMARY KEY,
    concept_id TEXT NOT NULL REFERENCES concepts(id) ON DELETE CASCADE,
    format TEXT NOT NULL CHECK (format IN ('qa','cloze','open')),
    prompt TEXT NOT NULL,
    answer TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    rubric_json TEXT NOT NULL,
    UNIQUE (concept_id, format, prompt)
);

CREATE TABLE concept_schedules (
    concept_id TEXT PRIMARY KEY REFERENCES concepts(id) ON DELETE CASCADE,
    initial_card TEXT NOT NULL,
    current_card TEXT NOT NULL,
    due_at TEXT NOT NULL,
    review_count INTEGER NOT NULL DEFAULT 0,
    misconception INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE review_attempts (
    id TEXT PRIMARY KEY,
    concept_id TEXT NOT NULL REFERENCES concepts(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL REFERENCES practice_items(id),
    turn_number INTEGER NOT NULL,
    confidence TEXT NOT NULL CHECK (confidence IN ('guess','unsure','sure')),
    answer TEXT NOT NULL,
    opened_at TEXT NOT NULL,
    reviewed_at TEXT,
    assessment_json TEXT,
    original_rating TEXT,
    effective_rating TEXT,
    corrected_score REAL,
    UNIQUE (concept_id, turn_number)
);

CREATE INDEX recall_due ON concept_schedules(due_at);
CREATE INDEX recall_attempts_by_item ON review_attempts(item_id);
CREATE TABLE recall_generations (
    cache_key TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    result_json TEXT NOT NULL
);
