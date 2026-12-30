import * as vscode from "vscode";
import type { ChangedFile } from "../review/state";
import { findDocument } from "./contentChanges";
import { activeReviewDiff, type ReviewDiffs } from "./reviewDiffs";
import type { ReviewSession } from "./session";

/** A place in a file to which a symbol leads. */
export interface Target {
  readonly uri: vscode.Uri;
  /**
   * The range of the symbol's name.
   *
   * If the language extension doesn't report this range, `range` is the range of
   * the whole declaration.
   */
  readonly range: vscode.Range;
}

interface SymbolKindInfo {
  /** The name of the kind in messages, in the singular. */
  readonly noun: string;
  /** The command that asks the language extensions for the targets. */
  readonly providerCommand: string;
  /** VS Code's own command that goes to the target. */
  readonly builtInCommand: string;
}

/** The kinds of targets to which a symbol can lead. */
const SYMBOL_KINDS = {
  definition: {
    noun: "definition",
    providerCommand: "vscode.executeDefinitionProvider",
    builtInCommand: "editor.action.revealDefinition",
  },
  typeDefinition: {
    noun: "type definition",
    providerCommand: "vscode.executeTypeDefinitionProvider",
    builtInCommand: "editor.action.goToTypeDefinition",
  },
  implementation: {
    noun: "implementation",
    providerCommand: "vscode.executeImplementationProvider",
    builtInCommand: "editor.action.goToImplementation",
  },
  reference: {
    noun: "reference",
    providerCommand: "vscode.executeReferenceProvider",
    builtInCommand: "editor.action.goToReferences",
  },
} satisfies Record<string, SymbolKindInfo>;

export type SymbolKind = keyof typeof SYMBOL_KINDS;

/**
 * Goes from a symbol to a related place, such as its definition, without leaving
 * the review.
 *
 * Files that the changeset changes are opened in review diffs, other files in
 * regular editors. An editor that was opened this way is part of the review
 * until its tab is closed.
 */
export class SymbolNavigation implements vscode.Disposable {
  /**
   * Tabs with regular editors that are part of the review.
   *
   * VS Code uses the same object for a tab as long as the tab is open.
   */
  private readonly reviewTabs = new WeakSet<vscode.Tab>();
  private readonly listener: vscode.Disposable;
  /** Number of the latest request to go to a target. */
  private latestRequest = 0;

  constructor(
    private readonly session: ReviewSession,
    private readonly diffs: ReviewDiffs,
    private readonly log: vscode.LogOutputChannel,
  ) {
    const { tabGroups } = vscode.window;
    const update = () => this.updateContext();
    this.listener = vscode.Disposable.from(
      tabGroups.onDidChangeTabs(update),
      tabGroups.onDidChangeTabGroups(update),
    );
    update();
  }

  dispose(): void {
    this.listener.dispose();
  }

  /**
   * Go to the target of the symbol at the cursor.
   *
   * If there are several targets, let the user select one. If there is no target,
   * or the cursor is already on the only one, tell the user. If the user moves on
   * before the target opens, do nothing.
   *
   * If the active editor isn't part of the review, run VS Code's own command.
   */
  async goTo(kind: SymbolKind): Promise<void> {
    const { noun, builtInCommand } = SYMBOL_KINDS[kind];
    const editor = vscode.window.activeTextEditor;
    const reviewedUri = this.reviewedUri();
    if (
      !editor ||
      !reviewedUri ||
      !isSameUri(editor.document.uri, reviewedUri)
    ) {
      await vscode.commands.executeCommand(builtInCommand);
      return;
    }

    const { document } = editor;
    const { version } = document;
    const position = editor.selection.active;
    const request = ++this.latestRequest;
    const isCurrent = () =>
      request === this.latestRequest &&
      vscode.window.activeTextEditor === editor &&
      editor.selection.active.isEqual(position) &&
      document.version === version;

    const targets = await findTargets(kind, document.uri, position);
    this.log.debug(`Found ${targets.length} targets (${noun})`);
    if (!isCurrent()) {
      this.log.debug("Ignoring the targets, because the user has moved on");
      return;
    }

    if (targets.length === 0) {
      const wordRange = document.getWordRangeAtPosition(position);
      const symbol = wordRange ? ` for '${document.getText(wordRange)}'` : "";
      void vscode.window.showInformationMessage(`No ${noun} found${symbol}.`);
      return;
    }

    const isInDocument = ({ uri }: Target) => isSameUri(uri, document.uri);
    if (targets.length === 1 && isInDocument(targets[0])) {
      if (targets[0].range.contains(position)) {
        void vscode.window.showInformationMessage(
          `The cursor is already on the only ${noun}.`,
        );
      } else {
        // If an extension moves the cursor by fewer than about ten lines, VS Code
        // adds no entry to the Back history. Its own command always adds one.
        await vscode.commands.executeCommand(builtInCommand);
      }
      return;
    }

    const target =
      targets.length === 1
        ? targets[0]
        : await pickTarget(targets, noun, isCurrent);
    if (!target || !isCurrent()) {
      return;
    }
    if (isInDocument(target)) {
      const { start } = target.range;
      editor.selection = new vscode.Selection(start, start);
      editor.revealRange(
        target.range,
        vscode.TextEditorRevealType.InCenterIfOutsideViewport,
      );
    } else {
      await this.openTarget(target, isCurrent);
    }
  }

