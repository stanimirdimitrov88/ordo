"""Durable job results and resumable server-sent events."""
import asyncio
import json
from collections.abc import Awaitable, Callable

from fastapi import APIRouter, Header, HTTPException, Request
from fastapi.responses import StreamingResponse

from .storage import db, uid

router = APIRouter()
_tasks: dict[str, asyncio.Task] = {}
_terminal = {"completed", "failed", "cancelled"}


def _record(job_id: str, kind: str, payload: dict):
    with db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "INSERT INTO job_events SELECT ?,COALESCE(MAX(seq),0)+1,?,? FROM job_events WHERE job_id=?",
            (job_id, kind, json.dumps(payload), job_id),
        )
        if kind in _terminal:
            conn.execute("UPDATE jobs SET state=?,result=?,error=? WHERE id=?",
                         (kind, json.dumps(payload) if kind == "completed" else None,
                          payload.get("error"), job_id))
        elif kind == "progress":
            conn.execute("UPDATE jobs SET progress=? WHERE id=?", (json.dumps(payload), job_id))


class JobContext:
    def __init__(self, job_id: str):
        self.id = job_id

    @property
    def cancelled(self):
        task = asyncio.current_task()
        return bool(task and task.cancelling())

    async def emit(self, kind: str, payload: dict):
        if kind not in {"progress", "delta"}:
            raise ValueError(f"Unknown intermediate event {kind}")
        _record(self.id, kind, payload)
        await asyncio.sleep(0)


def interrupt_unfinished():
    with db() as conn:
        ids = [row[0] for row in conn.execute("SELECT id FROM jobs WHERE state='running'")]
    for job_id in ids:
        _record(job_id, "failed", {"error": "Ordo stopped before this operation finished. Retry when ready."})


def start_job(operation: str, worker: Callable[[JobContext], Awaitable[dict]]):
    job_id = uid()
    with db() as conn:
        conn.execute("INSERT INTO jobs(id,operation,state) VALUES (?,?,'running')", (job_id, operation))

    async def run():
        try:
            result = await worker(JobContext(job_id))
            _record(job_id, "completed", result)
        except asyncio.CancelledError:
            _record(job_id, "cancelled", {"error": "Cancelled"})
            raise
        except Exception as exc:
            detail = getattr(exc, "detail", None) or str(exc) or type(exc).__name__
            _record(job_id, "failed", {"error": str(detail)})

    task = asyncio.create_task(run())
    _tasks[job_id] = task
    task.add_done_callback(lambda _: _tasks.pop(job_id, None))
    return {"job_id": job_id}


@router.get("/jobs/{job_id}")
def get_job(job_id: str):
    with db() as conn:
        row = conn.execute("SELECT * FROM jobs WHERE id=?", (job_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Job not found")
    result = dict(row)
    for field in ("result", "progress"):
        result[field] = json.loads(row[field]) if row[field] else None
    return result


@router.post("/jobs/{job_id}/cancel")
async def cancel_job(job_id: str):
    get_job(job_id)
    if task := _tasks.get(job_id):
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        if get_job(job_id)["state"] == "running":
            _record(job_id, "cancelled", {"error": "Cancelled"})
    return get_job(job_id)


async def shutdown_jobs():
    tasks = list(_tasks.values())
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


@router.get("/jobs/{job_id}/events")
async def events(job_id: str, request: Request, last_event_id: int = Header(0)):
    get_job(job_id)

    async def stream():
        cursor = last_event_id
        while not await request.is_disconnected():
            with db() as conn:
                rows = conn.execute(
                    "SELECT seq,kind,payload FROM job_events WHERE job_id=? AND seq>? ORDER BY seq LIMIT 200",
                    (job_id, cursor),
                ).fetchall()
                state = conn.execute("SELECT state FROM jobs WHERE id=?", (job_id,)).fetchone()[0]
            for row in rows:
                cursor = row["seq"]
                yield f"id: {cursor}\nevent: {row['kind']}\ndata: {row['payload']}\n\n"
            if state in _terminal and len(rows) < 200:
                break
            if len(rows) < 200:
                await asyncio.sleep(.15)

    return StreamingResponse(stream(), media_type="text/event-stream", headers={"Cache-Control": "no-store"})
