/** The mode and object ID of a file in a Git tree. */
export interface TreeEntry {
  readonly mode: string;
  readonly oid: string;
}

/**
 * The three versions of a changeset's content.
 *
 * `base` is the parent, `changeset` the changeset itself, and `shadow` the
 * content that the user has reviewed.
 */
export type Side = "base" | "shadow" | "changeset";

/** The entries of one path. A side where the path doesn't exist is absent. */
export type PathEntries = Readonly<Partial<Record<Side, TreeEntry>>>;

/** The properties of a file that can have unreviewed changes. */
export type FileAspect = "content" | "mode" | "name";

/** A file with changes that can be marked as reviewed. */
export interface ChangedFile {
  /** Path in the changeset. If the file is deleted, its last known path. */
  readonly path: string;
  /** Previous path of a renamed file. */
  readonly oldPath?: string;
  /**
   * The change relative to the base. If the file is the same in the base and
   * the changeset, this is the change relative to the shadow.
   */
  readonly change: "added" | "modified" | "deleted" | "renamed";
  readonly status: "unreviewed" | "reviewed";
  /** Empty if the file is reviewed. */
  readonly unreviewedAspects: readonly FileAspect[];
  /** Path of the file in the base. Absent if it doesn't exist there. */
  readonly basePath?: string;
  /** Path of the file in the shadow. Absent if it doesn't exist there. */
  readonly shadowPath?: string;
}

/** A file with unresolved conflicts, which can't be marked. */
export interface ConflictedFile {
  readonly path: string;
  readonly status: "conflicted";
}

export type ReviewFile = ChangedFile | ConflictedFile;

/** The review state of the active changeset at one point in time. */
export interface ReviewableState {
  readonly reviewable: true;
  readonly changeId: string;
  readonly commitId: string;
  /** Commit ID of the parent. Absent if the parent is jj's root commit. */
  readonly baseCommit?: string;
  /** The stored shadow commit. Absent if nothing was marked yet. */
  readonly shadowCommit?: string;
  /**
   * The Git trees to compare. After a rebase, the shadow's tree differs from
   * the tree of `shadowCommit`.
   */
  readonly trees: Readonly<Record<Side, string>>;
  /** All changed files, sorted by path. */
  readonly files: readonly ReviewFile[];
  /** The entries of all paths that differ between any two of the trees. */
  readonly entries: ReadonlyMap<string, PathEntries>;
}

/** An active changeset that can't be reviewed. */
export interface NotReviewableState {
  readonly reviewable: false;
  readonly changeId: string;
  readonly reason: "merge" | "divergent" | "conflictedParent";
}

export type ReviewState = ReviewableState | NotReviewableState;
