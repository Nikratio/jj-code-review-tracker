import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Logger, run, type RunOptions, type RunResult } from "./process";
import type { TreeEntry } from "./state";

/** Object ID that stands for "no object". */
const NO_OBJECT = "0".repeat(40);

/** Mode of an entry that doesn't exist. */
const NO_MODE = "000000";

const IDENTITY = { name: "jj-review", email: "jj-review@localhost" };

/** Variables that would make Git use another repository or index. */
const LOCATION_VARIABLES = [
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NAMESPACE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
];

/** User configuration that would change results or run other programs. */
const CONFIG_OVERRIDES = [
  "core.hooksPath=/dev/null",
  "commit.gpgSign=false",
  // jj doesn't detect renames when it merges, and the results must agree.
  "merge.renames=false",
  // jj doesn't use the merge drivers that Git attributes can select.
  "core.attributesFile=/dev/null",
  // This would change line endings during a merge.
  "merge.renormalize=false",
  // Reflogs would keep superseded shadows from being garbage collected.
  "core.logAllRefUpdates=false",
];

/** The two versions of a path that differs between two trees. */
export interface PathDiff {
  readonly old?: TreeEntry;
  readonly new?: TreeEntry;
}

export interface TreeDiff {
  /** All paths that differ. A renamed file has two of them. */
  readonly paths: ReadonlyMap<string, PathDiff>;
  /** The old path of each renamed file, by its new path. */
  readonly renames: ReadonlyMap<string, string>;
}

export interface ShadowCommit {
  readonly commitId: string;
  readonly tree: string;
  /** Absent if the shadow is based on jj's root commit. */
  readonly parent?: string;
}

export interface RefInfo {
  readonly name: string;
  readonly commitId: string;
  readonly committed: Date;
}

export interface MergeResult {
  readonly tree: string;
  /** Paths for which the merge didn't produce a usable result. */
  readonly conflictedPaths: readonly string[];
}

/** Changes to apply to a tree, by path. An `undefined` entry removes the path. */
export type TreeChanges = ReadonlyMap<string, TreeEntry | undefined>;

type GitRunOptions = Pick<RunOptions, "env" | "input" | "successCodes">;

/**
 * Low-level access to a Git repository.
 *
 * The methods don't read or write the repository's own index or working copy.
 */
export class Git {
  private constructor(
    private readonly directory: string,
    /** Object ID of the tree without entries. */
    readonly emptyTree: string,
    private readonly logger?: Logger,
  ) {}

  /** @param directory The directory that Git calls `GIT_DIR`. */
  static async open(directory: string, logger?: Logger): Promise<Git> {
    const withoutEmptyTree = new Git(directory, "", logger);
    // The standard input is empty, so this writes a tree without entries.
    const emptyTree = await withoutEmptyTree.read([
      "hash-object",
      "-t",
      "tree",
      "-w",
      "--stdin",
    ]);
    return new Git(directory, emptyTree, logger);
  }

  version(): Promise<string> {
    return this.read(["--version"]);
  }

  /** Return the tree of a commit. */
  commitTree(commitId: string): Promise<string> {
    return this.read(["rev-parse", "--verify", `${commitId}^{tree}`]);
  }

  /**
   * Return a tree with the clean files of a commit that jj has stored with
   * conflicts.
   *
   * The entries of conflicted files are those of one side of the conflict.
   */
  async conflictedCommitTree(commitId: string): Promise<string> {
    const commit = await this.read(["cat-file", "commit", commitId]);
    const [headers] = commit.split("\n\n", 1);
    const tree = /^jj:trees ([0-9a-f]+)/m.exec(headers)?.[1];
    if (!tree) {
      throw new Error(`Commit ${commitId} has no jj:trees header`);
    }
    return tree;
  }

