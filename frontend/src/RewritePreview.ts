import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

type Preview = { from: number; to: number; text: string } | null;
export const rewritePreview = new PluginKey<Preview>("ordo-rewrite");

/** Render partial provider output at the selection without editing the saved document. */
export const RewritePreview = Extension.create({
  name: "rewritePreview",
  addProseMirrorPlugins() {
    return [
      new Plugin<Preview>({
        key: rewritePreview,
        state: {
          init: () => null,
          apply(transaction, previous) {
            const update = transaction.getMeta(rewritePreview) as
              Preview | undefined;
            if (update !== undefined) return update;
            return transaction.docChanged ? null : previous;
          },
        },
        props: {
          decorations(state) {
            const preview = rewritePreview.getState(state);
            if (!preview) return DecorationSet.empty;
            return DecorationSet.create(state.doc, [
              Decoration.inline(preview.from, preview.to, {
                class: "rewrite-original",
              }),
              Decoration.widget(
                preview.from,
                () => {
                  const span = document.createElement("span");
                  span.className = "rewrite-delta";
                  span.textContent = preview.text || "…";
                  return span;
                },
                { side: -1 },
              ),
            ]);
          },
        },
      }),
    ];
  },
});
