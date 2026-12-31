import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { describeTargets } from "../../ui/navigation";
import type { TestRepo } from "../unit/testRepo";
import {
  eventually,
  focusSide,
  openRepo,
  PanelDriver,
  startChangeset,
} from "./window";

/** The column (counted from 1) of all targets that the test providers return. */
const TARGET_COLUMN = 4;

/** Return 40 lines of text. The keys of the replacements are line numbers. */
function lines(replacements: Record<number, string> = {}): string {
  const numbers = Array.from({ length: 40 }, (_, index) => index + 1);
  return numbers
    .map((number) => `${replacements[number] ?? `line ${number}`}\n`)
    .join("");
}

describe("navigation", () => {
  const providers: vscode.Disposable[] = [];
  let repo: TestRepo;
  let panel: PanelDriver;

  before(async () => {
    repo = openRepo();
    panel = await PanelDriver.open();
    const { languages } = vscode;
    const files = { scheme: "file", pattern: "**/*.txt" };
    const provideDefinition = findTargets("definition");
    providers.push(
      // Both report the same targets, which must count once.
      languages.registerDefinitionProvider(files, { provideDefinition }),
      languages.registerDefinitionProvider(files, { provideDefinition }),
      languages.registerTypeDefinitionProvider(files, {
        provideTypeDefinition: (document, position) =>
          findTargets("type")(document, position).map(({ uri, range }) => ({
            targetUri: uri,
            // The whole declaration, which starts before the name of the type
            targetRange: range.with(new vscode.Position(0, 0)),
            targetSelectionRange: range,
          })),
      }),
      languages.registerImplementationProvider(files, {
        provideImplementation: findTargets("implementation"),
      }),
      languages.registerReferenceProvider(files, {
        provideReferences: findTargets("reference"),
      }),
    );
  });

  after(() => {
    vscode.Disposable.from(...providers).dispose();
  });

  beforeEach(async () => {
    await closeAllEditors();
  });

  /**
   * Return a provider that reads its targets from the current line.
   *
   * For example, the line `definition a.txt:3 b.txt:7` has two definitions.
   */
  function findTargets(
    kind: string,
  ): (
    document: vscode.TextDocument,
    position: vscode.Position,
  ) => vscode.Location[] {
    return (document, { line }) => {
      const [firstWord, ...targets] = document.lineAt(line).text.split(" ");
      if (firstWord !== kind) {
        return [];
      }
      return targets.map((target) => {
        const [path, lineNumber] = target.split(":");
        return new vscode.Location(
          vscode.Uri.file(repo.path(path)),
          new vscode.Position(Number(lineNumber) - 1, TARGET_COLUMN - 1),
        );
      });
    };
  }

  it("opens targets in the review if the changeset changes them", async () => {
    await startChangeset(
      { "unreviewed.txt": lines(), "reviewed.txt": lines(), "other.txt": "" },
      {
        "start.txt": lines({
          1: "definition start.txt:6",
          2: "type unreviewed.txt:20",
          3: "implementation reviewed.txt:20",
          4: "reference other.txt:1 unreviewed.txt:20",
        }),
        "unreviewed.txt": lines({ 1: "changed" }),
        "reviewed.txt": lines({ 1: "changed" }),
      },
    );
    await panel.setReviewed("reviewed.txt", true);

    // The jump is short, because VS Code's history ignores such a jump if an
    // extension only moves the cursor.
    await openDiff("start.txt", 1);
    await goToDefinition();
    await assertPosition("start.txt (unreviewed changes) 6:4");
    await goBack();
    await assertPosition("start.txt (unreviewed changes) 1:1");

    await openDiff("start.txt", 2);
    await vscode.commands.executeCommand("jjReview.goToTypeDefinition");
    await assertPosition("unreviewed.txt (unreviewed changes) 20:4");

    await openDiff("start.txt", 3);
    await vscode.commands.executeCommand("jjReview.goToImplementation");
    await assertPosition("reviewed.txt (all changes) 20:4");

    await openDiff("start.txt", 4);
    const jump = vscode.commands.executeCommand("jjReview.goToReferences");
    await eventually(async () => {
      await vscode.commands.executeCommand(
        "workbench.action.acceptSelectedQuickOpenItem",
      );
      assert.equal(activeTab().label, "other.txt");
    });
    await jump;
  });

  it("returns to the review from an unchanged file, and back", async () => {
    await startChangeset(
      { "unchanged.txt": lines({ 25: "definition second.txt:30" }) },
      {
        "first.txt": lines({ 15: "definition unchanged.txt:25" }),
        "second.txt": lines(),
      },
    );
    await openDiff("first.txt", 15);
    assert.equal(activeTab().isPreview, true);

    await goToDefinition();
    await assertPosition("unchanged.txt 25:4");
    await goToDefinition();
    await assertPosition("second.txt (unreviewed changes) 30:4");

    await goBack();
    await assertPosition("unchanged.txt 25:4");
    await goBack();
    await assertPosition("first.txt (unreviewed changes) 15:1");
    assert.equal(activeTab().isPreview, false);
  });

  // A test can't read the context key that enables the key bindings. Therefore,
  // this test runs the commands, which check the same condition and run VS Code's
  // own commands if it isn't met.
  it("doesn't affect files that were opened in another way", async () => {
    await startChangeset(
      { "unchanged2.txt": lines({ 5: "definition changed.txt:20" }) },
      {
        "changed.txt": lines({
          1: "definition unchanged2.txt:5",
          2: "definition changed2.txt:20",
        }),
        "changed2.txt": lines(),
      },
    );
    const unchanged = vscode.Uri.file(repo.path("unchanged2.txt"));
    const selection = new vscode.Range(4, 0, 4, 0);

    // The tab that a jump has opened is part of the review until it is closed.
    await openDiff("changed.txt", 1);
    await goToDefinition();
    await assertPosition("unchanged2.txt 5:4");
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    await vscode.window.showTextDocument(unchanged, { selection });
    await goToDefinition();
    await assertPosition("changed.txt 20:4");
    await closeAllEditors();

    await openDiff("changed.txt", 2);
    await vscode.commands.executeCommand("jjReview.openRegularFile");
    await assertPosition("changed.txt 2:1");
    await goToDefinition();
    await assertPosition("changed2.txt 20:4");
  });

  it("describes targets for the picker", async () => {
    await startChangeset({ "a.txt": "a\n  $(b) c\n", "dir/b.txt": "b" }, {});
    const targets = [
      { path: "a.txt", line: 2 },
      { path: "dir/b.txt", line: 1 },
    ].map(({ path, line }) => ({
      uri: vscode.Uri.file(repo.path(path)),
      range: new vscode.Range(line - 1, 0, line - 1, 0),
    }));
    const items = await describeTargets(targets);
    assert.deepEqual(
      items.map(({ label, description }) => [label, description]),
      [
        // Without the backslash, VS Code would show an icon.
        ["\\$(b) c", "a.txt:2"],
        ["b", "dir/b.txt:1"],
      ],
    );
  });

  /** Open the review diff of a file, and move the cursor to a line. */
  async function openDiff(path: string, lineNumber: number): Promise<void> {
    await panel.click(path);
    const editor = await focusSide("right");
    const position = new vscode.Position(lineNumber - 1, 0);
    editor.selection = new vscode.Selection(position, position);
  }
});

function goToDefinition(): Thenable<unknown> {
  return vscode.commands.executeCommand("jjReview.goToDefinition");
}

function goBack(): Thenable<unknown> {
  return vscode.commands.executeCommand("workbench.action.navigateBack");
}

function closeAllEditors(): Thenable<unknown> {
  return vscode.commands.executeCommand("workbench.action.closeAllEditors");
}

function activeTab(): vscode.Tab {
  const { activeTab } = vscode.window.tabGroups.activeTabGroup;
  assert.ok(activeTab);
  return activeTab;
}

/**
 * Wait until the active tab and its cursor are as expected.
 *
 * @param expected The title of the tab, the line and the column, for example
 * `a.txt (unreviewed changes) 3:1`.
 */
async function assertPosition(expected: string): Promise<void> {
  await eventually(() => {
    const { line, character } =
      vscode.window.activeTextEditor!.selection.active;
    const position = `${activeTab().label} ${line + 1}:${character + 1}`;
    assert.equal(position, expected);
  });
}
