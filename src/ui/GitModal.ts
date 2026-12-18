import { Modal, Platform, Setting, setIcon } from "obsidian";
import type RemoteSyncPlugin from "../main";
import { VaultGit } from "../git/VaultGit";
import { validateGitAuth } from "../git/credentials";
import type { GitAuth, GitChange, GitCommit } from "../git/types";
import { confirm, form, type Field } from "./Dialogs";
import { pageHeader } from "./PageHeader";
import { notify } from "./Notifications";
import { photoSelector } from "./PhotoSelector";

const SECTIONS = [
  { id: "status", label: "Git Status", icon: "git-branch" },
  { id: "log", label: "Git Log", icon: "history" },
  { id: "graph", label: "Graph View", icon: "network" },
] as const;
type Section = (typeof SECTIONS)[number]["id"];
type Overview = Awaited<ReturnType<VaultGit["overview"]>>;

export class GitModal extends Modal {
  private git: VaultGit;
  private activeSection: Section | null = "status";
  private readonly sectionId = `remote-sync-git-${crypto.randomUUID()}`;
  private groupsOpen = { staged: true, working: true };
  private info?: Overview;
  private repository = false;
  private running = false;
  private loaded = false;
  private closed = false;
  private interrupted = false;
  private error = "";
  private feedback = "";
  private message = "";
  private readonly auth = new Map<string, GitAuth>();
  private author = { name: "", email: "" };

  constructor(private plugin: RemoteSyncPlugin) {
    super(plugin.app);
    this.git = new VaultGit(
      plugin.app.vault,
      plugin.privateDirectory,
      plugin.gitCredentialSource(),
    );
  }
  onOpen() {
    this.modalEl.addClass("remote-sync-git");
    this.contentEl.addClass("remote-sync-git-page");
    this.render();
    this.run(() => this.refresh());
  }
  onClose() {
    this.closed = true;
    this.auth.clear();
    this.contentEl.empty();
  }

