import { runTests } from "@vscode/test-electron";
import * as fs from "node:fs";
import * as path from "node:path";
import { TestRepo } from "../unit/testRepo";

/** Settings that make the tests predictable and keep VS Code offline. */
const SETTINGS = {
  "chat.disableAIFeatures": true,
  // The layout of diffs must not depend on the size of the window.
  "diffEditor.useInlineViewWhenSpaceIsLimited": false,
  "extensions.autoCheckUpdates": false,
  "telemetry.telemetryLevel": "off",
};

/** Run the tests in a new VS Code window that shows a temporary repository. */
async function main(): Promise<void> {
  const repo = TestRepo.create();
  // This directory is deleted when the process exits.
  const temporaryDirectory = path.dirname(repo.root);
  const [userData, extensions, temporary] = ["user", "ext", "tmp"].map(
    (name) => {
      const directory = path.join(temporaryDirectory, name);
      fs.mkdirSync(directory);
      return directory;
    },
  );
  fs.mkdirSync(path.join(userData, "User"));
  fs.writeFileSync(
    path.join(userData, "User", "settings.json"),
    JSON.stringify(SETTINGS),
  );
  await runTests({
    vscodeExecutablePath: process.env.VSCODE_TEST_EXECUTABLE,
    extensionDevelopmentPath: path.resolve(__dirname, "../../.."),
    extensionTestsPath: path.join(__dirname, "suite.js"),
    extensionTestsEnv: { TMPDIR: temporary },
    launchArgs: [
      repo.root,
      `--user-data-dir=${userData}`,
      `--extensions-dir=${extensions}`,
    ],
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
