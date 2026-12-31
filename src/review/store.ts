import { PathCollisionError, StaleStateError } from "./errors";
import { collectEntries, listFiles } from "./files";
import { Git, type ShadowCommit, type TreeChanges } from "./git";
import { Jj } from "./jj";
import type { Logger } from "./process";
import type {
  ChangedFile,
  ReviewableState,
  ReviewState,
  Side,
  TreeEntry,
} from "./state";
import { requireVersion } from "./versions";

const REF_PREFIX = "refs/jj-review/";

const DAY_IN_MS = 24 * 60 * 60 * 1000;

/** Age at which the state of merged and vanished changesets is deleted. */
const FINISHED_LIFETIME_MS = 30 * DAY_IN_MS;

/** Age at which any state is deleted. */
const MAXIMUM_LIFETIME_MS = 180 * DAY_IN_MS;

export interface StoreOptions {
  /** Name or path of the jj program, by default `jj`. */
  readonly jjPath?: string;
  readonly logger?: Logger;
  /** Returns the current time. */
  readonly now?: () => Date;
}

/** One change of a changeset's shadow. `undefined` means "no shadow". */
interface HistoryEntry {
  readonly before: string | undefined;
  readonly after: string;
}

/**
 * The review state of the changesets in a jj repository.
 *
 * The content that the user has reviewed in a changeset is stored as a Git
 * commit, the "shadow", under a ref that contains the change ID. A changeset
 * without this ref is unreviewed. The parent of the shadow is the parent that
 * the changeset had when the shadow was written.
 */
export class ReviewStore {
  /** Trees of shadows that were moved to a new parent. */
  private readonly rebasedTrees = new Map<string, string>();

  /** Marks that can be undone, by change ID. */
  private readonly history = new Map<string, HistoryEntry[]>();

  private constructor(
    /** Root directory of the jj workspace. */
    readonly workspaceRoot: string,
    private readonly jj: Jj,
    private readonly git: Git,
    private readonly logger: Logger | undefined,
    private readonly now: () => Date,
  ) {}

  /**
   * Open the store of the jj workspace that contains *directory*.
   *
   * If jj or Git is too old, throw `UnsupportedVersionError`. If there is no jj
   * workspace, or its repository doesn't use Git, throw `CommandError`.
   */
  static async open(
    directory: string,
    { jjPath = "jj", logger, now = () => new Date() }: StoreOptions = {},
  ): Promise<ReviewStore> {
    const jj = new Jj(jjPath, directory, logger);
    requireVersion("jj", await jj.version(), [0, 40]);
    const gitDirectory = await jj.gitDirectory();
    const git = await Git.open(gitDirectory, logger);
    // `git merge-tree` has the option -X since this version.
    requireVersion("Git", await git.version(), [2, 43]);
    const workspaceRoot = await jj.workspaceRoot();
    return new ReviewStore(workspaceRoot, jj, git, logger, now);
  }

  /** Record the content of the working copy in the active changeset. */
  async snapshot(): Promise<void> {
    await this.jj.snapshot();
  }

  /**
   * Load the review state of the active changeset as of the last snapshot.
   *
   * This doesn't change the stored state.
   */
  async load(): Promise<ReviewState> {
    const commit = await this.jj.activeCommit();
    const { changeId, commitId, conflictedPaths, parents } = commit;
    const [parent] = parents;
    if (parents.length > 1) {
      return { reviewable: false, changeId, reason: "merge" };
    }
    if (commit.isDivergent) {
      return { reviewable: false, changeId, reason: "divergent" };
    }
    if (parent.hasConflict) {
      return { reviewable: false, changeId, reason: "conflictedParent" };
    }

    const baseCommit = parent.isRoot ? undefined : parent.commitId;
    const shadow = await this.git.readShadow(shadowRef(changeId));
    const baseTree = baseCommit
      ? await this.git.commitTree(baseCommit)
      : this.git.emptyTree;
    const trees = {
      base: baseTree,
      shadow: shadow ? await this.rebasedTree(shadow, baseCommit) : baseTree,
      changeset: commit.hasConflict
        ? await this.git.conflictedCommitTree(commitId)
        : await this.git.commitTree(commitId),
    };

    const [baseDiff, shadowDiff] = await Promise.all([
      this.git.diffTrees(trees.base, trees.changeset, conflictedPaths),
      this.git.diffTrees(trees.shadow, trees.changeset, conflictedPaths),
    ]);
    const entries = collectEntries(baseDiff, shadowDiff);
    return {
      reviewable: true,
      changeId,
      commitId,
      baseCommit,
      shadowCommit: shadow?.commitId,
      trees,
      files: listFiles(baseDiff, shadowDiff, entries, conflictedPaths),
      entries,
    };
  }

