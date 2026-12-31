import * as vscode from "vscode";
import { ReviewStore } from "./review/store";
import { ContentChanges } from "./ui/contentChanges";
import { reportErrors } from "./ui/errors";
import { LineMarker } from "./ui/lineMarking";
import { type SymbolKind, SymbolNavigation } from "./ui/navigation";
import { Panel } from "./ui/panel";
import { Refresher } from "./ui/refresher";
import { activeReviewDiff, ReviewDiffs } from "./ui/reviewDiffs";
import { ReviewFileSystem } from "./ui/reviewFileSystem";
import { ReviewSession } from "./ui/session";
import { findWorkspaceRoot } from "./workspace";

const OPEN_COMMAND = "jjReview.open";

/** Access to the user interface, for tests. */
export interface ExtensionApi {
  readonly panel: Panel;
}

/**
 * Start the extension.
 *
 * If no workspace folder is in a jj repository, do nothing and return
 * `undefined`.
 */
export async function activate(
  context: vscode.ExtensionContext,
): Promise<ExtensionApi | undefined> {
  const folders = (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === "file")
    .map((folder) => folder.uri.fsPath);
  const root = findWorkspaceRoot(folders);
  if (root === undefined) {
    return undefined;
  }

  const log = vscode.window.createOutputChannel("JJ Review", { log: true });
  log.info(`Using the jj workspace ${root}`);
  const session = new ReviewSession(
    vscode.Uri.file(root),
    () => openStore(root, log),
    log,
  );
  const firstRefresh = session.refresh({ snapshot: true });
  const contentChanges = new ContentChanges(session, log);
  const diffs = new ReviewDiffs(session, contentChanges, log);
  const marker = new LineMarker(session, diffs, log);
  const navigation = new SymbolNavigation(session, diffs, log);
  const panel = new Panel(
    session,
    contentChanges,
    context.workspaceState,
    OPEN_COMMAND,
    log,
  );
  const refresher = new Refresher(session, log);

  const goTo = (kind: SymbolKind) => () =>
    reportErrors(log, () => navigation.goTo(kind));
  // The commands with an optional URI have a button in the title of a diff. VS Code
  // passes the URI only if the user clicks on the button.
  const commands: Record<string, (...args: never[]) => Promise<void>> = {
    [OPEN_COMMAND]: (path: string) =>
      reportErrors(log, async () => {
        await diffs.refreshReviewedFile(path);
        await diffs.open(path);
      }),
    "jjReview.refresh": () => refresher.request({ snapshot: true }),
    "jjReview.mark": (uri?: vscode.Uri) =>
      reportErrors(log, () => marker.markSelection(uri)),
    "jjReview.goToDefinition": goTo("definition"),
    "jjReview.goToTypeDefinition": goTo("typeDefinition"),
    "jjReview.goToImplementation": goTo("implementation"),
    "jjReview.goToReferences": goTo("reference"),
    "jjReview.openRegularFile": (uri?: vscode.Uri) =>
      reportErrors(log, () => navigation.openRegularFile(uri)),
    "jjReview.undo": () => reportErrors(log, () => undo(session)),
    "jjReview.viewAsTree": () => panel.setOptions({ layout: "tree" }),
    "jjReview.viewAsList": () => panel.setOptions({ layout: "list" }),
    "jjReview.showOnlyUnreviewed": () =>
      panel.setOptions({ onlyUnreviewed: true }),
    "jjReview.showAll": () => panel.setOptions({ onlyUnreviewed: false }),
  };
  context.subscriptions.push(
    log,
    session,
    panel,
    refresher,
    navigation,
    ReviewFileSystem.register(session),
    trackActiveReviewDiff(),
    panel.view.onDidChangeVisibility(({ visible }) => {
      if (visible) {
        void refresher.request({ snapshot: true });
      }
    }),
    ...Object.entries(commands).map(([name, handler]) =>
      vscode.commands.registerCommand(name, handler),
    ),
  );
  await vscode.commands.executeCommand("setContext", "jjReview.enabled", true);
  await firstRefresh;
  return { panel };
}

/** Open the review store and delete state that is no longer needed. */
async function openStore(
  root: string,
  log: vscode.LogOutputChannel,
): Promise<ReviewStore> {
  const store = await ReviewStore.open(root, {
    jjPath: configuredJjPath(root),
    logger: log,
  });
  try {
    await store.cleanUp();
  } catch (error) {
    log.error(error as Error);
  }
  return store;
}

/**
 * Return the path of jj from the settings that apply to the directory *root*.
 *
 * If the path is unset or empty, return `undefined`.
 */
function configuredJjPath(root: string): string | undefined {
  // Read the setting of the extension Jujutsu Kaizen instead of defining our
  // own, so that users have to configure the path only once. VS Code returns the
  // value from settings.json even if that extension isn't installed.
  const settings = vscode.workspace.getConfiguration(
    "jjk",
    vscode.Uri.file(root),
  );
  return settings.get<string | null>("jjPath") || undefined;
}

/** Set a context key while the active tab is a review diff. */
function trackActiveReviewDiff(): vscode.Disposable {
  const update = () =>
    void vscode.commands.executeCommand(
      "setContext",
      "jjReview.isReviewDiff",
      activeReviewDiff() !== undefined,
    );
  update();
  const { tabGroups } = vscode.window;
  return vscode.Disposable.from(
    tabGroups.onDidChangeTabs(update),
    tabGroups.onDidChangeTabGroups(update),
  );
}

async function undo(session: ReviewSession): Promise<void> {
  const { state } = session;
  if (!state?.reviewable) {
    throw new Error("The active changeset can't be reviewed.");
  }
  if (!(await session.undo(state.changeId))) {
    void vscode.window.showInformationMessage(
      "There is no review mark to undo in this changeset.",
    );
  }
}
