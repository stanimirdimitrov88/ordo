"""Local document extraction, immutable citation targets, and hybrid search."""

import asyncio
import hashlib
import io
import json
import os
import re
import tempfile
import threading
from collections.abc import Iterator
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Annotated, BinaryIO

from fastapi import APIRouter, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from .jobs import start_job
from .storage import data_dir, db, uid

router = APIRouter(tags=["Sources"])
MODEL = "BAAI/bge-small-en-v1.5"
MODEL_REPO = "Qdrant/bge-small-en-v1.5-onnx-Q"
MODEL_REVISION = "aa8f8b060edb00e03bfdd08813a2949946c8ba55"
MODEL_FILES = ("model_optimized.onnx", "config.json", "tokenizer.json",
               "tokenizer_config.json", "special_tokens_map.json")
SUPPORTED = {".pdf", ".docx", ".pptx", ".md", ".markdown", ".txt"}
FIGURE_MIN_WIDTH = 140
FIGURE_MIN_HEIGHT = 90
FIGURE_MIN_ASPECT = 0.15
FIGURE_MAX_ASPECT = 6.5
MAX_FIGURES_PER_SOURCE = 24
FIGURE_MIME_BY_EXT = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
    "gif": "image/gif",
}
CAPTION_HINT = re.compile(r"^(?:figure|fig\.?|diagram|chart|graph|table)\s*\d*[:.\-–—]?\s+\S", re.IGNORECASE)
_model_lock = threading.Lock()
# PyMuPDF documents must not be used concurrently in different Python threads.
_pdf_lock = threading.Lock()


@dataclass(frozen=True)
class ExtractedFigure:
    locator: str
    data: bytes
    ext: str
    mime_type: str
    width: int
    height: int
    caption: str


class Chunk(BaseModel):
    id: str
    source_id: str
    version_id: str
    filename: str
    locator: str
    ordinal: int
    text: str
    original_url: str


class Source(BaseModel):
    id: str
    filename: str
    version_id: str
    status: str
    chunk_count: int
    module_ids: list[str]


def _model_path() -> Path:
    return data_dir() / "models" / "bge-small-en-v1.5"


def model_ready() -> bool:
    return all((_model_path() / name).is_file() for name in MODEL_FILES)


@lru_cache(maxsize=1)
def _load_model(path: Path):
    from fastembed import TextEmbedding

    return TextEmbedding(model_name=MODEL, cache_dir=str(path),
                         specific_model_path=str(path), local_files_only=True,
                         providers=["CPUExecutionProvider"], threads=2)


def _embed(texts: list[str], *, query: bool = False) -> list[bytes]:
    if not model_ready():
        return []
    with _model_lock:
        model = _load_model(_model_path())
        vectors = model.query_embed(texts) if query else model.passage_embed(texts)
        return [v.astype("<f4", copy=False).tobytes() for v in vectors]


def prepare_model() -> Path:
    """Download only on explicit setup, verify inference, and finish any lexical-only imports."""
    path = _model_path()
    if not model_ready():
        from huggingface_hub import snapshot_download

        snapshot_download(MODEL_REPO, revision=MODEL_REVISION, local_dir=path,
                          allow_patterns=list(MODEL_FILES))
    if not model_ready() or len(_embed(["Verify local study embeddings"])[0]) != 384 * 4:
        raise RuntimeError("The English embedding model is incomplete. Run ordo setup again.")
    with db() as con:
        pending = [row[0] for row in con.execute(
            "SELECT id FROM source_versions WHERE status='keyword_only'"
        )]
    for version_id in pending:
        with db() as con:
            chunks = con.execute(
                "SELECT id,text FROM chunks WHERE version_id=? ORDER BY ordinal", (version_id,)
            ).fetchall()
        vectors = _embed([c["text"] for c in chunks])
        with db() as con:
            con.executemany("INSERT OR REPLACE INTO chunk_vectors VALUES (?,?)",
                            zip((c["id"] for c in chunks), vectors, strict=True))
            con.execute("UPDATE source_versions SET status='ready' WHERE id=?", (version_id,))
    return path