  /** Compare two trees with rename detection, ignoring *excludedPaths*. */
  async diffTrees(
    oldTree: string,
    newTree: string,
    excludedPaths: readonly string[] = [],
  ): Promise<TreeDiff> {
    const { stdout } = await this.run([
      "diff-tree",
      "-r",
      "-z",
      "--raw",
      "--no-abbrev",
      "--find-renames",
      "--ignore-submodules=none",
      oldTree,
      newTree,
      "--",
      ...excludedPaths.map((path) => `:(top,exclude,literal)${path}`),
    ]);
    return parseRawDiff(stdout.toString());
  }

  /** Return the entry of a file or symlink. */
  async entry(tree: string, path: string): Promise<TreeEntry | undefined> {
    const entries = await this.entriesBelow(tree, path);
    return entries.get(path);
  }

  /** Return the entry of a file, or of all files below a directory. */
  async entriesBelow(
    tree: string,
    path: string,
  ): Promise<Map<string, TreeEntry>> {
    const { stdout } = await this.run([
      "--literal-pathspecs",
      "ls-tree",
      "-r",
      "-z",
      tree,
      "--",
      path,
    ]);
    return new Map(
      nulTerminated(stdout.toString()).map((line) => {
        const [info, name] = splitOnce(line, "\t");
        const [mode, , oid] = info.split(" ");
        return [name, { mode, oid }];
      }),
    );
  }

  async readBlob(oid: string): Promise<Buffer> {
    const { stdout } = await this.run(["cat-file", "blob", oid]);
    return stdout;
  }

  /** Write a blob and return its ID. */
  writeBlob(content: Uint8Array): Promise<string> {
    return this.read(["hash-object", "-w", "--stdin"], { input: content });
  }

  /** Write a copy of *tree* with *changes* applied and return its ID. */
  async changeTree(tree: string, changes: TreeChanges): Promise<string> {
    const directory = await fs.mkdtemp(join(tmpdir(), "jj-review-"));
    try {
      const env = { GIT_INDEX_FILE: join(directory, "index") };
      await this.run(["read-tree", tree], { env });
      // If Git adds `a/b`, it drops the entry `a`, and the other way round. All
      // removals therefore have to come before the additions.
      const removals: string[] = [];
      const additions: string[] = [];
      for (const [path, entry] of changes) {
        if (entry) {
          additions.push(`${entry.mode} ${entry.oid}\t${path}\0`);
        } else {
          removals.push(`0 ${NO_OBJECT}\t${path}\0`);
        }
      }
      const input = [...removals, ...additions].join("");
      await this.run(["update-index", "-z", "--index-info"], { env, input });
      return await this.read(["write-tree"], { env });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  /**
   * Merge the changes between *base* and *theirs* into *ours* and return the
   * new tree.
   *
   * If hunks collide, use the version in *ours*.
   */
  async mergeInFavorOfOurs(
    base: string,
    ours: string,
    theirs: string,
  ): Promise<MergeResult> {
    const { stdout } = await this.run(
      [
        // Ignore .gitattributes files, for the same reason as the user's own
        // attributes file.
        `--attr-source=${this.emptyTree}`,
        "merge-tree",
        "--write-tree",
        "-z",
        "--name-only",
        "--no-messages",
        "-X",
        "ours",
        `--merge-base=${base}`,
        ours,
        theirs,
      ],
      { successCodes: [0, 1] },
    );
    const [tree, ...conflictedPaths] = nulTerminated(stdout.toString());
    return { tree, conflictedPaths };
  }

  /** Write a commit and return its ID. */
  writeCommit(
    tree: string,
    parent: string | undefined,
    message: string,
    time: Date,
  ): Promise<string> {
    const date = `@${Math.floor(time.getTime() / 1000)} +0000`;
    return this.read(
      ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message],
      {
        env: {
          GIT_AUTHOR_NAME: IDENTITY.name,
          GIT_AUTHOR_EMAIL: IDENTITY.email,
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_NAME: IDENTITY.name,
          GIT_COMMITTER_EMAIL: IDENTITY.email,
          GIT_COMMITTER_DATE: date,
        },
      },
    );
  }

  /** Return the shadow commit that a ref points to. */
  async readShadow(ref: string): Promise<ShadowCommit | undefined> {
    const output = await this.read([
      "for-each-ref",
      "--format=%(objectname) %(tree) %(parent)",
      ref,
    ]);
    if (!output) {
      return undefined;
    }
    const [commitId, tree, parent] = output.split(" ");
    return { commitId, tree, parent: parent || undefined };
  }

  async listRefs(prefix: string): Promise<RefInfo[]> {
    const output = await this.read([
      "for-each-ref",
      "--format=%(refname) %(objectname) %(committerdate:unix)",
      prefix,
    ]);
    return output
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => {
        const [name, commitId, seconds] = line.split(" ");
        return { name, commitId, committed: new Date(Number(seconds) * 1000) };
      });
  }