  /** Return the content of a file. */
  async readFile(
    state: ReviewableState,
    side: Side,
    path: string,
  ): Promise<Buffer | undefined> {
    const entries = state.entries.get(path);
    const entry = entries
      ? entries[side]
      : await this.git.entry(state.trees[side], path);
    return entry && (await this.git.readBlob(entry.oid));
  }

  /**
   * Mark files as reviewed, as one step for undo.
   *
   * If the changeset or its shadow changed since *state* was loaded, throw
   * `StaleStateError`. If the new shadow would need a path as both file and
   * directory, throw `PathCollisionError`.
   */
  async markFiles(
    state: ReviewableState,
    files: readonly ChangedFile[],
  ): Promise<void> {
    await this.copyToShadow(state, files, "changeset");
  }

  /**
   * Reset files to the version in the parent, as one step for undo.
   *
   * If the changeset or its shadow changed since *state* was loaded, throw
   * `StaleStateError`. If the new shadow would need a path as both file and
   * directory, throw `PathCollisionError`.
   */
  async unmarkFiles(
    state: ReviewableState,
    files: readonly ChangedFile[],
  ): Promise<void> {
    await this.copyToShadow(state, files, "base");
  }

  /**
   * Store the reviewed content of a partially reviewed file.
   *
   * The reviewed content of a renamed file moves to the new path. A change of
   * the file mode stays unreviewed. If the changeset deletes the file and
   * *content* is empty, the deletion is reviewed.
   *
   * If the changeset or its shadow changed since *state* was loaded, throw
   * `StaleStateError`. If the new shadow would need a path as both file and
   * directory, throw `PathCollisionError`.
   */
  async replaceShadowContent(
    state: ReviewableState,
    file: ChangedFile,
    content: Uint8Array,
  ): Promise<void> {
    const changeset = state.entries.get(file.path)?.changeset;
    const shadow =
      file.shadowPath === undefined
        ? undefined
        : state.entries.get(file.shadowPath)?.shadow;
    const mode = (shadow ?? changeset)?.mode;
    if (mode === undefined) {
      throw new Error(`"${file.path}" has no content to review`);
    }

    const changes = new Map<string, TreeEntry | undefined>();
    if (file.oldPath !== undefined) {
      changes.set(file.oldPath, undefined);
    }
    const isReviewedDeletion = !changeset && content.length === 0;
    changes.set(
      file.path,
      isReviewedDeletion
        ? undefined
        : { mode, oid: await this.git.writeBlob(content) },
    );
    await this.updateShadow(state, changes);
  }

  /** Return true if the changeset has a mark that `undo` can take back. */
  canUndo(changeId: string): boolean {
    return this.history.has(changeId);
  }

  /**
   * Take back the last mark that this store made in a changeset.
   *
   * If the review state was changed by someone else since then, forget the
   * history of the changeset and throw `StaleStateError`.
   */
  async undo(changeId: string): Promise<void> {
    const steps = this.history.get(changeId);
    const lastStep = steps?.at(-1);
    if (!steps || !lastStep) {
      return;
    }
    const updated = await this.git.updateRef(
      shadowRef(changeId),
      lastStep.before,
      lastStep.after,
    );
    if (!updated) {
      this.history.delete(changeId);
      throw new StaleStateError();
    }
    steps.pop();
    if (steps.length === 0) {
      this.history.delete(changeId);
    }
  }

  /** Delete state that is too old to be useful. */
  async cleanUp(): Promise<void> {
    const now = this.now().getTime();
    const oldRefs = (await this.git.listRefs(REF_PREFIX))
      .map((ref) => ({ ...ref, age: now - ref.committed.getTime() }))
      .filter(({ age }) => age > FINISHED_LIFETIME_MS);
    if (oldRefs.length === 0) {
      return;
    }

    const unfinished = await this.jj.mutableChangeIds();
    for (const { name, commitId, age } of oldRefs) {
      const changeId = name.slice(REF_PREFIX.length);
      if (age > MAXIMUM_LIFETIME_MS || !unfinished.has(changeId)) {
        const deleted = await this.git.updateRef(name, undefined, commitId);
        this.logger?.debug(
          deleted
            ? `Deleted the old review state of ${changeId}`
            : `Kept the review state of ${changeId}, which was just changed`,
        );
      }
    }
  }

  /**
   * Return the tree of a shadow after moving it to a new parent.
   *
   * @param newBase Commit ID of the new parent. If the parent is jj's root
   * commit, this should be `undefined`.
   */
  private async rebasedTree(
    shadow: ShadowCommit,
    newBase: string | undefined,
  ): Promise<string> {
    if (shadow.parent === newBase) {
      return shadow.tree;
    }
    const key = `${shadow.commitId} ${newBase}`;
    let tree = this.rebasedTrees.get(key);
    if (tree === undefined) {
      tree = await this.rebaseShadow(shadow, newBase);
      this.rebasedTrees.set(key, tree);
    }
    return tree;
  }

