import * as vscode from "vscode";
import { hiddenChangesLabel } from "../hiddenChanges";
import {
  buildRows,
  countUnreviewed,
  type Row,
  type ViewOptions,
} from "../panelContent";
import type { ReviewableState } from "../review/state";
import type { ContentChanges } from "./contentChanges";
import { reportErrors, shortMessage } from "./errors";
import { setReviewed } from "./marking";
import type { ReviewSession, SessionState } from "./session";

const VIEW_ID = "jjReview.files";

/** Key of the view options in the storage of the workspace. */
const OPTIONS_KEY = "viewOptions";

const DEFAULT_OPTIONS: ViewOptions = { layout: "list", onlyUnreviewed: false };

const NOT_REVIEWABLE_MESSAGES = {
  merge: "The active changeset is a merge. JJ Review doesn't support merges.",
  divergent:
    "The active changeset is divergent: there are several visible commits with the same change ID. Resolve the divergence to review it.",
  conflictedParent:
    "The parent of the active changeset has conflicts. Resolve them to review the changeset.",
};

/** A row and the changeset to which it belongs. */
export interface PanelItem {
  readonly changeId: string;
  readonly row: Row;
}

/** The tree view with the files of the active changeset. */
export class Panel
  implements vscode.Disposable, vscode.TreeDataProvider<PanelItem>
{
  private readonly rowsChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.rowsChanged.event;

  readonly view: vscode.TreeView<PanelItem>;
  private readonly disposables: vscode.Disposable[];
  private options: ViewOptions;
  private items: readonly PanelItem[] = [];

  /**
   * @param openCommand The command to run for a click on a file. Its argument is
   * the path of the file.
   */
  constructor(
    private readonly session: ReviewSession,
    private readonly contentChanges: ContentChanges,
    private readonly storage: vscode.Memento,
    private readonly openCommand: string,
    private readonly log: vscode.LogOutputChannel,
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...storage.get(OPTIONS_KEY, {}) };
    this.view = vscode.window.createTreeView(VIEW_ID, {
      treeDataProvider: this,
      manageCheckboxStateManually: true,
    });
    this.disposables = [
      this.rowsChanged,
      this.view,
      this.view.onDidChangeCheckboxState(async ({ items }) => {
        for (const [item, checkboxState] of items) {
          await this.setReviewed(
            item,
            checkboxState === vscode.TreeItemCheckboxState.Checked,
          );
        }
      }),
      session.onDidChangeState(() => this.update()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("diffEditor")) {
          this.update();
        }
      }),
    ];
    this.setContextKeys();
    this.update();
  }

  dispose(): void {
    vscode.Disposable.from(...this.disposables).dispose();
  }

  /** Change the view options and store them for the workspace. */
  async setOptions(options: Partial<ViewOptions>): Promise<void> {
    this.options = { ...this.options, ...options };
    this.setContextKeys();
    this.render();
    await this.storage.update(OPTIONS_KEY, this.options);
  }

  /** Mark the files of a row as reviewed, or reset them to unreviewed. */
  async setReviewed(
    { changeId, row }: PanelItem,
    reviewed: boolean,
  ): Promise<void> {
    const paths = row.files.map((file) => file.path);
    await reportErrors(this.log, () =>
      setReviewed(this.session, changeId, paths, reviewed),
    );
    // VS Code has already changed the checkbox, but the mark may have failed.
    this.render();
  }

  getChildren(parent?: PanelItem): PanelItem[] {
    if (!parent) {
      return [...this.items];
    }
    const { changeId, row } = parent;
    return row.kind === "folder" ? toItems(changeId, row.children) : [];
  }

  getTreeItem({ changeId, row }: PanelItem): vscode.TreeItem {
    const path = row.kind === "folder" ? row.path : row.file.path;
    const item = new vscode.TreeItem(this.session.fileUri(path));
    item.id = `${changeId}:${row.kind}:${path}`;
    item.label = row.name;
    if (row.checked !== undefined) {
      item.checkboxState = row.checked
        ? {
            state: vscode.TreeItemCheckboxState.Checked,
            tooltip: "Reset to unreviewed",
          }
        : {
            state: vscode.TreeItemCheckboxState.Unchecked,
            tooltip: "Mark as reviewed",
          };
    }
    if (row.kind === "folder") {
      item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
      item.iconPath = vscode.ThemeIcon.Folder;
      return item;
    }

    item.description = row.description;
    item.command = {
      command: this.openCommand,
      title: "Open",
      arguments: [path],
    };
    if (row.file.status === "conflicted") {
      item.tooltip = `${path} • has conflicts`;
      item.iconPath = new vscode.ThemeIcon(
        "warning",
        new vscode.ThemeColor("list.warningForeground"),
      );
    } else {
      item.tooltip = [path, row.description].filter(Boolean).join(" • ");
      item.iconPath = vscode.ThemeIcon.File;
    }
    return item;
  }

  /** Show the current state, then add the labels that take time to compute. */
  private update(): void {
    this.render();
    const { state } = this.session;
    if (state?.reviewable) {
      void reportErrors(this.log, () => this.completeLabels(state));
    }
  }

  private async completeLabels(state: ReviewableState): Promise<void> {
    let hasNewResults = false;
    for (const file of state.files) {
      if (
        file.status === "unreviewed" &&
        file.unreviewedAspects.includes("content") &&
        this.contentChanges.known(state, file) === undefined
      ) {
        await this.contentChanges.classify(state, file);
        if (this.session.state !== state) {
          return;
        }
        hasNewResults = true;
      }
    }
    if (hasNewResults) {
      this.render();
    }
  }

  private render(): void {
    const { state } = this.session;
    let count = 0;
    this.items = [];
    if (state?.reviewable) {
      const labels = this.knownLabels(state);
      const rows = buildRows(state.files, labels, this.options);
      this.items = toItems(state.changeId, rows);
      count = countUnreviewed(state.files);
    }
    this.view.message = this.message(state);
    this.view.badge =
      count > 0
        ? { value: count, tooltip: `Unreviewed files: ${count}` }
        : undefined;
    this.rowsChanged.fire();
  }

  private knownLabels(state: ReviewableState): Map<string, string> {
    const labels = new Map<string, string>();
    for (const file of state.files) {
      if (file.status === "unreviewed") {
        const label = hiddenChangesLabel(
          file.unreviewedAspects,
          this.contentChanges.known(state, file),
        );
        if (label !== undefined) {
          labels.set(file.path, label);
        }
      }
    }
    return labels;
  }

  /** Return the text to show instead of files. */
  private message(state: SessionState | undefined): string | undefined {
    if (!state) {
      return "Loading the active changeset…";
    }
    if (!state.reviewable) {
      return state.reason === "error"
        ? `The review state could not be loaded. ${shortMessage(state.error)}`
        : NOT_REVIEWABLE_MESSAGES[state.reason];
    }
    if (state.files.length === 0) {
      return "The active changeset has no changes.";
    }
    return this.items.length === 0 ? "All files are reviewed." : undefined;
  }

  private setContextKeys(): void {
    const { layout, onlyUnreviewed } = this.options;
    void vscode.commands.executeCommand(
      "setContext",
      "jjReview.isTree",
      layout === "tree",
    );
    void vscode.commands.executeCommand(
      "setContext",
      "jjReview.onlyUnreviewed",
      onlyUnreviewed,
    );
  }
}

function toItems(changeId: string, rows: readonly Row[]): PanelItem[] {
  return rows.map((row) => ({ changeId, row }));
}
