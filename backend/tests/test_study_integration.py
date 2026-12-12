import asyncio
import time

import pytest
from fastapi.testclient import TestClient
from pydantic import BaseModel

from ordo.app import create_app
from ordo.provider import ProviderAdapter, ProviderError
from ordo.storage import db
from ordo.study import _stage


@pytest.fixture
def local(tmp_path, monkeypatch):
    monkeypatch.setenv("ORDO_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("ORDO_AI_PROVIDER", "fixture")
    with TestClient(create_app()) as client:
        yield client


def finish(client, response):
    assert response.status_code == 202, response.text
    job_id = response.json()["job_id"]
    for _ in range(250):
        status = client.get("/api/v1/jobs/" + job_id).json()
        if status["state"] != "running":
            assert status["state"] == "completed", status
            return status["result"]
        time.sleep(.02)
    pytest.fail("Job timed out")


def test_study_round_trip(local, tmp_path):
    api = "/api/v1"
    space_id = local.post(api + "/spaces", json={"title": "Lecture"}).json()["id"]
    root = api + "/spaces/" + space_id
    source = finish(local, local.post(root + "/sources", files={"file": ("lecture.txt", "Students utilize retrieval in order to remember.")}))
    summary = lambda: finish(local, local.post(root + "/summaries", json={"source_ids": [source["id"]]}))
    first = summary()
    assert first["citations"] and not first["cached"]
    assert summary()["note"]["id"] == first["note"]["id"]
    note = first["note"]
    endpoint = api + "/notes/" + note["id"]
    changed = finish(local, local.post(endpoint + "/simplify", json={"start": 0, "end": 16, "version": note["version"]}))
    assert changed["note"]["markdown"].startswith("Students use")
    assert "/api/v1/citations/" in changed["note"]["markdown"]
    restored = local.post(endpoint + "/revisions/" + changed["revision"]["id"] + "/revert", json={"version": changed["note"]["version"]}).json()["note"]
    assert restored["markdown"] == note["markdown"]
    md = next(tmp_path.rglob("*.md"))
    md.write_text("An external edit")
    stale = local.patch(endpoint, json={"version": restored["version"], "markdown": "outdated"})
    assert stale.status_code == 409 and md.read_text() == "An external edit"
    answer = finish(local, local.post(root + "/chat/direct", json={"message": "What is retrieval?"}))["message"]
    assert answer["citations"]
    socratic = finish(local, local.post(root + "/chat/socratic/handoff", json={"message_id": answer["id"]}))
    assert socratic["message"]["content"].endswith("?")
    assert [m["content"] for m in local.get(root + "/chat/socratic").json()["messages"]] == ["What is retrieval?", socratic["message"]["content"]]
    pinned = local.post(endpoint + "/pin", json={"message_id":answer["id"],"version":local.get(endpoint).json()["version"]}).json()
    assert pinned["markdown"].startswith("An external edit") and answer["content"] in pinned["markdown"]
    practice = finish(local, local.post(root + "/recall/generate", json={"message_id":answer["id"],"formats":["qa"]}))
    assert len(practice["item_ids"]) == 1


def test_recover_restart_and_job_replay(tmp_path, monkeypatch):
    monkeypatch.setenv("ORDO_DATA_DIR", str(tmp_path))
    with TestClient(create_app()) as client:
        space = client.post("/api/v1/spaces",json={"title":"Recovery"}).json()["id"]
        note = client.post(f"/api/v1/spaces/{space}/notes",json={"title":"Recovery note","markdown":"first"}).json()
        with db() as conn:
            _stage(conn, note["id"], "Recovery note", "pending")
            conn.execute("INSERT INTO jobs(id,operation,state) VALUES ('interrupted','import','running')")
    with TestClient(create_app()) as client:
        assert client.get("/api/v1/notes/" + note["id"]).json()["markdown"] == "pending"
        endpoint = "/api/v1/jobs/interrupted"
        assert client.get(endpoint).json()["state"] == "failed"
        assert "event: failed" in client.get(endpoint+"/events").text
        assert not client.get(endpoint+"/events",headers={"Last-Event-ID":"1"}).text
        assert client.post("/api/v1/spaces", json={"title":"Cross origin"}, headers={"origin":"https://other.example"}).status_code == 403


class Counter(BaseModel):
    count: int


class Replies(ProviderAdapter):
    def __init__(self, replies):
        self.replies = iter(replies)

    def status(self):
        return {"provider": "test"}

    async def text(self, *args, **kwargs):
        return next(self.replies)


def test_provider_repairs_once_then_stops():
    fixed = asyncio.run(Replies(["{}",'{"count":3}']).structured(Counter, "Count", {}))
    assert fixed.count == 3
    with pytest.raises(ProviderError, match="after repair"):
        asyncio.run(Replies(["{}","invalid"]).structured(Counter, "Count", {}))


def test_cancel_job_and_resume_sse(local):
    from ordo.jobs import start_job

    async def create():
        async def running(ctx):
            await ctx.emit("progress", {"message": "started"})
            await asyncio.sleep(30)
            return {"done": True}
        return start_job("test-interrupt", running)

    job = local.portal.call(create)
    path = "/api/v1/jobs/" + job["job_id"]
    assert local.post(path + "/cancel").json()["state"] == "cancelled"
    stream = local.get(path + "/events").text
    assert "event: progress" in stream and "event: cancelled" in stream
    replay = local.get(path + "/events", headers={"Last-Event-ID": "1"}).text
    assert "event: progress" not in replay and "event: cancelled" in replay


def test_task_model_controls_generation_cache_and_repair(local, monkeypatch):
    from ordo.provider import FixtureProvider

    models = []
    generate = FixtureProvider.text

    async def record(self, *args, **kwargs):
        models.append(kwargs.get("model"))
        return await generate(self, *args, **kwargs)

    monkeypatch.setattr(FixtureProvider, "text", record)
    catalog = local.get("/api/v1/provider/models").json()
    assert catalog["default"] == "fixture"
    space = local.post("/api/v1/spaces", json={"title": "Models"}).json()["id"]
    root = "/api/v1/spaces/" + space
    finish(local, local.post(root + "/sources", files={"file": ("sample.txt", "Retrieval helps recall.")}))
    for model in ["fixture", "fixture-alt", "fixture"]:
        finish(local, local.post(root + "/summaries", json={"model": model}))
    assert models == ["fixture", "fixture-alt"]
    for model in ["fixture-alt", "fixture"]:
        finish(local, local.post(root + "/chat/direct", json={"message": "Explain recall", "model": model}))
    assert models[-2:] == ["fixture-alt", "fixture"]

    class Repair(Replies):
        async def text(self, *args, **kwargs):
            models.append(kwargs.get("model"))
            return await super().text(*args, **kwargs)

    asyncio.run(Repair(["{}", '{"count": 1}']).structured(Counter, "Count", {}, model="fixture-alt"))
    assert models[-2:] == ["fixture-alt", "fixture-alt"]


def test_summary_figures_grounding_prompt_and_v2_cache(local, monkeypatch):
    import io
    import pymupdf
    from PIL import Image
    from ordo.provider import FixtureProvider
    from ordo.study import SUMMARY_CACHE_VERSION

    assert SUMMARY_CACHE_VERSION == "summary-v2"

    img_buf = io.BytesIO()
    Image.new("RGB", (320, 200), (50, 87, 66)).save(img_buf, format="PNG")
    fig_bytes = img_buf.getvalue()

    with pymupdf.open() as pdf:
        page = pdf.new_page()
        page.insert_text((54, 70), "Retrieval practice strengthens long-term memory.\nFigure 1: Memory retention curve")
        page.insert_image(pymupdf.Rect(54, 120, 374, 320), stream=fig_bytes)
        pdf_bytes = pdf.tobytes()

    space_id = local.post("/api/v1/spaces", json={"title": "Visual Study"}).json()["id"]
    root = f"/api/v1/spaces/{space_id}"
    src = finish(local, local.post(root + "/sources", files={"file": ("memory.pdf", pdf_bytes)}))

    # 1. Fixture mode embeds the extracted figure and serves it via /api/v1/source-figures/{id}.
    fixture_summary = finish(local, local.post(root + "/summaries", json={"source_ids": [src["id"]]}))
    note_md = fixture_summary["note"]["markdown"]
    assert "/api/v1/source-figures/" in note_md
    assert "/api/v1/citations/" in note_md
    fig_url = note_md.split("(/api/v1/source-figures/")[1].split(")")[0]
    fig_res = local.get(f"/api/v1/source-figures/{fig_url}")
    assert fig_res.status_code == 200
    assert fig_res.headers["content-type"].startswith("image/png")
    with Image.open(io.BytesIO(fig_res.content)) as loaded:
        assert loaded.size == (320, 200)

    # 2. Custom provider response verifies upgraded prompt, payload figures, and figure/citation grounding.
    captured = {}

    async def rich_summary(self, instruction, payload, **kwargs):
        captured["instruction"] = instruction
        captured["payload"] = payload
        citation = payload["sources"][0]["citation"]
        valid_fig = payload["figures"][0]["id"]
        return (
            f"> **TL;DR**: Retrieval strengthens recall {citation}.\n\n"
            f"## Core Mechanism\n\n"
            f"![Retention curve](/api/v1/source-figures/{valid_fig})\n\n"
            "![Hallucinated chart](/api/v1/source-figures/fake-figure-id)\n\n"
            "Bogus claim [fake](/api/v1/citations/fake-chunk-id)\n\n"
            "| Method | Effect |\n| --- | --- |\n| Retrieval | Stronger recall |\n\n"
            "```mermaid\nflowchart LR\n  A[\"Practice\"] --> B[\"Retention\"]\n```\n\n"
            ":::recall\nWhy practice retrieval? — It strengthens long-term memory.\n:::"
        )

    monkeypatch.setattr(FixtureProvider, "text", rich_summary)
    rich = finish(local, local.post(root + "/summaries", json={"source_ids": [src["id"]], "model": "fixture-alt"}))
    assert "TL;DR" in captured["instruction"]
    assert "mermaid" in captured["instruction"].lower()
    assert ":::recall" in captured["instruction"]
    assert len(captured["payload"]["figures"]) == 1
    assert captured["payload"]["figures"][0]["locator"] == "p. 1"

    saved_md = rich["note"]["markdown"]
    assert f"![Retention curve](/api/v1/source-figures/{fig_url})" in saved_md
    assert "fake-figure-id" not in saved_md
    assert "fake-chunk-id" not in saved_md
    assert "```mermaid" in saved_md
    assert "| Method | Effect |" in saved_md
    assert ":::recall" in saved_md

    # Repeat call hits summary-v2 cache without re-invoking provider.
    second = finish(local, local.post(root + "/summaries", json={"source_ids": [src["id"]], "model": "fixture-alt"}))
    assert second["cached"] is True and second["note"]["id"] == rich["note"]["id"]
