<img src="assets/icon.svg" width="64" height="64" alt="">

# Ordo

Ordo is a personal study workspace for macOS. Import a lecture, generate notes with links to the original page, talk it through with a Direct or Socratic tutor, and review the underlying concepts on an FSRS schedule.

## Start the workspace

From the repository root, with uv, Python 3.12, Node.js 22.12+ and npm installed:

```sh
uv sync --frozen --python 3.12
npm --prefix frontend ci
npm --prefix frontend run build
./ordo setup
./ordo doctor
./ordo start
```

The launcher opens [your local workspace](http://127.0.0.1:8765). Use `./ordo start --no-browser` to skip opening a tab, or `--port 8766` to use another port. Stop the server with Ctrl+C. The installed `ordo` entry point also works from an activated environment. The repository launcher resolves the backend relative to this checkout.

Use a Python build with SQLite FTS5 and extension loading. The Homebrew Python 3.12 build works on the tested Mac. The first setup downloads the pinned English BGE model and verifies it by running local inference. Imports made before setup use keyword search immediately. Running setup later adds their embeddings.

AI features use your existing ChatGPT subscription through a locally installed, signed-in Codex CLI. Run `codex login` if doctor reports a missing login. Import, search, manual notes, and self-rated flashcard reviews run locally. Requesting generation or grading sends the relevant passages, question, or answer through Codex. Ordo never needs an API key for the personal MVP.

Each AI task has a model selector populated by the signed-in Codex CLI. Ordo remembers each choice in the current browser. Q&A and Cloze cards accept a written answer before reveal and keep it in review history.

## Study one lecture

1. Create a course or self-learning space. Optionally add a module before importing your PDF, PPTX, DOCX, Markdown, or TXT file.
2. Open a source to inspect its passages, or search for a phrase or concept. Use a citation to open the corresponding source version. PDF citations open at the cited page.
3. Select sources and generate a study note. To rewrite a passage, highlight it and choose a Simplify preset. Inspect its original or revert the change. Use **Save changes** after manual edits. Type `/` in an empty paragraph to insert an editor block.
4. Open **Tutor** to ask about the note or highlighted passage. Direct and Socratic have independent histories. Handoff passes the learner’s question. A response can be pinned to the current note or used to generate a flashcard.
5. In **Active recall**, generate Q&A, Cloze, or open questions from the current source selection or module. Answer and record confidence before revealing feedback. Each concept has one schedule across its practice formats. Correct a grade from review history to recalculate that schedule.
6. Add a course or module deadline to prioritize due concepts. High-confidence errors get priority until a later successful review.

## Data and recovery

Set `ORDO_DATA_DIR` to change the default `~/Ordo` directory. It contains `ordo.db`, the local model, and `spaces/<slug>/{sources,notes}`. Sources keep immutable versions, and notes are readable UTF-8 Markdown. Reimport a changed file with the same name to publish its next version. Existing citations keep their original target.

To back up or move a workspace, stop the server and copy the entire data directory, including any SQLite companion files. Point `ORDO_DATA_DIR` at the restored copy before restarting. A single daemon owns a data directory at a time. Startup reconciles pending Markdown writes and marks interrupted jobs so they can be retried explicitly. If a save reports a conflict, copy the editor draft, reopen the note, and merge it with the version on disk.

Scanned documents without a text layer keep their originals and display a no-text status. Large-source summaries identify when they cover a sample of excerpts. Canvas synchronization is planned after this local-file release.

## Development and verification

- Backend and integration tests: `.venv/bin/python -m pytest -q`.
- Browser acceptance: build the frontend, then run `npm --prefix frontend run test:e2e`. Requires Google Chrome. The test starts its own loopback server and uses a temporary data directory, a generated PDF, and an explicitly selected fixture AI provider.
- Live subscription smoke: `PYTHONPATH=backend .venv/bin/python scripts/verify_lecture.py`. This uses real Codex quota and a synthetic lecture in a temporary data directory.
- Frontend development: start the backend, then run `npm --prefix frontend run dev`. Vite proxies API calls to the loopback daemon.
- API contract: the backend exposes OpenAPI at `/openapi.json`. After changing a route, run `PYTHONPATH=backend .venv/bin/python scripts/export_api.py`, followed by `npm --prefix frontend run generate:api`.
- [Implementation and acceptance checklist](IMPLEMENTATION.md)

Created in [T3 Code](https://t3.codes).
