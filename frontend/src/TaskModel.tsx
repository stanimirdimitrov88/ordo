import { useEffect, useState, useSyncExternalStore } from "react";
import { api, detailOf } from "./api";
import type { components } from "./schema";

type Catalog = components["schemas"]["ModelCatalog"];
const labels = {
  summary: "Summary",
  simplify: "Simplify",
  direct: "Direct tutor",
  socratic: "Socratic tutor",
  practice: "Practice generation",
  grading: "Quiz grading",
};
type Task = keyof typeof labels;
const changeEvent = "ordo-task-model";
const storageKey = (task: Task) => "ordo.model." + task;

export function taskModel(task: Task) {
  return localStorage.getItem(storageKey(task)) || undefined;
}

function subscribe(listener: () => void) {
  window.addEventListener(changeEvent, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(changeEvent, listener);
    window.removeEventListener("storage", listener);
  };
}

let catalogRequest: Promise<Catalog> | undefined;
let fetchedAt = 0;
function loadCatalog() {
  if (!catalogRequest || Date.now() - fetchedAt > 300_000) {
    fetchedAt = Date.now();
    catalogRequest = api<Catalog>("/provider/models").catch((error) => {
      catalogRequest = undefined;
      throw error;
    });
  }
  return catalogRequest;
}

export default function TaskModel({
  task,
  disabled,
}: {
  task: Task;
  disabled?: boolean;
}) {
  const selected = useSyncExternalStore(subscribe, () => taskModel(task) || "");
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let mounted = true;
    loadCatalog()
      .then((result) => {
        if (mounted) {
          setCatalog(result);
          setError("");
        }
      })
      .catch((e) => {
        if (mounted) setError(detailOf(e));
      });
    return () => {
      mounted = false;
    };
  }, [attempt]);
  return (
    <div className="task-model">
      <label>
        <span className="task-model-label">{labels[task]} model</span>
        <select
          aria-label={labels[task] + " model"}
          disabled={disabled}
          value={selected}
          onChange={(e) => {
            if (e.target.value)
              localStorage.setItem(storageKey(task), e.target.value);
            else localStorage.removeItem(storageKey(task));
            window.dispatchEvent(new Event(changeEvent));
          }}
        >
          <option value="">
            Default{catalog?.default ? " · " + catalog.default : ""}
          </option>
          {selected &&
            !catalog?.models.some((model) => model.id === selected) && (
              <option value={selected}>{selected} (saved)</option>
            )}
          {catalog?.models.map((model) => (
            <option key={model.id} value={model.id}>
              {model.label}
            </option>
          ))}
        </select>
      </label>
      {error && (
        <span role="status">
          {error}{" "}
          <button type="button" onClick={() => setAttempt((n) => n + 1)}>
            Retry model list
          </button>
        </span>
      )}
    </div>
  );
}