  private run(task: () => Promise<void>) {
    if (this.closed || this.running) return;
    if (this.plugin.working || this.plugin.executor?.busy) {
      this.error = "Wait for the current Remote Sync operation to finish.";
      this.render();
      return;
    }
    this.plugin.run(async () => {
      this.running = true;
      this.error = "";
      this.feedback = "";
      if (!this.plugin.credentials.unlocked) this.auth.clear();
      this.render();
      try {
        await task();
        if (this.feedback && !this.closed) notify(this.feedback, "success");
      } catch (error) {
        this.error =
          error instanceof Error ? error.message : "Git operation failed.";
      } finally {
        this.running = false;
        if (!this.closed) this.render();
      }
    });
  }
  private async refresh() {
    this.repository = await this.git.hasRepository();
    this.info = this.repository ? await this.git.overview() : undefined;
    this.interrupted = await this.git.interrupted();
    this.loaded = true;
  }
  private async promptCredentials() {
    const values = await form(
      this.app,
      "GitHub authentication",
      [
        { key: "username", label: "GitHub username" },
        { key: "token", label: "Personal access token", secret: true },
      ],
      "Use a token with access to this private repository. The token is saved encrypted in your Remote Sync credentials for this remote until you choose Forget token.",
    );
    if (!values || this.closed) return null;
    const token = values.token ?? "";
    values.token = "";
    return validateGitAuth({ username: values.username, token });
  }
  private async credentials(remote = this.info?.repo.remote ?? "") {
    if (!remote)
      throw new Error("Set a GitHub upstream for this branch first.");
    if (!this.plugin.credentials.unlocked) this.auth.clear();
    await this.plugin.unlockGit();
    if (this.closed) return null;
    const cached = this.auth.get(remote);
    if (cached) return cached;
    const saved = await this.git.loadCredentials(remote);
    if (saved) {
      this.auth.set(remote, saved);
      return saved;
    }
    const entered = await this.promptCredentials();
    if (!entered || this.closed) return null;
    await this.git.saveCredentials(remote, entered);
    this.auth.set(remote, entered);
    return entered;
  }
  private async setup(mode: "clone" | "attach") {
    const values = await form(
      this.app,
      mode === "clone" ? "Clone into new vault" : "Attach Git to this vault",
      [
        { key: "url", label: "GitHub HTTPS repository URL" },
        { key: "branch", label: "Branch (optional)" },
      ],
      "Leave the branch empty to use the GitHub default branch.",
    );
    if (!values || this.closed) return;
    const auth = await this.promptCredentials();
    if (!auth || this.closed) return;
    await this.plugin.unlockGit();
    if (this.closed) return;
    let complete = false;
    await this.plugin.withGitVaultWrite(async () => {
      complete = await this.git.setup(
        values.url!,
        values.branch!,
        auth,
        mode,
        (preview) =>
          this.preview(
            "Confirm Git setup",
            `Branch: ${preview.branch}. ${preview.matching} matching files will be kept. ${preview.incoming.length} files will be added; other vault files stay in place.`,
            preview.incoming,
          ),
      );
      if (complete)
        this.feedback =
          "Git history is connected. Select the files and folders to manage.";
    });
    if (complete && !this.closed) {
      const remote = (await this.git.overview()).repo.remote ?? "origin";
      await this.git.saveCredentials(remote, auth);
      this.auth.set(remote, auth);
    }
    await this.refresh();
  }
  private async preview(
    title: string,
    summary: string,
    paths: string[],
    warning = false,
  ) {
    if (this.closed) return false;
    const result = await confirm(
      this.app,
      title,
      (body) => {
        body.createEl("p", { text: summary });
        if (paths.length) {
          const list = body.createEl("ul", { cls: "remote-sync-git-preview" });
          for (const path of paths) list.createEl("li", { text: path });
        }
      },
      warning,
    );
    return result && !this.closed;
  }
  private repoLabel(url: string): string {
    try {
      const path = new URL(url).pathname.replace(/^\/+|\.git$/gu, "");
      return path || url;
    } catch {
      return url;
    }
  }
  private async addLocalPath() {
    const values = await form(
      this.app,
      "Add Git path",
      [{ key: "path", label: "Vault-relative file or folder path" }],
      "Enter a vault-relative file or folder, or ./ for the entire vault. This selection is independent of Google Drive.",
    );
    if (!values || this.closed) return;
    await this.git.selectScope(values.path ?? "");
    await this.refresh();
  }
  private async removeLocalPath(path: string) {
    if (!path) return;
    if (
      !(await confirm(
        this.app,
        "Remove Git path",
        `Remove ${path} from the saved Git path choices? Files and Git history are kept.`,
      ))
    )
      return;
    if (this.closed) return;
    await this.git.removeScope(path);
    await this.refresh();
  }
  private async bindRemote(remote: string) {
    await this.git.bindRemote(remote);
    await this.refresh();
  }
  private async forgetRemoteToken(remote: string) {
    const match = this.info?.remotes.find((item) => item.name === remote);
    if (!match) return;
    if (
      !(await confirm(
        this.app,
        "Forget GitHub token",
        `Forget the saved GitHub token for ${remote} (${this.repoLabel(match.url)})? You will need to enter credentials again for this remote.`,
      )) ||
      this.closed
    )
      return;
    await this.plugin.unlockGitIfStored();
    if (this.closed) return;
    await this.git.forgetCredentials(remote);
    this.auth.delete(remote);
    await this.refresh();
  }
  private async removeRemote(remote: string) {
    const match = this.info?.remotes.find((item) => item.name === remote);
    if (!match) return;
    if (
      !(await confirm(
        this.app,
        "Remove Git remote",
        `Remove the “${remote}” remote (${this.repoLabel(match.url)}) from this repository? Branch tracking and remote-tracking refs for it are removed; commits and vault files are kept.`,
        true,
      ))
    )
      return;
    if (this.closed) return;
    await this.plugin.unlockGitIfStored();
    if (this.closed) return;
    await this.git.removeRemote(remote);
    this.auth.delete(remote);
    await this.refresh();
  }
  private async addRemote() {
    const info = this.info!;
    const values = await form(
      this.app,
      "Add GitHub repository",
      [
        { key: "url", label: "GitHub HTTPS repository URL" },
        {
          key: "branch",
          label: "Remote branch",
          value: info.repo.upstream ?? info.repo.branch ?? "",
        },
        { key: "username", label: "GitHub username" },
        { key: "token", label: "Personal access token", secret: true },
      ],
      "Add a GitHub HTTPS remote, bind the current branch to it, and save its GitHub credentials encrypted with your Remote Sync credentials.",
    );
    if (!values || this.closed) return;
    const token = values.token ?? "";
    values.token = "";
    const auth = validateGitAuth({ username: values.username, token });
    await this.plugin.unlockGit();
    if (this.closed) return;
    const remote = await this.git.addRemote(values.url!, values.branch!, auth);
    if (remote) this.auth.set(remote, auth);
    await this.refresh();
  }
  private async commit() {
    const message = this.message;
    if (!message.trim()) throw new Error("Enter a commit message.");
    const info = this.info!;
    const paths = info.changes
      .filter((row) => row.staged)
      .map((row) => row.path);
    if (!paths.length) throw new Error("Stage files before committing.");
    const known = await this.git.identity();
    if (this.closed) return;
    const author = { name: known.name, email: known.email };
    if (!author.name || !author.email) {
      const fields: Field[] = [];
      if (!author.name)
        fields.push({
          key: "name",
          label: "Git author name",
          value: this.author.name,
        });
      if (!author.email)
        fields.push({
          key: "email",
          label: "Git author email",
          value: this.author.email,
        });
      const values = await form(
        this.app,
        "Git author details",
        fields,
        "Git does not have both author details configured. Enter the missing values.",
      );
      if (!values || this.closed) return;
      author.name ||= values.name?.trim() ?? "";
      author.email ||= values.email?.trim() ?? "";
      if (!known.name) this.author.name = author.name;
      if (!known.email) this.author.email = author.email;
    }
    const oid = await this.git.commit(info, message, author);
    this.message = "";
    await this.refresh();
    this.feedback = `Created commit ${oid.slice(0, 10)}.`;
  }
  private async sync(direction: "pull" | "push") {
    const auth = await this.credentials();
    if (!auth || this.closed) return;
    if (direction === "pull") {
      const plan = await this.git.planPull(auth);
      if (!plan) {
        this.feedback = "The vault already has the GitHub commits.";
        return;
      }
      if (
        !(await this.preview(
          "Review Git pull",
          `Update the current branch to ${plan.target.slice(0, 10)}. The following vault paths will change.`,
          plan.paths,
          true,
        ))
      )
        return;
      await this.plugin.withGitVaultWrite(() => this.git.pull(plan));
      this.feedback = "Pulled the GitHub branch.";
    } else {
      const plan = await this.git.planPush(auth);
      if (!plan) {
        this.feedback = "GitHub already has these commits.";
        return;
      }
      await this.git.push(plan, auth);
      this.feedback = "Pushed the branch to GitHub.";
    }
    await this.refresh();
  }
  private showHistory(el: HTMLElement, commits: GitCommit[]) {
    if (!commits.length)
      el.createEl("p", {
        text: "No commits to show.",
        cls: "remote-sync-git-empty",
      });
    const list = el.createEl("ul", { cls: "remote-sync-git-list" });
    for (const commit of commits) {
      const pushed = commit.pushed;
      const row = list.createEl("li", {
        cls: `remote-sync-git-entry${pushed === undefined ? "" : pushed ? " is-pushed" : " is-unpushed"}`,
        attr:
          pushed === undefined
            ? {}
            : { title: pushed ? "Pushed to upstream" : "Waiting to push" },
      });
      const details = row.createEl("details", {
        cls: "remote-sync-git-commit",
      });
      const summary = details.createEl("summary");
      setIcon(
        summary.createSpan({
          cls:
            pushed === false
              ? "remote-sync-git-commit-icon remote-sync-git-pending-icon"
              : "remote-sync-git-commit-icon",
          attr:
            pushed === false
              ? { "aria-label": "Waiting to push", title: "Waiting to push" }
              : { "aria-hidden": "true" },
        }),
        pushed === false ? "arrow-up" : "git-commit-horizontal",
      );
      const detail = summary.createDiv();
      detail.createEl("strong", { text: commit.subject || "(No subject)" });
      detail.createEl("small", {
        text: `${commit.oid.slice(0, 12)} · ${commit.author} · ${new Date(commit.timestamp * 1000).toLocaleString()}`,
      });
      const files = details.createDiv({ cls: "remote-sync-git-commit-files" });
      let loaded = false;
      details.addEventListener("toggle", () => {
        if (!details.open || loaded) return;
        loaded = true;
        files.createEl("p", {
          text: "Loading files…",
          cls: "remote-sync-git-empty",
        });
        void this.git
          .commitFiles(commit.oid)
          .then((changes) => {
            files.empty();
            if (!changes.length)
              files.createEl("p", {
                text: "No files in the selection.",
                cls: "remote-sync-git-empty",
              });
            for (const change of changes) {
              const item = files.createDiv({
                cls: "remote-sync-git-commit-file",
              });
              const file = item.createEl("button", {
                cls: "remote-sync-git-commit-link",
                text: change.path,
                attr: { type: "button" },
              });
              file.addEventListener("click", () =>
                this.run(async () => {
                  const diff = await this.git.commitDiff(
                    commit.oid,
                    change.path,
                  );
                  if (this.closed) return;
                  const dialog = new Modal(this.app);
                  dialog.modalEl.addClass("remote-sync-git");
                  pageHeader(dialog.contentEl, change.path);
                  this.renderDiff(dialog.contentEl, diff);
                  dialog.open();
                }),
              );
              item.createSpan({
                text: change.code,
                cls: `remote-sync-git-file-state is-${change.code.toLowerCase()}`,
              });
            }
          })
          .catch(() => {
            loaded = false;
            files.empty();
            files.createEl("p", {
              text: "Could not load commit files. Close and reopen to retry.",
              cls: "remote-sync-git-empty",
            });
          });
      });
    }
  }
  private async showFile(path: string, diff?: boolean) {
    const content =
      diff === undefined
        ? await this.git.pathHistory(path)
        : await this.git.diff(path, diff);
    if (this.closed) return;
    const dialog = new Modal(this.app);
    dialog.modalEl.addClass("remote-sync-git");
    pageHeader(dialog.contentEl, path);
    if (Array.isArray(content)) this.showHistory(dialog.contentEl, content);
    else this.renderDiff(dialog.contentEl, content);
    dialog.open();
  }
  private renderDiff(
    el: HTMLElement,
    content: {
      before: string;
      after: string;
      beforeLabel: string;
      afterLabel: string;
    },
  ) {
    const left = content.before.split("\n"),
      right = content.after.split("\n");
    const grid = el.createDiv({ cls: "remote-sync-diff-grid" });
    for (const label of [content.beforeLabel, content.afterLabel])
      grid.createEl("strong", { text: label, cls: "remote-sync-diff-heading" });
    const count = left.length * right.length;
    if (count > 1_000_000) {
      grid.createEl("pre", {
        text: content.before,
        cls: "remote-sync-diff-plain",
      });
      grid.createEl("pre", {
        text: content.after,
        cls: "remote-sync-diff-plain",
      });
      return;
    }
    const table = Array.from(
      { length: left.length + 1 },
      () => new Uint32Array(right.length + 1),
    );
    for (let i = left.length - 1; i >= 0; i--)
      for (let j = right.length - 1; j >= 0; j--)
        table[i]![j] =
          left[i] === right[j]
            ? table[i + 1]![j + 1]! + 1
            : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    let i = 0,
      j = 0;
    const cell = (
      line: string | undefined,
      number: number | null,
      kind: string,
    ) => {
      const row = grid.createDiv({ cls: `remote-sync-diff-line ${kind}` });
      row.createSpan({
        text: number === null ? "" : String(number),
        cls: "remote-sync-diff-number",
      });
      row.createEl("code", { text: line ?? "" });
    };
    while (i < left.length || j < right.length) {
      if (i < left.length && j < right.length && left[i] === right[j]) {
        cell(left[i], ++i, "");
        cell(right[j], ++j, "");
        continue;
      }
      const removed: string[] = [],
        added: string[] = [];
      while (i < left.length || j < right.length) {
        if (i < left.length && j < right.length && left[i] === right[j]) break;
        if (
          j < right.length &&
          (i === left.length || table[i]![j + 1]! >= table[i + 1]![j]!)
        )
          added.push(right[j++]!);
        else removed.push(left[i++]!);
      }
      for (let k = 0; k < Math.max(removed.length, added.length); k++) {
        cell(
          removed[k],
          k < removed.length ? i - removed.length + k + 1 : null,
          k < removed.length ? "is-removed" : "",
        );
        cell(
          added[k],
          k < added.length ? j - added.length + k + 1 : null,
          k < added.length ? "is-added" : "",
        );
      }
    }
  }
  private action(
    el: HTMLElement,
    label: string,
    icon: string,
    callback: () => void,
    disabled = false,
    iconOnly = false,
  ) {
    const button = el.createEl("button", {
      cls: iconOnly ? "remote-sync-git-icon-button" : "remote-sync-git-action",
      attr: { type: "button", title: label, "aria-label": label },
    });
    setIcon(button.createSpan({ attr: { "aria-hidden": "true" } }), icon);
    if (!iconOnly) button.createSpan({ text: label });
    button.disabled = disabled;
    button.addEventListener("click", callback);
    return button;
  }

