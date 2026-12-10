import argparse
import shutil
import subprocess
import threading
import webbrowser
from pathlib import Path

from .storage import data_dir, db, migrate


def doctor():
    from .sources import model_ready
    checks = []
    try:
        with db() as conn:
            conn.execute("CREATE VIRTUAL TABLE temp.fts_probe USING fts5(text)")
            vec = conn.execute("SELECT vec_version()").fetchone()[0]
        checks.append(("SQLite FTS5 and sqlite-vec", vec))
    except Exception as exc:
        checks.append(("SQLite", str(exc)))
    checks.append(("Data directory", str(data_dir())))
    checks.append(("English embedding model", "ready" if model_ready() else "run ordo setup for semantic search"))
    codex = shutil.which("codex")
    if codex:
        try:
            result = subprocess.run([codex, "login", "status"], capture_output=True, timeout=8)
            status = "signed in" if result.returncode == 0 else "run codex login for AI features"
        except (OSError, subprocess.TimeoutExpired):
            status = "unable to check login"
    else:
        status = "install Codex CLI for AI features"
    checks.append(("Codex", status))
    checks.append(("Browser app", "built" if (Path(__file__).resolve().parents[2] / "frontend/dist/index.html").exists() else "run npm ci and npm run build inside frontend"))
    for name, result in checks:
        print(f"{name}: {result}")


def main():
    parser = argparse.ArgumentParser(prog="ordo")
    subs = parser.add_subparsers(dest="command", required=True)
    start = subs.add_parser("start", help="Start your local study workspace")
    start.add_argument("--port", type=int, default=8765)
    start.add_argument("--no-browser", action="store_true")
    subs.add_parser("doctor", help="Check data, search and provider availability")
    subs.add_parser("setup", help="Download the English embedding model and index waiting sources")
    args = parser.parse_args()
    if args.command == "doctor":
        doctor()
    elif args.command == "setup":
        from .sources import prepare_model
        migrate()
        prepare_model()
        print("Local retrieval model ready.")
    else:
        import uvicorn
        if not args.no_browser:
            threading.Timer(1.0, lambda: webbrowser.open(f"http://127.0.0.1:{args.port}/")).start()
        uvicorn.run("ordo.app:app", host="127.0.0.1", port=args.port, access_log=False)
