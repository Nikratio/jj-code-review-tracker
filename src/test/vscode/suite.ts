import Mocha from "mocha";
import * as fs from "node:fs";
import * as path from "node:path";

/** Run all tests. VS Code calls this function in the extension host. */
export function run(): Promise<void> {
  const mocha = new Mocha({ timeout: 60_000 });
  for (const name of fs.readdirSync(__dirname)) {
    if (name.endsWith(".test.js")) {
      mocha.addFile(path.join(__dirname, name));
    }
  }
  return new Promise((resolve, reject) => {
    mocha.run((failures) => {
      if (failures > 0) {
        reject(new Error(`${failures} tests failed`));
      } else {
        resolve();
      }
    });
  });
}
