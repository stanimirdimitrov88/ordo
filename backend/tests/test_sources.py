import asyncio
import hashlib
import threading
from pathlib import Path

import httpx
import pymupdf
import pytest
from docx import Document
from fastapi import FastAPI
from pptx import Presentation
from pptx.util import Inches

from ordo import jobs, sources
from ordo.storage import db, migrate


@pytest.fixture
def local(tmp_path, monkeypatch):
    monkeypatch.setenv("ORDO_DATA_DIR", str(tmp_path))
    migrate()
    with db() as con:
        con.executemany("INSERT INTO spaces(id,title,slug,kind) VALUES (?,?,?,'course')",
                        [(s, s, s) for s in ("one", "two")])
        con.executemany("INSERT INTO modules(id,space_id,title,position) VALUES (?,'one',?,?)",
                        [("a", "Week A", 1), ("b", "Week B", 2)])
    return tmp_path


class Context:
    async def emit(self, *_):
        await asyncio.sleep(0)


async def ingest(root, filename, content, space="one", module=None):
    staged = root / filename
    staged.write_bytes(content)
    return await sources._ingest(Context(), space, module, filename,
                                 hashlib.sha256(content).hexdigest(), staged)


def test_pdf_and_office_locators(tmp_path):
    with pymupdf.open() as pdf:
        pdf.new_page().insert_text((54, 70), "First page")
        pdf.new_page().insert_text((54, 70), "Next page")
        pdf.save(tmp_path / "lecture.pdf")
    assert sources.extract(tmp_path / "lecture.pdf", ".pdf") == [
        ("p. 1", "First page"), ("p. 2", "Next page")]
    pptx = Presentation()
    for title in ["First slide", "Next slide"]:
        slide = pptx.slides.add_slide(pptx.slide_layouts[6])
        slide.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1)).text = title
    table = slide.shapes.add_table(1, 2, Inches(1), Inches(3), Inches(4), Inches(1)).table
    table.cell(0, 0).text, table.cell(0, 1).text = "a", "b"
    pptx.save(tmp_path / "lecture.pptx")
    assert sources.extract(tmp_path / "lecture.pptx", ".pptx") == [
        ("Slide 1", "First slide"), ("Slide 2", "Next slide\na | b")]
    doc = Document()
    doc.add_heading("Examples", 1)
    doc.add_paragraph("Definition")
    doc.add_table(rows=1, cols=1).cell(0, 0).text = "Worked example"
    doc.save(tmp_path / "lecture.docx")
    assert sources.extract(tmp_path / "lecture.docx", ".docx") == [
        ("Examples", "Examples\nDefinition\nWorked example")]


def test_markdown_and_text_boundaries(tmp_path):
    md = tmp_path / "lecture.md"
    md.write_text("# First\nOne\n```py\n# example\n```\n## Next\nTwo")
    assert sources.extract(md, ".md") == [
        ("First", "# First\nOne\n```py\n# example\n```"), ("Next", "## Next\nTwo")]
    txt = tmp_path / "lecture.txt"
    txt.write_text("a" * 2500 + "\n\nSecond paragraph")
    blocks = sources.extract(txt, ".txt")
    assert "".join(text for loc, text in blocks if loc == "Paragraph 1") == "a" * 2500
    assert max(len(text) for _, text in blocks) <= 1200
    assert blocks[-1] == ("Paragraph 2", "Second paragraph")


