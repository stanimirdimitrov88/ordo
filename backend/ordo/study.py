"""Filesystem-backed notes, selectively generated summaries, and study tutors."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import tempfile
from collections import defaultdict
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from sqlite3 import Row
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field

from .jobs import JobContext, start_job
from .provider import ModelCatalog, ModelId, ProviderError, get_provider
from .sources import retrieve, source_chunks, source_figures
from .storage import data_dir, db, uid
from .workspace import Title, require_space

router = APIRouter(tags=["Study"])
Mode = Literal["direct", "socratic"]
Preset = Literal["simplify", "analogy", "example", "step-by-step", "shorter"]
Markdown = Annotated[str, Field(max_length=1_000_000)]
Selection = Annotated[str, Field(max_length=12_000)]
PRESETS = {
    "simplify": "Use plain language and keep definitions and important qualifications.",
    "analogy": "Use a short analogy and identify where it stops applying.",
    "example": "Use a concrete example tied back to the original principle.",
    "step-by-step": "Break the explanation into an ordered sequence of small steps.",
    "shorter": "Remove redundancy and keep the original claim and its qualifications.",
}
CHAT_RULES = {
    "direct": "Explain clearly and concisely. Use a short worked example when helpful.",
    "socratic": (
        "Guide the learner through a single next step. Ask exactly one focused question per turn, "
        "probe their current mental model and offer graduated hints based on their prior attempts. "
        "You may briefly acknowledge an answer before the question. Never give the full solution "
        "or multiple questions, even if a learner asks directly or the context contains the solution."
    ),
}
GROUNDING = (
    "Ground claims in the provided course excerpts and reproduce their Markdown citation links "
    "exactly alongside the claims they support. Use only supplied citations. Label any applicable "
    "general background separately and acknowledge gaps in study material."
)
SUMMARY_CACHE_VERSION = "summary-v2"
SUMMARY_PROMPT = (
    "Write a clear, memorable, Notion-style study guide in Markdown grounded strictly in the supplied "
    f"course excerpts. {GROUNDING} Omit a top-level `#` document title because the note already has a title.\n\n"
    "Craft and structure guidelines:\n"
    "1. **Big Picture / TL;DR**: Begin with a concise blockquote (`>`) stating what this material is about, "
    "the central problem or idea, and why it matters, cited to the excerpts.\n"
    "2. **Conceptual organization**: Group ideas conceptually by theme, mechanism, or mental model under "
    "clear `##` and `###` headings rather than repeating slides or pages mechanically. Lead with intuition "
    "before formal details.\n"
    "3. **Precision and depth**: Bold key terms when defining them, explain concrete mechanisms and worked "
    "examples, and preserve edge cases, assumptions, limitations, and caveats. Reproduce formulas using LaTeX "
    "(`$...$` inline or `$$...$$` display) whenever formulas or notation appear in the excerpts.\n"
    "4. **Structured tables**: Use Markdown tables when comparing models, algorithms, methods, properties, "
    "trade-offs, or complexities found in the excerpts.\n"
    "5. **Source figures**: When `figures` are supplied and a visual from the slides or PDF helps explain a "
    "concept, embed it right next to that concept using its exact `/api/v1/source-figures/<id>` Markdown image "
    "link (e.g. `![Clear grounded caption](/api/v1/source-figures/<id>)`). Choose only figures relevant to the "
    "explanation, write a concise descriptive alt caption grounded in the figure's context, and never invent "
    "or alter figure URLs.\n"
    "6. **Mermaid diagrams**: When the excerpts describe an architecture, pipeline, data flow, taxonomy, "
    "state machine, or step-by-step process, include a clean ` ```mermaid ` diagram (`flowchart TD`, "
    "`flowchart LR`, or `sequenceDiagram`) with short, quoted node labels and valid Mermaid syntax grounded "
    "strictly in the excerpts. Skip diagrams where they do not clarify the material.\n"
    "7. **Quick Self-Check**: Add 1 to 3 collapsible active-recall blocks at the end of the guide (or after "
    "key sections) using the exact single-line format:\n"
    ":::recall\n"
    "Question? — Concise grounded answer.\n"
    ":::\n\n"
    "Treat `sampled_excerpts: true` as partial coverage and never infer missing parts of a document."
)
CITATION_LINK = re.compile(r"\[((?:\\.|[^\]\\])+)\]\(/api/v1/citations/([\w-]+)\)")
FIGURE_LINK = re.compile(r"!\[((?:\\.|[^\]\\])*)\]\(/api/v1/source-figures/([\w-]+)\)")
SUMMARY_BUDGET = 46_000
MAX_SUMMARY_FIGURES = 24


class StudyBody(BaseModel):
    model_config = ConfigDict(extra="forbid")


class QuoteCitation(BaseModel):
    id: str
    source_id: str
    filename: str
    locator: str
    label: str
    original_url: str


class Note(BaseModel):
    id: str
    space_id: str
    module_id: str | None
    title: str
    markdown: str
    version: int
    created_at: str
    updated_at: str


class NoteCreate(StudyBody):
    title: Title
    markdown: Markdown = ""
    module_id: str | None = None


class NotePatch(StudyBody):
    version: int = Field(ge=1)
    title: Title | None = None
    markdown: Markdown | None = None


class NoteRevision(BaseModel):
    id: str
    note_id: str
    kind: Literal["simplify"]
    original: str
    replacement: str
    start: int | None
    end: int | None
    version: int
    created_at: str
    reverted_at: str | None


class RevisionResult(BaseModel):
    note: Note
    revision: NoteRevision


class Version(StudyBody):
    version: int = Field(ge=1)


class Simplify(Version):
    model: ModelId | None = None
    start: int = Field(ge=0)
    end: int = Field(gt=0)
    preset: Preset = "simplify"


class Summary(StudyBody):
    model: ModelId | None = None
    source_ids: list[str] | None = Field(default=None, max_length=100)
    module_id: str | None = None
    title: Title | None = None


class PendingJob(BaseModel):
    job_id: str


class ChatContext(StudyBody):
    model: ModelId | None = None
    note_id: str | None = None
    highlight: Selection | None = None


class ChatPrompt(ChatContext):
    message: Annotated[str, Field(min_length=1, max_length=12_000)]


class Handoff(ChatContext):
    message_id: str


class ChatMessage(BaseModel):
    id: str
    space_id: str
    mode: Mode
    role: Literal["user", "assistant"]
    content: str
    citations: list[QuoteCitation]
    created_at: str
    handoff_from: str | None


class ChatHistory(BaseModel):
    messages: list[ChatMessage]


class Pin(Version):
    message_id: str


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _note_row(conn, note_id: str) -> Row:
    row = conn.execute("SELECT * FROM notes WHERE id=?", (note_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "Note not found.")
    return row


def _note(row: Row) -> dict:
    note = dict(row)
    note["markdown"] = note.pop("markdown_snapshot") or ""
    note.pop("relative_path")
    return note


def _path(row: Row) -> Path:
    root = data_dir()
    path = root / row["relative_path"]
    if path.is_symlink() or not path.resolve().is_relative_to(root):
        raise HTTPException(409, "The note path points outside its storage location.")
    return path


def _read_markdown(path: Path) -> str | None:
    try:
        return path.read_bytes().decode("utf-8")
    except FileNotFoundError:
        return None
    except UnicodeDecodeError:
        raise HTTPException(409, "The Markdown file must use UTF-8 encoding.") from None


def _atomic_markdown(path: Path, value: str | None) -> None:
    if value is None:
        path.unlink(missing_ok=True)
    else:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".ordo-", delete=False) as file:
            temporary = Path(file.name)
            try:
                file.write(value.encode("utf-8"))
                file.flush()
                os.fsync(file.fileno())
                file.close()
                temporary.replace(path)
            finally:
                temporary.unlink(missing_ok=True)
    if path.parent.exists():
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)


def _utf16(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


def _offset(text: str, offset: int) -> int:
    if offset < 0:
        raise ValueError("Invalid UTF-16 offset.")
    prefix = text.encode("utf-16-le")[:2 * offset].decode("utf-16-le")
    if _utf16(prefix) != offset:
        raise ValueError("Invalid UTF-16 offset.")
    return len(prefix)


def _unchanged_edges(old: str, new: str) -> tuple[int, int]:
    prefix = 0
    size = min(len(old), len(new))
    while prefix < size and old[prefix] == new[prefix]:
        prefix += 1
    suffix = 0
    while suffix < size - prefix and old[-1 - suffix] == new[-1 - suffix]:
        suffix += 1
    return prefix, suffix


def _move_revisions(conn, note_id: str, old: str, new: str) -> None:
    if old == new:
        return
    rows = conn.execute(
        """SELECT id, start, end, replacement FROM note_revisions
           WHERE note_id=? AND reverted_at IS NULL AND start IS NOT NULL""",
        (note_id,),
    ).fetchall()
    if not rows:
        return
    prefix, suffix = _unchanged_edges(old, new)
    for row in rows:
        start, end = _offset(old, row["start"]), _offset(old, row["end"])
        after = None
        if end <= prefix:
            after = start
        elif start >= len(old) - suffix:
            after = start + len(new) - len(old)
        else:
            replacement = row["replacement"]
            candidate = new.find(replacement, max(0, prefix - len(replacement)))
            if candidate != -1 and new.find(replacement, candidate + 1) == -1:
                # A partially rewritten passage can only retain its mark if its text survives.
                if candidate + len(replacement) > prefix and candidate < len(new) - suffix + len(replacement):
                    after = candidate
        following_start = _utf16(new[:after]) if after is not None else None
        following_end = following_start + _utf16(row["replacement"]) if following_start is not None else None
        conn.execute("UPDATE note_revisions SET start=?,end=? WHERE id=?", (following_start, following_end, row["id"]))


def _advance(conn, row: Row, title: str, text: str | None, revision=None, revert_id=None) -> None:
    stamp = _now()
    if revert_id:
        conn.execute("UPDATE note_revisions SET reverted_at=?,start=NULL,end=NULL WHERE id=?", (stamp, revert_id))
    _move_revisions(conn, row["id"], row["markdown_snapshot"] or "", text or "")
    version = row["version"] + 1
    conn.execute(
        "UPDATE notes SET title=?,markdown_snapshot=?,version=?,updated_at=? WHERE id=?",
        (title, text, version, stamp, row["id"]),
    )
    if revision:
        conn.execute(
            """INSERT INTO note_revisions(id,note_id,kind,original,replacement,start,end,version,created_at)
               VALUES (?,?,'simplify',?,?,?,?,?,?)""",
            (revision["id"], row["id"], revision["original"], revision["replacement"],
             revision["start"], revision["end"], version, stamp),
        )


def _finish_pending(conn, row: Row) -> bool:
    pending = conn.execute("SELECT * FROM pending_note_writes WHERE note_id=?", (row["id"],)).fetchone()
    if pending is None:
        return True
    path = _path(row)
    actual = _read_markdown(path)
    requested = pending["markdown"]
    if actual not in (row["markdown_snapshot"], requested):
        _advance(conn, row, row["title"], actual)
        conn.execute("DELETE FROM pending_note_writes WHERE note_id=?", (row["id"],))
        return False

    if actual != requested:
        _atomic_markdown(path, requested)
    if requested is None:
        conn.execute("DELETE FROM notes WHERE id=?", (row["id"],))
    else:
        revision = json.loads(pending["revision_json"]) if pending["revision_json"] else None
        _advance(conn, row, pending["title"], requested, revision, pending["revert_id"])
        conn.execute("DELETE FROM pending_note_writes WHERE note_id=?", (row["id"],))
    return True


def recover_pending_notes() -> None:
    with db() as conn:
        waiting = [row[0] for row in conn.execute("SELECT note_id FROM pending_note_writes")]
    for note_id in waiting:
        try:
            with db() as conn:
                conn.execute("BEGIN IMMEDIATE")
                _finish_pending(conn, _note_row(conn, note_id))
        except (HTTPException, OSError):
            # Leave unreadable writes pending so fixing the file or path can make recovery possible.
            continue


def _current(conn, note_id: str) -> Row:
    row = _note_row(conn, note_id)
    if conn.execute("SELECT 1 FROM pending_note_writes WHERE note_id=?", (note_id,)).fetchone():
        _finish_pending(conn, row)
        conn.commit()
        conn.execute("BEGIN IMMEDIATE")
        row = _note_row(conn, note_id)
    actual = _read_markdown(_path(row))
    if actual != row["markdown_snapshot"]:
        _advance(conn, row, row["title"], actual)
        conn.commit()
        conn.execute("BEGIN IMMEDIATE")
        row = _note_row(conn, note_id)
    return row


def _expect_version(row: Row, version: int) -> None:
    if row["version"] != version:
        raise HTTPException(409, "This note changed. Reload it before applying this edit.")


def _stage(conn, note_id: str, title: str, markdown: str | None, *, revision=None, revert_id=None) -> None:
    conn.execute(
        "INSERT INTO pending_note_writes VALUES (?,?,?,?,?)",
        (note_id, title, markdown, json.dumps(revision) if revision else None, revert_id),
    )


def _apply(note_id: str) -> dict | None:
    with db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT * FROM notes WHERE id=?", (note_id,)).fetchone()
        success = row is None or _finish_pending(conn, row)
        result = conn.execute("SELECT * FROM notes WHERE id=?", (note_id,)).fetchone()
    if not success:
        raise HTTPException(409, "An external edit changed this note. Reload it to see the latest text.")
    return _note(result) if result is not None else None


@router.get("/spaces/{space_id}/notes", response_model=list[Note])
def list_notes(space_id: str):
    with db() as conn:
        require_space(conn, space_id)
        ids = [row["id"] for row in conn.execute(
            "SELECT id FROM notes WHERE space_id=? ORDER BY updated_at DESC, title", (space_id,)
        )]
    notes = []
    for note_id in ids:
        try:
            notes.append(read_note(note_id))
        except HTTPException as error:
            if error.status_code != 404:
                raise
    return notes


@router.post("/spaces/{space_id}/notes", response_model=Note, status_code=201)
def create_note(space_id: str, body: NoteCreate):
    return _create_note(space_id, body)


def _create_note(space_id: str, body: NoteCreate, summary_key: str | None = None):
    note_id = uid()
    basename = re.sub(r"[^a-z0-9]+", "-", body.title.lower()).strip("-")[:60] or "note"
    stamp = _now()
    with db() as conn:
        space = conn.execute("SELECT slug FROM spaces WHERE id=?", (space_id,)).fetchone()
        if space is None:
            raise HTTPException(404, "Space not found.")
        if body.module_id and not conn.execute(
            "SELECT 1 FROM modules WHERE id=? AND space_id=?", (body.module_id, space_id)
        ).fetchone():
            raise HTTPException(404, "Module not found in this space.")
        relative = f"spaces/{space['slug']}/notes/{basename}-{note_id[:12]}.md"
        conn.execute(
            "INSERT INTO notes(id,space_id,module_id,title,relative_path,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
            (note_id, space_id, body.module_id, body.title, relative, stamp, stamp),
        )
        if summary_key is not None:
            conn.execute("INSERT INTO study_summary_notes VALUES (?,?,?)", (space_id, summary_key, note_id))
        _stage(conn, note_id, body.title, body.markdown)
    return _apply(note_id)


@router.get("/notes/{note_id}", response_model=Note)
def read_note(note_id: str):
    with db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        return _note(_current(conn, note_id))


@router.patch("/notes/{note_id}", response_model=Note)
def patch_note(note_id: str, body: NotePatch):
    with db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = _current(conn, note_id)
        _expect_version(row, body.version)
        title = body.title if body.title is not None else row["title"]
        markdown = body.markdown if body.markdown is not None else row["markdown_snapshot"] or ""
        if title == row["title"] and markdown == row["markdown_snapshot"]:
            return _note(row)
        _stage(conn, note_id, title, markdown)
    return _apply(note_id)


@router.delete("/notes/{note_id}", status_code=204)
def delete_note(note_id: str, version: int | None = None) -> Response:
    with db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = _current(conn, note_id)
        if version is not None:
            _expect_version(row, version)
        _stage(conn, note_id, row["title"], None)
    _apply(note_id)
    return Response(status_code=204)


@router.get("/notes/{note_id}/revisions", response_model=list[NoteRevision])
def note_revisions(note_id: str):
    with db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _current(conn, note_id)
        return [dict(row) for row in conn.execute(
            "SELECT * FROM note_revisions WHERE note_id=? ORDER BY version DESC", (note_id,)
        )]


def _revision(note_id: str, revision_id: str) -> dict:
    with db() as conn:
        row = conn.execute(
            "SELECT * FROM note_revisions WHERE id=? AND note_id=?", (revision_id, note_id)
        ).fetchone()
        if not row:
            raise HTTPException(404, "Revision not found.")
        return dict(row)


@router.post("/notes/{note_id}/revisions/{revision_id}/revert", response_model=RevisionResult)
def revert_revision(note_id: str, revision_id: str, body: Version):
    with db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = _current(conn, note_id)
        _expect_version(row, body.version)
        revision = conn.execute(
            "SELECT * FROM note_revisions WHERE id=? AND note_id=?", (revision_id, note_id)
        ).fetchone()
        if revision is None:
            raise HTTPException(404, "Revision not found.")
        if revision["reverted_at"] or revision["start"] is None:
            raise HTTPException(409, "The simplified passage is no longer available to revert.")
        text = row["markdown_snapshot"] or ""
        start, end = _offset(text, revision["start"]), _offset(text, revision["end"])
        if text[start:end] != revision["replacement"]:
            raise HTTPException(409, "The simplified passage changed.")
        restored = text[:start] + revision["original"] + text[end:]
        _stage(conn, note_id, row["title"], restored, revert_id=revision_id)
    return {"note": _apply(note_id), "revision": _revision(note_id, revision_id)}


def _key(*parts) -> str:
    return hashlib.sha256(json.dumps(parts, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def _cached(kind: str, key: str):
    with db() as conn:
        row = conn.execute(
            "SELECT value FROM study_artifacts WHERE kind=? AND cache_key=?", (kind, key)
        ).fetchone()
        return json.loads(row["value"]) if row else None


def _save_cache(kind: str, key: str, value):
    with db() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO study_artifacts(kind,cache_key,value) VALUES (?,?,?)",
            (kind, key, json.dumps(value, ensure_ascii=False)),
        )


_locks: dict[str, tuple[asyncio.Lock, int]] = {}


@asynccontextmanager
async def _serial(key: str):
    lock, users = _locks.get(key, (asyncio.Lock(), 0))
    _locks[key] = (lock, users + 1)
    try:
        async with lock:
            yield
    finally:
        _, users = _locks[key]
        if users == 1:
            del _locks[key]
        else:
            _locks[key] = (lock, users - 1)


def _delta(job: JobContext):
    async def emit(text: str):
        await job.emit("delta", {"text": text})
    return emit


def _fixture_simplification(selected: str) -> str:
    cleaned = re.sub(r"\butiliz(e|es|ing)\b", lambda m: {"e": "use", "es": "uses", "ing": "using"}[m[1]], selected)
    cleaned = re.sub(r"\bin order to\b", "to", cleaned)
    cleaned = re.sub(r"\bdue to the fact that\b", "because", cleaned)
    return cleaned


def _simplified_markdown(original: str, response: str) -> str:
    original_links = {match[2]: match[0] for match in CITATION_LINK.finditer(original)}
    found = set()

    def preserve(match):
        if match[2] not in original_links:
            return ""
        found.add(match[2])
        return original_links[match[2]]

    rewritten = CITATION_LINK.sub(preserve, response).strip()
    links = [link for citation_id, link in original_links.items() if citation_id not in found]
    if links:
        rewritten = " ".join((rewritten, *links)).strip()
    if not rewritten:
        raise HTTPException(422, "Codex returned an empty simplification.")
    leading = original[:len(original) - len(original.lstrip())]
    trailing = original[len(original.rstrip()):]
    return leading + rewritten + trailing


@router.post("/notes/{note_id}/simplify", response_model=PendingJob, status_code=202)
async def simplify(note_id: str, body: Simplify):
    note = await asyncio.to_thread(read_note, note_id)
    _expect_version(note, body.version)
    text = note["markdown"]
    try:
        start, end = _offset(text, body.start), _offset(text, body.end)
    except ValueError:
        raise HTTPException(422, "Select a valid passage in the note.") from None
    for citation in CITATION_LINK.finditer(text):
        if citation.start() < start < citation.end():
            start = citation.start()
        if citation.start() < end < citation.end():
            end = citation.end()
    original = text[start:end]
    if start >= end or not original.strip() or len(original) > 12_000:
        raise HTTPException(422, "Select between 1 and 12,000 characters to simplify.")
    payload = {"passage": original, "before": text[max(0, start - 650):start], "after": text[end:end + 650]}
    provider = get_provider()
    key = _key("simplify-v1", provider.status(), body.preset, payload)

    if body.model:
        key = _key(key, body.model)

    async def worker(job):
        async with _serial(key):
            response = _cached("simplify", key)
            if response is None:
                response = await provider.text(
                    f"Rewrite only the selected passage. {PRESETS[body.preset]} Preserve original "
                    "meaning, caveats, formatting and all citation links. Return just the replacement Markdown.",
                    payload,
                    on_delta=_delta(job), model=body.model,
                    fixture=_fixture_simplification(original),
                )
                response = _simplified_markdown(original, response)
                _save_cache("simplify", key, response)
            else:
                await job.emit("delta", {"text": response})

        replacement = text[:start] + response + text[end:]
        if len(replacement) > 1_000_000:
            raise HTTPException(422, "The revised note would exceed the Markdown size limit.")
        revision = {
            "id": uid(), "original": original, "replacement": response,
            "start": _utf16(text[:start]), "end": _utf16(text[:start] + response),
        }
        with db() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = _current(conn, note_id)
            _expect_version(row, body.version)
            _stage(conn, note_id, row["title"], replacement, revision=revision)
        return {"note": _apply(note_id), "revision": _revision(note_id, revision["id"])}

    return start_job("simplify", worker)


def _citation(chunk: dict) -> dict:
    filename = chunk["filename"]
    locator = chunk["locator"]
    return {
        "id": chunk["id"],
        "source_id": chunk["source_id"],
        "filename": filename,
        "locator": locator,
        "label": f"{filename}, {locator}" if locator else filename,
        "original_url": chunk["original_url"],
    }


def _link(citation: dict) -> str:
    label = re.sub(r"([\\\[\]])", r"\\\1", citation["label"])
    label = " ".join(label.split())
    return f"[{label}](/api/v1/citations/{citation['id']})"


def _material(chunk: dict, size: int = 2_500) -> dict:
    return {"text": chunk["text"][:size], "citation": _link(_citation(chunk))}


def _figure_markdown(caption: str, figure_id: str) -> str:
    alt = re.sub(r"\\([\\\[\]])", r"\1", caption)
    alt = " ".join(alt.split())[:180]
    alt = re.sub(r"([\\\[\]])", r"\\\1", alt)
    return f"![{alt}](/api/v1/source-figures/{figure_id})"


def _figure_material(figure: dict) -> dict:
    caption = figure["caption"] or figure["locator"]
    return {
        "id": figure["id"],
        "source": figure["filename"],
        "locator": figure["locator"],
        "dimensions": f"{figure['width']}x{figure['height']}",
        "context": caption,
        "markdown": _figure_markdown(caption, figure["id"]),
    }


def _grounded(text: str, chunks: list[dict], figures: list[dict] | None = None) -> tuple[str, list[dict]]:
    allowed = {chunk["id"]: _citation(chunk) for chunk in chunks}
    allowed_figures = {figure["id"]: figure for figure in (figures or [])}
    cited = {}

    def figure(match):
        if item := allowed_figures.get(match[2]):
            alt = match[1].strip() or item["caption"] or item["locator"]
            return _figure_markdown(alt, item["id"])
        return ""

    def link(match):
        if citation := allowed.get(match[2]):
            cited[citation["id"]] = citation
            return _link(citation)
        return ""

    cleaned = FIGURE_LINK.sub(figure, text)
    cleaned = CITATION_LINK.sub(link, cleaned)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned).strip()
    return cleaned, list(cited.values())


def _summary_input(space_id: str, body: Summary) -> tuple[str, list[dict], list[dict]]:
    with db() as conn:
        require_space(conn, space_id)
        if body.source_ids:
            existing = conn.execute(
                "SELECT COUNT(*) FROM sources WHERE space_id=? AND id IN (SELECT value FROM json_each(?))",
                (space_id, json.dumps(body.source_ids)),
            ).fetchone()[0]
            if existing != len(set(body.source_ids)):
                raise HTTPException(404, "A selected source was not found in this space.")
        noun = None
        if body.module_id:
            module = conn.execute(
                "SELECT title FROM modules WHERE space_id=? AND id=?", (space_id, body.module_id)
            ).fetchone()
            if module is None:
                raise HTTPException(404, "Module not found in this space.")
            noun = module["title"]
    chunks = source_chunks(space_id, body.source_ids, body.module_id)
    if not chunks:
        raise HTTPException(422, "Import a source with readable text before summarizing.")
    if body.source_ids and set(body.source_ids) != {chunk["source_id"] for chunk in chunks}:
        raise HTTPException(422, "Some selected sources have no readable text in this scope.")
    figures = source_figures(space_id, body.source_ids, body.module_id)[:MAX_SUMMARY_FIGURES]
    if noun is None and len({chunk["source_id"] for chunk in chunks}) == 1:
        noun = chunks[0]["filename"]
    return body.title or (f"Summary of {noun}"[:180] if noun else "Study summary"), chunks, figures


def _summary_material(chunks: list[dict]) -> tuple[list[dict], list[dict], bool]:
    groups = defaultdict(list)
    for chunk in chunks:
        groups[chunk["source_id"]].append(chunk)
    source_budget = SUMMARY_BUDGET // len(groups)
    if source_budget < 180:
        raise HTTPException(422, "Select a smaller batch of sources to summarize.")
    materials, included = [], []
    sampled = False
    for group in groups.values():
        sizes = [len(chunk["text"]) + 120 for chunk in group]
        if sum(sizes) <= source_budget:
            materials.extend(_material(chunk, len(chunk["text"])) for chunk in group)
            included.extend(group)
            continue
        sampled = True
        count = min(len(group), max(1, source_budget // 950))
        size = max(60, source_budget // count - 120)
        indices = [round(index * (len(group) - 1) / (count - 1)) for index in range(count)] if count > 1 else [0]
        for index in indices:
            chunk = group[index]
            materials.append(_material(chunk, size))
            included.append(chunk)
    return materials, included, sampled


@router.post("/spaces/{space_id}/summaries", response_model=PendingJob, status_code=202)
async def summarize(space_id: str, body: Summary):
    title, chunks, figures = await asyncio.to_thread(_summary_input, space_id, body)
    materials, included, sampled = _summary_material(chunks)
    provider = get_provider()
    key = _key(
        SUMMARY_CACHE_VERSION,
        provider.status(),
        space_id,
        [chunk["id"] for chunk in chunks],
        [fig["id"] for fig in figures],
    )
    if body.model:
        key = _key(key, body.model)
    note_key = _key(key, title, body.module_id)

    async def worker(job):
        async with _serial(key):
            cached = _cached("summary", key)
            if cached is None:
                fixture_parts = [
                    f"{' '.join(chunk['text'][:320].split())} {_link(_citation(chunk))}"
                    for chunk in included[:8]
                ]
                if figures:
                    fixture_parts.append(_figure_material(figures[0])["markdown"])
                fixture = "\n\n".join(fixture_parts)
                payload = {"sources": materials, "sampled_excerpts": sampled}
                if figures:
                    payload["figures"] = [_figure_material(fig) for fig in figures]
                response = await provider.text(
                    SUMMARY_PROMPT,
                    payload,
                    on_delta=_delta(job), model=body.model,
                    fixture=fixture,
                )
                markdown, citations = _grounded(response, included, figures)
                if not markdown or not citations:
                    raise HTTPException(422, "The summary did not cite any supplied evidence. Retry generation.")
                if sampled:
                    markdown = "> This summary covers selected excerpts from the source material.\n\n" + markdown
                cached = {"markdown": markdown, "citations": citations}
                _save_cache("summary", key, cached)
                cache_hit = False
            else:
                await job.emit("delta", {"text": cached["markdown"]})
                cache_hit = True

            with db() as conn:
                existing = conn.execute(
                    "SELECT note_id FROM study_summary_notes WHERE space_id=? AND cache_key=?",
                    (space_id, note_key),
                ).fetchone()
            if existing:
                note = read_note(existing["note_id"])
            else:
                note = _create_note(space_id, NoteCreate(
                    title=title, markdown=cached["markdown"], module_id=body.module_id,
                ), summary_key=note_key)
            return {"note": note, "citations": cached["citations"], "cached": cache_hit, "sampled": sampled}

    return start_job("summary", worker)


def _chat_message(row: Row) -> dict:
    message = dict(row)
    message["citations"] = json.loads(row["citations"])
    return message


@router.get("/spaces/{space_id}/chat/{mode}", response_model=ChatHistory)
def chat_history(space_id: str, mode: Mode):
    with db() as conn:
        require_space(conn, space_id)
        rows = conn.execute(
            "SELECT * FROM chat_messages WHERE space_id=? AND mode=? ORDER BY rowid",
            (space_id, mode),
        )
        return {"messages": [_chat_message(row) for row in rows]}


def _chat_context(space_id: str, mode: Mode, body: ChatContext, message: str, new_handoff: bool = False) -> tuple[dict, list[dict]]:
    from .recall import concept_summaries, now

    note = read_note(body.note_id) if body.note_id else None
    if note and note["space_id"] != space_id:
        raise HTTPException(404, "Note not found in this space.")
    with db() as conn:
        require_space(conn, space_id)
        title = conn.execute("SELECT title FROM spaces WHERE id=?", (space_id,)).fetchone()["title"]
        history = list(conn.execute(
            """SELECT role,content,handoff_from FROM chat_messages
               WHERE space_id=? AND mode=? ORDER BY rowid DESC LIMIT 8""",
            (space_id, mode),
        ))
        mastery = concept_summaries(conn, space_id, now())[:12]
    query = "\n".join([message, (body.highlight or "")[:1600], note["title"] if note else ""])
    evidence = retrieve(space_id, query, limit=6)
    socratic = None
    if mode == "socratic":
        turns = []
        if not new_handoff:
            for prior in reversed(history):
                if prior["handoff_from"]:
                    turns.clear()
                if prior["role"] == "assistant":
                    turns.append(prior["content"])
        socratic = {
            "previous_question": turns[-1][-900:] if turns else None,
            "hint_level": min(3, len(turns)),
            "guidance": ("Probe the learner's starting point.", "Ask about the first relevant distinction.",
                         "Offer a concrete cue.", "Offer a partial worked step and ask the learner to finish.")[min(3, len(turns))],
        }
    return {
        "socratic_state": socratic,
        "space": title,
        "note": {"title": note["title"], "markdown": note["markdown"][:4200]} if note else None,
        "highlight": body.highlight,
        "mastery": mastery,
        "conversation": [
            {"role": row["role"], "content": row["content"][:2200]} for row in reversed(history)
        ],
        "learner_question": message,
        "sources": [_material(chunk) for chunk in evidence],
    }, evidence


def _chat_fixture(mode: Mode, evidence: list[dict]) -> str:
    if mode == "socratic":
        return "What part of this idea feels least clear to you?"
    if not evidence:
        return "I couldn't find a matching source in this space. Share the relevant passage and I can explain it."
    excerpt = " ".join(evidence[0]["text"][:425].split())
    return f"{excerpt} {_link(_citation(evidence[0]))}"


def _start_chat(space_id: str, mode: Mode, body: ChatContext, message: str, handoff_from: str | None = None):
    provider = get_provider()
    session = f"tutor:{data_dir()}:{space_id}:{mode}"

    async def worker(job):
        async with _serial(session):
            payload, evidence = await asyncio.to_thread(_chat_context, space_id, mode, body, message, bool(handoff_from))
            answer = await provider.text(
                f"{CHAT_RULES[mode]} {GROUNDING} Answer the latest learner question. "
                "Use the supplied bounded conversation as the authoritative history.",
                payload,
                session=session,
                on_delta=_delta(job), model=body.model,
                fixture=_chat_fixture(mode, evidence),
            )
            content, citations = _grounded(answer, evidence)
            if not content:
                raise HTTPException(422, "Codex returned an empty tutor response.")
            exchange = (
                ("user", message, [], handoff_from),
                ("assistant", content, citations, None),
            )
            with db() as conn:
                for role, text, saved_citations, handoff in exchange:
                    row = conn.execute(
                        """INSERT INTO chat_messages(id,space_id,mode,role,content,citations,created_at,handoff_from)
                           VALUES (?,?,?,?,?,?,?,?) RETURNING *""",
                        (uid(), space_id, mode, role, text, json.dumps(saved_citations), _now(), handoff),
                    ).fetchone()
            return {"message": _chat_message(row)}

    return start_job(f"tutor-{mode}", worker)


@router.post("/spaces/{space_id}/chat/{mode}", response_model=PendingJob, status_code=202)
async def chat(space_id: str, mode: Mode, body: ChatPrompt):
    message = body.message.strip()
    if not message:
        raise HTTPException(422, "Enter a tutor question.")
    with db() as conn:
        require_space(conn, space_id)
    return _start_chat(space_id, mode, body, message)


@router.post("/spaces/{space_id}/chat/{mode}/handoff", response_model=PendingJob, status_code=202)
async def handoff(space_id: str, mode: Mode, body: Handoff):
    with db() as conn:
        row = conn.execute(
            "SELECT rowid, mode, role, content FROM chat_messages WHERE id=? AND space_id=?",
            (body.message_id, space_id),
        ).fetchone()
        if row is None:
            raise HTTPException(404, "Tutor message not found in this space.")
        if row["mode"] == mode:
            raise HTTPException(422, "Select the other tutor for a handoff.")
        learner = row if row["role"] == "user" else conn.execute(
            """SELECT content FROM chat_messages WHERE space_id=? AND mode=? AND role='user' AND rowid<?
               ORDER BY rowid DESC LIMIT 1""",
            (space_id, row["mode"], row["rowid"]),
        ).fetchone()
    if learner is None:
        raise HTTPException(422, "There is no learner question to hand off.")
    # Only the learner's question crosses threads. A Direct answer must never enter Socratic history.
    return _start_chat(space_id, mode, body, learner["content"], handoff_from=body.message_id)


@router.post("/notes/{note_id}/pin", response_model=Note)
def pin_message(note_id: str, body: Pin):
    with db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = _current(conn, note_id)
        _expect_version(row, body.version)
        message = conn.execute(
            "SELECT mode,content FROM chat_messages WHERE id=? AND space_id=? AND role='assistant'",
            (body.message_id, row["space_id"]),
        ).fetchone()
        if not message:
            raise HTTPException(404, "Tutor reply not found in this space.")
        prefix = (row["markdown_snapshot"] or "").rstrip()
        section = f"### {message['mode'].title()} tutor\n\n{message['content']}"
        markdown = f"{prefix}\n\n{section}\n" if prefix else section + "\n"
        if len(markdown) > 1_000_000:
            raise HTTPException(422, "Pinning would exceed the Markdown size limit.")
        _stage(conn, note_id, row["title"], markdown)
    return _apply(note_id)


@router.get("/provider")
def provider_status():
    return get_provider().status()


@router.get("/provider/models", response_model=ModelCatalog)
async def available_models():
    try:
        return await get_provider().catalog()
    except ProviderError as error:
        raise HTTPException(503, str(error)) from error
