import TaskModel, { taskModel } from "./TaskModel";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  BookOpen,
  Check,
  ChevronDown,
  History,
  Layers,
} from "lucide-react";
import { api, post, runJob } from "./api";
import "./recall.css";

import type { components } from "./schema";

type Attempt = components["schemas"]["Attempt"];
type Queue = components["schemas"]["RecallQueue"];
type Format = Attempt["format"];
type Rating = NonNullable<Attempt["effective_rating"]>;
type Confidence = Attempt["confidence"];
type Props = { spaceId: string; sourceIds: string[]; moduleId?: string };
type Job = { job_id: string };

const formatLabels: Record<Format, string> = {
  qa: "Q&A",
  cloze: "Cloze",
  open: "Open question",
};
const ratings: Rating[] = ["Again", "Hard", "Good", "Easy"];
const confidences: Confidence[] = ["guess", "unsure", "sure"];

function timeLabel(value: string) {
  return new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function Feedback({ attempt }: { attempt: Attempt }) {
  const grade = attempt.assessment;
  return (
    <div className="recall-feedback">
      {attempt.answer && (
        <div>
          <h4>Your answer</h4>
          <p className="written-answer">{attempt.answer}</p>
        </div>
      )}
      {grade ? (
        <>
          <h4>
            Rubric score · {Math.round(attempt.corrected_score ?? grade.score)}%
          </h4>
          {attempt.corrected_score !== null && (
            <small>Original assessment {Math.round(grade.score)}%</small>
          )}
          {(["what_was_right", "what_was_missing"] as const).map(
            (key) =>
              grade[key].length > 0 && (
                <div key={key}>
                  <strong>
                    {key === "what_was_right" ? "Covered" : "Missing"}
                  </strong>
                  <ul>
                    {grade[key].map((p, i) => (
                      <li key={i}>{p.text}</li>
                    ))}
                  </ul>
                </div>
              ),
          )}
          {grade.detected_misconceptions.length > 0 && (
            <div>
              <strong>Misconceptions</strong>
              <ul>
                {grade.detected_misconceptions.map((m, i) => (
                  <li key={i}>{m}</li>
                ))}
              </ul>
            </div>
          )}
        </>
      ) : (
        attempt.expected && (
          <>
            <h4>Reference answer</h4>
            <p>{attempt.expected}</p>
          </>
        )
      )}
      {attempt.evidence.length > 0 && (
        <details>
          <summary>Source evidence</summary>
          {attempt.evidence.map((c) => (
            <blockquote key={c.id}>
              <a
                target="_blank"
                rel="noreferrer"
                href={`/api/v1/source-versions/${encodeURIComponent(c.version_id)}/file${c.locator.match(/^p\. (\d+)$/) ? `#page=${c.locator.slice(3)}` : ""}`}
              >
                {c.filename} · {c.locator}
              </a>
              <p>{c.text}</p>
            </blockquote>
          ))}
        </details>
      )}
    </div>
  );
}

function Correction({
  attempt,
  save,
  disabled,
}: {
  attempt: Attempt;
  save: (id: string, body: unknown) => void;
  disabled: boolean;
}) {
  const [percent, setPercent] = useState(
    String(
      attempt.corrected_score ?? Math.round(attempt.assessment?.score ?? 0),
    ),
  );
  const [rating, setRating] = useState<Rating>(
    attempt.effective_rating ?? "Good",
  );
  return (
    <details className="recall-correction">
      <summary>Correct grade</summary>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save(
            attempt.id,
            attempt.format === "open" ? { score: Number(percent) } : { rating },
          );
        }}
      >
        {attempt.format === "open" ? (
          <label>
            Corrected score (%){" "}
            <input
              aria-label="Corrected score"
              type="number"
              min="0"
              max="100"
              step="any"
              required
              value={percent}
              onChange={(e) => setPercent(e.target.value)}
            />
          </label>
        ) : (
          <label>
            Corrected rating{" "}
            <select
              value={rating}
              onChange={(e) => setRating(e.target.value as Rating)}
            >
              {ratings.map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
        )}
        <button disabled={disabled}>Save correction</button>
      </form>
    </details>
  );
}

export default function Recall(props: Props) {
  return <RecallSpace key={props.spaceId} {...props} />;
}

function RecallSpace({ spaceId, sourceIds, moduleId }: Props) {
  const prefix = `/spaces/${encodeURIComponent(spaceId)}/recall`;
  const [queue, setQueue] = useState<Queue | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [confidence, setConfidence] = useState<Confidence | null>(null);
  const [answer, setAnswer] = useState("");
  const [formats, setFormats] = useState<Format[]>(["qa", "cloze", "open"]);
  const [busy, setBusy] = useState(false);
  const [jobId, setJobId] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [history, setHistory] = useState<{
    id: string;
    title: string;
    attempts: Attempt[];
  } | null>(null);
  const requestId = useRef("");
  const mounted = useRef(true);
  const current = queue?.due[0];
  const refresh = useCallback(async () => {
    const data = await api<Queue>(prefix + "/queue");
    if (mounted.current) setQueue(data);
  }, [prefix]);
  useEffect(() => {
    mounted.current = true;
    refresh().catch((e) => {
      if (mounted.current) setError(String(e));
    });
    return () => {
      mounted.current = false;
    };
  }, [refresh]);
  useEffect(() => {
    if (!queue || queue.due.length || !queue.concepts.length || busy || attempt)
      return;
    const next = Math.min(
      ...queue.concepts.map((c) => new Date(c.due_at).getTime()),
    );
    const timer = setTimeout(
      () => refresh().catch((e) => setError(String(e))),
      Math.min(86400000, Math.max(300, next - Date.now() + 100)),
    );
    return () => clearTimeout(timer);
  }, [queue, busy, attempt, refresh]);
  const active = attempt ?? current?.attempt ?? null;

  async function act(work: () => Promise<void>) {
    if (busy) return;
    setError("");
    setNotice("");
    setBusy(true);
    try {
      await work();
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) {
        setBusy(false);
        setJobId("");
      }
    }
  }
  async function job<T>(path: string, body: unknown) {
    const handle = await post<Job>(prefix + path, body);
    setJobId(handle.job_id);
    return runJob<T>(handle);
  }
  async function generate() {
    const result = await job<{ concept_ids: string[]; item_ids: string[] }>(
      "/generate",
      {
        formats,
        source_ids: sourceIds,
        module_id: moduleId || null,
        model: taskModel("practice"),
      },
    );
    setNotice(
      `${result.item_ids.length} practice item${result.item_ids.length === 1 ? "" : "s"} ready.`,
    );
    await refresh();
  }
  async function grade(record: Attempt) {
    const assessed = await job<Attempt>(`/attempts/${record.id}/grade`, {
      model: taskModel("grading"),
    });
    setAttempt(assessed);
    await refresh();
  }
  async function reveal() {
    if (!confidence || !current) return;
    if (!requestId.current) requestId.current = crypto.randomUUID();
    const record = await post<Attempt>(prefix + "/attempts", {
      attempt_id: requestId.current,
      item_id: current.item.id,
      turn_number: current.turn_number,
      confidence,
      answer,
    });
    setAttempt(record);
    if (record.format === "open" && !record.reviewed_at) await grade(record);
  }
  async function rate(rating: Rating) {
    if (!active) return;
    setAttempt(
      await post<Attempt>(`${prefix}/attempts/${active.id}/rating`, { rating }),
    );
    await refresh();
  }
  function next() {
    setAttempt(null);
    setConfidence(null);
    setAnswer("");
    requestId.current = "";
    refresh().catch((e) => setError(String(e)));
  }
  async function showHistory(id: string) {
    setHistory(await api(prefix + "/concepts/" + id));
  }
  async function correct(id: string, body: unknown) {
    const updated = await post<Attempt>(
      `${prefix}/attempts/${id}/override`,
      body,
    );
    if (attempt?.id === id) setAttempt(updated);
    if (history) await showHistory(history.id);
    await refresh();
    setNotice("Grade corrected. The concept schedule has been updated.");
  }
  const scope = sourceIds.length
    ? `${sourceIds.length} selected source${sourceIds.length === 1 ? "" : "s"}`
    : moduleId
      ? "this module"
      : "all sources in this space";
  return (
    <section className="recall-panel" aria-label="Active recall">
      <header className="recall-head">
        <div>
          <p className="recall-count">
            {queue
              ? `${queue.due.length} due · ${queue.concepts.length} concepts`
              : "Study space"}
          </p>
        </div>
        <Layers size={26} strokeWidth={1.5} aria-hidden="true" />
      </header>
      {error && (
        <div role="alert" className="recall-error">
          {error}{" "}
          <button
            type="button"
            onClick={() =>
              act(async () => {
                await refresh();
              })
            }
          >
            Refresh
          </button>
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
      {busy && (
        <div role="status" className="recall-busy">
          Working…{" "}
          {jobId && (
            <button
              onClick={() =>
                post("/jobs/" + jobId + "/cancel", {}).catch((e) =>
                  setError(String(e)),
                )
              }
            >
              Cancel
            </button>
          )}
        </div>
      )}
      {!queue && !error && <p role="status">Loading reviews…</p>}
      {(current || active) && (
        <article className="recall-card">
          <span className="recall-count">
            {formatLabels[active?.format ?? current!.item.format]}
          </span>
          <h3>{active?.prompt ?? current?.item.prompt}</h3>
          {(active?.format ?? current?.item.format) === "open" &&
            !active?.reviewed_at && (
              <TaskModel task="grading" disabled={busy} />
            )}
          {!active ? (
            <>
              <label>
                Your answer
                <textarea
                  value={answer}
                  onChange={(e) => setAnswer(e.target.value)}
                  disabled={busy}
                  rows={4}
                  maxLength={25000}
                  placeholder={
                    current?.item.format === "cloze"
                      ? "Type the missing words"
                      : current?.item.format === "open"
                        ? "Explain it in your own words"
                        : "Type your answer before revealing the card"
                  }
                />
              </label>
              <fieldset disabled={busy}>
                <legend>How confident are you?</legend>
                <div className="recall-buttons">
                  {confidences.map((c) => (
                    <button
                      type="button"
                      key={c}
                      aria-pressed={confidence === c}
                      onClick={() => setConfidence(c)}
                    >
                      {c[0].toUpperCase() + c.slice(1)}
                    </button>
                  ))}
                </div>
              </fieldset>
              <button
                className="recall-primary"
                disabled={
                  busy ||
                  !confidence ||
                  (current?.item.format === "open" && !answer.trim())
                }
                onClick={() => act(reveal)}
              >
                {current?.item.format === "open"
                  ? "Grade answer"
                  : "Reveal answer"}{" "}
                <ArrowRight size={15} />
              </button>
            </>
          ) : (
            <>
              <Feedback attempt={active} />
              {active.reviewed_at ? (
                <>
                  <div className="recall-result">
                    <Check size={16} /> Rated {active.effective_rating}
                    {queue?.concepts.find((c) => c.id === active.concept_id) &&
                      ` · Next review ${timeLabel(queue.concepts.find((c) => c.id === active.concept_id)!.due_at)}`}
                  </div>
                  <Correction
                    key={active.id}
                    attempt={active}
                    disabled={busy}
                    save={(id, body) => act(() => correct(id, body))}
                  />
                  <button
                    className="recall-primary"
                    disabled={busy}
                    onClick={next}
                  >
                    Continue <ArrowRight size={15} />
                  </button>
                </>
              ) : active.format === "open" ? (
                <button
                  className="recall-primary"
                  disabled={busy}
                  onClick={() => act(() => grade(active))}
                >
                  Grade answer
                </button>
              ) : (
                <fieldset disabled={busy}>
                  <legend>How well did you recall it?</legend>
                  <div className="recall-buttons">
                    {ratings.map((r) => (
                      <button key={r} onClick={() => act(() => rate(r))}>
                        {r}
                      </button>
                    ))}
                  </div>
                </fieldset>
              )}
            </>
          )}
        </article>
      )}
      {queue && !current && !active && (
        <div className="recall-empty">
          <BookOpen size={23} />
          <h3>
            {queue.concepts.length
              ? "Reviews complete"
              : "No practice items yet"}
          </h3>
          <p>
            {queue.concepts.length
              ? "Your next review appears when a concept is due."
              : "Generate practice questions from an imported lecture."}
          </p>
        </div>
      )}
      <details
        className="recall-generator"
        open={!queue?.concepts.length || undefined}
      >
        <summary>
          Generate practice <ChevronDown size={16} />
        </summary>
        <p>Use {scope}.</p>
        <TaskModel task="practice" disabled={busy} />
        <fieldset disabled={busy}>
          <legend>Question formats</legend>
          <div className="recall-buttons">
            {(Object.keys(formatLabels) as Format[]).map((f) => (
              <label key={f}>
                <input
                  type="checkbox"
                  checked={formats.includes(f)}
                  onChange={(e) =>
                    setFormats(
                      e.target.checked
                        ? [...formats, f]
                        : formats.filter((x) => x !== f),
                    )
                  }
                />
                {formatLabels[f]}
              </label>
            ))}
          </div>
        </fieldset>
        <button
          className="recall-primary"
          disabled={busy || !formats.length}
          onClick={() => act(generate)}
        >
          Generate questions
        </button>
      </details>
      {!!queue?.concepts.length && (
        <div className="recall-concepts">
          <h3>Concept mastery</h3>
          <ul>
            {queue.concepts.map((c) => (
              <li key={c.id}>
                <button
                  onClick={() => act(() => showHistory(c.id))}
                  disabled={busy}
                >
                  <span>
                    <strong>{c.title}</strong>
                    <small>
                      {c.misconception
                        ? "Review a high-confidence error · "
                        : ""}
                      {c.deadline ? `Deadline ${timeLabel(c.deadline)} · ` : ""}
                      {c.review_count}{" "}
                      {c.review_count === 1 ? "review" : "reviews"}
                    </small>
                  </span>
                  <span>
                    {c.mastery === null
                      ? "New"
                      : `${Math.round(c.mastery * 100)}% recall`}
                  </span>
                  <History size={15} />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {history && (
        <section className="recall-history">
          <header>
            <h3>Review history · {history.title}</h3>
            <button onClick={() => setHistory(null)}>Close</button>
          </header>
          {history.attempts.length === 0 && (
            <p>This concept has no completed reviews.</p>
          )}
          {history.attempts.map((a) => (
            <details key={a.id}>
              <summary>
                {formatLabels[a.format]} · {a.effective_rating} ·{" "}
                {timeLabel(a.reviewed_at!)}
              </summary>
              <p>{a.prompt}</p>
              <p>
                Confidence · {a.confidence}
                {a.original_rating !== a.effective_rating &&
                  ` · Original rating ${a.original_rating}`}
              </p>
              <Feedback attempt={a} />
              <Correction
                attempt={a}
                disabled={busy}
                save={(id, body) => act(() => correct(id, body))}
              />
            </details>
          ))}
        </section>
      )}
    </section>
  );
}
