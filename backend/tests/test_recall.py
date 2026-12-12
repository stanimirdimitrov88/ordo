import asyncio
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException
from fsrs import Card, Rating

from ordo import recall
from ordo.jobs import get_job
from ordo.storage import db, migrate


@pytest.fixture
def clock(tmp_path, monkeypatch):
    monkeypatch.setenv("ORDO_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("ORDO_AI_PROVIDER", "fixture")
    time = [datetime(2026, 12, 10, 8, tzinfo=timezone.utc)]
    monkeypatch.setattr(recall, "now", lambda: time[0])
    migrate()
    with db() as c:
        c.execute("INSERT INTO spaces(id,title,slug,kind) VALUES ('s','Course','course','course')")
        c.execute("INSERT INTO spaces(id,title,slug,kind) VALUES ('other','Other','other','topic')")
        c.execute("INSERT INTO modules VALUES ('m','s','Week one',1)")
        for n, word in enumerate(["Albedo describes reflected light.", "Carbon stores chemical energy."], 1):
            c.execute("INSERT INTO sources(id,space_id,filename) VALUES (?,'s',?)", (f"s{n}", f"{n}.txt"))
            c.execute("""INSERT INTO source_versions(id,source_id,sha256,relative_path,status)
                       VALUES (?,?,?,?, 'ready')""", (f"v{n}",f"s{n}",str(n),str(n)))
            c.execute("UPDATE sources SET current_version_id=? WHERE id=?", (f"v{n}", f"s{n}"))
            c.execute("INSERT INTO chunks VALUES (?,?,0,'section',?)", (f"c{n}", f"v{n}", word))
        c.execute("INSERT INTO module_sources VALUES ('m','s2')")
    return time


async def complete_job(start):
    handle = await start
    for _ in range(100):
        await asyncio.sleep(.005)
        job = get_job(handle["job_id"])
        if job["state"] != "running":
            assert job["state"] == "completed", job
            return job["result"]
    raise AssertionError("Job did not finish")


def generate(**kwargs):
    return asyncio.run(complete_job(recall.generate("s", recall.Generation(**kwargs))))


def open_next(attempt_id, confidence="sure", answer=""):
    due = recall.queue("s")["due"][0]
    req = recall.Reveal(attempt_id=attempt_id, item_id=due["item"]["id"], turn_number=due["turn_number"],
                        confidence=confidence, answer=answer)
    return req, recall.reveal("s", req)


def test_formats_share_one_schedule_and_replay_original_grade(clock):
    first = generate(source_ids=["s1"])
    assert len(first["concept_ids"]) == 1 and len(first["item_ids"]) == 3
    assert generate(source_ids=["s1"]) == first
    req, shown = open_next("a1")
    assert shown["format"] == "qa" and shown["expected"]
    assert recall.reveal("s", req) == shown
    rate = recall.Rate(rating="Again")
    recall.self_rate("s", "a1", rate)
    recall.self_rate("s", "a1", rate)
    after = recall.queue("s")
    assert not after["due"]
    assert after["concepts"][0]["review_count"] == 1
    assert after["concepts"][0]["misconception"]
    clock[0] += timedelta(days=1)
    _, shown = open_next("a2")
    assert shown["format"] == "cloze" and "[…]" in shown["prompt"]
    recall.self_rate("s", "a2", recall.Rate(rating="Good"))
    assert not recall.queue("s")["concepts"][0]["misconception"]
    clock[0] += timedelta(days=1)
    _, shown = open_next("a3", answer="Carbon stores chemical energy.")
    assert shown["format"] == "open" and shown["expected"] is None and not shown["rubric"]
    graded = asyncio.run(complete_job(recall.grade("s", "a3")))
    assert graded["assessment"]["score"] == 0
    assert graded["assessment"]["what_was_missing"][0]["chunk_id"] == "c1"
    corrected = recall.override("s", "a3", recall.Override(score=100))
    assert corrected["effective_rating"] == "Easy" and corrected["original_rating"] == "Again"
    assert corrected["assessment"] == graded["assessment"]
    recall.override("s", "a1", recall.Override(rating="Hard"))
    with db() as conn:
        row = conn.execute("SELECT * FROM concept_schedules").fetchone()
        expected = Card.from_json(row["initial_card"])
        for i, rating in enumerate(["Hard", "Good", "Easy"]):
            reviewed_at = datetime(2026, 12, 10+i, 8, tzinfo=timezone.utc)
            expected, _ = recall.scheduler.review_card(expected, Rating[rating], reviewed_at)
        assert row["current_card"] == expected.to_json()
        assert row["due_at"] == expected.due.isoformat()
        assert row["review_count"] == 3


def test_deadline_order_and_misconception_precedence(clock):
    generate()
    with db() as conn:
        conn.execute("INSERT INTO deadlines VALUES ('d','s','m','Exam',?)",
                     ((clock[0]+timedelta(days=7)).isoformat(),))
    queue = recall.queue("s")
    assert queue["due"][0]["title"].startswith("Carbon")
    assert queue["concepts"][1]["deadline"] is None
    albedo = queue["due"][1]
    recall.reveal("s",recall.Reveal(attempt_id="wrong",item_id=albedo["item"]["id"],turn_number=0,confidence="sure"))
    recall.self_rate("s", "wrong", recall.Rate(rating="Again"))
    clock[0] += timedelta(minutes=10)
    assert recall.queue("s")["due"][0]["concept_id"] == albedo["concept_id"]


def test_scopes_and_pending_review_survive_retry(clock):
    res = generate(module_id="m", formats=["open"])
    assert len(res["concept_ids"]) == 1
    req, shown = open_next("attempt", answer="Carbon stores chemical energy.")
    assert shown["expected"] is None
    assert recall.queue("s")["due"][0]["attempt"] == shown
    assert recall.reveal("s", req) == shown
    with pytest.raises(HTTPException) as e:
        recall.reveal("s", req.model_copy(update={"attempt_id":"other-id"}))
    assert e.value.status_code == 409
    with pytest.raises(HTTPException) as e:
        recall.concept_detail("other", res["concept_ids"][0])
    assert e.value.status_code == 404
    graded = asyncio.run(complete_job(recall.grade("s","attempt")))
    assert graded["assessment"]["score"] == 100
    assert asyncio.run(complete_job(recall.grade("s","attempt"))) == graded
    assert recall.concept_detail("s",res["concept_ids"][0])["attempts"] == [graded]


def test_threshold_boundaries():
    assert [recall.score_rating(v) for v in (0,49.9,50,79.9,80,99.9,100)] == [
        "Again","Again","Hard","Hard","Good","Good","Easy"]


def test_unknown_evidence_is_rejected(clock):
    with db() as conn:
        chunk = dict(conn.execute("SELECT * FROM chunks WHERE id='c1'").fetchone())
    pack = recall._fixture_pack([chunk], ["open"])
    pack.concepts[0].items[0].rubric[0].chunk_id = "foreign"
    with pytest.raises(ValueError, match="outside"):
        recall._validate_pack(pack,[chunk],["open"])


def test_queue_filters_by_module(clock):
    generate()
    full = recall.queue("s")
    assert len(full["concepts"]) == 2
    assert len(full["due"]) == 2
    scoped = recall.queue("s", module_id="m")
    assert [c["title"] for c in scoped["concepts"]] == ["Carbon stores chemical energy."]
    assert [d["title"] for d in scoped["due"]] == ["Carbon stores chemical energy."]
    with pytest.raises(HTTPException) as e:
        recall.queue("s", module_id="missing")
    assert e.value.status_code == 404