  /**
   * Open the file on the right side of a review diff in a regular editor, at the
   * same position. The editor isn't part of the review.
   *
   * If the diff doesn't show a file of the working copy, throw an error.
   *
   * @param titleUri The file on the right side of the diff whose title button the
   * user clicked. If the user didn't click on a button, omit this parameter.
   */
  async openRegularFile(titleUri?: vscode.Uri): Promise<void> {
    const { activeTabGroup, all } = vscode.window.tabGroups;
    // Inactive editor groups can have the button too.
    const groups = titleUri ? [activeTabGroup, ...all] : [activeTabGroup];
    const diff = groups
      .map((group) => ({
        uri: activeReviewDiff(group)?.right,
        viewColumn: group.viewColumn,
      }))
      .find(({ uri }) => uri && (!titleUri || isSameUri(uri, titleUri)));
    if (diff?.uri?.scheme !== "file") {
      throw new Error("There is no regular file for this editor.");
    }
    const { uri, viewColumn } = diff;

    const { activeTextEditor, visibleTextEditors } = vscode.window;
    // A regular editor of the same file can have another position. Only the editors
    // inside a diff have no column.
    const diffEditor = [activeTextEditor, ...visibleTextEditors].find(
      (candidate) =>
        candidate !== undefined &&
        isSameUri(candidate.document.uri, uri) &&
        candidate.viewColumn === undefined,
    );
    await vscode.commands.executeCommand("vscode.open", uri, {
      viewColumn,
      selection: diffEditor?.selection,
      // The editor must not replace the diff.
      preview: false,
    });
    const tab = activeRegularTab(uri);
    if (tab) {
      this.reviewTabs.delete(tab);
    }
    this.updateContext();
  }

  /**
   * Open a target in another file.
   *
   * @param isCurrent Should return false if the user has moved on in the
   * meantime. The target is then not opened.
   */
  private async openTarget(
    { uri, range }: Target,
    isCurrent: () => boolean,
  ): Promise<void> {
    const fileBeforeRefresh = this.findChangedFile(uri);
    if (fileBeforeRefresh) {
      await this.diffs.refreshReviewedFile(fileBeforeRefresh.path);
      if (!isCurrent()) {
        return;
      }
    }
    await keepActiveTab();
    const options: vscode.TextDocumentShowOptions = {
      selection: new vscode.Range(range.start, range.start),
    };
    // After the refresh, the file may no longer be part of the changeset.
    const file = this.findChangedFile(uri);
    if (file) {
      await this.diffs.open(file.path, options);
    } else {
      await vscode.commands.executeCommand("vscode.open", uri, options);
    }

    const tab = activeRegularTab(uri);
    if (tab) {
      this.reviewTabs.add(tab);
    }
    this.updateContext();
  }

  /**
   * Return the changed file that has the given URI on the right side of its diff.
   *
   * Conflicted files are ignored, because they have no diff.
   */
  private findChangedFile(uri: vscode.Uri): ChangedFile | undefined {
    const { state } = this.session;
    if (!state?.reviewable) {
      return undefined;
    }
    return state.files
      .filter((file) => file.status !== "conflicted")
      .find((file) => isSameUri(this.diffs.rightSide(state, file), uri));
  }

  /**
   * Return the URI of the file that the user reviews in the active tab.
   *
   * For a review diff, this is the URI of the right side. If the tab isn't part
   * of the review, return `undefined`.
   */
  private reviewedUri(): vscode.Uri | undefined {
    const { activeTab } = vscode.window.tabGroups.activeTabGroup;
    if (
      activeTab?.input instanceof vscode.TabInputText &&
      this.reviewTabs.has(activeTab)
    ) {
      return activeTab.input.uri;
    }
    return activeReviewDiff()?.right;
  }

