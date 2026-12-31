import * as vscode from "vscode";
import { StaleStateError } from "../review/errors";
import type { ReviewableState, ReviewState } from "../review/state";
import type { ReviewStore } from "../review/store";

/** A failed attempt to load the review state. */
export interface LoadFailure {
  readonly reviewable: false;
  readonly reason: "error";
  readonly error: unknown;
}

export type SessionState = ReviewState | LoadFailure;

/** Changes the review state, based on a newly loaded state. */
export type StateUpdate<Result> = (
  store: ReviewStore,
  state: ReviewableState,
) => Promise<Result>;

/**
 * The current review state of a jj workspace.
 *
 * All operations run one after the other, so that a slow one can't replace the
 * result of a newer one.
 */
export class ReviewSession implements vscode.Disposable {
  private readonly stateChanged = new vscode.EventEmitter<SessionState>();
  readonly onDidChangeState = this.stateChanged.event;

  private store: ReviewStore | undefined;
  private currentState: SessionState | undefined;
  private lastReviewable: ReviewableState | undefined;

  /** Settles when all operations that were started so far have finished. */
  private queue: Promise<unknown> = Promise.resolve();

  /**
   * @param root Root directory of the jj workspace.
   * @param openStore Opens the store. If this fails, the next operation tries
   * again.
   */
  constructor(
    readonly root: vscode.Uri,
    private readonly openStore: () => Promise<ReviewStore>,
    private readonly log: vscode.LogOutputChannel,
  ) {}

  dispose(): void {
    this.stateChanged.dispose();
  }

  /** The state of the active changeset. Absent until it was loaded once. */
  get state(): SessionState | undefined {
    return this.currentState;
  }

  /**
   * The last state that was reviewable. Absent if there was none yet.
   *
   * This differs from `state` while the active changeset can't be reviewed or
   * its state can't be loaded.
   */
  get lastReviewableState(): ReviewableState | undefined {
    return this.lastReviewable;
  }

  /**
   * Return the last state that was reviewable.
   *
   * If there was none yet, wait for the running operations. If there is still
   * none after that, return `undefined`.
   */
  async waitForReviewableState(): Promise<ReviewableState | undefined> {
    if (!this.lastReviewable) {
      await this.queue;
    }
    return this.lastReviewable;
  }

  /** Return the store. If it isn't open yet, throw an error. */
  requireStore(): ReviewStore {
    if (!this.store) {
      throw new Error("The jj repository isn't open.");
    }
    return this.store;
  }

  /** Return the URI of a file in the working copy. */
  fileUri(path: string): vscode.Uri {
    return vscode.Uri.joinPath(this.root, path);
  }

  /**
   * Load the state again.
   *
   * If this fails, the state becomes a `LoadFailure`.
   *
   * @param options.snapshot True to include changes that jj hasn't recorded yet.
   */
  refresh(options: { snapshot: boolean }): Promise<void> {
    return this.enqueue(() => this.reload(options));
  }

  /**
   * Take a snapshot, load the state, change it, and return the result of the
   * change.
   *
   * If the active changeset isn't the one with the given change ID, or can't be
   * reviewed any more, throw `StaleStateError`.
   */
  update<Result>(
    changeId: string,
    change: StateUpdate<Result>,
  ): Promise<Result> {
    return this.enqueue(async () => {
      try {
        const store = await this.getStore();
        await store.snapshot();
        const state = await store.load();
        if (!state.reviewable || state.changeId !== changeId) {
          throw new StaleStateError();
        }
        return await change(store, state);
      } finally {
        await this.reload({ snapshot: false });
      }
    });
  }

  /**
   * Take back the last mark in a changeset.
   *
   * If there is no mark to take back, return false.
   */
  undo(changeId: string): Promise<boolean> {
    return this.update(changeId, async (store) => {
      const hasMark = store.canUndo(changeId);
      await store.undo(changeId);
      return hasMark;
    });
  }

  private enqueue<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }

  private async getStore(): Promise<ReviewStore> {
    this.store ??= await this.openStore();
    return this.store;
  }

  private async reload(options: { snapshot: boolean }): Promise<void> {
    let state: SessionState;
    try {
      const store = await this.getStore();
      if (options.snapshot) {
        await store.snapshot();
      }
      state = await store.load();
    } catch (error) {
      this.log.error(error as Error);
      state = { reviewable: false, reason: "error", error };
    }
    if (isSameState(state, this.currentState)) {
      return;
    }
    this.currentState = state;
    if (state.reviewable) {
      this.lastReviewable = state;
      this.log.debug(`Loaded ${state.files.length} files of ${state.changeId}`);
    }
    this.stateChanged.fire(state);
  }
}

function isSameState(
  state: SessionState,
  other: SessionState | undefined,
): boolean {
  return (
    state.reviewable &&
    other?.reviewable === true &&
    state.commitId === other.commitId &&
    state.shadowCommit === other.shadowCommit
  );
}
