import * as vscode from "vscode";

/**
 * Run an action that the user has started.
 *
 * If it fails, log the error and show it to the user.
 */
export async function reportErrors(
  log: vscode.LogOutputChannel,
  action: () => Promise<void>,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    log.error(error as Error);
    const showLog = "Show Log";
    void vscode.window
      .showErrorMessage(`JJ Review: ${shortMessage(error)}`, showLog)
      .then((choice) => {
        if (choice === showLog) {
          log.show();
        }
      });
  }
}

/** Return the first line of an error message. */
export function shortMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n", 1)[0];
}
