# JJ Review

JJ Review is a VS Code extension that tracks which parts of a
[Jujutsu](https://jj-vcs.dev) (jj) changeset you have already reviewed. It is
made for a single developer who reviews changesets, often written by coding
agents, in their own jj repository. If an agent changes the code after you
reviewed it, you see only the new changes.

## Core Features

### Review state

- Each changeset has its own review state. When you switch to another changeset
  and back, the state is still there.
- The state survives edits, rebases, and restarts of VS Code. An edit to
  reviewed code makes only that edit unreviewed.
- Nothing counts as reviewed unless you marked it. If JJ Review can't be sure,
  it shows a change as unreviewed.
- If a reviewed change is reverted, the reversal shows up as unreviewed, even if
  the file no longer differs from the parent. This way you notice when an agent
  undoes work that you have reviewed. If the same change comes back in the same
  changeset, it counts as reviewed.
- If a rebase changes lines that you have reviewed, the affected hunks become
  unreviewed, and the other hunks in the file stay reviewed. If you undo the
  rebase with `jj undo`, all earlier marks are back.
- After `jj split`, the first part keeps the review state. The second part gets
  a new change ID and starts unreviewed.
- Marks don't appear in `jj log` or `jj op log`, and `jj undo` doesn't affect
  them. They are stored in your local repository only.

You can review only the active changeset (`@`). The panel shows a message
instead of files if the active changeset:

- is a merge,
- is divergent (several visible commits have the same change ID),
- or has a parent with conflicts.

If the active changeset itself has conflicts, you can review all files except
the conflicted ones.

### Panel

JJ Review has its own icon in the activity bar. A badge on the icon shows the
number of unreviewed files, including conflicted ones. The panel contains the
files that the changeset changes, as a tree or as a list, and can hide the
reviewed ones. If the workspace has several folders, the panel shows the first
one that is in a jj repository.

- The checkbox of a file marks the whole file as reviewed, or resets it to
  unreviewed. In the tree, the checkbox of a folder applies to all listed files
  below it, except for conflicted ones. Reviewed files are included even if the
  panel hides them.
- A renamed file is one entry with its old and new path.
- A conflicted file has a conflict icon and no checkbox. A click opens the
  regular file with its conflict markers.
- Some changes are invisible in the diff editor. If a file has only such
  changes, its entry has a label, for example "whitespace changes only", "mode
  change only", "rename only", or "line ending or encoding change only". When
  you open the file, a message offers to mark it as reviewed.

### Review diffs

A click on a file opens a diff between the reviewed content and the working
copy, so it contains only unreviewed changes. If the file is fully reviewed, the
diff is against the parent, and its title contains "(reviewed)". The title
doesn't change while the diff is open. To find out if the file was edited after
you opened the diff, look at the panel.

The right side is the regular file. You can edit it, and all language features
work. If the file is deleted, the right side is empty. If the file is a symbolic
link, the right side is read-only and shows the path to which the link points.
The view options of VS Code's diff editor (side by side or inline) and its
settings apply as in any other diff.

If you switch to another changeset, the left side of an open diff still shows
the content from the diff's own changeset. After a restart of VS Code, such a
diff shows an error until you switch back to its changeset and press "Try
Again".

### Marking changes as reviewed

- Alt+F7 in a review diff marks the hunk under the cursor. For deleted lines, the
  cursor can be on a line next to the deletion. The button "Mark as reviewed" in
  the title of the diff does the same.
- If you select lines first, Alt+F7 marks only the changed lines in the
  selection. If a hunk replaces lines with the same number of new lines, each
  new line is marked together with the line that it replaces. In other hunks,
  all removed lines are marked together with the selected new lines.
- On the left side, you can select removed lines. If the hunk has the same number
  of removed and new lines, each one is marked together with its replacement.
  Otherwise only the removed lines are marked, and the new lines stay
  unreviewed. To mark only some lines of a pure deletion, use the side-by-side
  view, because the inline view doesn't let you select removed lines.
- After a mark, the cursor moves down to the next unreviewed hunk, on the right
  side of the diff. If there is none, the cursor stays where it is.
- By default, VS Code hides changes of leading and trailing whitespace in diffs.
  Hidden whitespace changes stay unreviewed. If a file has no other changes
  left, JJ Review offers to show them or to mark the file as reviewed.
- Binary files, symbolic links, and files in UTF-16 can only be marked as a
  whole. The same applies if VS Code reaches its time limit for computing the
  diff (the setting `diffEditor.maxComputationTime`).
- If the title of a diff contains "(reviewed)", Alt+F7 shows a message and marks
  nothing.

Before each mark, JJ Review saves the file and takes a jj snapshot. It then
refuses the mark and shows a message if:

- another changeset became active, or the review state was changed in another
  window,
- the file has conflicts,
- saving changed the text, for example because of a formatter (press Alt+F7
  again after you have looked at the result),
- or the snapshot differs from the text in the editor.

The last two checks apply only to hunks and selections. If you mark a whole
file, you mark the content that it has at that moment, including edits that you
haven't seen.

"Undo last review mark" takes back the last mark in the active changeset. You
can use it repeatedly, until you close the window.

### Navigation

On the right side of a review diff, F12 (Go to Definition), Ctrl+F12 or Cmd+F12
(Go to Implementations), and Shift+F12 (Go to References) stay in the review:

- If the target is in the same file, the cursor moves there.
- If the target is in another file that the changeset changes, that file opens as
  if you had clicked on it in the panel, usually as a diff.
- Otherwise the regular file opens. The keys work the same way there until you
  close the tab, so the next jump can lead back into a review diff.

If there are several targets, you select one from a list that shows the file,
the line number, and the code of each target.

"Go to Type Definition in Review" has no key by default. It is in the context
menu of the editor and in the command palette. The command palette also contains
the other commands.

In files that you open in another way, the keys have their usual function. The
same applies to the left side of a review diff. If the target is in another
file, Ctrl+click and VS Code's own entries in the context menu always open the
regular file.

Back and Forward work as in the rest of VS Code: they return to the exact
position, but skip diffs that you have closed. Therefore, a jump from a review
diff keeps that diff open, even if it was a preview.

The button "Open regular file" in the title of a review diff opens the file in a
normal editor at the same position. Diffs of deleted files and of symbolic links
don't have this button. If VS Code's Git extension has an open repository, its
own button "Open File" does the same and replaces this one.

### Refresh

The panel refreshes when a jj command changes the repository, when you save a
file, when the VS Code window gets the focus, when the panel becomes visible,
when you open the diff of a reviewed file, and when you press the refresh
button.

JJ Review doesn't watch for edits by other programs, so edits by a coding agent
show up at the next refresh. If you also run the
[Jujutsu Kaizen](https://github.com/keanemind/jjk) extension, they show up
within a few seconds, because that extension regularly takes a jj snapshot. A
mark is always based on a new snapshot.

### Cleanup

When JJ Review starts, it deletes review state that you no longer need. If a
changeset is no longer visible or has become immutable, its state is deleted 30
days after the last mark. By default, jj makes a changeset immutable when it is
merged into the main branch (`trunk()`), tagged, or exists only on a remote. In
all other cases, the state is deleted 180 days after the last mark. `jj util gc`
then frees the disk space.

### Requirements

- jj 0.40 or newer, with a Git-backed repository
- Git 2.43 or newer
- VS Code 1.100 or newer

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
