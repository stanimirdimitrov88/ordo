import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Transform } from "@tiptap/pm/transform";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

import type { components } from "./schema";
export type Revision = components["schemas"]["NoteRevision"];
const marksKey = new PluginKey<DecorationSet>("ordo-revisions");

export const RevisionMarks = Extension.create({
  name: "revisionMarks",
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: marksKey,
        state: {
          init: () => DecorationSet.empty,
          apply(tr, prev) {
            return tr.getMeta(marksKey) ?? prev.map(tr.mapping, tr.doc);
          },
        },
        props: {
          decorations(state) {
            return marksKey.getState(state);
          },
        },
      }),
    ];
  },
});

/** Map stored Markdown offsets to the rendered document, without modifying its content. */
export function showRevisionMarks(
  editor: Editor,
  markdown: string,
  revisions: Revision[],
  inspect: (id: string) => void,
) {
  const anchors = revisions
    .filter((r) => !r.reverted_at && r.start !== null && r.end !== null)
    .flatMap((r) => [
      { id: r.id, offset: r.start!, edge: "start" },
      { id: r.id, offset: r.end!, edge: "end" },
    ]);
  const marker = "ORDO" + crypto.randomUUID().replaceAll("-", "") + "M";
  let annotated = markdown;
  anchors
    .sort((a, b) => b.offset - a.offset)
    .forEach((a, i) => {
      annotated =
        annotated.slice(0, a.offset) +
        marker +
        i +
        "Z" +
        annotated.slice(a.offset);
    });
  const marked = editor.schema.nodeFromJSON(editor.markdown!.parse(annotated));
  const positions = new Map<string, number>(),
    tokens: { pos: number; length: number; index: number }[] = [];
  marked.descendants((node, pos) => {
    if (!node.isText) return;
    for (const m of node.text!.matchAll(new RegExp(marker + "(\\d+)Z", "g"))) {
      tokens.push({
        pos: pos + m.index!,
        length: m[0].length,
        index: Number(m[1]),
      });
    }
  });
  const clean = new Transform(marked);
  for (const t of [...tokens].reverse()) clean.delete(t.pos, t.pos + t.length);
  const decorations: Decoration[] = [];
  if (clean.doc.eq(editor.state.doc)) {
    for (const t of tokens) {
      const a = anchors[t.index];
      positions.set(a.id + a.edge, clean.mapping.map(t.pos));
    }
    for (const r of revisions) {
      const start = positions.get(r.id + "start"),
        end = positions.get(r.id + "end");
      if (start === undefined || end === undefined || end <= start) continue;
      decorations.push(
        Decoration.inline(start, end, { class: "revised-passage" }),
      );
      decorations.push(
        Decoration.widget(
          end,
          () => {
            const button = document.createElement("button");
            button.className = "revision-marker";
            button.type = "button";
            button.textContent = "Simplified";
            button.setAttribute("aria-label", "View original passage");
            button.onclick = () => inspect(r.id);
            return button;
          },
          { side: 1, stopEvent: () => true },
        ),
      );
    }
  }
  editor.view.dispatch(
    editor.state.tr.setMeta(
      marksKey,
      DecorationSet.create(editor.state.doc, decorations),
    ),
  );
}
