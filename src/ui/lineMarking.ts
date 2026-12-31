import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import {
  computeLineDiff,
  type Cursor,
  findNextBlock,
  type LineSelection,
  type MarkedLines,
  markLines,
  type SelectedRange,
  supportsLineMarks,
  type TextSide,
} from "../lineSelection";
import { StaleStateError } from "../review/errors";
import type { ChangedFile, ReviewableState } from "../review/state";
import type { ReviewStore } from "../review/store";
import { diffOptions, findDocument } from "./contentChanges";
import { reportErrors } from "./errors";
import { MARK_FILE, saveDocument, setReviewed } from "./marking";
import { activeReviewDiff, type ReviewDiffs } from "./reviewDiffs";
import type { ReviewSession } from "./session";

/** File modes of regular files in Git. */
const REGULAR_FILE_MODES = ["100644", "100755"];

/** Maximum time to wait until the left side shows the new reviewed content. */
const RELOAD_TIMEOUT_MS = 2000;

/** The content and the selection of a review diff at one point in time. */
interface DiffSnapshot {
  /** Change ID of the last reviewable state at that time. */
  readonly changeId: string;
  readonly path: string;
  readonly left: vscode.TextDocument;
  readonly right: vscode.TextDocument;
  /** The texts at that time. The documents can have changed since then. */
  readonly leftText: string;
  readonly rightText: string;
  readonly selection: LineSelection;
}

/** The selection can't be marked. The message is the reason to show the user. */
class MarkRefusedError extends Error {
  override readonly name = "MarkRefusedError";

  /**
   * @param file The file to mark as a whole instead. Should be absent if this
   * isn't possible.
   */
  constructor(
    message: string,
    readonly file?: Pick<DiffSnapshot, "changeId" | "path">,
  ) {
    super(message);
  }
}

/** Marks single hunks and lines in review diffs. */
export class LineMarker {
  private isRunning = false;

  constructor(
    private readonly session: ReviewSession,
    private readonly diffs: ReviewDiffs,
    private readonly log: vscode.LogOutputChannel,
  ) {}

  /**
   * Mark the selected changes in the active review diff as reviewed, and move
   * the cursor to the next unreviewed hunk.
   *
   * If the changes can't be marked, tell the user the reason. If another call is
   * still running, do nothing.
   *
   * @param titleUri The file on the right side of the diff with the clicked
   * title button.
   */
  async markSelection(titleUri?: vscode.Uri): Promise<void> {
    if (this.isRunning) {
      // The cursor is about to move to a hunk that the user hasn't seen yet.
      this.log.debug("Ignoring a mark, because another one is still running");
      return;
    }
    this.isRunning = true;
    try {
      const changeId = this.session.lastReviewableState?.changeId;
      await this.markDiff(captureDiff(changeId, titleUri));
    } catch (error) {
      if (!(error instanceof MarkRefusedError)) {
        throw error;
      }
      this.log.debug(`Refused a mark: ${error.message}`);
      void reportErrors(this.log, () => this.showRefusal(error));
    } finally {
      this.isRunning = false;
    }
  }

  private async markDiff(diff: DiffSnapshot): Promise<void> {
    const { changeId, path, left, right, rightText } = diff;
    if (right.isDirty) {
      await saveDocument(right);
      if (right.getText() !== rightText) {
        throw new MarkRefusedError(
          "File changed on save, press again to mark.",
        );
      }
    }

    let marked: MarkedLines;
    const leftReload = new ChangeWaiter(left);
    try {
      marked = await this.updateReview(diff);
      // If the left side still shows the old content, the next mark is refused.
      await leftReload.wait(RELOAD_TIMEOUT_MS);
    } finally {
      leftReload.dispose();
    }

    const { state } = this.session;
    if (!state?.reviewable || state.changeId !== changeId) {
      // The marked changeset can't be reviewed any more, or another one is active.
      // The next hunk in the marked changeset is then not the next one to review.
      return;
    }
    const newLeftText = await decode(marked.content, left);
    const remainder = computeLineDiff(
      newLeftText,
      rightText,
      diffOptions(right),
    );
    const nextBlock = findNextBlock(remainder, marked.nextLine);
    if (nextBlock) {
      await moveCursor(diff, nextBlock.changeset.start);
    }
    void reportErrors(this.log, () =>
      this.diffs.explainHiddenChanges(state, path),
    );
  }

