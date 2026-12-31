import * as assert from "node:assert/strict";
import {
  buildRows,
  countUnreviewed,
  type Row,
  type ViewOptions,
} from "../../panelContent";
import type { ReviewFile } from "../../review/state";

function changedFile(
  path: string,
  status: "reviewed" | "unreviewed",
  oldPath?: string,
): ReviewFile {
  return {
    path,
    oldPath,
    status,
    change: oldPath === undefined ? "modified" : "renamed",
    unreviewedAspects: status === "reviewed" ? [] : ["content"],
  };
}

const files: ReviewFile[] = [
  changedFile("README.md", "reviewed"),
  { path: "conflicts/a.ts", status: "conflicted" },
  changedFile("src.txt", "unreviewed"),
  changedFile("src/b.ts", "reviewed"),
  changedFile("src/lib/new.ts", "unreviewed", "src/old.ts"),
  changedFile("src/lib/x.ts", "reviewed"),
  { path: "src/z/conflict.ts", status: "conflicted" },
  changedFile("src/z/z.ts", "reviewed"),
];
const labels = new Map([
  ["src/lib/new.ts", "rename only"],
  ["src.txt", "mode change only"],
]);

const checkboxes = new Map([
  [true, "[x]"],
  [false, "[ ]"],
  [undefined, " - "],
]);

/** Render rows as one line of text each. */
function render(rows: readonly Row[], indentation = ""): string[] {
  return rows.flatMap((row) => {
    const line = `${indentation}${checkboxes.get(row.checked)} ${row.name}`;
    return row.kind === "folder"
      ? [`${line}/`, ...render(row.children, `${indentation}  `)]
      : [row.description ? `${line} (${row.description})` : line];
  });
}

function renderFiles(options: ViewOptions): string[] {
  return render(buildRows(files, labels, options));
}

describe("panel content", () => {
  it("shows a list", () => {
    assert.deepEqual(renderFiles({ layout: "list", onlyUnreviewed: false }), [
      "[x] README.md",
      " -  a.ts (conflicts)",
      "[ ] src.txt (mode change only)",
      "[x] b.ts (src)",
      "[ ] new.ts (src/lib • rename only • from src/old.ts)",
      "[x] x.ts (src/lib)",
      " -  conflict.ts (src/z)",
      "[x] z.ts (src/z)",
    ]);
  });

  it("shows a tree with folders first", () => {
    assert.deepEqual(renderFiles({ layout: "tree", onlyUnreviewed: false }), [
      " -  conflicts/",
      "   -  a.ts",
      "[ ] src/",
      "  [ ] lib/",
      "    [ ] new.ts (rename only • from src/old.ts)",
      "    [x] x.ts",
      "  [x] z/",
      "     -  conflict.ts",
      "    [x] z.ts",
      "  [x] b.ts",
      "[x] README.md",
      "[ ] src.txt (mode change only)",
    ]);
  });

  it("hides reviewed files, but still includes them in their folder", () => {
    const options: ViewOptions = { layout: "tree", onlyUnreviewed: true };
    assert.deepEqual(renderFiles(options), [
      " -  conflicts/",
      "   -  a.ts",
      "[ ] src/",
      "  [ ] lib/",
      "    [ ] new.ts (rename only • from src/old.ts)",
      "  [x] z/",
      "     -  conflict.ts",
      "[ ] src.txt (mode change only)",
    ]);
    const source = buildRows(files, labels, options)[1];
    assert.ok(source.kind === "folder");
    assert.deepEqual(
      source.files.map((file) => file.path),
      ["src/b.ts", "src/lib/new.ts", "src/lib/x.ts", "src/z/z.ts"],
    );
  });

  it("shows a subfolder in the row of its parent if it has no siblings", () => {
    const rows = buildRows(
      [
        changedFile("with-file/lib/shown.ts", "unreviewed"),
        changedFile("with-file/lib_hidden.ts", "reviewed"),
        changedFile("with-folder/hidden/a.ts", "reviewed"),
        changedFile("with-folder/one/two/three/a.ts", "unreviewed"),
        changedFile("with-folder/one/two/three/b.ts", "unreviewed"),
      ],
      new Map(),
      { layout: "tree", onlyUnreviewed: true },
    );
    assert.deepEqual(render(rows), [
      "[ ] with-file/",
      "  [ ] lib/",
      "    [ ] shown.ts",
      "[ ] with-folder/",
      "  [ ] one/two/three/",
      "    [ ] a.ts",
      "    [ ] b.ts",
    ]);
    const parent = rows[1];
    assert.ok(parent.kind === "folder");
    const merged = parent.children[0];
    assert.ok(merged.kind === "folder");
    assert.equal(merged.path, "with-folder/one/two/three");
  });

  it("counts conflicted files as unreviewed", () => {
    assert.equal(countUnreviewed(files), 4);
  });
});
