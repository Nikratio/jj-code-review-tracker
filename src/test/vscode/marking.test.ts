import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { Reviewer, type TestRepo } from "../unit/testRepo";
import {
  activeDiff,
  eventually,
  openRepo,
  PanelDriver,
  refresh,
  startChangeset,
} from "./window";

describe("marking lines", () => {
  const changedSettings = new Set<string>();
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

  afterEach(async () => {
    for (const name of changedSettings) {
      await changeSetting(name, undefined);
    }
    changedSettings.clear();
  });

  /** Change a setting until the end of the test. */
  async function changeSetting(name: string, value: unknown): Promise<void> {
    changedSettings.add(name);
    await vscode.workspace
      .getConfiguration()
      .update(name, value, vscode.ConfigurationTarget.Global);
  }

  for (const layout of ["side by side", "inline"]) {
    it(`marks hunks and selected lines (${layout})`, async () => {
      await changeSetting(
        "diffEditor.renderSideBySide",
        layout === "side by side",
      );
      await startChangeset(
        { "a.ts": "a\nb\nc\nd\ne\nf\ng\nh\n" },
        { "a.ts": "a\nB\nc\nD\nE\nf\nh\n" },
      );
      await panel.click("a.ts");
      const { left } = await activeDiff();
      const editor = await focusSide("right");

      moveCursor(editor, "B");
      await mark();
      await assertText(left, "a\nB\nc\nd\ne\nf\ng\nh\n");
      await assertCursor(editor, "D");

      // This selection ends at the start of the next line, like one that is made
      // with Shift+Down.
      select(editor, "D", "E");
      await mark();
      await assertText(left, "a\nB\nc\nD\ne\nf\ng\nh\n");
      await assertCursor(editor, "E");

      moveCursor(editor, "f");
      await mark();
      await assertText(left, "a\nB\nc\nD\ne\nf\nh\n");
      await assertCursor(editor, "f");

      await vscode.commands.executeCommand("jjReview.undo");
      await assertText(left, "a\nB\nc\nD\ne\nf\ng\nh\n");
    });
  }

  it("marks removed lines that are selected on the left side", async () => {
    await startChangeset(
      { "old.ts": "a\nb\nc\nd\ne\nf\n" },
      { "old.ts": undefined, "new.ts": "a\nd\ne\nf\n" },
    );
    await panel.click("new.ts");
    const { left, right } = await activeDiff();
    moveCursor(await focusSide("right"), "e");
    select(await focusSide("left"), "b", "c");
    await mark();
    await assertText(left, "a\nc\nd\ne\nf\n");

    // The rest of the deletion is the next hunk.
    const { activeTextEditor } = vscode.window;
    assert.equal(activeTextEditor?.document, right);
    await assertCursor(activeTextEditor, "d");
    await mark();
    assert.deepEqual(panel.lines(), ["[x] new.ts (from old.ts)"]);
  });

  it("saves the file, but doesn't mark changes made by saving", async () => {
    await startChangeset({ "a.txt": "a\n" }, { "a.txt": "A\n" });
    await panel.click("a.txt");
    const editor = await focusSide("right");
    await insert(editor, "new\n");
    await mark();
    assert.equal(editor.document.isDirty, false);
    assert.deepEqual(panel.lines(), ["[x] a.txt"]);

    const formatter = vscode.languages.registerDocumentFormattingEditProvider(
      { pattern: "**/a.txt" },
      {
        provideDocumentFormattingEdits: (document) =>
          document.lineAt(0).text === "formatted"
            ? []
            : [
                vscode.TextEdit.insert(
                  new vscode.Position(0, 0),
                  "formatted\n",
                ),
              ],
      },
    );
    try {
      await changeSetting("editor.formatOnSave", true);
      await insert(editor, "newer\n");
      moveCursor(editor, "newer");
      await mark();
      assert.equal(editor.document.getText(), "formatted\nnewer\nnew\nA\n");
      await refresh();
      assert.deepEqual(panel.lines(), ["[ ] a.txt"]);
      moveCursor(editor, "newer");
      await mark();
      assert.deepEqual(panel.lines(), ["[x] a.txt"]);
    } finally {
      formatter.dispose();
    }
  });

  it("refuses to mark content that the diff doesn't show", async () => {
    await startChangeset({ "a.ts": "base\n" }, { "a.ts": "shown\n" });
    const firstChangeId = repo.changeId();
    await panel.click("a.ts");
    const { right } = await activeDiff();
    const editor = await focusSide("right");

    // Nothing runs between this edit and the mark, so the editor still shows the
    // old text.
    repo.write({ "a.ts": "edited\n" });
    await mark();
    assert.deepEqual(panel.lines(), ["[ ] a.ts"]);

    // The other changeset has the same content, so only its change ID differs.
    await assertText(right, "edited\n");
    await startChangeset({ "a.ts": "base\n" }, { "a.ts": "edited\n" });
    moveCursor(editor, "edited");
    await mark();
    assert.deepEqual(panel.lines(), ["[ ] a.ts"]);
    repo.jj("edit", firstChangeId);
    await refresh();
    assert.deepEqual(panel.lines(), ["[ ] a.ts"]);

    // A click on the button of a diff in another editor group
    const otherFile = vscode.Uri.file(repo.path("b.ts"));
    await vscode.commands.executeCommand("jjReview.mark", otherFile);
    assert.deepEqual(panel.lines(), ["[ ] a.ts"]);

    await mark();
    assert.deepEqual(panel.lines(), ["[x] a.ts"]);

    // This diff shows the changes since the parent, not the unreviewed ones.
    await panel.click("a.ts");
    assert.match((await activeDiff()).title, /reviewed/);
    const reviewedEditor = await focusSide("right");
    repo.write({ "a.ts": "edited again\n" });
    await assertText(right, "edited again\n");
    await refresh();
    moveCursor(reviewedEditor, "edited again");
    await mark();
    assert.deepEqual(panel.lines(), ["[ ] a.ts"]);
  });

  it("refuses to mark if the left side is outdated", async () => {
    await startChangeset({ "a.ts": "a\nb\n" }, { "a.ts": "A\nB\n" });
    await panel.click("a.ts");
    const { left } = await activeDiff();
    const editor = await focusSide("right");
    select(editor, "A", "B");
    await mark();
    await assertText(left, "A\nb\n");

    // Like a change in another window, this makes the hunk larger than the one in
    // the diff.
    const otherWindow = await Reviewer.open(repo);
    await otherWindow.unmark("a.ts");
    moveCursor(editor, "B");
    await mark();
    assert.deepEqual(panel.lines(), ["[ ] a.ts"]);
    await assertText(left, "a\nb\n");
    await mark();
    assert.deepEqual(panel.lines(), ["[x] a.ts"]);
  });

  it("doesn't mark hidden whitespace changes", async () => {
    await changeSetting("diffEditor.ignoreTrimWhitespace", false);
    await changeSetting("[typescript]", {
      "diffEditor.ignoreTrimWhitespace": true,
    });
    await startChangeset({ "a.ts": "a\nb\nc\n" }, { "a.ts": "  a\nB\n" });
    await panel.click("a.ts");
    const { left } = await activeDiff();
    await focusSide("right");
    await vscode.commands.executeCommand("editor.action.selectAll");
    await mark();
    await assertText(left, "a\nB\n");
    await eventually(() =>
      assert.deepEqual(panel.lines(), ["[ ] a.ts (whitespace changes only)"]),
    );
  });

  it("marks the deletion of a file", async () => {
    await startChangeset({ "a.ts": "a\nb\n" }, { "a.ts": undefined });
    await panel.click("a.ts");
    await focusSide("right");
    await mark();
    assert.deepEqual(panel.lines(), ["[x] a.ts"]);
  });

  it("refuses to mark a deletion that the diff doesn't show", async () => {
    await startChangeset({ "a.ts": "a\n" }, { "a.ts": "" });
    await panel.click("a.ts");
    await focusSide("right");
    // The text on the right side is the same as for a deleted file.
    repo.write({ "a.ts": undefined });
    await mark();
    assert.deepEqual(panel.lines(), ["[ ] a.ts"]);
  });

  it("keeps the encoding and the line endings", async () => {
    await changeSetting("files.encoding", "windows1252");
    const latin1 = (text: string) => Buffer.from(text, "latin1");
    await startChangeset(
      { "a.ts": latin1("caf\xe9\r\nb\r\nc\r\nd\r\n") },
      { "a.ts": latin1("caf\xe9\r\n\xfc\r\nc\r\n\xe4\r\n") },
    );
    await panel.click("a.ts");
    const { left } = await activeDiff();
    moveCursor(await focusSide("right"), "\xfc");
    await mark();
    const content = await vscode.workspace.fs.readFile(left.uri);
    assert.deepEqual(
      Buffer.from(content),
      latin1("caf\xe9\r\n\xfc\r\nc\r\nd\r\n"),
    );
  });
});