  /**
   * Mark the selected changes in a new snapshot, and return the marked lines.
   *
   * If the active changeset can't be reviewed, or the changes can't be marked,
   * throw `MarkRefusedError`. If the diff is outdated, throw `StaleStateError`.
   */
  private async updateReview(diff: DiffSnapshot): Promise<MarkedLines> {
    try {
      return await this.session.update(diff.changeId, (store, state) =>
        this.updateShadow(store, state, diff),
      );
    } catch (error) {
      const { state } = this.session;
      if (
        error instanceof StaleStateError &&
        state?.reviewable === false &&
        state.reason !== "error"
      ) {
        throw new MarkRefusedError("The active changeset can't be reviewed.");
      }
      throw error;
    }
  }

  /**
   * Mark the selected changes in the shadow, and return the marked lines.
   *
   * If the left side of the diff is outdated, throw `StaleStateError`. If the
   * changes can't be marked for another reason, throw `MarkRefusedError`.
   */
  private async updateShadow(
    store: ReviewStore,
    state: ReviewableState,
    diff: DiffSnapshot,
  ): Promise<MarkedLines> {
    const { changeId, path, left, right, leftText, rightText } = diff;
    const file = this.findMarkableFile(state, diff);
    const [shadow, changeset] = await readShownContents(
      store,
      state,
      file,
      diff,
    );

    // The diff shows the current content of the file. If its lines can't be
    // marked, the message can therefore offer to mark the whole file.
    if (!isRegularFile(state, file)) {
      throw new MarkRefusedError(
        "This file isn't a regular file, so it can only be marked as a whole.",
        { changeId, path },
      );
    }
    if (isUtf16(left) || isUtf16(right)) {
      throw new MarkRefusedError(
        "Files in UTF-16 can only be marked as a whole.",
        { changeId, path },
      );
    }
    const lineDiff = computeLineDiff(leftText, rightText, diffOptions(right));
    if (lineDiff.hitTimeout) {
      throw new MarkRefusedError(
        "The changes in this file are too large to mark by line. You can " +
          'increase the time limit with the setting "diffEditor.maxComputationTime".',
        { changeId, path },
      );
    }

    const marked = markLines(shadow, changeset, lineDiff, diff.selection);
    if (!marked) {
      throw new MarkRefusedError(
        "There is no visible change at the cursor or in the selection.",
      );
    }
    await store.replaceShadowContent(state, file, marked.content);
    return marked;
  }

  /**
   * Return the file that a diff shows.
   *
   * If the file has no unreviewed changes or has conflicts, or the diff shows
   * another version of the right side, throw `MarkRefusedError`.
   */
  private findMarkableFile(
    state: ReviewableState,
    { path, right }: DiffSnapshot,
  ): ChangedFile {
    const file = state.files.find((candidate) => candidate.path === path);
    if (!file || file.status === "reviewed") {
      throw new MarkRefusedError("This file has no unreviewed changes.");
    }
    if (file.status === "conflicted") {
      throw new MarkRefusedError(
        "This file has conflicts. Resolve them before you mark changes.",
      );
    }
    // A missing file is shown as an empty one. If the file was deleted or created
    // since the diff was opened, the text on the right side can still be the same.
    const expectedRight = this.diffs.rightSide(state, file);
    if (right.uri.toString() !== expectedRight.toString()) {
      throw new MarkRefusedError(
        "This diff is outdated. Open the file from the panel again.",
      );
    }
    return file;
  }

  private async showRefusal(error: MarkRefusedError): Promise<void> {
    const { message, file } = error;
    const actions = file ? [MARK_FILE] : [];
    const action = await vscode.window.showWarningMessage(message, ...actions);
    if (file && action === MARK_FILE) {
      await setReviewed(this.session, file.changeId, [file.path], true);
    }
  }
}

/**
 * Return the current content and selection of the active review diff.
 *
 * If there is no such diff, or it doesn't show the unreviewed changes, throw
 * `MarkRefusedError`.
 *
 * @param changeId Should be the change ID of the last reviewable state. If there
 * was no such state yet, it should be absent.
 * @param titleUri The file on the right side of the diff with the clicked title
 * button. Should be absent if the user didn't click on the button.
 */