def _text_sections(path: Path, markdown: bool) -> Iterator[tuple[str, str]]:
    text = path.read_text(encoding="utf-8-sig")
    if "\x00" in text:
        raise ValueError("This file is not UTF-8 text.")
    if not markdown:
        for i, block in enumerate(re.split(r"\n[ \t]*\n+", text), 1):
            if block.strip():
                yield f"Paragraph {i}", block
        return
    heading, lines, fence = "Introduction", [], ""
    for line in text.splitlines():
        # A heading-looking line in a fenced code example belongs to the example.
        marker = re.match(r"^ {0,3}(`{3,}|~{3,})", line)
        if marker:
            chars = marker.group(1)
            if not fence:
                fence = chars
            elif chars.startswith(fence) and not line[marker.end():].strip():
                fence = ""
        match = re.match(r"^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$", line) if not fence else None
        if match:
            if lines:
                yield heading, "\n".join(lines)
            heading, lines = match.group(1), []
        lines.append(line)
    if lines:
        yield heading, "\n".join(lines)


def _pptx_shapes(shapes) -> Iterator[str]:
    from pptx.enum.shapes import MSO_SHAPE_TYPE
    for shape in shapes:
        if shape.shape_type == MSO_SHAPE_TYPE.GROUP:
            yield from _pptx_shapes(shape.shapes)
        elif shape.has_text_frame:
            yield shape.text_frame.text
        elif shape.has_table:
            for row in shape.table.rows:
                yield " | ".join(cell.text for cell in row.cells)


def _units(path: Path, suffix: str) -> Iterator[tuple[str, str]]:
    if suffix == ".pdf":
        import pymupdf
        with _pdf_lock, pymupdf.open(path) as document:
            if document.needs_pass:
                raise ValueError("Unlock the PDF before importing it.")
            for i, page in enumerate(document, 1):
                yield f"p. {i}", page.get_text("text", sort=True)
    elif suffix == ".pptx":
        from pptx import Presentation
        for i, slide in enumerate(Presentation(path).slides, 1):
            yield f"Slide {i}", "\n".join(_pptx_shapes(slide.shapes))
    elif suffix == ".docx":
        from docx import Document
        from docx.table import Table
        heading, lines = "Document", []
        for block in Document(path).iter_inner_content():
            if isinstance(block, Table):
                lines.extend(" | ".join(c.text for c in row.cells) for row in block.rows)
            else:
                if block.style and block.style.name.startswith("Heading") and block.text.strip():
                    if lines:
                        yield heading, "\n".join(lines)
                    heading, lines = block.text.strip(), []
                lines.append(block.text)
        if lines:
            yield heading, "\n".join(lines)
    elif suffix in {".txt", ".md", ".markdown"}:
        yield from _text_sections(path, suffix in {".md", ".markdown"})
    else:
        raise ValueError("Supported file formats are PDF, PPTX, DOCX, Markdown and TXT.")


def extract(path: Path, suffix: str) -> list[tuple[str, str]]:
    """Bound embedding inputs while retaining page/slide/section and original text order."""
    chunks = []
    for locator, text in _units(path, suffix):
        rest = text.strip().replace("\x00", "")
        while rest:
            split = min(len(rest), 1200)
            if split < len(rest):
                breaks = list(re.finditer(r"\s+", rest[600:split]))
                if breaks:
                    split = 600 + breaks[-1].end()
            chunks.append((locator, rest[:split].strip()))
            rest = rest[split:].lstrip()
    return chunks


def _valid_figure_size(width: int, height: int) -> bool:
    if width < FIGURE_MIN_WIDTH or height < FIGURE_MIN_HEIGHT:
        return False
    ratio = width / height
    return FIGURE_MIN_ASPECT <= ratio <= FIGURE_MAX_ASPECT


def _figure_caption(text: str, locator: str) -> str:
    lines = [" ".join(line.split()) for line in text.replace("\x00", "").splitlines()]
    lines = [line for line in lines if line]
    for line in lines:
        if CAPTION_HINT.match(line):
            return line[:220]
    snippet = " — ".join(lines[:3]) if lines else ""
    snippet = " ".join(snippet.split())[:220]
    return snippet or locator


