import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { PathCollisionError, StaleStateError } from "../../review/errors";
import { changedFiles, Reviewer, TestRepo } from "./testRepo";

const DAY_IN_MS = 24 * 60 * 60 * 1000;

/** Return the lines "1" to "20" after applying replacements by line number. */
function numberedLines(replacements: Record<number, string> = {}): string {
  return Array.from(
    { length: 20 },
    (_, index) => `${replacements[index + 1] ?? index + 1}\n`,
  ).join("");
}

/**
 * Create a sibling of the active changeset with the given files, and rebase the
 * active changeset onto it.
 */
function rebaseOntoSibling(
  repo: TestRepo,
  files: Parameters<TestRepo["write"]>[0],
): void {
  const active = repo.changeId();
  repo.jj("new", "-m", "sibling", `${active}-`);
  repo.write(files);
  const sibling = repo.changeId();
  repo.jj("edit", active);
  repo.jj("rebase", "-r", active, "-o", sibling);
}

describe("review store", () => {
  it("runs the configured jj program", async () => {
    const repo = TestRepo.create();
    const jjPath = repo.path("missing-jj");
    await assert.rejects(Reviewer.open(repo, { jjPath }), {
      name: "CommandError",
      message: /missing-jj.*exist/,
    });
  });

  it("tracks every kind of change separately", async () => {
    const repo = TestRepo.create({ colocate: true });
    repo.write({
      "deleted.txt": "deleted\n",
      "mode.sh": "echo\n",
      "modified.txt": "old\n",
      "old name.txt": numberedLines(),
      "unchanged.txt": "unchanged\n",
    });
    repo.jj("new");
    repo.write({
      "binary.bin": Buffer.from([0, 255, 10, 0]),
      "deleted.txt": undefined,
      "modified.txt": "new\n",
      "old name.txt": undefined,
      'dir/new "näme": [x].txt': numberedLines({ 3: "changed" }),
    });
    fs.symlinkSync("modified.txt", repo.path("link"));
    fs.chmodSync(repo.path("mode.sh"), 0o755);

    const reviewer = await Reviewer.open(repo);
    const state = await reviewer.load();
    assert.deepEqual(
      state.files.map((file) =>
        file.status === "conflicted"
          ? file
          : [file.path, file.change, file.status, file.unreviewedAspects],
      ),
      [
        ["binary.bin", "added", "unreviewed", ["content"]],
        ["deleted.txt", "deleted", "unreviewed", ["content"]],
        [
          'dir/new "näme": [x].txt',
          "renamed",
          "unreviewed",
          ["name", "content"],
        ],
        ["link", "added", "unreviewed", ["content"]],
        ["mode.sh", "modified", "unreviewed", ["mode"]],
        ["modified.txt", "modified", "unreviewed", ["content"]],
      ],
    );
    const paths = state.files.map((file) => file.path);
    const [addedPath, , renamedPath] = paths;
    const [renamed] = changedFiles(state, [renamedPath]);
    assert.equal(renamed.oldPath, "old name.txt");
    const operationBeforeMarks = repo.operationId();

    // Marking one file at a time never affects the others.
    for (const [index, path] of paths.entries()) {
      await reviewer.mark(path);
      const expected = paths.map((_, i) =>
        i <= index ? "reviewed" : "unreviewed",
      );
      assert.deepEqual(Object.values(await reviewer.statuses()), expected);
    }

    // Changing several files together is one undo step.
    await reviewer.unmark(addedPath, renamedPath);
    const statuses = await reviewer.statuses();
    assert.equal(statuses[addedPath], "unreviewed");
    assert.equal(statuses[renamedPath], "unreviewed");
    assert.equal(await reviewer.read("shadow", addedPath), undefined);
    assert.equal(
      await reviewer.read("shadow", "old name.txt"),
      numberedLines(),
    );
    await reviewer.undo();
    assert.ok(
      Object.values(await reviewer.statuses()).every((s) => s === "reviewed"),
    );

    assert.equal(
      repo.operationId(),
      operationBeforeMarks,
      "marks must not create jj operations",
    );
    const shadow = repo.git("rev-parse", ...repo.shadowRefs());
    const visible = repo.jj("log", "--no-graph", "-r::", "-T", "commit_id");
    assert.ok(!visible.includes(shadow));
  });

  it("shows only changes made after the mark", async () => {
    const repo = TestRepo.create();
    repo.write({ file: "base\n", other: "base\n" });
    repo.jj("new");
    repo.write({ file: "reviewed\n", other: "reviewed\n" });
    const reviewer = await Reviewer.open(repo);
    await reviewer.mark();

    repo.write({ file: "reviewed\nedit\n" });
    assert.deepEqual(await reviewer.statuses(), {
      file: "unreviewed",
      other: "reviewed",
    });
    assert.equal(await reviewer.read("shadow", "file"), "reviewed\n");
    assert.equal(await reviewer.read("changeset", "file"), "reviewed\nedit\n");
    assert.equal(await reviewer.read("base", "file"), "base\n");

    // A reverted file doesn't differ from the parent, but the user hasn't seen
    // that the reviewed change is gone.
    repo.write({ file: "base\n" });
    assert.equal((await reviewer.statuses()).file, "unreviewed");
    repo.write({ file: "reviewed\n" });
    assert.equal((await reviewer.statuses()).file, "reviewed");
  });

  it("keeps marks across a rebase, except for colliding hunks", async () => {
    const repo = TestRepo.create();
    repo.write({ file: numberedLines(), other: "base\n" });
    repo.jj("new", "-m", "work");
    repo.write({
      file: numberedLines({ 3: "mine", 17: "mine" }),
      other: "reviewed\n",
    });
    await (await Reviewer.open(repo)).mark();
    const operationBeforeRebase = repo.operationId();
    rebaseOntoSibling(repo, {
      file: numberedLines({ 3: "theirs", 10: "theirs" }),
    });

    // A new store has only the persistent state, as after a restart.
    const reviewer = await Reviewer.open(repo);

    // Before the conflict is resolved, the other files can be marked.
    assert.deepEqual(await reviewer.statuses(), {
      file: "conflicted",
      other: "reviewed",
    });
    await reviewer.unmark("other");
    assert.equal((await reviewer.statuses()).other, "unreviewed");
    await reviewer.undo();
    assert.equal((await reviewer.statuses()).other, "reviewed");

    const resolution = { 3: "resolved", 10: "theirs", 17: "mine" };
    repo.write({ file: numberedLines(resolution) });
    assert.deepEqual(await reviewer.statuses(), {
      file: "unreviewed",
      other: "reviewed",
    });
    assert.equal(
      await reviewer.read("shadow", "file"),
      numberedLines({ 3: "theirs", 10: "theirs", 17: "mine" }),
    );

    repo.jj("op", "restore", operationBeforeRebase);
    assert.deepEqual(await reviewer.statuses(), {
      file: "reviewed",
      other: "reviewed",
    });
  });

  it("resets files that a rebase can't merge", async () => {
    const repo = TestRepo.create();
    repo.write({
      "binary.bin": Buffer.from([0, 1]),
      "deleted by parent": "one\n",
      "deleted here": "two\n",
      "made a directory": "three\n",
    });
    repo.jj("new", "-m", "work");
    repo.write({
      "binary.bin": Buffer.from([0, 2]),
      "deleted by parent": "one, changed here\n",
      "deleted here": undefined,
      "made a directory": undefined,
      other: "reviewed\n",
    });
    repo.write({ "made a directory/file": "unrelated\n" });
    const reviewer = await Reviewer.open(repo);
    await reviewer.mark();
    const { commitId: commitBeforeRebase } = await reviewer.load();

    rebaseOntoSibling(repo, {
      "binary.bin": Buffer.from([0, 3]),
      "deleted by parent": undefined,
      "deleted here": "two, changed by parent\n",
      "made a directory": "three, changed by parent\n",
    });
    // Settle all conflicts in favor of the changeset.
    repo.jj("restore", "--from", commitBeforeRebase);

    assert.deepEqual(await reviewer.statuses(), {
      "binary.bin": "unreviewed",
      "deleted by parent": "unreviewed",
      "deleted here": "unreviewed",
      "made a directory": "unreviewed",
      "made a directory/file": "unreviewed",
      other: "reviewed",
    });
    assert.equal(await reviewer.read("shadow", "deleted by parent"), undefined);
    assert.equal(
      await reviewer.read("shadow", "made a directory"),
      "three, changed by parent\n",
    );
  });

  it("stores partially reviewed content", async () => {
    const repo = TestRepo.create();
    repo.write({ deleted: "a\nb\n", old: numberedLines(), script: "a\nb\n" });
    repo.jj("new");
    repo.write({
      deleted: undefined,
      old: undefined,
      new: numberedLines({ 3: "x", 17: "y" }),
      script: "A\nB\n",
    });
    fs.chmodSync(repo.path("script"), 0o755);
    const reviewer = await Reviewer.open(repo);

    async function replace(path: string, content: string) {
      const state = await reviewer.load();
      const [file] = changedFiles(state, [path]);
      await reviewer.store.replaceShadowContent(
        state,
        file,
        Buffer.from(content),
      );
      const [updated] = changedFiles(await reviewer.load(), [path]);
      return updated;
    }

    // The first partial mark of a renamed file moves it to the new path.
    const partial = numberedLines({ 3: "x" });
    let renamed = await replace("new", partial);
    assert.equal(renamed.status, "unreviewed");
    assert.equal(await reviewer.read("shadow", "new"), partial);
    assert.equal(await reviewer.read("shadow", "old"), undefined);
    renamed = await replace("new", numberedLines({ 3: "x", 17: "y" }));
    assert.equal(renamed.status, "reviewed");

    // Reviewing all lines doesn't include the mode change.
    const script = await replace("script", "A\nB\n");
    assert.equal(script.status, "unreviewed");
    assert.deepEqual(script.unreviewedAspects, ["mode"]);

    // A deletion is reviewed when no line is left.
    assert.equal((await replace("deleted", "b\n")).status, "unreviewed");
    assert.equal((await replace("deleted", "")).status, "reviewed");
  });

  it("refuses to mark half of a file that became a directory", async () => {
    const repo = TestRepo.create();
    repo.write({ a: "file\n" });
    repo.jj("new");
    repo.write({ a: undefined });
    repo.write({ "a/b": "unrelated\n" });
    const reviewer = await Reviewer.open(repo);

    await assert.rejects(reviewer.mark("a/b"), PathCollisionError);
    const state = await reviewer.load();
    await assert.rejects(
      reviewer.store.replaceShadowContent(
        state,
        changedFiles(state, ["a/b"])[0],
        Buffer.from("unrelated\n"),
      ),
      PathCollisionError,
    );
    await reviewer.mark("a/b", "a");
    assert.deepEqual(await reviewer.statuses(), {
      a: "reviewed",
      "a/b": "reviewed",
    });
    await assert.rejects(reviewer.unmark("a"), PathCollisionError);
  });

  it("refuses changesets without a well-defined base or state", async () => {
    const repo = TestRepo.create();
    repo.write({ file: "base\n" });
    repo.jj("new", "-m", "left");
    repo.write({ file: "left\n" });
    const left = repo.changeId();
    repo.jj("new", "-m", "right", `${left}-`);
    repo.write({ file: "right\n" });
    const right = repo.changeId();
    const { store } = await Reviewer.open(repo);

    async function reason() {
      await store.snapshot();
      const state = await store.load();
      return state.reviewable ? undefined : state.reason;
    }

    repo.jj("new", left, right);
    assert.equal(await reason(), "merge");

    repo.jj("rebase", "-r", right, "-o", left);
    repo.jj("new", right);
    assert.equal(await reason(), "conflictedParent");

    repo.jj("new", left);
    const operation = repo.operationId();
    repo.jj("describe", "-m", "one");
    repo.jj("--at-op", operation, "describe", "-m", "two");
    assert.equal(await reason(), "divergent");
  });

  it("refuses marks that are based on outdated state", async () => {
    const repo = TestRepo.create();
    repo.write({ first: "1\n", second: "2\n" });
    const reviewer = await Reviewer.open(repo);
    const other = await Reviewer.open(repo);

    const outdated = await reviewer.load();
    await other.mark("first");
    await assert.rejects(
      reviewer.store.markFiles(outdated, changedFiles(outdated, ["second"])),
      StaleStateError,
    );
    const afterRefusal = { first: "reviewed", second: "unreviewed" };
    assert.deepEqual(await reviewer.statuses(), afterRefusal);

    // Undo only takes back a mark that is still the latest one.
    await reviewer.mark("second");
    await other.unmark("first");
    const changeId = repo.changeId();
    await assert.rejects(reviewer.undo(), StaleStateError);
    assert.ok(!reviewer.store.canUndo(changeId));
    assert.deepEqual(await reviewer.statuses(), {
      first: "unreviewed",
      second: "reviewed",
    });

    const beforeEdit = await reviewer.load();
    repo.write({ first: "edited\n" });
    await reviewer.store.snapshot();
    await assert.rejects(
      reviewer.store.replaceShadowContent(
        beforeEdit,
        changedFiles(beforeEdit, ["first"])[0],
        Buffer.from("1\n"),
      ),
      StaleStateError,
    );
  });

  it("keeps separate state and undo history per changeset", async () => {
    // The first changeset has jj's root commit as its parent.
    const repo = TestRepo.create();
    repo.write({ a: "a\n", b: "b\n" });
    const first = repo.changeId();
    const reviewer = await Reviewer.open(repo);
    await reviewer.mark("a");
    await reviewer.mark("b");

    // The second changeset is active in another workspace of the repository.
    const secondary = repo.addWorkspace();
    secondary.jj("new", first);
    secondary.write({ c: "c\n" });
    const secondReviewer = await Reviewer.open(secondary);
    assert.deepEqual(await secondReviewer.statuses(), { c: "unreviewed" });
    await secondReviewer.mark();

    repo.jj("new", "root()");
    repo.write({ unrelated: "x\n" });
    const parent = repo.changeId();
    assert.deepEqual(await reviewer.statuses(), { unrelated: "unreviewed" });
    await reviewer.mark();

    repo.jj("edit", first);
    repo.jj("rebase", "-r", first, "-o", parent);
    assert.deepEqual(await reviewer.statuses(), {
      a: "reviewed",
      b: "reviewed",
    });
    await reviewer.undo();
    assert.deepEqual(await reviewer.statuses(), {
      a: "reviewed",
      b: "unreviewed",
    });
    await reviewer.undo();
    assert.deepEqual(await reviewer.statuses(), {
      a: "unreviewed",
      b: "unreviewed",
    });
    assert.ok(!reviewer.store.canUndo(first));

    secondary.jj("workspace", "update-stale");
    assert.deepEqual(await secondReviewer.statuses(), { c: "reviewed" });
  });

  it("removes old state of finished changesets", async () => {
    const repo = TestRepo.create();
    const start = Date.UTC(2030, 0, 1);
    let now = start;
    const reviewer = await Reviewer.open(repo, { now: () => new Date(now) });

    async function createReviewed(name: string) {
      repo.jj("new", "root()", "-m", name);
      repo.write({ [name]: "content\n" });
      await reviewer.mark();
      return repo.changeId();
    }
    const merged = await createReviewed("merged");
    const abandoned = await createReviewed("abandoned");
    const unfinished = await createReviewed("unfinished");
    repo.jj("new", "root()");
    repo.jj("bookmark", "create", "main", "-r", merged);
    repo.jj("abandon", abandoned);

    async function remaining(day: number) {
      now = start + day * DAY_IN_MS;
      await reviewer.store.cleanUp();
      return new Set(
        repo.shadowRefs().map((ref) => ref.replace("refs/jj-review/", "")),
      );
    }
    assert.deepEqual(
      await remaining(29),
      new Set([merged, abandoned, unfinished]),
    );
    assert.deepEqual(await remaining(31), new Set([unfinished]));
    assert.deepEqual(await remaining(179), new Set([unfinished]));
    assert.deepEqual(await remaining(181), new Set());
  });
});
