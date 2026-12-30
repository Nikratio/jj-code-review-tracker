import * as fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import { operationHeadsDirectory } from "../workspace";
import type { ReviewSession } from "./session";

/** Delay between the first request and the refresh. */
const BUNDLE_MS = 100;

/** Refreshes a session when its repository or the working copy may have changed. */
export class Refresher implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private isFocused = vscode.window.state.focused;

  private isRequested = false;
  private needsSnapshot = false;
  /** Settles when no request is left. Absent if there are no requests. */
  private running: Promise<void> | undefined;

  constructor(
    private readonly session: ReviewSession,
    private readonly log: vscode.LogOutputChannel,
  ) {
    this.watchOperations();
    this.disposables.push(
      vscode.workspace.onDidSaveTextDocument((document) =>
        this.onSave(document.uri),
      ),
      vscode.workspace.onDidSaveNotebookDocument((notebook) =>
        this.onSave(notebook.uri),
      ),
      vscode.window.onDidChangeWindowState(({ focused }) => {
        if (focused && !this.isFocused) {
          void this.request({ snapshot: true });
        }
        this.isFocused = focused;
      }),
    );
  }

  dispose(): void {
    vscode.Disposable.from(...this.disposables).dispose();
  }

  /**
   * Refresh after a short delay. Requests during the delay share one refresh.
   *
   * @param snapshot True to include changes that jj hasn't recorded yet.
   */
  request({ snapshot }: { snapshot: boolean }): Promise<void> {
    this.isRequested = true;
    this.needsSnapshot ||= snapshot;
    this.running ??= this.run();
    return this.running;
  }

  private async run(): Promise<void> {
    while (this.isRequested) {
      await delay(BUNDLE_MS);
      const snapshot = this.needsSnapshot;
      this.isRequested = false;
      this.needsSnapshot = false;
      await this.session.refresh({ snapshot });
    }
    this.running = undefined;
  }

  /** Watch for new jj operations. */
  private watchOperations(): void {
    try {
      const directory = operationHeadsDirectory(this.session.root.fsPath);
      const watcher = fs.watch(directory, () => {
        // jj has already recorded the changes. Another snapshot could create an
        // operation, which would then cause the next refresh.
        void this.request({ snapshot: false });
      });
      watcher.on("error", (error) => this.log.error(error));
      this.disposables.push(new vscode.Disposable(() => watcher.close()));
    } catch (error) {
      this.log.error(error as Error);
    }
  }

  private onSave(uri: vscode.Uri): void {
    const { root } = this.session;
    if (uri.scheme === root.scheme && uri.path.startsWith(`${root.path}/`)) {
      void this.request({ snapshot: true });
    }
  }
}