def _extract_pdf_vector_figure(page, locator: str, caption: str, seen_hashes: set[str]) -> ExtractedFigure | None:
    import pymupdf

    page_rect = page.rect
    if page_rect.width <= 0 or page_rect.height <= 0:
        return None
    rects = []
    complex_count = 0
    total_items = 0
    for drawing in page.get_drawings():
        rect = drawing.get("rect")
        if not rect or rect.is_empty:
            continue
        if rect.width >= page_rect.width * 0.92 and rect.height >= page_rect.height * 0.92:
            continue
        rects.append(rect)
        items = drawing.get("items") or ()
        total_items += len(items)
        if len(items) >= 3 or any(item and item[0] in ("c", "qu") for item in items):
            complex_count += 1
    if len(rects) < 10 and total_items < 12 and not (len(rects) >= 4 and complex_count >= 2):
        return None
    union = pymupdf.Rect(rects[0])
    for rect in rects[1:]:
        union |= rect
    clip = (union + (-12, -12, 12, 12)) & page_rect
    if not _valid_figure_size(int(clip.width), int(clip.height)):
        return None
    pix = page.get_pixmap(clip=clip, dpi=150, alpha=False)
    if not _valid_figure_size(pix.width, pix.height):
        return None
    data = pix.tobytes("png")
    digest = hashlib.sha256(data).hexdigest()
    if digest in seen_hashes:
        return None
    seen_hashes.add(digest)
    return ExtractedFigure(locator, data, "png", "image/png", pix.width, pix.height, caption)