function mark(): Thenable<unknown> {
  return vscode.commands.executeCommand("jjReview.mark");
}

/** Move the focus to one side of the active diff and return its editor. */
async function focusSide(side: "left" | "right"): Promise<vscode.TextEditor> {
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

/** Put the cursor on the line with the given text. */
function moveCursor(editor: vscode.TextEditor, text: string): void {
  select(editor, text, text);
}

/** Select from the start of one line to the start of another one. */
function select(editor: vscode.TextEditor, from: string, to: string): void {
  const [start, end] = [from, to].map((text) => {
    const line = editor.document.getText().split(/\r?\n/).indexOf(text);
    assert.notEqual(line, -1, `there is a line "${text}"`);
    return new vscode.Position(line, 0);
  });
  editor.selection = new vscode.Selection(start, end);
}

async function insert(editor: vscode.TextEditor, text: string): Promise<void> {
  const start = new vscode.Position(0, 0);
  assert.ok(await editor.edit((edit) => edit.insert(start, text)));
}

async function assertText(
  document: vscode.TextDocument,
  expected: string,
): Promise<void> {
  await eventually(() => assert.equal(document.getText(), expected));
}

/** Wait until the cursor is on the given line and no text is selected. */
async function assertCursor(
  editor: vscode.TextEditor,
  expected: string,
): Promise<void> {
  await eventually(() => {
    assert.ok(editor.selection.isEmpty);
    const { text } = editor.document.lineAt(editor.selection.active);
    assert.equal(text, expected);
  });
}
