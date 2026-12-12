import TaskModel, { taskModel } from "./TaskModel";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  ArrowUp,
  ArrowLeftRight,
  BookOpen,
  MessageCircle,
  PanelRightClose,
  Pin,
  Layers,
} from "lucide-react";
import {
  api,
  detailOf,
  post,
  runJob,
  type Job,
  type Note,
  type Message,
} from "./api";

type Mode = "direct" | "socratic";
const MAX_COMPOSER_HEIGHT = 192;

export default function Tutor({
  spaceId,
  note,
  highlight,
  onNote,
  onCitation,
  onClose,
  dirty,
}: {
  spaceId: string;
  note: Note | null;
  highlight: string;
  onNote: (n: Note) => void;
  onCitation: (id: string) => void;
  onClose: () => void;
  dirty: boolean;
}) {
  const [mode, setMode] = useState<Mode>("direct"),
    [messages, setMessages] = useState<Message[]>([]),
    [text, setText] = useState(""),
    [delta, setDelta] = useState("");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [reload, setReload] = useState(0),
    [job, setJob] = useState<Job | null>(null);
  const bottom = useRef<HTMLDivElement>(null),
    textareaRef = useRef<HTMLTextAreaElement>(null),
    base = "/spaces/" + spaceId + "/chat/";

  const syncComposerHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const scrollHeight = el.scrollHeight;
    if (scrollHeight > 0) {
      const nextHeight = Math.min(scrollHeight, MAX_COMPOSER_HEIGHT);
      el.style.height = `${nextHeight}px`;
      el.style.overflowY =
        scrollHeight > MAX_COMPOSER_HEIGHT ? "auto" : "hidden";
    } else {
      el.style.overflowY = "hidden";
    }
  }, []);

  useLayoutEffect(() => {
    syncComposerHeight();
  }, [text, mode, syncComposerHeight]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth !== lastWidth) {
        lastWidth = el.clientWidth;
        syncComposerHeight();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [syncComposerHeight]);

  useEffect(() => {
    let valid = true;
    setMessages([]);
    api<{ messages: Message[] }>(base + mode)
      .then((v) => {
        if (valid) setMessages(v.messages);
      })
      .catch((e) => {
        if (valid) setError(detailOf(e));
      });
    return () => {
      valid = false;
    };
  }, [base, mode, reload]);
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "nearest" });
  }, [messages, delta]);
  async function act(fn: () => Promise<void>) {
    setError("");
    setNotice("");
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(detailOf(e));
    } finally {
      setBusy(false);
      setDelta("");
      setJob(null);
    }
  }
  function submitMessage() {
    if (!text.trim() || busy) return;
    const draft = text;
    setText("");
    act(async () => {
      let j: Job;
      try {
        j = await post<Job>(base + mode, {
          model: taskModel(mode),
          message: draft,
          note_id: note?.id,
          highlight,
        });
      } catch (err) {
        setText((current) => current || draft);
        throw err;
      }
      setJob(j);
      await runJob(j, (s) => setDelta((v) => v + s));
      setReload((v) => v + 1);
    });
  }
  function handleComposerKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      !e.nativeEvent.isComposing &&
      e.keyCode !== 229
    ) {
      e.preventDefault();
      submitMessage();
    }
  }
  const actions = (m: Message) => (
    <div className="message-actions">
      <button
        type="button"
        title="Pin to current note"
        disabled={!note || dirty || busy}
        onClick={() =>
          act(async () => {
            const r = await post<Note | { note: Note }>(
              "/notes/" + note!.id + "/pin",
              { message_id: m.id, version: note!.version },
            );
            onNote("note" in r ? r.note : r);
            setNotice("Pinned to your note.");
          })
        }
      >
        <Pin size={14} />
      </button>
      <button
        type="button"
        title="Turn into flashcard"
        disabled={busy}
        onClick={() =>
          act(async () => {
            const j = await post<Job>(
              "/spaces/" + spaceId + "/recall/generate",
              {
                formats: ["qa"],
                message_id: m.id,
                model: taskModel("practice"),
              },
            );
            setJob(j);
            await runJob(j);
            setNotice("Flashcard added to Recall.");
          })
        }
      >
        <Layers size={14} />
      </button>
      <button
        type="button"
        title="Hand off to other tutor"
        disabled={busy}
        onClick={() =>
          act(async () => {
            const target = mode === "direct" ? "socratic" : "direct";
            const res = await post<Job | object>(base + target + "/handoff", {
              model: taskModel(target),
              message_id: m.id,
              note_id: note?.id,
              highlight,
            });
            if ("job_id" in res) {
              setJob(res as Job);
              await runJob(res as Job);
            }
            setMode(target);
            setText("");
            setReload((v) => v + 1);
          })
        }
      >
        <ArrowLeftRight size={14} />
      </button>
    </div>
  );
  return (
    <aside className="tutor">
      <header className="tutor-head">
        <div className="row tutor-title-row">
          <h2>Tutor</h2>
          <button
            type="button"
            className="icon tutor-close"
            aria-label="Close tutor"
            onClick={onClose}
          >
            <PanelRightClose size={17} />
          </button>
        </div>
        <div className="tabs">
          {(["direct", "socratic"] as Mode[]).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={m === mode}
              className={m === mode ? "selected" : ""}
              disabled={busy}
              onClick={() => {
                setMode(m);
                setText("");
                setError("");
                setNotice("");
              }}
            >
              {m === "direct" ? "Direct" : "Socratic"}
            </button>
          ))}
        </div>
        <div className="tutor-model">
          <TaskModel task={mode} disabled={busy} />
        </div>
      </header>
      <div className="thread">
        {!messages.length && !busy && (
          <div className="tutor-empty">
            <span className="tutor-empty-icon" aria-hidden="true">
              {mode === "direct" ? (
                <MessageCircle size={18} />
              ) : (
                <BookOpen size={18} />
              )}
            </span>
            <p className="muted">
              {mode === "direct"
                ? "Ask a question about your sources or a selected passage."
                : "Work through a concept one question at a time."}
            </p>
          </div>
        )}
        {messages.map((m) => (
          <div className={"message " + m.role} key={m.id}>
            <b>
              {m.role === "user"
                ? "You"
                : mode === "direct"
                  ? "Direct tutor"
                  : "Socratic tutor"}
            </b>
            <p>
              {m.content
                .split(/(\[[^\]]+\]\(\/api\/v1\/citations\/[\w-]+\))/g)
                .map((part, i) => {
                  const a = part.match(
                    /^\[([^\]]+)\]\(\/api\/v1\/citations\/([\w-]+)\)$/,
                  );
                  return a ? (
                    <button
                      key={i}
                      type="button"
                      className="citation"
                      onClick={() => onCitation(a[2])}
                    >
                      {a[1]}
                    </button>
                  ) : (
                    part
                  );
                })}
            </p>
            {m.citations?.some(
              (c) => !m.content.includes("/api/v1/citations/" + c.id + ")"),
            ) && (
              <div className="message-citations">
                {m.citations
                  .filter(
                    (c) =>
                      !m.content.includes("/api/v1/citations/" + c.id + ")"),
                  )
                  .map((c) => (
                    <button
                      type="button"
                      className="citation"
                      key={c.id}
                      onClick={() => onCitation(c.id)}
                    >
                      {c.label}
                    </button>
                  ))}
              </div>
            )}
            {m.role === "assistant" && actions(m)}
          </div>
        ))}
        {busy && (
          <p className="message live" aria-live="polite">
            {delta || "Working…"}
          </p>
        )}
        <div ref={bottom} />
      </div>
      <div className="tutor-foot">
        {highlight && (
          <div className="excerpt" title={highlight}>
            <span className="excerpt-label">Selected passage</span>
            <span className="excerpt-text">“{highlight.slice(0, 125)}”</span>
          </div>
        )}
        {error && (
          <p role="alert" className="error tutor-alert">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="tutor-notice">
            {notice}
          </p>
        )}
        <form
          className="composer"
          onClick={(e) => {
            if (
              e.target instanceof HTMLElement &&
              !e.target.closest("button, textarea")
            ) {
              textareaRef.current?.focus();
            }
          }}
          onSubmit={(e) => {
            e.preventDefault();
            submitMessage();
          }}
        >
          <textarea
            ref={textareaRef}
            aria-label="Tutor question"
            placeholder="Ask your tutor…"
            rows={1}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleComposerKeyDown}
          />
          <div className="composer-footer">
            <span className="composer-hint">Shift+Enter for new line</span>
            <div className="composer-actions">
              {job && (
                <button
                  type="button"
                  className="quiet composer-cancel"
                  onClick={() => post("/jobs/" + job.job_id + "/cancel", {})}
                >
                  Cancel
                </button>
              )}
              <button
                type="submit"
                aria-label="Send question"
                disabled={busy || !text.trim()}
                className="primary icon composer-send"
              >
                <ArrowUp size={16} strokeWidth={2.2} />
              </button>
            </div>
          </div>
        </form>
      </div>
    </aside>
  );
}