function captureDiff(
  changeId: string | undefined,
  titleUri: vscode.Uri | undefined,
): DiffSnapshot {
  if (titleUri) {
    checkTitleClick(titleUri);
  }
  const diff = activeReviewDiff();
  if (!diff) {
    throw new MarkRefusedError("Open a review diff to mark changes.");
  }
  const { path, side: leftSide } = diff.leftVersion;
  if (leftSide !== "shadow") {
    throw new MarkRefusedError(
      "This diff shows all changes. Open the file from the panel to mark changes.",
    );
  }
  if (changeId === undefined) {
    // This can happen if VS Code has restored the diff after a restart.
    throw new MarkRefusedError("The review state isn't available.");
  }

  const left = findDocument(diff.left);
  const right = findDocument(diff.right);
  if (!left || !right) {
    // VS Code has no text for most binary files, and doesn't give extensions
    // access to the text of very large files.
    throw new MarkRefusedError(
      "This file is binary or too large, so it can only be marked as a whole.",
      { changeId, path },
    );
  }
  const editor = vscode.window.activeTextEditor;
  let side: TextSide;
  if (editor?.document === left) {
    side = "shadow";
  } else if (editor?.document === right) {
    side = "changeset";
  } else {
    throw new MarkRefusedError("Put the cursor into the review diff.");
  }
  return {
    changeId,
    path,
    left,
    right,
    leftText: left.getText(),
    rightText: right.getText(),
    selection: {
      side,
      parts: editor.selections.map((selection) =>
        toSelectedLines(editor.document, selection),
      ),
    },
  };
}

/**
 * Check that a click on the button in the title of a diff refers to the active
 * diff.
 *
 * If this isn't certain, throw `MarkRefusedError`.
 */
function checkTitleClick(titleUri: vscode.Uri): void {
  // With the setting "workbench.editor.alwaysShowEditorActions", inactive editor
  // groups have the button too, and a click doesn't activate the group. The URI
  // is the only hint about the group.
  const groups = vscode.window.tabGroups.all.filter(({ activeTab }) => {
    const input = activeTab?.input;
    return (
      input instanceof vscode.TabInputTextDiff &&
      input.modified.toString() === titleUri.toString()
    );
  });
  if (groups.length !== 1 || !groups[0].isActive) {
    throw new MarkRefusedError(
      "Several editor groups are open. Put the cursor into the review diff and " +
        "press Alt+F7.",
    );
  }
}

function toSelectedLines(
  document: vscode.TextDocument,
  { isEmpty, active, start, end }: vscode.Selection,
): Cursor | SelectedRange {
  if (isEmpty) {
    return { cursorLine: active.line + 1 };
  }
  // A selection that ends at the start of a line doesn't include this line. The
  // empty last line of the text is an exception, because there is no other way to
  // select it.
  const isLastLineExcluded =
    end.character === 0 &&
    !end.isEqual(document.lineAt(document.lineCount - 1).range.end);
  return {
    firstLine: start.line + 1,
    lastLine: isLastLineExcluded ? end.line : end.line + 1,
  };
}

/** Return true if the file is regular on both sides of the review diff. */
function isRegularFile(state: ReviewableState, file: ChangedFile): boolean {
  const { path, shadowPath = path } = file;
  const shadow = state.entries.get(shadowPath)?.shadow;
  const changeset = state.entries.get(path)?.changeset;
  return [shadow, changeset].every(
    (entry) => !entry || REGULAR_FILE_MODES.includes(entry.mode),
  );
}

/**
 * Read both sides of a file, and check that the diff shows this content.
 *
 * If the left side of the diff is outdated, throw `StaleStateError`. If the
 * right side differs, or the file is binary, throw `MarkRefusedError`.
 */
