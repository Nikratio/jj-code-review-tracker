import * as vscode from "vscode";
import { StaleStateError } from "../review/errors";
import type { ReviewSession } from "./session";

/** Label of the button that marks a whole file. */
export const MARK_FILE = "Mark file as reviewed";

/**
 * Mark whole files as reviewed, or reset them to unreviewed.
 *
 * Files that have vanished from the changeset or got conflicts in the meantime
 * are ignored. If no other file is left, throw `StaleStateError`. If a file has
 * unsaved changes that can't be saved, throw an error.
 *
 * @param changeId Change ID of the changeset in which the user has selected the
 * files.
 */
export async function setReviewed(
  session: ReviewSession,
  changeId: string,
  paths: readonly string[],
  reviewed: boolean,
): Promise<void> {
  if (reviewed) {
    await saveFiles(paths.map((path) => session.fileUri(path)));
  }
  await session.update(changeId, async (store, state) => {
    const selectedPaths = new Set(paths);
    const files = state.files
      .filter((file) => file.status !== "conflicted")
      .filter((file) => selectedPaths.has(file.path));
    if (files.length === 0) {
      throw new StaleStateError();
    }
    if (reviewed) {
      await store.markFiles(state, files);
    } else {
      await store.unmarkFiles(state, files);
    }
  });
}

/** Save the files that have unsaved changes in an editor. */
async function saveFiles(uris: readonly vscode.Uri[]): Promise<void> {
  const keys = new Set(uris.map((uri) => uri.toString()));
  const { textDocuments, notebookDocuments } = vscode.workspace;
  for (const document of [...textDocuments, ...notebookDocuments]) {
    if (document.isDirty && keys.has(document.uri.toString())) {
      await saveDocument(document);
    }
  }
}

/** Save a document. If this isn't possible, throw an error. */
export async function saveDocument(
  document: vscode.TextDocument | vscode.NotebookDocument,
): Promise<void> {
  if (!(await document.save())) {
    const path = vscode.workspace.asRelativePath(document.uri);
    throw new Error(`"${path}" could not be saved.`);
  }
}
