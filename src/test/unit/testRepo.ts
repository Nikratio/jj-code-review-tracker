import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ReviewStore, type StoreOptions } from "../../review/store";
import type {
  ChangedFile,
  ReviewableState,
  ReviewFile,
  Side,
} from "../../review/state";

const JJ_CONFIG = `
[user]
name = "Test User"
email = "test@example.com"

[signing]
behavior = "drop"

[revset-aliases]
"trunk()" = "coalesce(present(main), root())"
`;

const temporaryDirectory = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "jj-review-test-")),
);
process.on("exit", () =>
  fs.rmSync(temporaryDirectory, { recursive: true, force: true }),
);

// Child processes inherit these variables, which keeps the developer's own
// configuration of jj and Git out of the tests.
process.env.JJ_CONFIG = path.join(temporaryDirectory, "jj.toml");
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_SYSTEM = "/dev/null";
fs.writeFileSync(process.env.JJ_CONFIG, JJ_CONFIG);

/** A jj working copy in a temporary directory. */
export class TestRepo {
  private constructor(readonly root: string) {}

  static create(options: { colocate?: boolean } = {}): TestRepo {
    const root = fs.mkdtempSync(path.join(temporaryDirectory, "repo-"));
    const repo = new TestRepo(root);
    repo.jj("git", "init", options.colocate ? "--colocate" : "--no-colocate");
    return repo;
  }

  /** Return the existing repository in the directory *root*. */
  static at(root: string): TestRepo {
    return new TestRepo(root);
  }

  /** Add a second jj workspace that shares this repository. */
  addWorkspace(): TestRepo {
    const root = `${this.root}-secondary`;
    this.jj("workspace", "add", root);
    return new TestRepo(root);
  }

  jj(...args: string[]): string {
    return this.run("jj", ["--no-pager", "--color", "never", ...args]);
  }

  git(...args: string[]): string {
    const gitDirectory = this.jj("git", "root");
    return this.run("git", [`--git-dir=${gitDirectory}`, ...args]);
  }

  private run(command: string, args: string[]): string {
    return execFileSync(command, args, {
      cwd: this.root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }

  /** Write files. A content of `undefined` deletes the file. */
  write(files: Record<string, string | Uint8Array | undefined>): void {
    for (const [name, content] of Object.entries(files)) {
      const file = this.path(name);
      if (content === undefined) {
        fs.rmSync(file);
      } else {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
      }
    }
  }

  path(name: string): string {
    return path.join(this.root, name);
  }

  /** Return the change ID of a revision. */
  changeId(revset = "@"): string {
    return this.jj("log", "--no-graph", "-r", revset, "-T", "change_id");
  }

  /** Return the ID of the latest jj operation. */
  operationId(): string {
    return this.jj("op", "log", "--no-graph", "-n1", "-T", "id");
  }

  /** Return the names of all refs that store review state. */
  shadowRefs(): string[] {
    const refs = this.git("for-each-ref", "--format=%(refname)", "refs/");
    return refs.split("\n").filter((ref) => ref.startsWith("refs/jj-review/"));
  }
}

/** A review store with shortcuts that refer to files by their path. */
export class Reviewer {
  private constructor(readonly store: ReviewStore) {}

  static async open(
    repo: TestRepo,
    options: StoreOptions = {},
  ): Promise<Reviewer> {
    return new Reviewer(await ReviewStore.open(repo.root, options));
  }

  /**
   * Take a snapshot and load the state.
   *
   * If the state isn't reviewable, throw an error.
   */
  async load(): Promise<ReviewableState> {
    await this.store.snapshot();
    const state = await this.store.load();
    if (!state.reviewable) {
      throw new Error(`not reviewable: ${state.reason}`);
    }
    return state;
  }

  /** Return the status of every listed file. */
  async statuses(): Promise<Record<string, ReviewFile["status"]>> {
    const { files } = await this.load();
    return Object.fromEntries(files.map((file) => [file.path, file.status]));
  }

  /**
   * Mark files as reviewed.
   *
   * If no paths are given, mark all files without conflicts.
   */
  async mark(...paths: string[]): Promise<void> {
    const state = await this.load();
    await this.store.markFiles(state, changedFiles(state, paths));
  }

  async unmark(...paths: string[]): Promise<void> {
    const state = await this.load();
    await this.store.unmarkFiles(state, changedFiles(state, paths));
  }

  async undo(): Promise<void> {
    await this.store.undo((await this.load()).changeId);
  }

  async read(side: Side, path: string): Promise<string | undefined> {
    const content = await this.store.readFile(await this.load(), side, path);
    return content?.toString();
  }
}

/**
 * Return the files with the given paths.
 *
 * If no paths are given, return all files without conflicts.
 */
export function changedFiles(
  state: ReviewableState,
  paths: readonly string[] = [],
): ChangedFile[] {
  const files = state.files.filter((file) => file.status !== "conflicted");
  if (paths.length === 0) {
    return files;
  }
  return paths.map((path) => {
    const file = files.find((candidate) => candidate.path === path);
    if (!file) {
      throw new Error(`"${path}" is not a changed file`);
    }
    return file;
  });
}