async function readShownContents(
  store: ReviewStore,
  state: ReviewableState,
  file: ChangedFile,
  { path, left, right, leftText, rightText }: DiffSnapshot,
): Promise<[shadow: Uint8Array, changeset: Uint8Array]> {
  const [shadow, changeset] = await Promise.all([
    readContent(store, state, "shadow", file.shadowPath),
    readContent(store, state, "changeset", path),
  ]);
  if (isBinary(shadow, left) || isBinary(changeset, right)) {
    // VS Code can't decode binary content. It is therefore unknown whether the diff
    // shows it, so the message must not offer to mark the whole file.
    throw new MarkRefusedError(
      "Binary files can only be marked as a whole. Use the checkbox in the panel.",
    );
  }

  // If the diff shows other contents, the current ones could have changes that the
  // user hasn't seen. After a switch to another changeset, one or both sides of the
  // diff can still show the previous changeset. There is no need to detect this: if
  // both texts are equal to the current contents, the user has seen exactly the
  // changes to mark.
  if (!(await showsContent(left, leftText, shadow))) {
    throw new StaleStateError();
  }
  if (!(await showsContent(right, rightText, changeset))) {
    throw new MarkRefusedError(
      "The file on disk differs from the text in the editor. Look at the " +
        "changes and try again.",
    );
  }
  return [shadow, changeset];
}

/**
 * Read one side of a file.
 *
 * If the file doesn't exist there, return empty content.
 */
async function readContent(
  store: ReviewStore,
  state: ReviewableState,
  side: TextSide,
  path: string | undefined,
): Promise<Uint8Array> {
  const content =
    path === undefined ? undefined : await store.readFile(state, side, path);
  return content ?? new Uint8Array();
}

/**
 * Return true if a text is the decoded content, except for its line endings.
 *
 * @param document The document that contains or contained the text.
 */
async function showsContent(
  document: vscode.TextDocument,
  text: string,
  content: Uint8Array,
): Promise<boolean> {
  // VS Code uses the same line ending for all lines of a document.
  const normalize = (value: string) => value.replace(/\r\n|\r/g, "\n");
  return normalize(text) === normalize(await decode(content, document));
}

/**
 * Return true if the content of a file isn't text.
 *
 * @param document Should be the document that shows the file.
 */
function isBinary(content: Uint8Array, document: vscode.TextDocument): boolean {
  // Text in UTF-16 doesn't support line marks either.
  return !isUtf16(document) && !supportsLineMarks(content);
}

function isUtf16({ encoding }: vscode.TextDocument): boolean {
  return encoding.startsWith("utf16");
}

/** Decode content with the encoding of a document. */
async function decode(
  content: Uint8Array,
  { encoding }: vscode.TextDocument,
): Promise<string> {
  return vscode.workspace.decode(content, { encoding });
}

/** Waits for the first change of a document's text, or for its closing. */
class ChangeWaiter implements vscode.Disposable {
  private readonly listener: vscode.Disposable;
  /** Aborted when the wait is over, to end the delay in `wait` early. */
  private readonly changed = new AbortController();

  constructor(private readonly document: vscode.TextDocument) {
    this.listener = vscode.Disposable.from(
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.document === document && event.contentChanges.length > 0) {
          this.changed.abort();
        }
      }),
      vscode.workspace.onDidCloseTextDocument((closedDocument) => {
        if (closedDocument === document) {
          this.changed.abort();
        }
      }),
    );
  }

  /**
   * Wait until the text has changed since the creation of this object, or the
   * document is closed.
   *
   * If this takes too long, stop waiting.
   */
  async wait(timeoutMs: number): Promise<void> {
    const { signal } = this.changed;
    if (!signal.aborted && !this.document.isClosed) {
      await delay(timeoutMs, undefined, { signal }).catch(() => {});
    }
  }

  dispose(): void {
    this.listener.dispose();
  }
}

/**
 * Move the cursor to a line on the right side of a diff.
 *
 * If the user has edited the text or opened another editor in the meantime, do
 * nothing.
 */
async function moveCursor(diff: DiffSnapshot, line: number): Promise<void> {
  const { left, right, rightText, selection } = diff;
  if (
    activeReviewDiff()?.left.toString() !== left.uri.toString() ||
    right.getText() !== rightText
  ) {
    return;
  }
  if (selection.side === "shadow") {
    await vscode.commands.executeCommand(
      "workbench.action.compareEditor.focusPrimarySide",
    );
  }
  const editor = vscode.window.activeTextEditor;
  if (editor?.document !== right) {
    return;
  }
  // A deletion at the end of the file is below the last line.
  const lastLine = right.lineCount - 1;
  const position = new vscode.Position(Math.min(line - 1, lastLine), 0);
  editor.selection = new vscode.Selection(position, position);
  editor.revealRange(
    new vscode.Range(position, position),
    vscode.TextEditorRevealType.InCenterIfOutsideViewport,
  );
}
