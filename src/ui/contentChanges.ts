import * as vscode from "vscode";
import { classifyContentChange, type ContentChange } from "../hiddenChanges";
import type { DiffOptions } from "../lineSelection";
import type { ChangedFile, ReviewableState, Side } from "../review/state";
import { toReviewUri } from "./reviewUri";
import type { ReviewSession } from "./session";

/** Determines the kinds of unreviewed content changes. */
export class ContentChanges {
  /** Results by the compared contents and the settings. */
  private readonly results = new Map<string, ContentChange>();

  constructor(
    private readonly session: ReviewSession,
    private readonly log: vscode.LogOutputChannel,
  ) {}

  /**
   * Return the known kind of a file's unreviewed content change.
   *
   * If no earlier call of `classify` has determined it, return `undefined`.
   */
  known(state: ReviewableState, file: ChangedFile): ContentChange | undefined {
    const options = this.optionsFor(file);
    return this.results.get(resultKey(state, file, options));
  }

  /**
   * Determine the kind of a file's unreviewed content change.
   *
   * If the file has no such change, return `undefined`.
   */
  async classify(
    state: ReviewableState,
    file: ChangedFile,
  ): Promise<ContentChange | undefined> {
    if (!file.unreviewedAspects.includes("content")) {
      return undefined;
    }
    const options = this.optionsFor(file);
    const key = resultKey(state, file, options);
    let result = this.results.get(key);
    if (result === undefined) {
      result = await this.compare(state, file, options);
      this.results.set(key, result);
    }
    return result;
  }

  private optionsFor({ path }: ChangedFile): DiffOptions {
    const uri = this.session.fileUri(path);
    // The settings can depend on the language, which is known only for documents.
    return diffOptions(findDocument(uri) ?? uri);
  }

  private async compare(
    state: ReviewableState,
    file: ChangedFile,
    options: DiffOptions,
  ): Promise<ContentChange> {
    const { path, shadowPath } = file;
    const { changeId } = state;
    const shadowUri = toReviewUri({ changeId, side: "shadow", path });
    const changesetUri = this.session.fileUri(path);
    try {
      const [shadow, changeset] = await Promise.all([
        this.readText(state, "shadow", shadowPath, shadowUri),
        this.readText(state, "changeset", path, changesetUri),
      ]);
      return classifyContentChange(shadow, changeset, options);
    } catch (error) {
      // This is normal for binary files, for example.
      this.log.debug(`Can't compare "${path}": ${String(error)}`);
      return "visible";
    }
  }

  /**
   * Read a file and decode it in the same way as the diff editor.
   *
   * @param uri The URI that the diff editor uses for this version of the file.
   */
  private async readText(
    state: ReviewableState,
    side: Side,
    path: string | undefined,
    uri: vscode.Uri,
  ): Promise<string | undefined> {
    const content =
      path === undefined
        ? undefined
        : await this.session.requireStore().readFile(state, side, path);
    return content && (await vscode.workspace.decode(content, { uri }));
  }
}

/** Return the open document with the given URI. */
export function findDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find(
    (document) => document.uri.toString() === uri.toString(),
  );
}

/**
 * Return the settings of the diff editor for a file.
 *
 * @param file Should be the file on the right side. Settings for its language
 * are included only if it is a document.
 */
export function diffOptions(
  file: vscode.Uri | vscode.TextDocument,
): DiffOptions {
  const settings = vscode.workspace.getConfiguration("diffEditor", file);
  return {
    algorithm:
      settings.get("diffAlgorithm") === "legacy" ? "legacy" : "advanced",
    ignoreTrimWhitespace: settings.get("ignoreTrimWhitespace", true),
    maxComputationTimeMs: settings.get("maxComputationTime", 5000),
  };
}

function resultKey(
  state: ReviewableState,
  file: ChangedFile,
  options: DiffOptions,
): string {
  const shadow = state.entries.get(file.shadowPath ?? file.path)?.shadow;
  const changeset = state.entries.get(file.path)?.changeset;
  // The encoding of a file can depend on its path.
  return JSON.stringify([file.path, shadow?.oid, changeset?.oid, options]);
}