  /** Set the context key that is true if the active tab is part of the review. */
  private updateContext(): void {
    void vscode.commands.executeCommand(
      "setContext",
      "jjReview.isInReview",
      this.reviewedUri() !== undefined,
    );
  }
}

/** Return the targets of the symbol at a position, without duplicates. */
async function findTargets(
  kind: SymbolKind,
  uri: vscode.Uri,
  position: vscode.Position,
): Promise<Target[]> {
  const { noun, providerCommand } = SYMBOL_KINDS[kind];
  const locations = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Window,
      title: `Looking for ${noun}s`,
    },
    () =>
      vscode.commands.executeCommand<
        (vscode.Location | vscode.LocationLink)[] | undefined
      >(providerCommand, uri, position),
  );
  const targets = (locations ?? []).map(toTarget);
  // Several extensions can report the same target.
  const targetsByPosition = new Map(
    targets.map((target) => {
      const { line, character } = target.range.start;
      return [`${target.uri.toString()}#${line}:${character}`, target];
    }),
  );
  return [...targetsByPosition.values()];
}

function toTarget(location: vscode.Location | vscode.LocationLink): Target {
  if ("targetUri" in location) {
    const { targetUri, targetRange, targetSelectionRange } = location;
    return { uri: targetUri, range: targetSelectionRange ?? targetRange };
  }
  return location;
}

/**
 * Let the user select a target from a list.
 *
 * If the user cancels, return `undefined`.
 *
 * @param isCurrent Should return false if the user has moved on in the meantime.
 * The list is then not shown, and the result is `undefined`.
 */
async function pickTarget(
  targets: readonly Target[],
  noun: string,
  isCurrent: () => boolean,
): Promise<Target | undefined> {
  const items = await describeTargets(targets);
  if (!isCurrent()) {
    return undefined;
  }
  const item = await vscode.window.showQuickPick(items, {
    title: `Select one ${noun}`,
    matchOnDescription: true,
  });
  return item?.target;
}

/** Return the entries for a picker that shows the targets. */
export async function describeTargets(
  targets: readonly Target[],
): Promise<(vscode.QuickPickItem & { target: Target })[]> {
  const linesByUri = new Map<string, Promise<string[]>>();
  return Promise.all(
    targets.map(async (target) => {
      const { uri, range } = target;
      // Many targets can be in the same file. Read it only once.
      const key = uri.toString();
      const lines = linesByUri.get(key) ?? readLines(uri);
      linesByUri.set(key, lines);

      const { line } = range.start;
      const text = (await lines).at(line)?.trim() ?? "";
      return {
        // VS Code would replace text like `$(name)` with an icon.
        label: text.replace(/\$\([\w~-]+\)/g, "\\$&"),
        description: `${vscode.workspace.asRelativePath(uri)}:${line + 1}`,
        target,
      };
    }),
  );
}

/**
 * Return the lines of a file, including unsaved changes.
 *
 * If the file can't be read, return no lines.
 */
async function readLines(uri: vscode.Uri): Promise<string[]> {
  try {
    const text =
      findDocument(uri)?.getText() ??
      (await vscode.workspace.decode(await vscode.workspace.fs.readFile(uri), {
        uri,
      }));
    return text.split(/\r\n|\r|\n/);
  } catch {
    return [];
  }
}

/** Return the active tab if it shows the given file in a regular editor. */
function activeRegularTab(uri: vscode.Uri): vscode.Tab | undefined {
  const { activeTab } = vscode.window.tabGroups.activeTabGroup;
  return activeTab?.input instanceof vscode.TabInputText &&
    isSameUri(activeTab.input.uri, uri)
    ? activeTab
    : undefined;
}

function isSameUri(a: vscode.Uri, b: vscode.Uri): boolean {
  return a.toString() === b.toString();
}

/**
 * Prevent the next file from replacing the active tab.
 *
 * If the tab has a regular editor, and the user's settings allow navigation to
 * replace it, do nothing.
 */
async function keepActiveTab(): Promise<void> {
  // VS Code's Back can't open a closed diff again. Therefore, the setting applies
  // only to regular editors.
  const isReplaceable = vscode.workspace
    .getConfiguration("workbench.editor")
    .get("enablePreviewFromCodeNavigation", false);
  const { activeTab } = vscode.window.tabGroups.activeTabGroup;
  if (activeTab?.isPreview && (activeReviewDiff() || !isReplaceable)) {
    await vscode.commands.executeCommand("workbench.action.keepEditor");
  }
}
