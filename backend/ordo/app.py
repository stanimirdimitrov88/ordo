import fcntl
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import jobs, recall, sources, study, workspace
from .provider import close_provider
from .storage import data_dir, migrate


@asynccontextmanager
async def lifespan(app):
    root = data_dir()
    root.mkdir(exist_ok=True, parents=True, mode=0o700)
    with (root / ".daemon.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise RuntimeError("Another Ordo server already has this data directory open.") from exc
        migrate()
        study.recover_pending_notes()
        jobs.interrupt_unfinished()
        try:
            yield
        finally:
            await jobs.shutdown_jobs()
            await close_provider()


def create_app():
    app = FastAPI(title="Ordo", version="0.1.0", lifespan=lifespan)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1", "[::1]", "testserver"])

    @app.middleware("http")
    async def local_origin(request: Request, call_next):
        origin = request.headers.get("origin")
        if request.headers.get("sec-fetch-site") == "cross-site" or (origin and urlsplit(origin).netloc != request.headers.get("host")):
            return JSONResponse({"detail": "Open Ordo from its local address."}, status_code=403)
        return await call_next(request)

    for router in (workspace.router, jobs.router, sources.router, study.router, recall.router):
        app.include_router(router, prefix="/api/v1")

    @app.get("/api/v1/health")
    def health():
        return {"status": "ok", "model_ready": sources.model_ready()}

    dist = Path(__file__).resolve().parents[2] / "frontend" / "dist"
    if dist.is_dir():
        app.mount("/", StaticFiles(directory=dist, html=True), name="workspace")
    else:
        @app.get("/")
        def setup_hint():
            return {"detail": "Build the workspace first: cd frontend && npm ci && npm run build"}
    return app


app = create_app()
