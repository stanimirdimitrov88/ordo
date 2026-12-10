import re
from datetime import datetime, timezone
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, StringConstraints

from .storage import db, uid

router = APIRouter()
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=180)]


class SpaceInput(BaseModel):
    title: Title
    kind: Literal["course", "topic"] = "course"


class Space(SpaceInput):
    id: str
    slug: str
    created_at: str


class ModuleInput(BaseModel):
    title: Title


class Module(ModuleInput):
    id: str
    space_id: str
    position: int


class DeadlineInput(BaseModel):
    title: Title
    module_id: str | None = None
    due_at: datetime


class Deadline(DeadlineInput):
    id: str
    space_id: str


def require_space(conn, space_id):
    if not conn.execute("SELECT id FROM spaces WHERE id=?", (space_id,)).fetchone():
        raise HTTPException(404, "Space not found")


@router.get("/spaces", response_model=list[Space])
def spaces():
    with db() as conn:
        return [dict(row) for row in conn.execute("SELECT * FROM spaces ORDER BY created_at,id")]


@router.post("/spaces", response_model=Space, status_code=201)
def create_space(body: SpaceInput):
    space_id = uid()
    slug = re.sub(r"[^a-z0-9]+", "-", body.title.lower()).strip("-")[:60] or "space"
    with db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if conn.execute("SELECT 1 FROM spaces WHERE slug=?", (slug,)).fetchone():
            slug += "-" + space_id[:8]
        conn.execute("INSERT INTO spaces(id,title,slug,kind) VALUES (?,?,?,?)", (space_id, body.title, slug, body.kind))
        return dict(conn.execute("SELECT * FROM spaces WHERE id=?", (space_id,)).fetchone())


@router.get("/spaces/{space_id}/modules", response_model=list[Module])
def modules(space_id: str):
    with db() as conn:
        require_space(conn, space_id)
        return [dict(row) for row in conn.execute("SELECT * FROM modules WHERE space_id=? ORDER BY position", (space_id,))]


@router.post("/spaces/{space_id}/modules", status_code=201, response_model=Module)
def create_module(space_id: str, body: ModuleInput):
    with db() as conn:
        require_space(conn, space_id)
        row = conn.execute(
            "INSERT INTO modules(id,space_id,title,position) SELECT ?,?,?,COALESCE(MAX(position),0)+1 FROM modules WHERE space_id=? RETURNING *",
            (uid(), space_id, body.title, space_id),
        ).fetchone()
        return dict(row)


@router.get("/spaces/{space_id}/deadlines", response_model=list[Deadline])
def deadlines(space_id: str):
    with db() as conn:
        require_space(conn, space_id)
        return [dict(row) for row in conn.execute("SELECT * FROM deadlines WHERE space_id=? ORDER BY due_at", (space_id,))]


@router.post("/spaces/{space_id}/deadlines", status_code=201, response_model=Deadline)
def create_deadline(space_id: str, body: DeadlineInput):
    if body.due_at.tzinfo is None:
        raise HTTPException(422, "A deadline must include a time zone")
    with db() as conn:
        require_space(conn, space_id)
        if body.module_id and not conn.execute("SELECT 1 FROM modules WHERE id=? AND space_id=?", (body.module_id, space_id)).fetchone():
            raise HTTPException(404, "Module not in this space")
        row = conn.execute("INSERT INTO deadlines VALUES (?,?,?,?,?) RETURNING *",
                           (uid(), space_id, body.module_id, body.title, body.due_at.astimezone(timezone.utc).isoformat())).fetchone()
        return dict(row)


@router.delete("/spaces/{space_id}/deadlines/{deadline_id}", status_code=204)
def remove_deadline(space_id: str, deadline_id: str):
    with db() as conn:
        if not conn.execute("DELETE FROM deadlines WHERE id=? AND space_id=?", (deadline_id, space_id)).rowcount:
            raise HTTPException(404, "Deadline not found")
