ALTER TABLE source_versions ADD COLUMN figures_extracted INTEGER NOT NULL DEFAULT 0;

CREATE TABLE source_figures (
    id TEXT PRIMARY KEY,
    version_id TEXT NOT NULL REFERENCES source_versions(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    locator TEXT NOT NULL,
    relative_path TEXT NOT NULL UNIQUE,
    mime_type TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    caption TEXT NOT NULL,
    UNIQUE (version_id, ordinal)
);
CREATE INDEX source_figures_version ON source_figures(version_id, ordinal);
