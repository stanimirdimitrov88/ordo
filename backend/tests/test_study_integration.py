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
