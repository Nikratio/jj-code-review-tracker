import * as assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import type { ExtensionApi } from "../../extension";
import type { Panel, PanelItem } from "../../ui/panel";
import { TestRepo } from "../unit/testRepo";

/** File contents by path. A file with the content `undefined` is deleted. */
type Files = Parameters<TestRepo["write"]>[0];

const TIMEOUT_MS = 10_000;

/** The repository in the workspace folder of this window. */
export function openRepo(): TestRepo {
  const [folder] = vscode.workspace.workspaceFolders ?? [];
  return TestRepo.at(folder.uri.fsPath);
}

/** Create a changeset and wait until the panel shows it. */
export async function startChangeset(
  base: Files,
  changes: Files,
): Promise<void> {
  const repo = openRepo();
  repo.jj("new", "root()", "-m", "base");
  repo.write(base);
  repo.jj("new", "-m", "changeset");
  repo.write(changes);
  await refresh();
}

export function refresh(): Thenable<unknown> {
  return vscode.commands.executeCommand("jjReview.refresh");
}

/** Repeat an assertion until it succeeds. */
export async function eventually(
  assertion: () => void | Promise<void>,
): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    try {
      await assertion();
      return;
    } catch (error) {
      if (Date.now() > deadline) {
        throw error;
      }
      await delay(50);
    }
  }
}

/** The extension's panel in this window. */
export class PanelDriver {
  private constructor(private readonly panel: Panel) {}

  static async open(): Promise<PanelDriver> {
    const extension =
      vscode.extensions.getExtension<ExtensionApi>("local.jj-review");
    const api = await extension?.activate();
    assert.ok(api, "the extension is active");
    return new PanelDriver(api.panel);
  }

  get message(): string | undefined {
    return this.panel.view.message;
  }

  get badge(): number | undefined {
    return this.panel.view.badge?.value;
  }

  /** Return one line of text for each row, for example `[x] a.ts (src)`. */
  lines(): string[] {
    return this.items().map(({ item, depth }) => {
      const { label, description } = this.panel.getTreeItem(item);
      const text = [
        renderCheckbox(item.row.checked),
        label as string,
        ...(description ? [`(${String(description)})`] : []),
      ];
      return "  ".repeat(depth) + text.join(" ");
    });
  }

  /** Return the row with the given name. */
  row(name: string): PanelItem {
    const match = this.items().find(({ item }) => item.row.name === name);
    assert.ok(match, `there is a row "${name}"`);
    return match.item;
  }

  /**
   * Change the checkbox of a row, given by its name or as an object.
   *
   * Unlike a click, this doesn't test the event that VS Code sends.
   */
  async setReviewed(row: string | PanelItem, reviewed: boolean): Promise<void> {
    await this.panel.setReviewed(
      typeof row === "string" ? this.row(row) : row,
      reviewed,
    );
  }

  /** Run the command for a click on the row with the given name. */
  async click(name: string): Promise<void> {
    const { command } = this.panel.getTreeItem(this.row(name));
    assert.ok(command);
    await vscode.commands.executeCommand(
      command.command,
      ...(command.arguments as unknown[]),
    );
  }

  private items(
    parent?: PanelItem,
    depth = 0,
  ): { item: PanelItem; depth: number }[] {
    return this.panel
      .getChildren(parent)
      .flatMap((item) => [{ item, depth }, ...this.items(item, depth + 1)]);
  }
}

function renderCheckbox(checked: boolean | undefined): string {
  switch (checked) {
    case true:
      return "[x]";
    case false:
      return "[ ]";
    case undefined:
      return " - ";
  }
}

/** The contents of a diff editor. */
export interface OpenDiff {
  readonly title: string;
  readonly left: vscode.TextDocument;
  readonly right: vscode.TextDocument;
}

/** Return the diff in the active tab. */
export async function activeDiff(): Promise<OpenDiff> {
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  assert.ok(tab?.input instanceof vscode.TabInputTextDiff);
  const [left, right] = await Promise.all(
    [tab.input.original, tab.input.modified].map((uri) =>
      vscode.workspace.openTextDocument(uri),
    ),
  );
  return { title: tab.label, left, right };
}

/** Move the focus to one side of the active diff and return its editor. */
export async function focusSide(
  side: "left" | "right",
): Promise<vscode.TextEditor> {
  const { [side]: document } = await activeDiff();
  const name = side === "left" ? "focusSecondarySide" : "focusPrimarySide";
  await vscode.commands.executeCommand(
    `workbench.action.compareEditor.${name}`,
  );
  let editor: vscode.TextEditor | undefined;
  await eventually(() => {
    editor = vscode.window.activeTextEditor;
    assert.equal(editor?.document, document);
  });
  return editor!;
}
