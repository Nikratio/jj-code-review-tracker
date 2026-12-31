import { posix } from "node:path";
import * as vscode from "vscode";
import { hiddenChangesLabel } from "../hiddenChanges";
import { StaleStateError } from "../review/errors";
import type { ChangedFile, ReviewableState, ReviewFile } from "../review/state";
import type { ContentChanges } from "./contentChanges";
import { reportErrors } from "./errors";
import { MARK_FILE, setReviewed } from "./marking";
import { type FileVersion, parseReviewUri, toReviewUri } from "./reviewUri";
import type { ReviewSession } from "./session";

/** File mode of a symbolic link in Git. */
const SYMLINK_MODE = "120000";

const SHOW_WHITESPACE = "Show whitespace changes";

/** A diff editor that shows changes of a changeset. */
export interface ReviewDiff {
  readonly left: vscode.Uri;
  readonly right: vscode.Uri;
  /** The file version on the left side. */
  readonly leftVersion: FileVersion;
}

/**
 * Return the review diff in the active tab of an editor group.
 *
 * @param group The default is the active group.
 */
export function activeReviewDiff(
  group = vscode.window.tabGroups.activeTabGroup,
): ReviewDiff | undefined {
  const input = group.activeTab?.input;
  if (!(input instanceof vscode.TabInputTextDiff)) {
    return undefined;
  }
  const leftVersion = parseReviewUri(input.original);
  if (!leftVersion) {
    return undefined;
  }
  return { left: input.original, right: input.modified, leftVersion };
}

/** Opens the files of the active changeset in diff editors. */
export class ReviewDiffs {
  constructor(
    private readonly session: ReviewSession,
    private readonly contentChanges: ContentChanges,
    private readonly log: vscode.LogOutputChannel,
  ) {}

  /**
   * If a file is reviewed, refresh the state to detect new changes to the file.
   *
   * Callers should do this before they call `open`. Otherwise `open` can show all
   * changes of the file instead of only the unreviewed ones.
   */
  async refreshReviewedFile(path: string): Promise<void> {
    const { state } = this.session;
    if (
      state?.reviewable &&
      state.files.some(
        (file) => file.path === path && file.status === "reviewed",
      )
    ) {
      await this.session.refresh({ snapshot: true });
    }
  }

  /**
   * Open the diff of a file with its unreviewed changes.
   *
   * If the file is reviewed, open its diff against the parent. If it has
   * conflicts, open the regular file. If the changeset doesn't change the file,
   * throw `StaleStateError`.
   */
  async open(
    path: string,
    options: vscode.TextDocumentShowOptions = {},
  ): Promise<void> {
    const { state, file } = this.find(path);
    if (file.status === "conflicted") {
      const uri = this.session.fileUri(path);
      await vscode.commands.executeCommand("vscode.open", uri, options);
      return;
    }

    const { changeId } = state;
    const isReviewed = file.status === "reviewed";
    const side = isReviewed ? "base" : "shadow";
    // The title describes the comparison instead of the status of the file. The
    // status can change while the tab is open, and VS Code can't rename the tab.
    const suffix = isReviewed ? "(all changes)" : "(unreviewed changes)";
    await vscode.commands.executeCommand(
      "vscode.diff",
      toReviewUri({ changeId, side, path }),
      this.rightSide(state, file),
      `${posix.basename(path)} ${suffix}`,
      options,
    );
    if (!isReviewed) {
      void reportErrors(this.log, () => this.explainHiddenChanges(state, path));
    }
  }

  private find(path: string): { state: ReviewableState; file: ReviewFile } {
    const { state } = this.session;
    if (!state?.reviewable) {
      throw new StaleStateError();
    }
    const file = state.files.find((candidate) => candidate.path === path);
    if (!file) {
      throw new StaleStateError();
    }
    return { state, file };
  }

  /** Return the URI on the right side of a file's diff. */
  rightSide(state: ReviewableState, file: ChangedFile): vscode.Uri {
    const { path } = file;
    const entry = state.entries.get(path)?.changeset;
    // VS Code would show the target of a symbolic link instead of the link.
    if (!entry || entry.mode === SYMLINK_MODE) {
      const { changeId } = state;
      return toReviewUri({ changeId, side: "changeset", path });
    }
    return this.session.fileUri(path);
  }

  /**
   * If the diff editor displays none of the unreviewed changes of a file, tell
   * the user about them.
   *
   * If the file is reviewed, has conflicts, or isn't in the changeset, do
   * nothing.
   */
  async explainHiddenChanges(
    state: ReviewableState,
    path: string,
  ): Promise<void> {
    const file = state.files.find((candidate) => candidate.path === path);
    if (file?.status !== "unreviewed") {
      return;
    }
    const contentChange = await this.contentChanges.classify(state, file);
    const label = hiddenChangesLabel(file.unreviewedAspects, contentChange);
    if (label === undefined) {
      return;
    }
    const actions =
      contentChange === "whitespace"
        ? [SHOW_WHITESPACE, MARK_FILE]
        : [MARK_FILE];
    const action = await vscode.window.showInformationMessage(
      `"${file.path}" has unreviewed changes that the diff doesn't show: ${label}.`,
      ...actions,
    );
    if (action === SHOW_WHITESPACE) {
      await showWhitespaceChanges(this.session.fileUri(file.path));
    } else if (action === MARK_FILE) {
      await setReviewed(this.session, state.changeId, [file.path], true);
    }
  }
}

/** Change the setting that hides whitespace changes in the diff of a file. */
async function showWhitespaceChanges(uri: vscode.Uri): Promise<void> {
  const name = "ignoreTrimWhitespace";
  const settings = vscode.workspace.getConfiguration("diffEditor", uri);
  const values = settings.inspect(name);
  // If the workspace overrides the user's settings, a change of the latter has no
  // effect. Otherwise the user's settings are the better place, because the
  // settings of the workspace are in a file that may be part of the changeset.
  let target = vscode.ConfigurationTarget.Global;
  if (values?.workspaceFolderValue !== undefined) {
    target = vscode.ConfigurationTarget.WorkspaceFolder;
  } else if (values?.workspaceValue !== undefined) {
    target = vscode.ConfigurationTarget.Workspace;
  }
  await settings.update(name, false, target);
}