  private fileRow(
    list: HTMLElement,
    path: string,
    label: string,
    icon: string,
    open: () => void,
  ) {
    const row = list.createEl("li", { cls: "remote-sync-git-file" });
    const button = row.createEl("button", {
      cls: "remote-sync-git-file-name",
      attr: { type: "button", title: path, "aria-label": `${label}: ${path}` },
    });
    button.disabled = this.running;
    const parts = path.split("/");
    const name = parts.pop()!;
    setIcon(button.createSpan({ attr: { "aria-hidden": "true" } }), icon);
    button.createSpan({ text: name, cls: "remote-sync-git-basename" });
    if (parts.length)
      button.createSpan({ text: parts.join("/"), cls: "remote-sync-git-path" });
    button.addEventListener("click", open);
    return row;
  }

  private renderChange(
    list: HTMLElement,
    change: GitChange,
    staged: boolean,
    blocked: boolean,
  ) {
    const label = staged
      ? "Staged diff"
      : change.untracked
        ? "Preview"
        : "Local diff";
    const icon = change.conflict
      ? "triangle-alert"
      : change.untracked
        ? "file-plus"
        : "file-text";
    const row = this.fileRow(list, change.path, label, icon, () =>
      this.run(() => this.showFile(change.path, staged)),
    );
    const code = change.conflict
      ? "U"
      : ((staged ? change.stagedCode : change.workCode) ??
        (change.untracked ? "U" : "M"));
    row.createSpan({
      cls: `remote-sync-git-file-state is-${code.toLowerCase()}`,
      text: code,
      attr: { "aria-label": `Git status ${code}` },
    });
    const action = staged ? "Unstage" : "Stage";
    this.action(
      row,
      `${action}: ${change.path}`,
      staged ? "minus" : "plus",
      () =>
        this.run(async () => {
          await this.git.stage(change.path, !staged);
          await this.refresh();
        }),
      blocked,
      true,
    );
  }

