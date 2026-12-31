import { type Logger, run } from "./process";

export interface ParentInfo {
  readonly commitId: string;
  readonly isRoot: boolean;
  readonly hasConflict: boolean;
}

/** The commit at `@`. */
export interface ActiveCommit {
  readonly changeId: string;
  readonly commitId: string;
  readonly isDivergent: boolean;
  readonly hasConflict: boolean;
  readonly conflictedPaths: readonly string[];
  readonly parents: readonly ParentInfo[];
}

/** Return a template that renders a JSON object with the given properties. */
function jsonObject(properties: Readonly<Record<string, string>>): string {
  const members = Object.entries(properties).map(
    ([name, value]) => `'"${name}":' ++ ${value}`,
  );
  return `'{' ++ ${members.join(` ++ ',' ++ `)} ++ '}'`;
}

/**
 * Return a template that renders a list as a JSON array.
 *
 * @param element Template for one element, with `item` as the element's name.
 */
function jsonList(list: string, element: string): string {
  return `'[' ++ ${list}.map(|item| ${element}).join(',') ++ ']'`;
}

const ACTIVE_COMMIT_TEMPLATE = jsonObject({
  changeId: "json(change_id)",
  commitId: "json(commit_id)",
  isDivergent: "json(divergent)",
  hasConflict: "json(conflict)",
  conflictedPaths: jsonList("conflicted_files", "json(item.path())"),
  parents: jsonList(
    "parents",
    jsonObject({
      commitId: "json(item.commit_id())",
      isRoot: "json(item.root())",
      hasConflict: "json(item.conflict())",
    }),
  ),
});

/** Runs jj in one workspace. */
export class Jj {
  /** @param program Name or path of the jj program. */
  constructor(
    private readonly program: string,
    private readonly directory: string,
    private readonly logger?: Logger,
  ) {}

  /** Record the content of the working copy in the commit at `@`. */
  async snapshot(): Promise<void> {
    await this.run("util", "snapshot");
  }

  version(): Promise<string> {
    return this.read("--version");
  }

  workspaceRoot(): Promise<string> {
    return this.read("workspace", "root");
  }

  /** Return the directory of the Git repository that stores jj's commits. */
  gitDirectory(): Promise<string> {
    return this.read("git", "root");
  }

  async activeCommit(): Promise<ActiveCommit> {
    const json = await this.log("@", ACTIVE_COMMIT_TEMPLATE);
    return JSON.parse(json) as ActiveCommit;
  }

  /** Return the change IDs of all visible commits that aren't immutable. */
  async mutableChangeIds(): Promise<Set<string>> {
    const output = await this.log("mutable()", 'change_id ++ "\\n"');
    return new Set(output.split("\n"));
  }

  private log(revset: string, template: string): Promise<string> {
    return this.read("log", "--no-graph", "-r", revset, "-T", template);
  }

  /** Run a command without taking a snapshot. */
  private read(...args: string[]): Promise<string> {
    return this.run("--ignore-working-copy", ...args);
  }

  private async run(...args: string[]): Promise<string> {
    const { stdout } = await run(
      this.program,
      [
        "--no-pager",
        "--color",
        "never",
        // Word wrap would insert line breaks into the output of templates.
        "--config",
        "ui.log-word-wrap=false",
        ...args,
      ],
      { cwd: this.directory, logger: this.logger },
    );
    // Remove only the line break, because directory names can end in a space.
    return stdout.toString().replace(/\r?\n$/, "");
  }
}
