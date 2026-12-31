import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import type { TestRepo } from "../unit/testRepo";
import {
  activeDiff,
  eventually,
  focusSide,
  openRepo,
  PanelDriver,
  refresh,
  startChangeset,
} from "./window";

describe("extension", () => {
  let repo: TestRepo;
  let panel: PanelDriver;

  before(async () => {
    repo = openRepo();
    panel = await PanelDriver.open();
  });

  beforeEach(async () => {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    await vscode.commands.executeCommand("jjReview.viewAsList");
    await vscode.commands.executeCommand("jjReview.showAll");
  });

  it("marks and unmarks files and folders, and undoes marks", async () => {
    await startChangeset(
      { "src/a.ts": "a\n", "src/lib/b.ts": "b\n", "c.ts": "c\n" },
      { "src/a.ts": "A\n", "src/lib/b.ts": "B\n", "c.ts": undefined },
    );
    const unreviewed = ["[ ] c.ts", "[ ] a.ts (src)", "[ ] b.ts (src/lib)"];
    assert.deepEqual(panel.lines(), unreviewed);
    assert.equal(panel.badge, 3);

    await panel.setReviewed("a.ts", true);
    assert.deepEqual(panel.lines(), [
      "[ ] c.ts",
      "[x] a.ts (src)",
      "[ ] b.ts (src/lib)",
    ]);
    assert.equal(panel.badge, 2);
    await panel.setReviewed("a.ts", false);
    assert.deepEqual(panel.lines(), unreviewed);
    await vscode.commands.executeCommand("jjReview.undo");
    assert.equal(panel.badge, 2);
    await vscode.commands.executeCommand("jjReview.undo");
    assert.deepEqual(panel.lines(), unreviewed);

    // Marking a folder is one undo step.
    await vscode.commands.executeCommand("jjReview.viewAsTree");
    await panel.setReviewed("src", true);
    assert.deepEqual(panel.lines(), [
      "[x] src",
      "  [x] lib",
      "    [x] b.ts",
      "  [x] a.ts",
      "[ ] c.ts",
    ]);
    await vscode.commands.executeCommand("jjReview.showOnlyUnreviewed");
    assert.deepEqual(panel.lines(), ["[ ] c.ts"]);
    await vscode.commands.executeCommand("jjReview.undo");
    assert.deepEqual(panel.lines(), [
      "[ ] src",
      "  [ ] lib",
      "    [ ] b.ts",
      "  [ ] a.ts",
      "[ ] c.ts",
    ]);
  });

  it("marks only content that the user has selected", async () => {
    await startChangeset({ a: "a\n" }, { a: "first\n" });
    const first = repo.changeId();
    const row = panel.row("a");

    // The extension can't notice the new changeset before the first mark, because
    // these commands block it. The second mark is a late click on an old row.
    repo.jj("new", `${first}-`, "-m", "second");
    repo.write({ a: "second\n" });
    await panel.setReviewed(row, true);
    assert.deepEqual(panel.lines(), ["[ ] a"]);
    await panel.setReviewed(row, true);
    assert.deepEqual(panel.lines(), ["[ ] a"]);
    repo.jj("edit", first);
    await refresh();
    assert.deepEqual(panel.lines(), ["[ ] a"]);

    // A folder may contain files that the panel doesn't list yet.
    repo.write({ "src/listed": "" });
    await refresh();
    await vscode.commands.executeCommand("jjReview.viewAsTree");
    repo.write({ "src/new": "" });
    await panel.setReviewed("src", true);
    assert.deepEqual(panel.lines(), [
      "[ ] src",
      "  [x] listed",
      "  [ ] new",
      "[ ] a",
    ]);
  });

  it("shows no files if the state can't be loaded", async () => {
    await startChangeset({}, { a: "a\n" });
    await panel.setReviewed("a", true);
    const config = process.env.JJ_CONFIG!;
    const validConfig = fs.readFileSync(config);
    fs.writeFileSync(config, "invalid");
    try {
      await refresh();
      assert.deepEqual(panel.lines(), []);
      assert.match(panel.message ?? "", /could not be loaded/);
    } finally {
      fs.writeFileSync(config, validConfig);
    }
    await refresh();
    assert.deepEqual(panel.lines(), ["[x] a"]);
  });

  it("includes edits in the editor", async () => {
    await startChangeset({}, { "a.ts": "a\n" });
    await panel.click("a.ts");
    const { left, right } = await activeDiff();

    async function insertLine(line: string): Promise<void> {
      const edit = new vscode.WorkspaceEdit();
      edit.insert(right.uri, new vscode.Position(0, 0), `${line}\n`);
      await vscode.workspace.applyEdit(edit);
      assert.ok(right.isDirty);
    }

    await insertLine("unsaved");

    await panel.setReviewed("a.ts", true);
    assert.equal(fs.readFileSync(repo.path("a.ts"), "utf8"), "unsaved\na\n");
    assert.deepEqual(panel.lines(), ["[x] a.ts"]);
    await eventually(() => assert.equal(left.getText(), "unsaved\na\n"));

    await insertLine("saved later");
    await right.save();
    await eventually(() => assert.deepEqual(panel.lines(), ["[ ] a.ts"]));
  });

  it("follows jj operations without causing any", async () => {
    await startChangeset({ a: "a\n" }, { a: "A\n" });
    const changeset = repo.changeId();
    await panel.setReviewed("a", true);

    // Each of these jj commands takes a snapshot, which is a new operation.
    repo.write({ b: "b\n" });
    repo.jj("status");
    await eventually(() => assert.deepEqual(panel.lines(), ["[x] a", "[ ] b"]));
    repo.jj("new", "root()", "-m", "other");
    const other = repo.changeId();
    await eventually(() => {
      assert.deepEqual(panel.lines(), []);
      assert.match(panel.message ?? "", /no changes/);
    });
    repo.jj("edit", changeset);
    await eventually(() => {
      assert.deepEqual(panel.lines(), ["[x] a", "[ ] b"]);
      assert.equal(panel.message, undefined);
    });
    repo.jj("new", changeset, other, "-m", "merge");
    await eventually(() => {
      assert.deepEqual(panel.lines(), []);
      assert.match(panel.message ?? "", /merge/);
    });

    const operation = repo.operationId();
    await refresh();
    // If refreshes caused each other, they would create operations during this
    // time.
    await delay(1000);
    assert.equal(repo.operationId(), operation);
  });

  it("opens diffs that show the unreviewed changes", async () => {
    await startChangeset({ "a.ts": "base\n" }, { "a.ts": "reviewed\n" });
    await panel.setReviewed("a.ts", true);
    repo.write({ "a.ts": "unreviewed\n" });
    await refresh();

    await panel.click("a.ts");
    const { title, left, right } = await activeDiff();
    assert.equal(title, "a.ts (unreviewed changes)");
    assert.equal(left.getText(), "reviewed\n");
    assert.equal(
      vscode.workspace.fs.isWritableFileSystem(left.uri.scheme),
      false,
    );
    assert.equal(right.uri.fsPath, repo.path("a.ts"));
    await panel.setReviewed("a.ts", true);
    await eventually(() => assert.equal(left.getText(), "unreviewed\n"));

    await panel.click("a.ts");
    const reviewed = await activeDiff();
    assert.equal(reviewed.title, "a.ts (all changes)");
    assert.equal(reviewed.left.getText(), "base\n");
    assert.equal(reviewed.right.uri.fsPath, repo.path("a.ts"));

    // Files can change without a refresh. The click must still open the diff of
    // the unreviewed changes.
    repo.write({ "a.ts": "edited\n" });
    await panel.click("a.ts");
    assert.equal((await activeDiff()).title, "a.ts (unreviewed changes)");
  });

  it("opens added, deleted, renamed and conflicted files", async () => {
    const long = "1\n2\n3\n4\n5\n6\n7\n8\n";
    await startChangeset(
      { "deleted.ts": "deleted\n", "old.ts": long },
      {
        "added.ts": "added\n",
        "deleted.ts": undefined,
        "old.ts": undefined,
        "new.ts": `${long}9\n`,
      },
    );

    await panel.click("added.ts");
    assert.equal((await activeDiff()).left.getText(), "");

    await panel.click("deleted.ts");
    const deleted = await activeDiff();
    assert.equal(deleted.left.getText(), "deleted\n");
    assert.equal(deleted.right.getText(), "");
    assert.equal(deleted.right.uri.scheme, deleted.left.uri.scheme);

    await panel.click("new.ts");
    const renamed = await activeDiff();
    assert.equal(renamed.left.getText(), long);
    // The mark moves the reviewed content from the old to the new path.
    await panel.setReviewed("new.ts", true);
    await eventually(() => assert.equal(renamed.left.getText(), `${long}9\n`));

    const changeset = repo.changeId();
    repo.jj("new", `${changeset}-`, "-m", "sibling");
    repo.write({ "added.ts": "sibling\n" });
    repo.jj("rebase", "-r", changeset, "-o", "@");
    repo.jj("edit", changeset);
    await refresh();
    assert.ok(panel.lines().includes(" -  added.ts"));
    await panel.click("added.ts");
    const { input } = vscode.window.tabGroups.activeTabGroup.activeTab!;
    assert.ok(input instanceof vscode.TabInputText);
    assert.equal(input.uri.fsPath, repo.path("added.ts"));
  });

  it("shows the active changeset in open diffs", async () => {
    await startChangeset({ a: "base\n" }, { a: "first\n" });
    const first = repo.changeId();
    await panel.setReviewed("a", true);
    repo.write({ a: "edited\n" });
    await refresh();
    await panel.click("a");
    const { left, right } = await activeDiff();
    assert.equal(left.getText(), "first\n");
    await focusSide("right");

    await startChangeset({ a: "other base\n" }, { a: "second\n" });
    const second = repo.changeId();
    await eventually(() => {
      assert.equal(left.getText(), "other base\n");
      assert.equal(right.getText(), "second\n");
    });

    // The merge has the same files as the second changeset, so a mark can only be
    // refused because a merge is active.
    repo.jj("new", second, `${second}-`, "-m", "merge");
    await refresh();
    assert.match(panel.message ?? "", /merge/);
    const content = await vscode.workspace.fs.readFile(left.uri);
    assert.equal(Buffer.from(content).toString(), "other base\n");
    await vscode.commands.executeCommand("jjReview.mark");
    repo.jj("edit", second);
    await refresh();
    assert.deepEqual(panel.lines(), ["[ ] a"]);

    repo.jj("edit", first);
    await refresh();
    await eventually(() => assert.equal(left.getText(), "first\n"));

    // The new changeset has no changes, so the left side shows its parent.
    repo.jj("new");
    await refresh();
    await eventually(() => assert.equal(left.getText(), "edited\n"));
  });

  it("labels files whose changes the diff editor hides", async () => {
    await startChangeset(
      {
        "binary.bin": Buffer.from([0xff, 0]),
        "indented.ts": "a\nb\n",
        "old.ts": "content\n",
      },
      {
        "binary.bin": Buffer.from([0xfe, 0]),
        "indented.ts": "  a\nb\n",
        "old.ts": undefined,
        "new.ts": "content\n",
      },
    );
    await eventually(() =>
      assert.deepEqual(panel.lines(), [
        "[ ] binary.bin",
        "[ ] indented.ts (whitespace changes only)",
        "[ ] new.ts (rename only • from old.ts)",
      ]),
    );

    const settings = vscode.workspace.getConfiguration("diffEditor");
    const setting = "ignoreTrimWhitespace";
    const target = vscode.ConfigurationTarget.Global;
    await settings.update(setting, false, target);
    try {
      await eventually(() => assert.equal(panel.lines()[1], "[ ] indented.ts"));
    } finally {
      await settings.update(setting, undefined, target);
    }
  });
});