  private renderStatus(el: HTMLElement, info: Overview, blocked: boolean) {
    const actions = el.createDiv({ cls: "remote-sync-git-actions" });
    const commit = this.action(
      actions,
      "Commit",
      "check",
      () => this.run(() => this.commit()),
      blocked ||
        !!info.outsideStaged ||
        !info.changes.some((row) => row.staged),
    );
    commit.addClass("mod-cta");
    this.action(
      actions,
      "Fetch",
      "refresh-cw",
      () =>
        this.run(async () => {
          const auth = await this.credentials();
          if (!auth || this.closed) return;
          await this.git.fetch(auth);
          await this.refresh();
          this.feedback = "Fetched the GitHub branch.";
        }),
      blocked || !info.repo.upstream,
    );
    this.action(
      actions,
      "Pull",
      "arrow-down",
      () => this.run(() => this.sync("pull")),
      blocked || !info.repo.upstream || !info.scope.length,
    );
    this.action(
      actions,
      "Push",
      "arrow-up",
      () => this.run(() => this.sync("push")),
      blocked || !info.repo.upstream,
    );

    if (info.outsideStaged)
      el.createEl("p", {
        cls: "remote-sync-warning",
        text: `${info.outsideStaged} staged files are outside the Git selection. Unstage them in native Git or review your selection before committing.`,
      });
    const message = el.createEl("input", {
      type: "text",
      cls: "remote-sync-git-message",
      attr: { "aria-label": "Commit message", placeholder: "Commit message" },
    });
    message.value = this.message;
    message.addEventListener("input", () => {
      this.message = message.value;
    });
    const results = el.createDiv({ cls: "remote-sync-git-results" });
    const staged = info.changes.filter((change) => change.staged);
    const working = info.changes.filter(
      (change) => change.unstaged || change.untracked || change.conflict,
    );
    const groups = (
      [
        ["Staged changes", staged, true],
        ["Working tree", working, false],
      ] as const
    ).filter(([, rows, isStaged]) => !isStaged || rows.length > 0);
    for (const [label, rows, isStaged] of groups) {
      const group = results.createEl("details", {
        cls: "remote-sync-git-file-group",
      });
      const groupKey = isStaged ? "staged" : "working";
      group.open = this.groupsOpen[groupKey];
      group.addEventListener("toggle", () => {
        this.groupsOpen[groupKey] = group.open;
      });
      const heading = group.createEl("summary", { text: label });
      heading.createSpan({
        text: String(rows.length),
        cls: "remote-sync-git-count",
      });
      const bulk = this.action(
        heading,
        isStaged ? "Unstage all files" : "Stage all files",
        isStaged ? "minus" : "plus",
        () => {
          this.run(async () => {
            let completed = 0;
            try {
              for (const change of rows) {
                await this.git.stage(change.path, !isStaged);
                completed++;
              }
            } catch (error) {
              throw new Error(
                `${completed} of ${rows.length} files completed. ${error instanceof Error ? error.message : "Operation failed."}`,
              );
            } finally {
              await this.refresh();
            }
          });
        },
        blocked || !rows.length,
        true,
      );
      bulk.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      if (!rows.length)
        group.createEl("p", {
          text: "No changes.",
          cls: "remote-sync-git-empty",
        });
      const list = group.createEl("ul", { cls: "remote-sync-git-list" });
      for (const change of rows)
        this.renderChange(list, change, isStaged, blocked);
    }
  }

