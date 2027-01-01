# Remote Sync

Remote Sync is an Obsidian plugin for reviewing and synchronizing files between a vault folder and Google Drive. You choose what to apply; changes are not synchronized automatically.

## Install

Remote Sync requires Obsidian 1.8.7 or later. Copy `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/obsidian-remote-sync/`, then enable Remote Sync under **Settings → Community plugins**.

To build from source, use Node.js 22.12 or later and npm:

```sh
npm install
npm run build
```

The installable files are placed in `obsidian-remote-sync/`. Reload the plugin after updating them.

## Connect Google Drive

1. Create a Google Cloud project and enable the Google Drive API.
2. Configure the OAuth consent screen, add your Google account as a test user if applicable, and add the `https://www.googleapis.com/auth/drive` scope.
3. Create a **Desktop app** OAuth client. In Remote Sync settings, connect your Google account with its client ID and secret, and follow the consent prompts. Choose a passphrase to encrypt the credentials on your device.
4. Add a remote and select a Drive folder. You can save multiple accounts and remotes, and select one for each sync.

The plugin requests full Drive access to discover existing files, even though sync actions target the selected folder. Shared drives are not supported. Start with a disposable vault and folder while you learn the workflow.

On Android, use the encrypted credential export from a connected desktop installation and import it in the plugin settings. Transfer the export securely and communicate its passphrase separately. Keep private plugin data out of other sync services and backups accessible to others.

## Sync files

1. In settings, add or select a local vault folder. Enter `./` to select the whole vault. The default is `materials/`.
2. Select a remote, then open **Remote Sync: Review Status** from the command palette or the ribbon.
3. Scan and expand folders in **Review Status** to inspect their changes. Filter by change type and by **Local** or **Remote**. Choose an action for a compatible folder, group, or individual file, or choose **Skip** to leave it alone. **Apply Suggestions** fills in unambiguous suggestions for files matching the current filters, including collapsed groups. Conflicts, deletions, and other ambiguous changes require an explicit choice.
4. Apply the selected actions and review the confirmation. Use **History** to inspect results and scan again for remaining changes.

Each local-folder and remote combination has its own sync baseline. Changes in one pairing may appear in another pairing that uses the same local folder. Switching folders or remotes requires a fresh review.

In settings, **Ignored files and folders** accepts one vault-relative rule per line. Folder rules include descendants; `*` matches names and `**` matches nested paths. Ignored items are omitted from review, without deleting the files or their existing history.

## Things to know

- Trash actions use recoverable local or Google Drive trash; review deletion choices carefully.
- Transfers can run concurrently. Lower the simultaneous-transfer setting for large files or memory-constrained devices: files are buffered in memory.
- The plugin stores encrypted Google Drive credentials, encrypted GitHub remote tokens and device-specific sync state locally. GitHub tokens are encrypted in the credential bundle with the same passphrase and are not included in credential exports. Use the export/import workflow to move Google credentials between devices; do not copy private state between installations.
- External edits or interruptions can occur during a sync. Review any reported failure or unresolved operation and scan again before retrying.

## Git version control

Open **Remote Sync: Git** from the command palette. Desktop uses installed Git on your system PATH. Android uses an in-app Git library that reads and writes standard Git history. Remote operations in both use a private GitHub repository over HTTPS. Enter a GitHub username and personal access token with repository contents read/write access when adding a remote or first connecting to one. Remote Git operations require unlocking your Remote Sync credential bundle; if you do not have one yet, the plugin asks you to create an encryption passphrase. The token is saved encrypted per remote in the credential bundle and reused for Fetch, Pull and Push until you choose **Forget token** for that remote in the Remote Repository dropdown and confirm, or remove the remote. Tokens are not included in credential exports.

- Open a vault that already has a `.git` directory at its root to work with its existing branch and history. The Git page shows the current branch and bound upstream in the form `main -> origin:main`.
- Use the **Local Repository** dropdown to switch between the entire vault (`./`) and saved vault-relative paths. Choose **Add local** to add and select a path, or the remove icon to delete a saved path from the dropdown. This selection controls which files Git Status, Git Log and pull/commit checks cover, and is independent of Google Drive local folders.
- The **Remote Repository** dropdown lists GitHub HTTPS remotes from the vault’s `.git/config` with each remote’s name and configured Git author name. Selecting a remote binds the current branch to its upstream branch. Choose **Add repo** to add a new GitHub HTTPS remote, save its username and token encrypted, and bind the branch to it, or the remove icon to delete a remote, its saved credentials, and its branch tracking from the repository. SSH remotes are not supported yet.
- To clone, create and open a new Obsidian vault, enable Remote Sync, and choose **Clone into new vault**. For a vault that already holds notes, choose **Attach to existing notes**. Setup previews incoming files, keeps identical files and local-only notes, and stops if an incoming file conflicts with existing contents.
- Use **Git Status** to review staged and working tree changes and enter the commit message in the **Commit message** field above the file lists. Stage and unstage icons appear on hover over their row or heading. The **Staged changes** heading is hidden when nothing is staged. Status letters are larger and color-coded, with warm orange for M and green for U/A. Open **Git Log** and expand a commit to see its changed files. Pushed commits are green; commits waiting to be pushed use the theme text color and show a push-arrow icon in place of the commit icon at the start of the entry.
- Create commits from **Git Status**. Clicking **Commit** commits immediately without a confirmation dialog. If Git already has `user.name` and `user.email` configured, committing uses that identity without asking again. On desktop, system, global and repository Git configuration can supply the identity; on Android, repository-local configuration is used. The form asks only for missing author details.
- **Pull** previews a fast-forward update and stops when paths outside the selection would change, when local work is in the way, or when branches have diverged. Resolve conflicts with native Git, such as Git in Termux on Android, then refresh. Let the plugin finish any Git operation before using Git in Termux or another client. **Push** sends the branch’s outgoing commits without a confirmation dialog; these may include changes outside your current selection. It updates the local upstream tracking ref so those commits show as pushed.

Git and Google Drive can manage the same file. Each has its own settings and history. After a Git pull, scan again before applying Drive changes. After a Drive download, refresh Git to review the resulting changes. Drive always skips `.git` metadata. The Git page protects Remote Sync’s private files.

Android supports ordinary repositories with regular files. Use native Git for linked worktrees, symlinks, submodules, and executable files. Android buffers Git transfers in memory, so repositories with large histories or attachments can exceed available memory.
