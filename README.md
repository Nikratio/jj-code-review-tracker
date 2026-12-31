# JJ Review

JJ Review is a VS Code extension that tracks which parts of a
[Jujutsu](https://jj-vcs.dev) (jj) changeset you have already reviewed. It is
made for a single developer who reviews changesets in their own jj repository.

## Core Features

Each changeset has its own review state, stored in the local repository as a
"shadow commit". The state survives edits, rebases, switching changesets, and
restarts of VS Code. Editing reviewed code makes only that edit unreviewed. If a
rebase, split, or `jj undo` makes tracking ambiguous, the affected hunk reverts
to unreviewed.

Only the active changeset (`@`) is reviewable. Merge, divergent, and conflicted
changesets are not supported.

### Panel and review diffs

The JJ Review icon in the activity bar opens a panel listing the files changed
in `@`, with a badge showing the number of unreviewed files. Each file has a
checkbox to mark the whole file as reviewed or reset it to unreviewed.

Clicking a file opens a diff between its reviewed state and the working copy,
showing only unreviewed changes. If the file is already fully reviewed, the diff
compares against the parent changeset and its title includes "(all changes)".

Review diffs that are already open follow the active changeset: after `jj edit`,
they show the same files in the new changeset. While `@` can't be reviewed, the
left side keeps its last content, and changes can't be marked.

The right side of the diff is the regular working-copy file, so editing and
language features work as in a normal editor. Standard VS Code diff editor
settings (such as side-by-side or inline view) apply.

### Marking changes as reviewed

In a review diff, Alt+F7 (or the "Mark as reviewed" button in the diff title
bar) marks the hunk under the cursor as reviewed and moves the cursor to the
next unreviewed hunk. Selecting lines before pressing Alt+F7 marks only the
changed lines in the selection.

Before each mark, JJ Review saves the file and takes a jj snapshot. If saving
modifies the file (for example, via a formatter) or the repository state
changed, the mark is refused so unseen changes are not marked as reviewed.

The "Undo last review mark" command reverts the last mark in the active
changeset and can be run repeatedly until the window is closed.

### Navigation

On the right side of a review diff, F12 (Go to Definition), Ctrl+F12 or Cmd+F12
(Go to Implementations), and Shift+F12 (Go to References) stay within the
review. Jumping to another file modified in `@` opens its review diff. Jumping
to an unchanged file opens the regular file, and the same keys still jump back
into review diffs while that tab stays open.

"Go to Type Definition in Review" is available in the editor context menu and
the command palette. The "Open regular file" button in the diff title bar opens
the file in a normal editor at the same position.

### Refresh and cleanup

The panel refreshes automatically on repository changes, file saves, and window
focus, or manually via the refresh button. Edits made outside VS Code appear on
the next refresh, or within a few seconds when running alongside
[Jujutsu Kaizen](https://github.com/keanemind/jjk).

If a jj or Git command takes longer than 60 seconds, JJ Review stops it and
shows an error. The next refresh tries again.

On startup, JJ Review deletes old review state: 30 days after the last mark for
immutable or hidden changesets, and 180 days otherwise. Running `jj util gc`
frees the disk space.

### Requirements

- jj 0.40 or newer, with a Git-backed repository
- Git 2.43 or newer
- VS Code 1.100 or newer

By default, JJ Review runs the `jj` in `$PATH`. To use a different one, set its
path in `jjk.jjPath`, a setting of
[Jujutsu Kaizen](https://github.com/keanemind/jjk) that JJ Review also reads.
The setting works without that extension, but you then have to add it to
`settings.json` by hand. If JJ Review has already found a working jj, reload the
window after you change the setting.

JJ Review runs jj and Git, so it is disabled in untrusted workspaces.

## Building and testing

You need Node.js 22.12 or newer.

```sh
npm install
npm test             # all tests
npm run check-types
npm run lint
npm run format:check
npm run package      # creates a .vsix file
```

The tests run jj and Git in temporary repositories and ignore your own
configuration of both. `npm run test:unit` runs only the tests that don't need
VS Code.

`npm run test:vscode` downloads VS Code and opens a window. To use an installed
VS Code instead, set the environment variable `VSCODE_TEST_EXECUTABLE` to the
path of its executable. On a machine without a display, run the command with
`xvfb-run -a`.

To install the extension, run `code --install-extension` with the `.vsix` file.

## License

JJ Review is free software. You can redistribute it and modify it under the
terms of the [GNU General Public License](LICENSE), version 3 or (at your
option) any later version.

The files in `src/vendor/vscode` are copied from Visual Studio Code and are
under the [MIT license](src/vendor/vscode/LICENSE.txt).
