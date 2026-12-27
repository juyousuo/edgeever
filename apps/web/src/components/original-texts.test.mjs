import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { enUS } from "../../../../packages/shared/src/i18n/en-US.ts";
import { notebookUpdateFromPayload } from "../lib/notebook-update.ts";
import { NotebookTreeItem } from "./NotebookTreeItem.tsx";

const book = (id, markedOriginal, children = []) => ({
  id, name: id, slug: id, parentId: null, icon: null, color: null, sortOrder: 0, memoCount: 1, directMemoCount: 1, children,
  createdAt: "", updatedAt: "", ...(markedOriginal === undefined ? {} : { markedOriginal }),
});
const render = async (node) => {
  const i18n = createInstance();
  await i18n.init({ lng: "en-US", resources: { "en-US": { translation: enUS } }, interpolation: { escapeValue: false } });
  const nothing = () => {};
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n }, createElement(NotebookTreeItem, {
    node, depth: 0, selectedNotebookId: null, collapsedNotebookIds: new Set(), expandSiblingsRequest: null, showDescendantNotes: false,
    ...Object.fromEntries(["onSelect", "onCreateNotebook", "onRenameNotebook", "onCopyNotebookId", "onImportMarkdown", "onEditNotebookAppearance", "onToggleAllNotes",
      "onToggleOriginal", "onDeleteNotebook", "onMoveNotebook", "onMoveMemos", "onDragScroll", "onOpenChange", "onExpandSiblings"].map((name) => [name, nothing])),
  })));
};
/** The notebooks that show the mark, in the order of the tree. */
const shown = (html) => html.split('data-notebook-id="').slice(1).filter((row) => row.includes(enUS.notebookTree.originalHint)).map((row) => row.split('"')[0]);

describe("original texts in the notebook tree", () => {
  test("a marked notebook and all below it show the mark, and others do not", async () => {
    expect(shown(await render(book("top", false, [book("laws", true, [book("fire", false, [book("old", false)])]), book("work", false)])))).toEqual(["laws", "fire", "old"]);
  });

  test("an instance that does not know marks shows none", async () => {
    expect(shown(await render(book("top", undefined, [book("laws", undefined)])))).toEqual([]);
  });

  test("a mark set offline is sent as it was set", () => {
    expect(notebookUpdateFromPayload({ markedOriginal: true }).markedOriginal).toBe(true);
    expect(notebookUpdateFromPayload({ markedOriginal: false }).markedOriginal).toBe(false);
    expect(notebookUpdateFromPayload({ name: "Laws", markedOriginal: "yes" }).markedOriginal).toBeUndefined();
  });
});
