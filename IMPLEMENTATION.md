# Personal MVP checklist

## Completed

- [x] Built the local FastAPI and React workspace, versioned SQLite migrations, course and topic spaces, modules, manual deadlines, and resumable server-sent job events.
- [x] Implemented five-format ingestion, stable source versions, page/slide/section citations, FTS5 search, and local semantic retrieval. Verified an offline semantic PDF search with the real English embedding model.
- [x] Implemented editable Markdown notes, cited summaries, streaming inline simplification, original-passage inspection and revert, revision recovery, and external-edit conflict handling.
- [x] Implemented separate Direct and Socratic tutor histories, question handoff, pinning replies, and creating practice questions from cited replies.
- [x] Implemented concept-level FSRS schedules, Q&A and Cloze cards, rubric-graded open questions, confidence tracking, deadline ordering, and historical grade correction.
- [x] Built the production frontend and generated API types. All **16 backend tests** passed.
- [x] Passed **two Chrome end-to-end tests** using the fixture provider. These covered the lecture workflow, the inline original control, tutor handoff, open-form grading, grade correction, reload, and mobile layout.
- [x] Ran the **live Codex acceptance workflow** on a synthetic lecture PDF. Verified a cited summary, a cited Direct answer, a Socratic handoff, structured practice generation, and a scheduled review that survived server restart.
- [x] Installed the English embedding model in the default personal data directory and verified the running server's health endpoint returned `model_ready: true`.
- [x] Documented launch, backup, recovery, development, and acceptance commands in [README.md](README.md).

- [x] Added written Q&A and Cloze responses and separate model choices for summaries, simplification, both tutors, practice generation, and grading.

## Acceptance material

The live test used an invented one-page lecture. To repeat the same test with a chosen course PDF, run `PYTHONPATH=backend .venv/bin/python scripts/verify_lecture.py --lecture "/path/to/lecture.pdf"`. It uses a temporary workspace and sends relevant excerpts through the signed-in Codex CLI.

Canvas sync follows the personal MVP.
