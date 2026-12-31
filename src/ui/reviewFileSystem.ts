import * as vscode from "vscode";
import type { ReviewableState, Side } from "../review/state";
import { type FileVersion, parseReviewUri, REVIEW_SCHEME } from "./reviewUri";
import type { ReviewSession } from "./session";

/** A file that VS Code has requested. */
interface RequestedFile {
  readonly uri: vscode.Uri;
  readonly version: FileVersion;
  /**
   * The tree and the path of the content. Absent until they are determined for
   * the first time.
   */
  source?: string;
  /** Time of the last change of `source`. */
  modified: number;
}

/**
 * Read-only file system with the file versions of the active changeset.
 *
 * While the active changeset can't be reviewed, the files keep the content of the
 * last reviewable state. If there was no such state yet, reading a file is an
 * error. If a file doesn't exist in a version, that version is empty.
 */
export class ReviewFileSystem implements vscode.FileSystemProvider {
  private readonly filesChanged = new vscode.EventEmitter<
    vscode.FileChangeEvent[]
  >();
  readonly onDidChangeFile = this.filesChanged.event;

  /** All files that were requested so far, by URI. */
  private readonly requestedFiles = new Map<string, RequestedFile>();

  private constructor(private readonly session: ReviewSession) {}

  static register(session: ReviewSession): vscode.Disposable {
    const provider = new ReviewFileSystem(session);
    return vscode.Disposable.from(
      provider.filesChanged,
      vscode.workspace.registerFileSystemProvider(REVIEW_SCHEME, provider, {
        isCaseSensitive: true,
        isReadonly: true,
      }),
      session.onDidChangeState((state) => {
        if (state.reviewable) {
          provider.updateRequestedFiles(state);
        }
      }),
    );
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const file = this.requestedFile(uri);
    // If there is a state, use it without waiting. During a wait, a newer state
    // could change the file. The result would then have the time of the new
    // content, but the size of the old content.
    const state = this.session.lastReviewableState ?? (await this.lastState());
    if (file.source === undefined) {
      updateSource(file, state);
    }
    // The source can change while the content is read. The result must then have
    // the old time, so that VS Code notices the change.
    const { modified } = file;
    const content = await this.readVersion(state, file.version);
    return {
      type: vscode.FileType.File,
      ctime: 0,
      mtime: modified,
      size: content.byteLength,
    };
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const { version } = this.requestedFile(uri);
    return this.readVersion(await this.lastState(), version);
  }

  watch(): vscode.Disposable {
    // Changes are always reported.
    return new vscode.Disposable(() => {});
  }

  readDirectory(): never {
    throw vscode.FileSystemError.NoPermissions();
  }

  createDirectory(): never {
    throw vscode.FileSystemError.NoPermissions();
  }

  writeFile(): never {
    throw vscode.FileSystemError.NoPermissions();
  }

  delete(): never {
    throw vscode.FileSystemError.NoPermissions();
  }

  rename(): never {
    throw vscode.FileSystemError.NoPermissions();
  }

  /** Report the requested files whose content may be different in a new state. */
  private updateRequestedFiles(state: ReviewableState): void {
    // This must be synchronous, so that nothing can request a file of the new
    // state first. Otherwise VS Code could keep content from an older state.
    const changedFiles = [...this.requestedFiles.values()].filter((file) =>
      updateSource(file, state),
    );
    if (changedFiles.length > 0) {
      const type = vscode.FileChangeType.Changed;
      this.filesChanged.fire(changedFiles.map(({ uri }) => ({ type, uri })));
    }
  }

  private requestedFile(uri: vscode.Uri): RequestedFile {
    const key = uri.toString();
    let file = this.requestedFiles.get(key);
    if (!file) {
      const version = parseReviewUri(uri);
      if (!version) {
        throw vscode.FileSystemError.FileNotFound(uri);
      }
      file = { uri, version, modified: 0 };
      this.requestedFiles.set(key, file);
    }
    return file;
  }

  private async lastState(): Promise<ReviewableState> {
    const state = await this.session.waitForReviewableState();
    if (!state) {
      // Any content, even none, could hide changes that the user hasn't reviewed.
      throw vscode.FileSystemError.Unavailable(
        "No changeset that can be reviewed was active since the window was " +
          "opened. Switch to such a changeset to see this diff.",
      );
    }
    return state;
  }

  private async readVersion(
    state: ReviewableState,
    version: FileVersion,
  ): Promise<Uint8Array> {
    const path = pathInVersion(state, version);
    const store = this.session.requireStore();
    const content = await store.readFile(state, version.side, path);
    return content ?? new Uint8Array();
  }
}

/** Change the source of a file. If it is already the same, return false. */
function updateSource(file: RequestedFile, state: ReviewableState): boolean {
  const { version } = file;
  const source = `${state.trees[version.side]}:${pathInVersion(state, version)}`;
  if (file.source === source) {
    return false;
  }
  file.source = source;
  // VS Code reloads a file only if it has a new modification time.
  file.modified = Math.max(Date.now(), file.modified + 1);
  return true;
}

/** Return the path that a file has in one of its versions. */
function pathInVersion(
  state: ReviewableState,
  { side, path }: FileVersion,
): string {
  const file = state.files.find((candidate) => candidate.path === path);
  if (!file || file.status === "conflicted") {
    return path;
  }
  const paths: Record<Side, string | undefined> = {
    base: file.basePath,
    shadow: file.shadowPath,
    changeset: path,
  };
  return paths[side] ?? path;
}
