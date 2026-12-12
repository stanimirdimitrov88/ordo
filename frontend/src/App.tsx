import TaskModel, { taskModel } from "./TaskModel";
import {
  useState,
  useEffect,
  useRef,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CirclePlus,
  FileText,
  FolderOpen,
  Layers,
  Library,
  Menu,
  MessageCircle,
  Moon,
  NotebookPen,
  Plus,
  Search,
  Sun,
  Upload,
  X,
} from "lucide-react";
import {
  api,
  base,
  detailOf,
  post,
  runJob,
  type Deadline,
  type Citation,
  type Job,
  type Module,
  type Note,
  type Source,
  type Space,
} from "./api";
import Notes from "./Notes";
import Recall from "./Recall";
import Tutor from "./Tutor";

type View = "library" | "notes" | "recall" | "dates";
const navigation = [
  { id: "library", name: "Source library", icon: Library },
  { id: "notes", name: "Study notes", icon: NotebookPen },
  { id: "recall", name: "Active recall", icon: Layers },
  { id: "dates", name: "Deadlines", icon: CalendarDays },
] as const;
function Mark() {
  return (
    <svg
      viewBox="0 0 42 39"
      width="38"
      height="36"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M4 29 18 5l7 4-14 24zM17 29 28 10l7 4-11 19z"
        fill="currentColor"
      />
      <path d="M27 29l6-10 6 4-6 10z" fill="currentColor" />
    </svg>
  );
}
function Modal({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close();
  }, []);
  return (
    <dialog ref={ref} onCancel={onClose}>
      <div className="row">
        <h2>{title}</h2>
        <button className="icon" aria-label="Close dialog" onClick={onClose}>
          <X size={18} />
        </button>
      </div>
      {children}
    </dialog>
  );
}
function SpaceForm({ done }: { done: (space: Space) => void }) {
  const [title, setTitle] = useState(""),
    [kind, setKind] = useState("course"),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      done(await post<Space>("/spaces", { title, kind }));
    } catch (err) {
      setError(detailOf(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="space-form" onSubmit={submit}>
      <label>
        Space name
        <input
          autoFocus
          required
          maxLength={180}
          placeholder="e.g. Cognitive psychology"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>
      <fieldset>
        <legend>Type of space</legend>
        <div className="choice-row">
          {[
            { id: "course", label: "Course", icon: Library },
            { id: "topic", label: "Self-learning topic", icon: BookOpen },
          ].map((o) => (
            <button
              key={o.id}
              type="button"
              className={kind === o.id ? "choice active" : "choice"}
              aria-pressed={kind === o.id}
              onClick={() => setKind(o.id)}
            >
              <o.icon size={16} />
              {o.label}
              {kind === o.id && <Check size={14} />}
            </button>
          ))}
        </div>
      </fieldset>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <button disabled={busy || !title.trim()} className="primary">
        Create space <ArrowRight size={15} />
      </button>
    </form>
  );
}
export default function App() {
  const [spaces, setSpaces] = useState<Space[]>([]),
    [active, setActive] = useState(""),
    [loaded, setLoaded] = useState(false),
    [error, setError] = useState("");
  const [view, setView] = useState<View>("library"),
    [newSpace, setNewSpace] = useState(false),
    [nav, setNav] = useState(false),
    [dirty, setDirty] = useState(false);
  const [dark, setDark] = useState(
    () => localStorage.getItem("ordo-theme") === "dark",
  );
  useEffect(() => {
    api<Space[]>("/spaces")
      .then((v) => {
        setSpaces(v);
        const last = localStorage.getItem("ordo-space");
        setActive(v.find((s) => s.id === last)?.id || v[0]?.id || "");
        setLoaded(true);
      })
      .catch((e) => setError(detailOf(e)));
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    localStorage.setItem("ordo-theme", dark ? "dark" : "light");
  }, [dark]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  function guard() {
    return (
      !dirty || window.confirm("Leave this note and discard unsaved changes?")
    );
  }
  function select(id: string) {
    setActive(id);
    setView("library");
    localStorage.setItem("ordo-space", id);
    setNav(false);
  }
  function created(space: Space) {
    setSpaces((v) => [...v, space]);
    setNewSpace(false);
    select(space.id);
  }
  const space = spaces.find((s) => s.id === active);
  return (
    <div className="app">
      <a className="skip" href="#content">
        Skip to workspace
      </a>
      {nav && (
        <button
          className="scrim"
          onClick={() => setNav(false)}
          aria-label="Close navigation"
        />
      )}
      <aside className={"sidebar " + (nav ? "open" : "")}>
        <div className="brand">
          <Mark />
          <span>Ordo</span>
        </div>
        <div className="side-group">
          <div className="side-label">
            Study spaces
            <button
              aria-label="Create another space"
              onClick={() => {
                if (guard()) setNewSpace(true);
              }}
              className="icon"
            >
              <Plus size={16} />
            </button>
          </div>
          {spaces.map((s) => (
            <button
              key={s.id}
              className={"space-link " + (s.id === active ? "active" : "")}
              onClick={() => {
                if (guard()) select(s.id);
              }}
            >
              <span className="space-initial">{s.title[0].toUpperCase()}</span>
              <span>{s.title}</span>
            </button>
          ))}
          {!spaces.length && <span className="side-empty">No spaces yet</span>}
        </div>
        {space && (
          <nav>
            <div className="side-label">Workspace</div>
            {navigation.map((v) => (
              <button
                key={v.id}
                className={view === v.id ? "nav-link current" : "nav-link"}
                onClick={() => {
                  if (view === v.id || guard()) {
                    setView(v.id);
                    setNav(false);
                  }
                }}
              >
                <v.icon size={17} />
                {v.name}
              </button>
            ))}
          </nav>
        )}
        <div className="side-footer">
          <span>
            <i /> Local workspace
          </span>
          <button
            className="icon"
            aria-label={dark ? "Use light mode" : "Use dark mode"}
            onClick={() => setDark(!dark)}
          >
            {dark ? <Sun size={16} /> : <Moon size={16} />}
          </button>
        </div>
      </aside>
      <main id="content">
        <header className="top">
          <button
            className="icon mobile-menu"
            aria-label="Open navigation"
            onClick={() => setNav(true)}
          >
            <Menu size={18} />
          </button>
          <span>Workspace</span>
          <ChevronRight size={13} />
          <strong>{space?.title || "Getting started"}</strong>
        </header>
        {error ? (
          <p role="alert" className="error">
            {error}
          </p>
        ) : !loaded ? (
          <section className="screen">Opening workspace…</section>
        ) : space ? (
          <Workspace
            key={space.id}
            space={space}
            view={view}
            setView={setView}
            dirty={dirty}
            setDirty={setDirty}
          />
        ) : (
          <section className="screen onboarding">
            <div className="ruled">
              <span className="eyebrow">Study workspace</span>
            </div>
            <h1>Create your first space</h1>
            <p className="lede">
              Keep a course or an independent study topic in one place. Start
              with a name, then add your first lecture.
            </p>
            <SpaceForm done={created} />
          </section>
        )}
      </main>
      {newSpace && (
        <Modal title="Create a study space" onClose={() => setNewSpace(false)}>
          <SpaceForm done={created} />
        </Modal>
      )}
    </div>
  );
}

function notePreview(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\(\/api\/v1\/citations\/[^)]+\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/:::recall[\s\S]*?:::/g, " ")
    .replace(/\$\$[\s\S]*?\$\$/g, " ")
    .replace(/[#>*_`~|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
}

function noteDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function Workspace({
  space,
  view,
  setView,
  dirty,
  setDirty,
}: {
  space: Space;
  view: View;
  setView: (v: View) => void;
  dirty: boolean;
  setDirty: (b: boolean) => void;
}) {
  const path = "/spaces/" + space.id;
  const [sources, setSources] = useState<Source[]>([]),
    [modules, setModules] = useState<Module[]>([]),
    [notes, setNotes] = useState<Note[]>([]),
    [dates, setDates] = useState<Deadline[]>([]);
  const [moduleId, setModuleId] = useState(""),
    [selected, setSelected] = useState<string[]>([]),
    [note, setNote] = useState<Note | null>(null),
    [highlight, setHighlight] = useState("");
  const [query, setQuery] = useState(""),
    [hits, setHits] = useState<Citation[] | null>(null),
    [browse, setBrowse] = useState<{ name: string; items: Citation[] } | null>(
      null,
    ),
    [cite, setCite] = useState<Citation | null>(null);
  const [tutor, setTutor] = useState(false),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(""),
    [pending, setPending] = useState<Job | null>(null),
    [draft, setDraft] = useState("");
  const [dialog, setDialog] = useState<"" | "module" | "date" | "note">(""),
    [name, setName] = useState(""),
    [date, setDate] = useState("");
  const input = useRef<HTMLInputElement>(null);
  async function refresh() {
    const [s, m, n, d] = await Promise.all([
      api<Source[]>(path + "/sources"),
      api<Module[]>(path + "/modules"),
      api<Note[]>(path + "/notes"),
      api<Deadline[]>(path + "/deadlines"),
    ]);
    setSources(s);
    setModules(m);
    setNotes(n);
    setDates(d);
  }
  useEffect(() => {
    refresh().catch((e) => setError(detailOf(e)));
  }, [path]);
  async function act(label: string, fn: () => Promise<void>) {
    setError("");
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      setError(detailOf(e));
    } finally {
      setPending(null);
      setBusy("");
      setDraft("");
    }
  }
  function openDialog(v: typeof dialog) {
    setName("");
    setDate("");
    setDialog(v);
  }
  function openCitation(id: string) {
    api<Citation>("/citations/" + id)
      .then(setCite)
      .catch((e) => setError(detailOf(e)));
  }
  function accept(n: Note) {
    setNote(n);
    setNotes((v) => [n, ...v.filter((x) => x.id !== n.id)]);
  }
  function visitNote(n: Note) {
    accept(n);
    setView("notes");
    setHighlight("");
  }
  const visible = sources.filter(
    (s) => !moduleId || s.module_ids.includes(moduleId),
  );
  async function upload(files: FileList | null) {
    if (!files?.length) return;
    const all = Array.from(files);
    await act("Importing sources", async () => {
      try {
        for (const f of all) {
          const form = new FormData();
          form.append("file", f);
          if (moduleId) form.append("module_id", moduleId);
          const job = await api<Job>(path + "/sources", {
            method: "POST",
            body: form,
          });
          setPending(job);
          await runJob(job);
        }
      } finally {
        await refresh();
      }
    });
    if (input.current) input.current.value = "";
  }
  function summary() {
    act("Writing study note", async () => {
      const job = await post<Job>(path + "/summaries", {
        model: taskModel("summary"),
        source_ids: selected.length ? selected : undefined,
        module_id: moduleId || undefined,
      });
      setPending(job);
      const r = await runJob<{ note: Note }>(job, (s) =>
        setDraft((p) => p + s),
      );
      visitNote(r.note);
    });
  }
  function changeModule(v: string) {
    setModuleId(v);
    setSelected([]);
    setBrowse(null);
    setHits(null);
  }
  return (
    <div className={"work-area " + (tutor ? "with-tutor" : "")}>
      <section className={view === "notes" && note ? "screen screen-note" : "screen"}>
        <div className="ruled">
          <span className="eyebrow">
            {space.kind === "course" ? "Course" : "Self-learning"} workspace
          </span>
          <button
            className={"quiet " + (tutor ? "accent" : "")}
            onClick={() => setTutor(!tutor)}
          >
            <MessageCircle size={15} />
            Tutor
          </button>
        </div>
        {!(view === "notes" && note) && (
          <div className="page-title">
            <h1>{navigation.find((x) => x.id === view)?.name}</h1>
            {view === "library" && (
              <button
                className="primary"
                disabled={!!busy}
                onClick={() => input.current?.click()}
              >
                <Upload size={15} />
                Import files
              </button>
            )}
            {view === "notes" && (
              <button
                className="primary"
                onClick={() => {
                  if (!dirty || window.confirm("Discard unsaved edits?"))
                    openDialog("note");
                }}
              >
                <Plus size={15} />
                New note
              </button>
            )}
            {view === "dates" && (
              <button onClick={() => openDialog("date")}>
                <Plus size={15} />
                Add deadline
              </button>
            )}
          </div>
        )}
        <input
          type="file"
          ref={input}
          hidden
          multiple
          accept=".pdf,.pptx,.docx,.md,.markdown,.txt"
          aria-label="Import source files"
          onChange={(e) => upload(e.target.files)}
        />
        {(view === "library" || view === "recall" || view === "dates") && (
          <div className="filterbar">
            <label className="filter">
              <FolderOpen size={15} />
              <select
                aria-label="Filter by module"
                value={moduleId}
                onChange={(e) => changeModule(e.target.value)}
              >
                <option value="">All modules</option>
                {modules.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.title}
                  </option>
                ))}
              </select>
              <ChevronDown size={13} />
            </label>
            {view === "library" && (
              <button className="quiet" onClick={() => openDialog("module")}>
                <CirclePlus size={14} />
                New module
              </button>
            )}
          </div>
        )}
        {error && (
          <div className="error row" role="alert">
            {error}
            <button
              className="icon"
              aria-label="Dismiss error"
              onClick={() => setError("")}
            >
              <X size={14} />
            </button>
          </div>
        )}
        {busy && (
          <div role="status" className="busy">
            <span className="spinner" />
            {busy}…{" "}
            {pending && (
              <button
                onClick={() => post("/jobs/" + pending.job_id + "/cancel", {})}
              >
                Cancel
              </button>
            )}
            {draft && <p>{draft}</p>}
          </div>
        )}
        {view === "library" && (
          <>
            <form
              className="searchbox"
              onSubmit={(e) => {
                e.preventDefault();
                act("Searching", async () => {
                  const params = new URLSearchParams({ q: query });
                  if (moduleId) params.set("module_id", moduleId);
                  setHits(await api(path + "/search?" + params));
                  setBrowse(null);
                });
              }}
            >
              <Search size={16} />
              <input
                aria-label="Search passages"
                placeholder="Search passages in your sources"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  if (!e.target.value) setHits(null);
                }}
              />
              {hits !== null && (
                <button
                  type="button"
                  className="icon"
                  aria-label="Clear search"
                  onClick={() => {
                    setQuery("");
                    setHits(null);
                  }}
                >
                  <X size={15} />
                </button>
              )}
            </form>
            {hits !== null ? (
              <div className="results">
                <h3>Search results</h3>
                {!hits.length && <p>No matching passages.</p>}
                {hits.map((h) => (
                  <button
                    key={h.id}
                    className="result"
                    onClick={() => openCitation(h.id)}
                  >
                    <b>
                      {h.filename} · {h.locator}
                    </b>
                    <span>{h.text.slice(0, 320)}</span>
                  </button>
                ))}
              </div>
            ) : browse ? (
              <div className="results">
                <button className="quiet" onClick={() => setBrowse(null)}>
                  <ChevronLeft size={15} />
                  All sources
                </button>
                <h2>{browse.name}</h2>
                {browse.items.length === 0 && (
                  <p>This file has no searchable text layer.</p>
                )}
                {browse.items.map((h) => (
                  <button
                    key={h.id}
                    className="result"
                    onClick={() => openCitation(h.id)}
                  >
                    <b>{h.locator}</b>
                    <span>{h.text.slice(0, 400)}</span>
                  </button>
                ))}
              </div>
            ) : (
              <>
                <div className="section-head">
                  <h2>
                    Sources <em>{visible.length}</em>
                  </h2>
                  {visible.length > 0 && (
                    <div className="summary-actions">
                      <TaskModel task="summary" disabled={!!busy} />
                      <button
                        className="small"
                        disabled={!!busy}
                        onClick={summary}
                      >
                        <NotebookPen size={14} />
                        {selected.length
                          ? "Summarize selected (" + selected.length + ")"
                          : moduleId
                            ? "Summarize module"
                            : "Summarize sources"}
                      </button>
                    </div>
                  )}
                </div>
                {visible.length === 0 ? (
                  <button
                    className="drop"
                    disabled={!!busy}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      upload(e.dataTransfer.files);
                    }}
                    onClick={() => input.current?.click()}
                  >
                    <div className="paper-icon">
                      <FileText size={33} strokeWidth={1.2} />
                    </div>
                    <strong>Import your first source</strong>
                    <span>Drop files here or choose from your Mac</span>
                    <small>PDF · PPTX · DOCX · Markdown · TXT</small>
                  </button>
                ) : (
                  <div className="source-list">
                    {visible.map((s) => (
                      <div className="source-row" key={s.id}>
                        <input
                          type="checkbox"
                          aria-label={"Select " + s.filename}
                          checked={selected.includes(s.id)}
                          onChange={(e) =>
                            setSelected((v) =>
                              e.target.checked
                                ? [...v, s.id]
                                : v.filter((id) => id !== s.id),
                            )
                          }
                        />
                        <FileText size={20} />
                        <button
                          className="source-name"
                          onClick={() =>
                            act("Opening source", async () =>
                              setBrowse({
                                name: s.filename,
                                items: await api(
                                  path + "/sources/" + s.id + "/chunks",
                                ),
                              }),
                            )
                          }
                        >
                          <strong>{s.filename}</strong>
                          <small>
                            {s.status === "no_text"
                              ? "No text layer"
                              : s.chunk_count +
                                " passages" +
                                (s.status === "keyword_only"
                                  ? " · keyword search"
                                  : "")}
                          </small>
                        </button>
                        <a
                          className="icon"
                          aria-label={"Open original " + s.filename}
                          href={
                            base + "/source-versions/" + s.version_id + "/file"
                          }
                          target="_blank"
                          rel="noreferrer"
                        >
                          <ArrowUpRight size={16} />
                        </a>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </>
        )}
        {view === "notes" &&
          (note ? (
            <Notes
              key={note.id}
              note={note}
              moduleName={
                note.module_id
                  ? modules.find((m) => m.id === note.module_id)?.title
                  : undefined
              }
              onNote={accept}
              onBack={() => {
                if (!dirty || window.confirm("Discard unsaved changes?"))
                  setNote(null);
              }}
              onDelete={(id) =>
                act("Deleting note", async () => {
                  await api("/notes/" + id, { method: "DELETE" });
                  setDirty(false);
                  setNote(null);
                  await refresh();
                })
              }
              onDirty={setDirty}
              onHighlight={setHighlight}
              onCitation={openCitation}
            />
          ) : (
            <div className="note-list">
              {notes.length ? (
                notes.map((n) => {
                  const preview = notePreview(n.markdown);
                  const mod = n.module_id
                    ? modules.find((m) => m.id === n.module_id)?.title
                    : null;
                  return (
                    <button
                      className="note-item"
                      key={n.id}
                      onClick={() =>
                        act("Opening note", async () =>
                          visitNote(await api<Note>("/notes/" + n.id)),
                        )
                      }
                    >
                      <span className="note-item-icon">
                        <FileText size={18} />
                      </span>
                      <span className="note-item-body">
                        <strong>{n.title}</strong>
                        {preview && <span className="note-item-excerpt">{preview}</span>}
                      </span>
                      <span className="note-item-meta">
                        {mod && <span className="note-meta-pill">{mod}</span>}
                        <small>{noteDate(n.updated_at)}</small>
                        <ChevronRight size={16} />
                      </span>
                    </button>
                  );
                })
              ) : (
                <div className="empty-panel">
                  <NotebookPen size={28} />
                  <h2>Your notes live here</h2>
                  <p>
                    Write a note or generate one from a source in your library.
                  </p>
                </div>
              )}
            </div>
          ))}
        {view === "recall" && (
          <Recall
            spaceId={space.id}
            sourceIds={selected}
            moduleId={moduleId || undefined}
            moduleName={modules.find((m) => m.id === moduleId)?.title}
          />
        )}
        {view === "dates" && (
          <div>
            {dates
              .filter((d) => !moduleId || d.module_id === moduleId)
              .map((d) => (
                <div className="source-row" key={d.id}>
                  <CalendarDays size={18} />
                  <strong>{d.title}</strong>
                  <span>{new Date(d.due_at).toLocaleString()}</span>
                  <button
                    className="icon"
                    aria-label={"Remove " + d.title}
                    onClick={() =>
                      act("Removing deadline", async () => {
                        await api(path + "/deadlines/" + d.id, {
                          method: "DELETE",
                        });
                        await refresh();
                      })
                    }
                  >
                    <X size={16} />
                  </button>
                </div>
              ))}
            {!dates.some((d) => !moduleId || d.module_id === moduleId) && (
              <div className="empty-panel">
                <CalendarDays size={28} />
                <h2>No upcoming deadlines</h2>
                <p>
                  Add an exam or assignment date to prioritize due concepts.
                </p>
              </div>
            )}
          </div>
        )}
      </section>
      {tutor && (
        <Tutor
          key={space.id}
          spaceId={space.id}
          note={view === "notes" ? note : null}
          highlight={view === "notes" ? highlight : ""}
          dirty={dirty}
          onNote={accept}
          onCitation={openCitation}
          onClose={() => setTutor(false)}
        />
      )}
      {cite && (
        <Modal title={cite.filename} onClose={() => setCite(null)}>
          <span className="eyebrow">{cite.locator}</span>
          <p className="passage">{cite.text}</p>
          <a
            className="button"
            href={cite.original_url}
            target="_blank"
            rel="noreferrer"
          >
            Open original <ArrowUpRight size={14} />
          </a>
        </Modal>
      )}
      {dialog && (
        <Modal
          title={
            { module: "New module", date: "Add deadline", note: "New note" }[
              dialog
            ]
          }
          onClose={() => setDialog("")}
        >
          <form
            className="space-form"
            onSubmit={(e) => {
              e.preventDefault();
              const type = dialog;
              setDialog("");
              act("Saving", async () => {
                if (type === "module") {
                  const m = await post<Module>(path + "/modules", {
                    title: name,
                  });
                  changeModule(m.id);
                } else if (type === "date") {
                  await post(path + "/deadlines", {
                    title: name,
                    module_id: moduleId || null,
                    due_at: new Date(date).toISOString(),
                  });
                } else {
                  visitNote(
                    await post<Note>(path + "/notes", {
                      title: name,
                      module_id: moduleId || null,
                      markdown: "",
                    }),
                  );
                }
                await refresh();
              });
            }}
          >
            <label>
              Title
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                autoFocus
              />
            </label>
            {dialog === "date" && (
              <label>
                Due date
                <input
                  type="datetime-local"
                  required
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                />
              </label>
            )}
            <button className="primary" disabled={!name.trim()}>
              Save
            </button>
          </form>
        </Modal>
      )}
    </div>
  );
}