def _extract_pdf_figures(path: Path) -> list[ExtractedFigure]:
    import pymupdf

    figures: list[ExtractedFigure] = []
    seen_hashes: set[str] = set()
    seen_xrefs: set[int] = set()
    with _pdf_lock, pymupdf.open(path) as document:
        if document.needs_pass:
            return []
        page_count = len(document)
        xref_pages: dict[int, int] = {}
        if page_count >= 3:
            for page in document:
                for xref in {info[0] for info in page.get_images(full=True) if info[0] > 0}:
                    xref_pages[xref] = xref_pages.get(xref, 0) + 1
        template_threshold = max(3, (page_count + 1) // 2) if page_count >= 3 else page_count + 1
        for page_index, page in enumerate(document, 1):
            if len(figures) >= MAX_FIGURES_PER_SOURCE:
                break
            locator = f"p. {page_index}"
            caption = _figure_caption(page.get_text("text", sort=True), locator)
            page_found = 0
            for info in page.get_images(full=True):
                if len(figures) >= MAX_FIGURES_PER_SOURCE:
                    break
                xref, smask = info[0], info[1]
                if xref <= 0 or xref in seen_xrefs or xref_pages.get(xref, 0) >= template_threshold:
                    continue
                seen_xrefs.add(xref)
                try:
                    extracted = document.extract_image(xref)
                except (RuntimeError, ValueError):
                    continue
                if not extracted or not extracted.get("image"):
                    continue
                width = int(extracted.get("width") or 0)
                height = int(extracted.get("height") or 0)
                if not _valid_figure_size(width, height):
                    continue
                ext = str(extracted.get("ext") or "").lower()
                colorspace = int(extracted.get("colorspace") or 0)
                if smask > 0 or ext not in FIGURE_MIME_BY_EXT or colorspace >= 4:
                    try:
                        base_pix = pymupdf.Pixmap(document, xref)
                        if base_pix.n - base_pix.alpha >= 4:
                            base_pix = pymupdf.Pixmap(pymupdf.csRGB, base_pix)
                        if smask > 0:
                            mask_pix = pymupdf.Pixmap(document, smask)
                            pix = pymupdf.Pixmap(base_pix, mask_pix)
                        else:
                            pix = base_pix
                        data = pix.tobytes("png")
                        width, height = pix.width, pix.height
                        ext, mime_type = "png", "image/png"
                    except (RuntimeError, ValueError):
                        continue
                else:
                    data = extracted["image"]
                    ext = "jpg" if ext == "jpeg" else ext
                    mime_type = FIGURE_MIME_BY_EXT[ext]
                if not _valid_figure_size(width, height):
                    continue
                digest = hashlib.sha256(data).hexdigest()
                if digest in seen_hashes:
                    continue
                seen_hashes.add(digest)
                figures.append(ExtractedFigure(locator, data, ext, mime_type, width, height, caption))
                page_found += 1
            if page_found == 0 and len(figures) < MAX_FIGURES_PER_SOURCE:
                try:
                    vector = _extract_pdf_vector_figure(page, locator, caption, seen_hashes)
                except (RuntimeError, ValueError):
                    vector = None
                if vector:
                    figures.append(vector)
    return figures


def _pptx_pictures(shapes):
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    for shape in shapes:
        if shape.shape_type == MSO_SHAPE_TYPE.GROUP:
            yield from _pptx_pictures(shape.shapes)
            continue
        try:
            image = shape.image
        except (AttributeError, ValueError):
            continue
        if image is not None:
            yield image


def _extract_pptx_figures(path: Path) -> list[ExtractedFigure]:
    from PIL import Image, UnidentifiedImageError
    from pptx import Presentation

    figures: list[ExtractedFigure] = []
    seen_hashes: set[str] = set()
    presentation = Presentation(path)
    for slide_index, slide in enumerate(presentation.slides, 1):
        if len(figures) >= MAX_FIGURES_PER_SOURCE:
            break
        locator = f"Slide {slide_index}"
        caption = _figure_caption("\n".join(_pptx_shapes(slide.shapes)), locator)
        for image in _pptx_pictures(slide.shapes):
            if len(figures) >= MAX_FIGURES_PER_SOURCE:
                break
            blob = image.blob
            if not blob:
                continue
            ext = (image.ext or "").lower().lstrip(".")
            try:
                with Image.open(io.BytesIO(blob)) as opened:
                    width, height = opened.size
                    if not _valid_figure_size(width, height):
                        continue
                    if ext in FIGURE_MIME_BY_EXT:
                        data = blob
                        out_ext = "jpg" if ext == "jpeg" else ext
                        mime_type = FIGURE_MIME_BY_EXT[out_ext]
                    else:
                        converted = opened.convert("RGBA" if "A" in opened.getbands() else "RGB")
                        buffer = io.BytesIO()
                        converted.save(buffer, format="PNG")
                        data = buffer.getvalue()
                        out_ext, mime_type = "png", "image/png"
            except (UnidentifiedImageError, OSError, ValueError):
                continue
            digest = hashlib.sha256(data).hexdigest()
            if digest in seen_hashes:
                continue
            seen_hashes.add(digest)
            figures.append(ExtractedFigure(locator, data, out_ext, mime_type, width, height, caption))
    return figures


def extract_figures(path: Path, suffix: str) -> list[ExtractedFigure]:
    """Extract informative raster/slide figures from PDF and PPTX sources."""
    if suffix == ".pdf":
        return _extract_pdf_figures(path)
    if suffix == ".pptx":
        return _extract_pptx_figures(path)
    return []


CHUNK_SELECT = """SELECT c.id,c.version_id,c.ordinal,c.locator,c.text,
                         s.id AS source_id,s.filename
                  FROM chunks c JOIN source_versions v ON c.version_id=v.id
                  JOIN sources s ON v.source_id=s.id"""
ACTIVE = "s.space_id=? AND c.version_id=s.current_version_id"


def _scope(space_id: str, source_ids: list[str] | None):
    if source_ids is None:
        return ACTIVE, [space_id]
    return ACTIVE + " AND s.id IN (SELECT value FROM json_each(?))", [space_id, json.dumps(source_ids)]


def _chunk(row) -> dict:
    item = dict(row)
    url = f"/api/v1/source-versions/{item['version_id']}/file"
    if item["filename"].lower().endswith(".pdf") and item["locator"].startswith("p. "):
        url += "#page=" + item["locator"][3:]
    item["original_url"] = url
    return item


def module_source_ids(space_id: str, module_id: str) -> list[str]:
    with db() as con:
        if not con.execute("SELECT id FROM modules WHERE id=? AND space_id=?",
                           (module_id, space_id)).fetchone():
            raise HTTPException(404, "Module not found in this space.")
        return [r[0] for r in con.execute(
            "SELECT source_id FROM module_sources JOIN sources ON sources.id=source_id "
            "WHERE module_id=? AND space_id=? ORDER BY filename", (module_id, space_id))]


FIGURE_SELECT = """SELECT f.id,f.version_id,f.ordinal,f.locator,f.relative_path,
                          f.mime_type,f.width,f.height,f.caption,
                          s.id AS source_id,s.filename
                   FROM source_figures f JOIN source_versions v ON f.version_id=v.id
                   JOIN sources s ON v.source_id=s.id"""


def _figure_dict(row) -> dict:
    item = dict(row)
    item.pop("relative_path", None)
    item["url"] = f"/api/v1/source-figures/{item['id']}"
    return item


def _write_figures(version_relative_dir: Path, version_id: str,
                   figures: list[ExtractedFigure]) -> tuple[list[tuple], list[Path]]:
    if not figures:
        return [], []
    root = data_dir()
    rel_dir = version_relative_dir / "figures"
    target_dir = root / rel_dir
    target_dir.mkdir(parents=True, exist_ok=True)
    rows: list[tuple] = []
    written: list[Path] = []
    for ordinal, figure in enumerate(figures):
        figure_id = uid()
        rel_path = rel_dir / f"{ordinal:02d}-{figure_id[:8]}.{figure.ext}"
        full_path = root / rel_path
        full_path.write_bytes(figure.data)
        written.append(full_path)
        rows.append((
            figure_id, version_id, ordinal, figure.locator, str(rel_path),
            figure.mime_type, figure.width, figure.height, figure.caption,
        ))
    return rows, written


def _backfill_version_figures(version_id: str, relative_path: str, filename: str) -> None:
    suffix = Path(filename).suffix.lower()
    root = data_dir()
    source_path = root / relative_path
    extracted: list[ExtractedFigure] = []
    if suffix in {".pdf", ".pptx"} and not source_path.is_symlink() and source_path.resolve().is_relative_to(root) and source_path.is_file():
        try:
            extracted = extract_figures(source_path, suffix)
        except (OSError, ValueError, RuntimeError):
            extracted = []
    written: list[Path] = []
    try:
        with db() as con:
            con.execute("BEGIN IMMEDIATE")
            row = con.execute(
                "SELECT figures_extracted, relative_path FROM source_versions WHERE id=?",
                (version_id,),
            ).fetchone()
            if not row or row["figures_extracted"]:
                return
            if extracted:
                rows, written = _write_figures(Path(row["relative_path"]).parent, version_id, extracted)
                con.executemany(
                    "INSERT INTO source_figures(id,version_id,ordinal,locator,relative_path,"
                    "mime_type,width,height,caption) VALUES (?,?,?,?,?,?,?,?,?)",
                    rows,
                )
            con.execute("UPDATE source_versions SET figures_extracted=1 WHERE id=?", (version_id,))
    except BaseException:
        for path in written:
            path.unlink(missing_ok=True)
        raise


def _active_version_scope(space_id: str, source_ids: list[str] | None, module_id: str | None) -> tuple[str, list]:
    condition = "s.space_id=? AND v.id=s.current_version_id"
    args: list = [space_id]
    if source_ids is not None:
        condition += " AND s.id IN (SELECT value FROM json_each(?))"
        args.append(json.dumps(source_ids))
    if module_id is not None:
        condition += " AND s.id IN (SELECT value FROM json_each(?))"
        args.append(json.dumps(module_source_ids(space_id, module_id)))
    return condition, args


def source_figures(space_id: str, source_ids: list[str] | None = None,
                   module_id: str | None = None) -> list[dict]:
    condition, args = _active_version_scope(space_id, source_ids, module_id)
    with db() as con:
        pending = con.execute(
            "SELECT v.id,v.relative_path,s.filename FROM source_versions v "
            f"JOIN sources s ON v.source_id=s.id WHERE {condition} AND v.figures_extracted=0",
            args,
        ).fetchall()
    for row in pending:
        _backfill_version_figures(row["id"], row["relative_path"], row["filename"])
    with db() as con:
        return [_figure_dict(r) for r in con.execute(
            f"{FIGURE_SELECT} WHERE {condition} ORDER BY s.filename,f.ordinal", args)]


def source_chunks(space_id: str, source_ids: list[str] | None = None,
                  module_id: str | None = None) -> list[dict]:
    condition, args = _scope(space_id, source_ids)
    if module_id is not None:
        condition += " AND s.id IN (SELECT value FROM json_each(?))"
        args.append(json.dumps(module_source_ids(space_id, module_id)))
    with db() as con:
        return [_chunk(r) for r in con.execute(
            f"{CHUNK_SELECT} WHERE {condition} ORDER BY s.filename,c.ordinal", args)]


def get_citation(chunk_id: str) -> dict:
    with db() as con:
        row = con.execute(f"{CHUNK_SELECT} WHERE c.id=?", (chunk_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Citation not found.")
    return _chunk(row)


def retrieve(space_id: str, query: str, limit: int = 6, source_ids: list[str] | None = None) -> list[dict]:
    """Fuse the in-scope lexical and semantic rankings using reciprocal rank fusion."""
    if not query.strip() or limit <= 0 or source_ids == []:
        return []
    condition, args = _scope(space_id, source_ids)
    words = list(dict.fromkeys(re.findall(r"[^\W_]+", query, flags=re.UNICODE)))[:64]
    depth = max(24, limit * 4)
    joins = """FROM chunks c JOIN source_versions v ON c.version_id=v.id
               JOIN sources s ON v.source_id=s.id"""
    ranks = []
    with db() as con:
        if words:
            expression = " OR ".join(f'"{w}"' for w in words)
            ranks.append(con.execute(
                f"SELECT c.id {joins} JOIN chunks_fts ON chunks_fts.rowid=c.rowid "
                f"WHERE {condition} AND chunks_fts MATCH ? ORDER BY rank,c.id LIMIT ?",
                [*args, expression, depth]).fetchall())
    vectors = _embed([query], query=True)
    if vectors:
        with db() as con:
            ranks.append(con.execute(
                f"SELECT c.id {joins} JOIN chunk_vectors e ON e.chunk_id=c.id WHERE {condition} "
                "ORDER BY vec_distance_cosine(e.embedding, ?),c.id LIMIT ?",
                [*args, vectors[0], depth]).fetchall())
    scores: dict[str, float] = {}
    for ranking in ranks:
        for rank, (chunk_id,) in enumerate(ranking, 1):
            scores[chunk_id] = scores.get(chunk_id, 0) + 1 / (60 + rank)
    ranked_ids = sorted(scores, key=lambda key: (-scores[key], key))[:limit]
    with db() as con:
        by_id = {r["id"]: _chunk(r) for r in con.execute(
            f"{CHUNK_SELECT} WHERE {condition} AND c.id IN (SELECT value FROM json_each(?))",
            [*args, json.dumps(ranked_ids)])}
    return [by_id[i] for i in ranked_ids if i in by_id]


def _check_destination(con, space_id: str, module_id: str | None) -> str:
    space = con.execute("SELECT slug FROM spaces WHERE id=?", (space_id,)).fetchone()
    if not space:
        raise HTTPException(404, "Space not found.")
    if module_id and not con.execute(
        "SELECT id FROM modules WHERE space_id=? AND id=?", (space_id, module_id)
    ).fetchone():
        raise HTTPException(404, "Module not found in this space.")
    return space["slug"]


def _set_current(con, source_id: str, version_id: str, module_id: str | None):
    con.execute("UPDATE sources SET current_version_id=? WHERE id=?", (version_id, source_id))
    if module_id:
        con.execute("INSERT OR IGNORE INTO module_sources(module_id,source_id) VALUES (?,?)",
                    (module_id, source_id))
    row = con.execute(
        "SELECT s.id,s.filename,v.id AS version_id,v.status,"
        "(SELECT count(*) FROM chunks c WHERE c.version_id=v.id) AS chunk_count "
        "FROM sources s JOIN source_versions v ON v.id=s.current_version_id WHERE s.id=?",
        (source_id,)).fetchone()
    return dict(row, module_ids=[r[0] for r in con.execute(
        "SELECT module_id FROM module_sources WHERE source_id=? ORDER BY module_id", (source_id,))])


def _reuse(con, space_id, filename, digest, module_id):
    existing = con.execute(
        "SELECT s.id,v.id AS version_id FROM sources s JOIN source_versions v ON v.source_id=s.id "
        "WHERE s.space_id=? AND s.filename=? AND v.sha256=?", (space_id, filename, digest)).fetchone()
    if existing:
        return _set_current(con, existing["id"], existing["version_id"], module_id)
    return None


def _publish(space_id: str, module_id: str | None, filename: str, digest: str, staged: Path,
             chunks: list[tuple[str, str]], vectors: list[bytes],
             figures: list[ExtractedFigure] | None = None) -> dict:
    version_id = uid()
    destination = None
    written_figures: list[Path] = []
    try:
        with db() as con:
            con.execute("BEGIN IMMEDIATE")
            slug = _check_destination(con, space_id, module_id)
            duplicate = _reuse(con, space_id, filename, digest, module_id)
            if duplicate:
                return duplicate
            row = con.execute("SELECT id FROM sources WHERE space_id=? AND filename=?",
                              (space_id, filename)).fetchone()
            source_id = row["id"] if row else uid()
            if not row:
                con.execute("INSERT INTO sources(id,space_id,filename) VALUES (?,?,?)",
                            (source_id, space_id, filename))
            # The rename publishes a complete file before any transaction can expose its version.
            version_dir = Path("spaces") / slug / "sources" / source_id / version_id
            relative = version_dir / filename
            destination = data_dir() / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            os.replace(staged, destination)
            status = "ready" if vectors else ("keyword_only" if chunks else "no_text")
            con.execute(
                "INSERT INTO source_versions(id,source_id,sha256,relative_path,status,figures_extracted) "
                "VALUES (?,?,?,?,?,1)",
                (version_id, source_id, digest, str(relative), status),
            )
            rows = [(uid(), version_id, i, loc, text) for i, (loc, text) in enumerate(chunks)]
            con.executemany("INSERT INTO chunks(id,version_id,ordinal,locator,text) VALUES (?,?,?,?,?)", rows)
            if vectors:
                con.executemany("INSERT INTO chunk_vectors VALUES (?,?)",
                                zip((r[0] for r in rows), vectors, strict=True))
            if figures:
                figure_rows, written_figures = _write_figures(version_dir, version_id, figures)
                con.executemany(
                    "INSERT INTO source_figures(id,version_id,ordinal,locator,relative_path,"
                    "mime_type,width,height,caption) VALUES (?,?,?,?,?,?,?,?,?)",
                    figure_rows,
                )
            result = _set_current(con, source_id, version_id, module_id)
        return result
    except BaseException:
        for fig_path in written_figures:
            fig_path.unlink(missing_ok=True)
        if destination and destination.exists():
            destination.unlink()
        raise


def _stage(original: BinaryIO, staged: Path) -> str:
    digest = hashlib.sha256()
    with staged.open("wb") as target:
        while block := original.read(1024 * 1024):
            digest.update(block)
            target.write(block)
    return digest.hexdigest()


async def _ingest(ctx, space_id: str, module_id: str | None, filename: str,
                  digest: str, staged: Path) -> dict:
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        _check_destination(con, space_id, module_id)
        duplicate = _reuse(con, space_id, filename, digest, module_id)
    if duplicate:
        return duplicate
    suffix = Path(filename).suffix.lower()
    await ctx.emit("progress", {"message": "Extracting text"})
    chunks = await asyncio.to_thread(extract, staged, suffix)
    figures: list[ExtractedFigure] = []
    if suffix in {".pdf", ".pptx"}:
        await ctx.emit("progress", {"message": "Extracting figures"})
        figures = await asyncio.to_thread(extract_figures, staged, suffix)
    vectors = []
    if chunks and model_ready():
        for i in range(0, len(chunks), 32):
            await ctx.emit("progress", {"message": "Indexing locally", "done": i, "total": len(chunks)})
            vectors.extend(await asyncio.to_thread(_embed, [t for _, t in chunks[i:i + 32]]))
    await ctx.emit("progress", {"message": "Saving source"})
    # Commit and return without yielding: a cancelled job never publishes a partial source.
    return _publish(space_id, module_id, filename, digest, staged, chunks, vectors, figures)


class ImportJob(BaseModel):
    job_id: str


@router.post("/spaces/{space_id}/sources", status_code=202, response_model=ImportJob)
async def upload(space_id: str, file: Annotated[UploadFile, File()],
                 module_id: Annotated[str | None, Form()] = None):
    filename = Path((file.filename or "").replace("\\", "/")).name
    if not filename or "\x00" in filename or len(os.fsencode(filename)) > 255:
        raise HTTPException(422, "Invalid filename.")
    if Path(filename).suffix.lower() not in SUPPORTED:
        raise HTTPException(415, "Choose a PDF, PPTX, DOCX, Markdown, or TXT file.")
    with db() as con:
        _check_destination(con, space_id, module_id)
    staging = data_dir() / ".staging"
    staging.mkdir(parents=True, exist_ok=True)
    temporary = tempfile.TemporaryDirectory(dir=staging)
    staged = Path(temporary.name) / filename
    try:
        digest = await asyncio.to_thread(_stage, file.file, staged)

        async def run(ctx):
            try:
                return await _ingest(ctx, space_id, module_id, filename, digest, staged)
            finally:
                temporary.cleanup()

        return start_job("import", run)
    except BaseException:
        temporary.cleanup()
        raise


@router.get("/spaces/{space_id}/sources", response_model=list[Source])
def list_sources(space_id: str) -> list[dict]:
    with db() as con:
        _check_destination(con, space_id, None)
        rows = con.execute(
            "SELECT s.id,s.filename,v.id AS version_id,v.status,"
            "(SELECT count(*) FROM chunks c WHERE c.version_id=v.id) AS chunk_count,"
            "(SELECT json_group_array(module_id) FROM module_sources m WHERE m.source_id=s.id) AS modules "
            "FROM sources s JOIN source_versions v ON v.id=s.current_version_id "
            "WHERE s.space_id=? ORDER BY s.filename", (space_id,)).fetchall()
    results = []
    for row in rows:
        item = dict(row)
        item["module_ids"] = json.loads(item.pop("modules"))
        results.append(item)
    return results


@router.get("/spaces/{space_id}/search", response_model=list[Chunk])
def search(space_id: str, q: Annotated[str, Query(min_length=1, max_length=4000)],
           source_id: Annotated[list[str] | None, Query()] = None, module_id: str | None = None,
           limit: Annotated[int, Query(ge=1, le=50)] = 6):
    with db() as con:
        _check_destination(con, space_id, module_id)
    if module_id:
        members = module_source_ids(space_id, module_id)
        source_id = members if source_id is None else list(set(source_id).intersection(members))
    return retrieve(space_id, q, limit=limit, source_ids=source_id)


@router.get("/citations/{chunk_id}", response_model=Chunk)
def citation(chunk_id: str):
    return get_citation(chunk_id)


@router.get("/source-figures/{figure_id}", response_class=FileResponse)
def source_figure(figure_id: str):
    with db() as con:
        row = con.execute(
            "SELECT relative_path,mime_type FROM source_figures WHERE id=?",
            (figure_id,),
        ).fetchone()
    if not row:
        raise HTTPException(404, "Source figure not found.")
    root = data_dir()
    path = root / row["relative_path"]
    if path.is_symlink() or not path.resolve().is_relative_to(root):
        raise HTTPException(409, "The figure path points outside its storage location.")
    if not path.is_file():
        raise HTTPException(410, "The figure file is missing from the data directory.")
    return FileResponse(
        path,
        filename=path.name,
        media_type=row["mime_type"],
        content_disposition_type="inline",
        headers={"X-Content-Type-Options": "nosniff"},
    )


@router.get("/source-versions/{version_id}/file", response_class=FileResponse)
def original(version_id: str):
    with db() as con:
        row = con.execute(
            "SELECT v.relative_path,s.filename FROM source_versions v JOIN sources s ON v.source_id=s.id "
            "WHERE v.id=?", (version_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Source version not found.")
    path = data_dir() / row["relative_path"]
    if not path.is_file():
        raise HTTPException(410, "The original file is missing from the data directory.")
    suffix = path.suffix.lower()
    media = {".pdf": "application/pdf", ".md": "text/plain", ".txt": "text/plain"}
    return FileResponse(path, filename=row["filename"], media_type=media.get(suffix),
                        content_disposition_type="inline" if suffix in media else "attachment",
                        headers={"X-Content-Type-Options": "nosniff"})


@router.get("/spaces/{space_id}/sources/{source_id}/chunks", response_model=list[Chunk])
def read_source(space_id: str, source_id: str):
    with db() as con:
        if not con.execute("SELECT id FROM sources WHERE space_id=? AND id=?",
                           (space_id, source_id)).fetchone():
            raise HTTPException(404, "Source not found.")
    return source_chunks(space_id, source_ids=[source_id])