async def test_versions_scope_and_reuse(local):
    first = await ingest(local, "lecture.txt", b"synapse original", module="a")
    assert first["status"] == "keyword_only"
    original = sources.retrieve("one", 'synapse + "')[0]
    again = await ingest(local, "lecture.txt", b"synapse original", module="b")
    assert (again["version_id"], sorted(again["module_ids"])) == (first["version_id"], ["a", "b"])
    revised = await ingest(local, "lecture.txt", b"current dopamine")
    assert revised["version_id"] != first["version_id"] and revised["id"] == first["id"]
    await ingest(local, "lecture.txt", b"synapse foreign", space="two")
    assert sources.retrieve("one", "synapse") == []
    assert sources.retrieve("two", "synapse")[0]["text"] == "synapse foreign"
    assert sources.get_citation(original["id"])["text"] == "synapse original"
    archived_path = sources.original(first["version_id"]).path
    assert Path(archived_path).read_text() == "synapse original"
    assert sources.module_source_ids("one", "a") == [first["id"]]
    assert sources.retrieve("one", "dopamine", source_ids=[]) == []
    assert sources.source_chunks("one", module_id="b")[0]["text"] == "current dopamine"
    assert sources.source_chunks("one", source_ids=["unknown"], module_id="b") == []
    assert sources.retrieve("one", "dopamine", source_ids=[first["id"]])[0]["source_id"] == first["id"]
    assert (await ingest(local, "lecture.txt", b"synapse original"))["version_id"] == first["version_id"]
    assert len(sources.list_sources("one")) == 1


async def test_embedding_backfill_fusion_and_scoped_nearest(local, monkeypatch):
    import numpy as np
    # Controlled vectors exercise the real SQLite distance function and the backfill path offline.
    def embed(texts, *, query=False):
        vectors = []
        for text in texts:
            vec = np.zeros(384, dtype="<f4")
            vec[0 if "whiskers" in text or "feline" in text else 1] = 1
            vectors.append(vec.tobytes())
        return vectors

    old = await ingest(local, "chapter.txt", b"whiskers in mammals")
    monkeypatch.setattr(sources, "model_ready", lambda: True)
    monkeypatch.setattr(sources, "_embed", embed)
    sources.prepare_model()
    assert sources.list_sources("one")[0]["status"] == "ready"
    await ingest(local, "stars.txt", b"night sky")
    await ingest(local, "cats.txt", b"feline", space="two")
    assert sources.retrieve("one", "feline", limit=1)[0]["source_id"] == old["id"]
    assert sources.retrieve("one", "stars", source_ids=[old["id"]])[0]["source_id"] == old["id"]
    sources.prepare_model()
    with db() as con:
        assert con.execute("SELECT COUNT(*) FROM chunk_vectors").fetchone()[0] == 3


async def test_api_import_and_scan_status(local):
    app = FastAPI()
    app.include_router(sources.router, prefix="/api/v1")
    app.include_router(jobs.router, prefix="/api/v1")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url="http://test/api/v1") as client:
        with pymupdf.open() as pdf:
            pdf.new_page()
            scan = pdf.tobytes()
        response = await client.post("spaces/one/sources", files={"file": ("scan.pdf", scan)})
        assert response.status_code == 202
        job_id = response.json()["job_id"]
        for _ in range(100):
            await asyncio.sleep(.01)
            job = (await client.get(f"jobs/{job_id}")).json()
            if job["state"] != "running":
                break
        assert job["state"] == "completed"
        src = job["result"]
        assert src["status"] == "no_text" and src["chunk_count"] == 0
        assert (await client.get(f"source-versions/{src['version_id']}/file")).content == scan
        assert (await client.post("spaces/missing/sources",
                                  files={"file": ("a.txt", b"x")})).status_code == 404
        assert (await client.post("spaces/two/sources", files={"file": ("a.txt", b"x")},
                                  data={"module_id": "a"})).status_code == 404
        assert (await client.post("spaces/one/sources",
                                  files={"file": ("bad.exe", b"x")})).status_code == 415


async def test_cancel_during_parse_publishes_nothing(local, monkeypatch):
    entered, finish = threading.Event(), threading.Event()

    def slow_extract(*_):
        entered.set()
        finish.wait(3)
        return [("p. 1", "text")]

    monkeypatch.setattr(sources, "extract", slow_extract)
    task = asyncio.create_task(ingest(local, "wait.txt", b"wait"))
    await asyncio.to_thread(entered.wait, 2)
    task.cancel()
    finish.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert sources.list_sources("one") == []