  private async rebaseShadow(
    shadow: ShadowCommit,
    newBase: string | undefined,
  ): Promise<string> {
    const oldBaseCommit = shadow.parent ?? (await this.writeEmptyCommit());
    const newBaseCommit = newBase ?? (await this.writeEmptyCommit());
    const { tree, conflictedPaths } = await this.git.mergeInFavorOfOurs(
      oldBaseCommit,
      newBaseCommit,
      shadow.commitId,
    );
    if (conflictedPaths.length === 0) {
      return tree;
    }

    // Git leaves these files in a state that is neither the old nor the new
    // one. Resetting them to the new base makes them unreviewed.
    this.logger?.debug(
      `Resetting files that can't be merged: ${conflictedPaths.join(", ")}`,
    );
    return this.resetPaths(tree, newBaseCommit, conflictedPaths);
  }

  /**
   * Return a copy of a merged tree in which the conflicted paths have their
   * content from *newBaseCommit*.
   */
  private async resetPaths(
    mergedTree: string,
    newBaseCommit: string,
    conflictedPaths: readonly string[],
  ): Promise<string> {
    const changes = new Map<string, TreeEntry | undefined>();
    for (const conflictedPath of conflictedPaths) {
      changes.set(conflictedPath, undefined);
      // If one side has a file where the other one has a directory, Git moves
      // the file to `<path>~<commit>`.
      const path = conflictedPath.replace(/~[0-9a-f]{40}(_\d+)?$/, "");
      const mergedEntries = await this.git.entriesBelow(mergedTree, path);
      for (const name of mergedEntries.keys()) {
        changes.set(name, undefined);
      }
      const baseEntries = await this.git.entriesBelow(newBaseCommit, path);
      for (const [name, entry] of baseEntries) {
        changes.set(name, entry);
      }
    }
    return this.git.changeTree(mergedTree, changes);
  }

  /** Write a commit that can stand for jj's root commit in a merge. */
  private writeEmptyCommit(): Promise<string> {
    return this.git.writeCommit(
      this.git.emptyTree,
      undefined,
      "Empty base for JJ Review",
      new Date(0),
    );
  }

  /** Replace files in the shadow with their version in *source*. */
  private async copyToShadow(
    state: ReviewableState,
    files: readonly ChangedFile[],
    source: Side,
  ): Promise<void> {
    const changes = new Map<string, TreeEntry | undefined>();
    for (const { path, oldPath } of files) {
      for (const name of oldPath === undefined ? [path] : [oldPath, path]) {
        changes.set(name, state.entries.get(name)?.[source]);
      }
    }
    await this.updateShadow(state, changes);
  }

  /** Apply changes to the shadow, as one step for undo. */
  private async updateShadow(
    state: ReviewableState,
    changes: TreeChanges,
  ): Promise<void> {
    checkCollisions(state, changes);
    const { changeId, commitId, baseCommit, shadowCommit, trees } = state;
    const active = await this.jj.activeCommit();
    if (active.commitId !== commitId || active.isDivergent) {
      throw new StaleStateError();
    }

    const tree = await this.git.changeTree(trees.shadow, changes);
    if (tree === trees.shadow) {
      return;
    }
    const newCommit = await this.git.writeCommit(
      tree,
      baseCommit,
      `Reviewed content of ${changeId}`,
      this.now(),
    );
    const updated = await this.git.updateRef(
      shadowRef(changeId),
      newCommit,
      shadowCommit,
    );
    if (!updated) {
      throw new StaleStateError();
    }
    const steps = this.history.get(changeId) ?? [];
    steps.push({ before: shadowCommit, after: newCommit });
    this.history.set(changeId, steps);
  }
}

function shadowRef(changeId: string): string {
  return `${REF_PREFIX}${changeId}`;
}

/**
 * If the new shadow would need a path as both file and directory, throw
 * `PathCollisionError`.
 */
function checkCollisions(state: ReviewableState, changes: TreeChanges): void {
  // Without this check, Git would drop the older entry, so that its removal
  // would count as reviewed.
  const added = new Set<string>();
  const kept = new Set<string>();
  for (const [path, entry] of changes) {
    if (entry) {
      added.add(path);
    }
  }
  // Paths that are the same in all trees can't collide with an added one, so
  // the entries of the state are sufficient.
  for (const [path, { shadow }] of state.entries) {
    if (shadow && !changes.has(path)) {
      kept.add(path);
    }
  }
  // In both loops, the kept path is the colliding one, because the user has to
  // mark or unmark it first.
  for (const path of added) {
    const directory = parentDirectories(path).find((name) => kept.has(name));
    if (directory !== undefined) {
      throw new PathCollisionError(path, directory);
    }
  }
  for (const path of kept) {
    const directory = parentDirectories(path).find((name) => added.has(name));
    if (directory !== undefined) {
      throw new PathCollisionError(directory, path);
    }
  }
}

/** Return `["a", "a/b"]` for the path `a/b/c`. */
function parentDirectories(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
}
