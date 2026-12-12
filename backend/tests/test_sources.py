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


def _png_bytes(width: int, height: int, color: tuple[int, int, int]) -> bytes:
    import io
    from PIL import Image

    buf = io.BytesIO()
    img = Image.new("RGB", (width, height), color)
    img.save(buf, format="PNG")
    return buf.getvalue()


def _jpeg_bytes(width: int, height: int, color: tuple[int, int, int]) -> bytes:
    import io
    from PIL import Image

    buf = io.BytesIO()
    img = Image.new("RGB", (width, height), color)
    img.save(buf, format="JPEG")
    return buf.getvalue()


async def test_pdf_figure_extraction_filters_dedupes_and_serves(local):
    diagram = _png_bytes(320, 200, (50, 87, 66))
    tiny_icon = _png_bytes(40, 40, (120, 120, 120))
    thin_banner = _png_bytes(500, 20, (200, 200, 200))

    with pymupdf.open() as pdf:
        p1 = pdf.new_page()
        p1.insert_text((54, 70), "Attention overview\nFigure 1: Scaled dot-product attention")
        p1.insert_image(pymupdf.Rect(54, 110, 374, 310), stream=diagram)
        p1.insert_image(pymupdf.Rect(54, 330, 94, 370), stream=tiny_icon)
        p1.insert_image(pymupdf.Rect(54, 390, 554, 410), stream=thin_banner)

        p2 = pdf.new_page()
        p2.insert_text((54, 70), "Repeated slide diagram")
        p2.insert_image(pymupdf.Rect(54, 110, 374, 310), stream=diagram)

        p3 = pdf.new_page()
        p3.insert_text((54, 70), "Encoder-decoder vector architecture")
        shape = p3.new_shape()
        for idx in range(6):
            y = 110 + idx * 32
            shape.draw_rect(pymupdf.Rect(60, y, 220, y + 22))
            shape.draw_line((220, y + 11), (320, y + 11))
            shape.draw_rect(pymupdf.Rect(320, y, 440, y + 22))
        shape.finish(color=(0.2, 0.34, 0.26), fill=(0.9, 0.92, 0.87), width=1.5)
        shape.commit()
        pdf_bytes = pdf.tobytes()

    src = await ingest(local, "slides.pdf", pdf_bytes)
    figs = sources.source_figures("one", source_ids=[src["id"]])
    assert len(figs) == 2
    assert figs[0]["locator"] == "p. 1"
    assert figs[0]["width"] == 320 and figs[0]["height"] == 200
    assert figs[0]["mime_type"] == "image/png"
    assert figs[0]["caption"] == "Figure 1: Scaled dot-product attention"
    assert figs[1]["locator"] == "p. 3"
    assert figs[1]["mime_type"] == "image/png"
    assert figs[1]["width"] >= 140 and figs[1]["height"] >= 90

    app = FastAPI()
    app.include_router(sources.router, prefix="/api/v1")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url="http://test/api/v1") as client:
        res = await client.get(f"source-figures/{figs[0]['id']}")
        assert res.status_code == 200
        assert res.headers["content-type"].startswith("image/png")
        assert res.headers["x-content-type-options"] == "nosniff"
        assert "inline" in res.headers.get("content-disposition", "")
        import io
        from PIL import Image
        with Image.open(io.BytesIO(res.content)) as loaded:
            assert loaded.size == (320, 200)
            assert loaded.getpixel((10, 10)) == (50, 87, 66)

        assert (await client.get("source-figures/missing-id")).status_code == 404

        with db() as con:
            con.execute("UPDATE source_figures SET relative_path='../escape.png' WHERE id=?", (figs[1]["id"],))
        assert (await client.get(f"source-figures/{figs[1]['id']}")).status_code == 409


async def test_pptx_figure_extraction_and_lazy_backfill(local):
    import io

    chart_png = _png_bytes(300, 180, (40, 90, 60))
    tiny_png = _png_bytes(32, 32, (10, 10, 10))
    photo_jpg = _jpeg_bytes(280, 160, (90, 60, 40))

    pptx = Presentation()
    s1 = pptx.slides.add_slide(pptx.slide_layouts[6])
    s1.shapes.add_textbox(Inches(0.5), Inches(0.3), Inches(6), Inches(0.8)).text = "Gradient Descent Overview"
    s1.shapes.add_picture(io.BytesIO(chart_png), Inches(0.5), Inches(1.2), width=Inches(4))
    s1.shapes.add_picture(io.BytesIO(tiny_png), Inches(5.0), Inches(1.2), width=Inches(0.4))

    s2 = pptx.slides.add_slide(pptx.slide_layouts[6])
    s2.shapes.add_textbox(Inches(0.5), Inches(0.3), Inches(6), Inches(0.8)).text = "Figure 2: Loss surface contours"
    s2.shapes.add_picture(io.BytesIO(chart_png), Inches(0.5), Inches(1.2), width=Inches(4))
    s2.shapes.add_picture(io.BytesIO(photo_jpg), Inches(4.8), Inches(1.2), width=Inches(3.5))

    buf = io.BytesIO()
    pptx.save(buf)
    src = await ingest(local, "deck.pptx", buf.getvalue(), module="a")

    figs = sources.source_figures("one", module_id="a")
    assert len(figs) == 2
    assert [(f["locator"], f["mime_type"], f["width"], f["height"]) for f in figs] == [
        ("Slide 1", "image/png", 300, 180),
        ("Slide 2", "image/jpeg", 280, 160),
    ]
    assert figs[1]["caption"] == "Figure 2: Loss surface contours"

    # Simulate a pre-migration-005 source version with figures_extracted=0 and no figure rows.
    with db() as con:
        for row in con.execute("SELECT relative_path FROM source_figures WHERE version_id=?", (src["version_id"],)):
            (local / row["relative_path"]).unlink(missing_ok=True)
        con.execute("DELETE FROM source_figures WHERE version_id=?", (src["version_id"],))
        con.execute("UPDATE source_versions SET figures_extracted=0 WHERE id=?", (src["version_id"],))

    backfilled = sources.source_figures("one", source_ids=[src["id"]])
    assert len(backfilled) == 2
    assert [f["locator"] for f in backfilled] == ["Slide 1", "Slide 2"]
    with db() as con:
        assert con.execute("SELECT figures_extracted FROM source_versions WHERE id=?",
                           (src["version_id"],)).fetchone()[0] == 1
    # Calling again reuses the persisted rows without re-extracting.
    assert [f["id"] for f in sources.source_figures("one", source_ids=[src["id"]])] == [f["id"] for f in backfilled]