  /**
   * Change a ref from *oldCommit* to *newCommit*.
   *
   * A commit of `undefined` stands for a ref that doesn't exist. If the ref has
   * a different value than *oldCommit*, leave it unchanged and return false.
   */
  async updateRef(
    ref: string,
    newCommit: string | undefined,
    oldCommit: string | undefined,
  ): Promise<boolean> {
    try {
      await this.run([
        "update-ref",
        ref,
        newCommit ?? NO_OBJECT,
        oldCommit ?? NO_OBJECT,
      ]);
      return true;
    } catch (error) {
      // Git's exit code is the same for a changed ref and for other failures.
      const current = await this.readShadow(ref);
      if (current?.commitId !== oldCommit) {
        return false;
      }
      throw error;
    }
  }

  /** Run a command and return its output without trailing whitespace. */
  private async read(
    args: readonly string[],
    options?: GitRunOptions,
  ): Promise<string> {
    const { stdout } = await this.run(args, options);
    return stdout.toString().trimEnd();
  }

  private run(
    args: readonly string[],
    options: GitRunOptions = {},
  ): Promise<RunResult> {
    const env = { ...process.env };
    for (const name of LOCATION_VARIABLES) {
      delete env[name];
    }
    return run(
      "git",
      [
        `--git-dir=${this.directory}`,
        ...CONFIG_OVERRIDES.flatMap((setting) => ["-c", setting]),
        ...args,
      ],
      {
        ...options,
        // Paths are relative to the root of the tree only if Git doesn't run in
        // a subdirectory of a working copy.
        cwd: this.directory,
        logger: this.logger,
        env: { ...env, ...options.env },
      },
    );
  }
}

/** Split a list in which every item ends with a NUL character. */
function nulTerminated(output: string): string[] {
  return output.split("\0").slice(0, -1);
}

function splitOnce(text: string, separator: string): [string, string] {
  const index = text.indexOf(separator);
  return [text.slice(0, index), text.slice(index + separator.length)];
}

function treeEntry(mode: string, oid: string): TreeEntry | undefined {
  return mode === NO_MODE ? undefined : { mode, oid };
}

/** Parse the output of `git diff-tree -r -z --raw`. */
function parseRawDiff(output: string): TreeDiff {
  const paths = new Map<string, PathDiff>();
  const renames = new Map<string, string>();
  const fields = nulTerminated(output).values();

  for (const info of fields) {
    const [oldMode, newMode, oldOid, newOid, status] = info.slice(1).split(" ");
    const oldEntry = treeEntry(oldMode, oldOid);
    const newEntry = treeEntry(newMode, newOid);
    const path = fields.next().value as string;
    if (status.startsWith("R")) {
      const newPath = fields.next().value as string;
      paths.set(path, { old: oldEntry });
      paths.set(newPath, { new: newEntry });
      renames.set(newPath, path);
    } else {
      paths.set(path, { old: oldEntry, new: newEntry });
    }
  }
  return { paths, renames };
}