  private render(focusSection?: Section) {
    const el = this.contentEl;
    const scroll = focusSection
      ? 0
      : (el.querySelector(".remote-sync-git-panel-open")?.scrollTop ?? 0);
    el.empty();
    const header = pageHeader(el, "Source Control");
    header.addClass("remote-sync-git-header");
    const toolbar = header.createDiv({ cls: "remote-sync-git-toolbar" });
    this.action(
      toolbar,
      "Refresh",
      "refresh-cw",
      () => this.run(() => this.refresh()),
      this.running,
      true,
    );
    if (this.error)
      el.createEl("p", {
        text: this.error,
        cls: "remote-sync-warning",
        attr: { role: "alert" },
      });
    if (!this.loaded && !this.error) return;
    if (!this.repository) {
      if (!this.loaded) return;
      new Setting(el.createDiv({ cls: "remote-sync-git-setup" }))
        .setName("Vault repository")
        .setDesc("Set up Git at the root of this vault.")
        .addButton((b) =>
          b
            .setButtonText("Initialize Git")
            .setCta()
            .setDisabled(this.running)
            .onClick(() =>
              this.run(async () => {
                if (
                  await this.preview(
                    "Initialize Git",
                    "Create a Git repository at the root of this vault?",
                    [],
                  )
                ) {
                  await this.git.initialize();
                  await this.refresh();
                }
              }),
            ),
        )
        .addButton((b) =>
          b
            .setButtonText("Clone into new vault")
            .setDisabled(this.running)
            .onClick(() => this.run(() => this.setup("clone"))),
        )
        .addButton((b) =>
          b
            .setButtonText("Attach to existing notes")
            .setDisabled(this.running)
            .onClick(() => this.run(() => this.setup("attach"))),
        );
      return;
    }
    const info = this.info;
    if (!info) return;
    const repo = info.repo;
    const blocked =
      this.running ||
      !repo.branch ||
      repo.pending ||
      info.status.some((row) => row.conflict) ||
      this.interrupted;
    const location = el.createEl("section", {
      cls: "remote-sync-locations remote-sync-git-locations",
      attr: { "aria-label": "Git location" },
    });
    const selectors = location.createDiv({
      cls: "remote-sync-git-selectors",
    });
    const localField = selectors.createDiv({
      cls: "remote-sync-scope-field",
    });
    const scope = info.scope;
    const activeLocal =
      !scope.length || scope.includes("")
        ? ""
        : scope.length === 1
          ? scope[0]!
          : "__multiple__";
    const localOptions = [
      {
        id: "",
        title: "Entire vault (./)",
        description: "All vault files and folders",
        icon: "vault",
      },
      ...(activeLocal === "__multiple__"
        ? [
            {
              id: "__multiple__",
              title: `${scope.length} selected paths`,
              description: scope.join(", "),
              icon: "folder",
            },
          ]
        : []),
      ...(info.scopeChoices ?? []).map((path) => ({
        id: path,
        title: path,
        description: "Vault path",
        icon: "folder",
      })),
    ];
    photoSelector(
      localField,
      localOptions,
      activeLocal,
      "Git local repository",
      (path) => {
        if (path === "__multiple__") return;
        this.run(async () => {
          await this.git.selectScope(path);
          await this.refresh();
        });
      },
      this.running,
      {
        heading: "Local Repository",
        addLabel: "Add local",
        onAdd: () => this.run(() => this.addLocalPath()),
        onRemove: (path) => this.run(() => this.removeLocalPath(path)),
        canRemove: (path) => path !== "" && path !== "__multiple__",
      },
    );
    const remoteField = selectors.createDiv({
      cls: "remote-sync-scope-field",
    });
    const remotes = info.remotes ?? [];
    const activeRemote =
      repo.remote && remotes.some((remote) => remote.name === repo.remote)
        ? repo.remote
        : "";
    const author = info.identity?.name?.trim();
    const remoteOptions = [
      ...(activeRemote
        ? []
        : [
            {
              id: "",
              title: "No GitHub repository",
              description: "Select a repository to bind this branch",
              icon: "cloud",
            },
          ]),
      ...remotes.map((remote) => ({
        id: remote.name,
        title: this.repoLabel(remote.url),
        description: author ? `${remote.name} · ${author}` : remote.name,
        icon: "cloud",
      })),
    ];
    photoSelector(
      remoteField,
      remoteOptions,
      activeRemote,
      "Git remote repository",
      (remote) => {
        if (!remote) return;
        this.run(() => this.bindRemote(remote));
      },
      blocked,
      {
        heading: "Remote Repository",
        addLabel: "Add repo",
        onAdd: () => this.run(() => this.addRemote()),
        onForget: (remote) => this.run(() => this.forgetRemoteToken(remote)),
        canForget: (remote) =>
          !!remote &&
          (this.auth.has(remote) || info.savedCredentials.includes(remote)),
        onRemove: (remote) => this.run(() => this.removeRemote(remote)),
        canRemove: (remote) => remote !== "",
      },
    );
    const branch = location.createDiv({
      cls: "remote-sync-git-branch remote-sync-git-branch-line",
    });
    setIcon(
      branch.createSpan({ attr: { "aria-hidden": "true" } }),
      "git-branch",
    );
    const tracking =
      repo.remote && repo.upstream
        ? `${repo.remote}:${repo.upstream}`
        : repo.upstream;
    branch.createEl("strong", {
      text: `${repo.branch ?? "Detached HEAD"} -> ${tracking ?? "no upstream"}`,
    });
    if (
      repo.pending ||
      info.status.some((row) => row.conflict) ||
      this.interrupted
    )
      el.createEl("p", {
        cls: "remote-sync-warning",
        text: `Check the repository and resolve pending Git operations with native Git${Platform.isDesktopApp ? "" : " in Termux"}, then refresh.`,
      });
    if (this.interrupted)
      new Setting(el).addButton((b) =>
        b
          .setButtonText("Clear interrupted pull warning")
          .setDisabled(this.running)
          .onClick(() =>
            this.run(async () => {
              if (
                await this.preview(
                  "Clear interrupted pull warning",
                  "Confirm you inspected this checkout in native Git and it is ready to use.",
                  [],
                )
              ) {
                await this.git.clearInterrupted();
                await this.refresh();
              }
            }),
          ),
      );
    const accordion = el.createDiv({ cls: "remote-sync-git-accordion" });
    for (const { id, label, icon } of SECTIONS) {
      const expanded = id === this.activeSection;
      const section = accordion.createEl("section", {
        cls: expanded
          ? "remote-sync-git-section is-expanded"
          : "remote-sync-git-section",
      });
      const heading = section.createEl("h3");
      const panelId = `${this.sectionId}-${id}`;
      const toggle = heading.createEl("button", {
        cls: "remote-sync-git-section-toggle",
        attr: {
          type: "button",
          id: `${panelId}-heading`,
          "aria-expanded": String(expanded),
          "aria-controls": panelId,
        },
      });
      setIcon(
        toggle.createSpan({ attr: { "aria-hidden": "true" } }),
        expanded ? "chevron-down" : "chevron-right",
      );
      setIcon(toggle.createSpan({ attr: { "aria-hidden": "true" } }), icon);
      toggle.createSpan({ text: label });
      toggle.addEventListener("click", () => {
        this.activeSection = expanded ? null : id;
        this.render(id);
      });
      if (focusSection === id) toggle.focus();
      const panel = section.createDiv({
        cls: expanded
          ? "remote-sync-git-panel-scroll remote-sync-git-panel-open"
          : "remote-sync-git-panel-scroll",
        attr: {
          id: panelId,
          role: "region",
          "aria-labelledby": `${panelId}-heading`,
        },
      });
      panel.hidden = !expanded;
      if (!expanded) continue;
      if (id === "status") this.renderStatus(panel, info, blocked);
      if (id === "log") this.showHistory(panel, info.history);
      panel.scrollTop = scroll;
    }
  }
}
