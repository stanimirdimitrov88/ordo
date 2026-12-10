"""Opt-in live acceptance run with an invented one-page lecture and a temporary data directory."""
import argparse
import os
from pathlib import Path
import tempfile
import time

import pymupdf
from fastapi.testclient import TestClient

from ordo.app import create_app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lecture", type=Path, help="PDF you choose to send excerpts from to Codex")
    lecture = parser.parse_args().lecture
    with tempfile.TemporaryDirectory(prefix="ordo-lecture-") as directory:
        os.environ["ORDO_DATA_DIR"] = directory
        os.environ["ORDO_AI_PROVIDER"] = "codex"
        with TestClient(create_app()) as client:
            def post(path, **kwargs):
                response = client.post("/api/v1" + path, **kwargs)
                response.raise_for_status()
                return response.json()

            def finish(job):
                deadline = time.monotonic() + 260
                while time.monotonic() < deadline:
                    status = client.get("/api/v1/jobs/" + job["job_id"]).json()
                    if status["state"] == "completed":
                        return status["result"]
                    if status["state"] != "running":
                        raise RuntimeError(status["error"])
                    time.sleep(.2)
                raise TimeoutError("Lecture workflow job timed out")

            space = post("/spaces", json={"title": "Synthetic lecture", "kind": "course"})
            prefix = "/spaces/" + space["id"]
            if lecture:
                if lecture.suffix.lower() != ".pdf":
                    raise ValueError("Choose a text-layer PDF")
                filename, data = lecture.name, lecture.read_bytes()
            else:
                with pymupdf.open() as pdf:
                    page = pdf.new_page()
                    page.insert_text((60, 80), "A queue processes items in first-in, first-out order.")
                    filename, data = "queues.pdf", pdf.tobytes()
            source = finish(post(prefix + "/sources", files={"file": (filename, data, "application/pdf")}))
            print("Local PDF indexed", flush=True)
            note = finish(post(prefix + "/summaries", json={"source_ids": [source["id"]]}))
            assert note["citations"], "Summary must cite the supplied page"
            print("Live cited summary verified", flush=True)
            chat = finish(post(prefix + "/chat/direct", json={"message": "Explain the first main idea in my note using the cited lecture.", "note_id": note["note"]["id"]}))
            assert chat["message"]["citations"]
            print("Live Direct tutor verified", flush=True)
            socratic = finish(post(prefix + "/chat/socratic/handoff", json={"message_id": chat["message"]["id"]}))
            assert "?" in socratic["message"]["content"]
            print("Live Socratic handoff verified", flush=True)
            pack = finish(post(prefix + "/recall/generate", json={"source_ids": [source["id"]], "formats": ["qa"]}))
            assert pack["item_ids"]
            print("Live structured practice generation verified", flush=True)
            recall = prefix + "/recall"
            turn = client.get("/api/v1" + recall + "/queue").json()["due"][0]
            attempt = post(recall + "/attempts", json={"item_id": turn["item"]["id"], "attempt_id": "lecture-smoke",
                           "turn_number": turn["turn_number"], "confidence": "unsure"})
            rated = post(recall + "/attempts/" + attempt["id"] + "/rating", json={"rating": "Good"})
            assert rated["effective_rating"] == "Good"
        with TestClient(create_app()) as reopened:
            assert reopened.get("/api/v1/notes/" + note["note"]["id"]).json()["markdown"] == note["note"]["markdown"]
            schedule = reopened.get("/api/v1" + recall + "/queue").json()["concepts"]
            assert any(c["id"] == turn["concept_id"] and c["review_count"] == 1 and c["due_at"] for c in schedule)
            print("Scheduled review and cited note survived server restart", flush=True)


if __name__ == "__main__":
    main()
