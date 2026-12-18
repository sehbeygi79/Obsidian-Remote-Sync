import { FileSystemAdapter, Platform, type Vault } from "obsidian";
import { desktopGuard } from "../local/VaultBackend";
import { contentHashes } from "../utils/hashing";
import { isGitMetadata } from "../utils/gitPath";
import { localRoot, relative } from "../utils/paths";
import { NativeGit } from "./NativeGit";
import { validateGitAuth } from "./credentials";
import type {
  GitAuth,
  GitBackend,
  GitChange,
  GitCredentialStore,
  GitFile,
  GitRepo,
} from "./types";
export { validateGitAuth } from "./credentials";

const MAX_OUTGOING = 200;
const key = (path: string) => path.normalize("NFC").toLowerCase();
const within = (path: string, root: string) =>
  !root || path === root || path.startsWith(`${root}/`);

export function githubUrl(value: string): string {
  const match =
    /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/iu.exec(
      value.trim(),
    );
  if (
    !match ||
    [match[1], match[2]].some((part) => part === "." || part === "..")
  )
    throw new Error("Enter a GitHub HTTPS URL without embedded credentials.");
  return `https://github.com/${match[1]}/${match[2]}.git`;
}
function branchName(name: string): string {
  if (
    !name ||
    /(^-|\/\/|\.\.|@\{|[~^:?*[\\\s])/u.test(name) ||
    [...name].some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) ||
    name === "@" ||
    name.endsWith(".") ||
    name
      .split("/")
      .some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))
  )
    throw new Error("Enter a valid Git branch name.");
  return name;
}
function remoteName(name: string): string {
  return branchName(name);
}
type ViewState = { repo: GitRepo; status: GitChange[]; index: string };
interface PullPlan {
  state: ViewState;
  target: string;
  paths: string[];
}
interface PushPlan {
  state: ViewState;
  url: string;
  branch: string;
  commits: Awaited<ReturnType<GitBackend["history"]>>;
}

export class VaultGit {
  private cache?: Promise<GitBackend>;
  private get adapter() {
    return this.vault.adapter;
  }
  constructor(
    private vault: Vault,
    private privateDir: string,
    private credentialStore: GitCredentialStore,
  ) {}

  private async backend(dir = ""): Promise<GitBackend> {
    if (Platform.isDesktopApp) {
      if (!(this.adapter instanceof FileSystemAdapter))
        throw new Error("A local desktop vault is required to use native Git.");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const path: typeof import("node:path") = require("node:path");
      const base = this.adapter.getBasePath();
      return new NativeGit(
        path.join(base, dir),
        path.join(base, this.privateDir, "no-git-hooks"),
      );
    }
    const { MobileGit } = await import("./MobileGit");
    return new MobileGit(this.adapter, dir);
  }
  private git() {
    return (this.cache ??= this.backend());
  }
  get scopeFile() {
    return `${this.privateDir}/git-scope.json`;
  }
  get scopeChoicesFile() {
    return `${this.privateDir}/git-scope-choices.json`;
  }

  private async readPaths(file: string, message: string): Promise<string[]> {
    if (!(await this.adapter.exists(file))) return [];
    const data: unknown = JSON.parse(await this.adapter.read(file));
    if (!Array.isArray(data) || !data.every((item) => typeof item === "string"))
      throw new Error(message);
    return data.map((item: string) => this.scopePath(item));
  }
  async loadCredentials(remote: string): Promise<GitAuth | null> {
    const name = remoteName(remote);
    return this.credentialStore.load(name);
  }
  async saveCredentials(remote: string, auth: GitAuth) {
    const name = remoteName(remote);
    const value = validateGitAuth(auth);
    await this.credentialStore.save(name, value);
  }
  async forgetCredentials(remote: string) {
    const name = remoteName(remote);
    await this.credentialStore.forget(name);
  }
  async scope(): Promise<string[]> {
    const paths = await this.readPaths(
      this.scopeFile,
      "Git path selection could not be read.",
    );
    return [...new Set(paths)];
  }
  async scopeChoices(): Promise<string[]> {
    const saved = await this.readPaths(
      this.scopeChoicesFile,
      "Git path choices could not be read.",
    );
    const active = await this.scope();
    return [...new Set([...saved, ...active].filter((path) => path !== ""))];
  }
  private scopePath(value: string) {
    const path = localRoot(value);
    if (this.protected(path))
      throw new Error(
        "Git metadata and Remote Sync private files cannot be selected.",
      );
    return path;
  }
  async saveScope(text: string) {
    const paths = [
      ...new Set(
        text
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => this.scopePath(line)),
      ),
    ];
    await this.adapter.write(this.scopeFile, JSON.stringify(paths));
  }
  async selectScope(path: string) {
    const target = this.scopePath(path);
    const choices = await this.scopeChoices();
    if (target && !choices.includes(target)) choices.push(target);
    await this.adapter.write(this.scopeChoicesFile, JSON.stringify(choices));
    await this.adapter.write(
      this.scopeFile,
      JSON.stringify(target ? [target] : []),
    );
  }
  async removeScope(path: string) {
    const target = this.scopePath(path);
    if (!target)
      throw new Error(
        "The entire vault cannot be removed from Git path choices.",
      );
    const choices = await this.scopeChoices();
    if (!choices.includes(target))
      throw new Error(
        "This Git path is no longer saved. Refresh and try again.",
      );
    await this.adapter.write(
      this.scopeChoicesFile,
      JSON.stringify(choices.filter((item) => item !== target)),
    );
    const active = await this.scope();
    if (active.includes(target))
      await this.adapter.write(
        this.scopeFile,
        JSON.stringify(active.filter((item) => item !== target)),
      );
  }
  private protected(path: string) {
    return isGitMetadata(path) || within(key(path), key(this.privateDir));
  }
  inScope(path: string, scope: string[]) {
    return (
      !this.protected(path) &&
      (!scope.length || scope.some((root) => within(path, root)))
    );
  }
  async initialize() {
    if (await this.adapter.exists(".git"))
      throw new Error(
        "A Git repository or .git path already exists in this vault.",
      );
    await (await this.git()).init();
  }
  async hasRepository() {
    const value = await this.adapter.stat(".git");
    if (!value) return false;
    if (value.type !== "folder")
      throw new Error(
        "This vault uses a Git worktree pointer. A .git directory in the vault root is required.",
      );
    const guard = await desktopGuard(this.vault, "");
    await guard(".git");
    if (!(await this.adapter.exists(".git/HEAD")))
      throw new Error(
        "The vault’s .git directory is incomplete. Repair it with native Git.",
      );
    for (const name of [
      "HEAD",
      "config",
      "index",
      "refs",
      "objects",
      "packed-refs",
    ])
      await guard(`.git/${name}`);
    if (
      (await this.adapter.exists(".git/commondir")) ||
      (await this.adapter.exists(".git/objects/info/alternates"))
    )
      throw new Error(
        "A self-contained Git repository at the vault root is required.",
      );
    return true;
  }
  private async repo() {
    if (!(await this.hasRepository()))
      throw new Error("Open or set up the vault’s Git repository first.");
    const repo = await (await this.git()).repo();
    const operations = [
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "rebase-merge",
      "rebase-apply",
      "sequencer",
      "index.lock",
      "HEAD.lock",
    ];
    const pending = (
      await Promise.all(
        operations.map((name) => this.adapter.exists(`.git/${name}`)),
      )
    ).some(Boolean);
    return { ...repo, pending };
  }
  private conflict(message: string): Error {
    return new Error(
      `${message} Resolve it with native Git${Platform.isDesktopApp ? "" : " in Termux"}, then refresh this page.`,
    );
  }
  private async state(): Promise<ViewState> {
    const backend = await this.git();
    const repo = await this.repo();
    const [status, index] = await Promise.all([
      backend.status(),
      backend.index(),
    ]);
    return { repo, status, index };
  }
  private requireWritable(state: ViewState) {
    if (!state.repo.branch)
      throw new Error("Check out a named branch with native Git first.");
    if (state.repo.pending || state.status.some((change) => change.conflict))
      throw this.conflict("Another Git operation or conflict is in progress.");
    if (state.repo.head && !/^[a-f0-9]{40,64}$/u.test(state.repo.head))
      throw new Error("Git returned an invalid commit ID.");
    return branchName(state.repo.branch);
  }
  private async fresh(previous: ViewState, compareWorktree = false) {
    const now = await this.state();
    this.requireWritable(now);
    if (
      JSON.stringify(now.repo) !== JSON.stringify(previous.repo) ||
      now.index !== previous.index ||
      (compareWorktree && now.status.some((change) => !change.untracked))
    )
      throw new Error(
        "The branch, index or local files changed. Refresh and review again.",
      );
    return now;
  }
  async overview() {
    const scope = await this.scope();
    const scopeChoices = await this.scopeChoices();
    const state = await this.state();
    const backend = await this.git();
    const tracked = await backend.tracked();
    const scoped = !scope.length || scope.includes("") ? [] : scope;
    const upstreamRef =
      state.repo.remote && state.repo.upstream
        ? await backend.resolveRef(
            `refs/remotes/${remoteName(state.repo.remote)}/${state.repo.upstream}`,
          )
        : null;
    const rawHistory = state.repo.head
      ? await backend.history(30, state.repo.head, scoped)
      : [];
    const history = [];
    for (const commit of rawHistory)
      history.push({
        ...commit,
        pushed: upstreamRef
          ? await backend.ancestry(commit.oid, upstreamRef)
          : false,
      });
    const remotes = (await backend.remotes())
      .flatMap((remote) => {
        try {
          return [{ name: remote.name, url: githubUrl(remote.url) }];
        } catch {
          return [];
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    const identity = await backend.identity();
    const savedCredentials = [...this.credentialStore.list()].sort();
    return {
      ...state,
      scope,
      scopeChoices,
      savedCredentials,
      remotes,
      identity: { name: identity.name.trim(), email: identity.email.trim() },
      tracked: [...new Set(tracked)]
        .filter((path) => this.inScope(path, scope))
        .sort(),
      changes: state.status
        .filter((change) => this.inScope(change.path, scope))
        .sort((a, b) => a.path.localeCompare(b.path)),
      outsideStaged: state.status.filter(
        (change) => change.staged && !this.inScope(change.path, scope),
      ).length,
      history,
    };
  }
  async commitFiles(oid: string) {
    if (!/^[a-f0-9]{40,64}$/u.test(oid)) throw new Error("Invalid commit ID.");
    const backend = await this.git();
    const parent = await backend.parent(oid);
    const [previous, current, scope] = await Promise.all([
      parent ? backend.tree(parent) : [],
      backend.tree(oid),
      this.scope(),
    ]);
    const before = new Map(previous.map((file) => [file.path, file]));
    const after = new Map(current.map((file) => [file.path, file]));
    return [...new Set([...before.keys(), ...after.keys()])]
      .sort()
      .filter((path) => this.inScope(path, scope))
      .flatMap((path) => {
        const old = before.get(path),
          next = after.get(path);
        if (old?.oid === next?.oid && old?.mode === next?.mode) return [];
        return [{ path, code: !old ? "A" : !next ? "D" : "M" }];
      });
  }
  async commitDiff(oid: string, path: string) {
    relative(path);
    if (
      !/^[a-f0-9]{40,64}$/u.test(oid) ||
      !this.inScope(path, await this.scope())
    )
      throw new Error("Invalid commit or path.");
    const backend = await this.git();
    const parent = await backend.parent(oid);
    const [beforeTree, afterTree] = await Promise.all([
      parent ? backend.tree(parent) : [],
      backend.tree(oid),
    ]);
    const read = async (commit: string | null, tree: GitFile[]) => {
      const entry = tree.find((item) => item.path === path);
      if (!commit || !entry) return "(File absent)";
      if (entry.mode !== 0o100644 && entry.mode !== 0o100755)
        return "(Unsupported file type)";
      const bytes = await backend.blob(commit, path);
      if (bytes.length > 128 * 1024) return "(File is too large to preview)";
      if (bytes.includes(0)) return "(Binary file)";
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return "(Binary file)";
      }
    };
    return {
      before: await read(parent, beforeTree),
      after: await read(oid, afterTree),
      beforeLabel: parent ? `Parent ${parent.slice(0, 10)}` : "Before",
      afterLabel: `Commit ${oid.slice(0, 10)}`,
    };
  }
  async pathHistory(path: string) {
    relative(path);
    const repo = await this.repo();
    return repo.head ? (await this.git()).history(30, repo.head, [path]) : [];
  }
  async stage(path: string, staged: boolean) {
    relative(path);
    if (!this.inScope(path, await this.scope()))
      throw new Error("This path is outside the Git selection.");
    const state = await this.state();
    this.requireWritable(state);
    const row = state.status.find((entry) => entry.path === path);
    if (!row || (staged ? !row.unstaged && !row.untracked : !row.staged))
      throw new Error("This file changed. Refresh and review again.");
    await this.checkAncestors(path);
    if (!Platform.isDesktopApp && state.repo.head) {
      const file = (await (await this.git()).tree(state.repo.head)).find(
        (entry) => entry.path === path,
      );
      if (file && file.mode !== 0o100644)
        throw new Error(
          "Use native Git for symlinks, submodules and executable files.",
        );
    }
    const current = await this.adapter.stat(path);
    if (current && current.type !== "file")
      throw new Error("Select a regular file.");
    const backend = await this.git();
    if (staged) await backend.stage(path, !current);
    else await backend.unstage(path, state.repo.head);
  }
  async identity() {
    const value = await (await this.git()).identity();
    return { name: value.name.trim(), email: value.email.trim() };
  }
  async commit(
    previous: ViewState,
    message: string,
    author: { name?: string; email?: string } = {},
  ) {
    const state = await this.fresh(previous);
    const scope = await this.scope();
    const staged = state.status.filter((row) => row.staged);
    if (!staged.length || staged.some(({ path }) => !this.inScope(path, scope)))
      throw new Error(
        "Commit requires staged files inside the Git selection. Review the staged files first.",
      );
    const backend = await this.git();
    const configured = await this.identity();
    const resolved = {
      name: (author.name ?? "").trim() || configured.name,
      email: (author.email ?? "").trim() || configured.email,
    };
    if (
      !message.trim() ||
      !resolved.name ||
      !/^[^\s<>@]+@[^\s<>@]+$/u.test(resolved.email) ||
      /[\r\n\0<>]/u.test(resolved.name) ||
      message.includes("\0")
    )
      throw new Error("Enter a commit message, author name and email address.");
    return backend.commit(message, resolved);
  }
  async diff(path: string, staged: boolean) {
    relative(path);
    if (!this.inScope(path, await this.scope()))
      throw new Error("This path is outside the Git selection.");
    const backend = await this.git();
    const repo = await this.repo();
    await this.checkAncestors(path);
    const index = backend.indexBlob ? await backend.indexBlob(path) : null;
    const fromHead = async () =>
      repo.head &&
      (await backend.tree(repo.head)).some((file) => file.path === path)
        ? backend.blob(repo.head, path)
        : null;
    const file = await this.adapter.stat(path);
    const work = async () =>
      file?.type === "file" && file.size <= 128 * 1024
        ? new Uint8Array(await this.adapter.readBinary(path))
        : null;
    const before = staged ? await fromHead() : index;
    const after = staged ? index : await work();
    const preview = (bytes: Uint8Array | null, large = false) => {
      if (large) return "(File is too large to preview)";
      if (!bytes) return "(File absent)";
      if (bytes.length > 128 * 1024) return "(File is too large to preview)";
      if (bytes.includes(0)) return "(Binary file)";
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return "(Binary file)";
      }
    };
    return {
      before: preview(before),
      after: preview(after, !staged && !!file && file.size > 128 * 1024),
      beforeLabel: staged ? "Committed" : "Staged",
      afterLabel: staged ? "Staged" : "Vault",
    };
  }
  async bindRemote(remote: string, upstream = "") {
    const state = await this.state();
    const branch = this.requireWritable(state);
    const name = remoteName(remote);
    const backend = await this.git();
    const configured = await backend.remotes();
    const match = configured.find((item) => item.name === name);
    if (!match)
      throw new Error(
        "This Git remote is no longer configured. Refresh and try again.",
      );
    const url = githubUrl(match.url);
    const destination = await backend.remoteUrl(name, true);
    if (
      !destination ||
      githubUrl(destination).toLowerCase() !== url.toLowerCase()
    )
      throw new Error(
        "Use the same GitHub HTTPS repository for fetch and push.",
      );
    await backend.bindRemote(
      branch,
      name,
      branchName(upstream.trim() || state.repo.upstream || branch),
    );
  }
  async addRemote(url: string, upstream = "", auth?: GitAuth) {
    const state = await this.state();
    const branch = this.requireWritable(state);
    const normalized = githubUrl(url);
    const target = branchName(upstream.trim() || branch);
    const credentials = auth ? validateGitAuth(auth) : null;
    const backend = await this.git();
    const names = new Set((await backend.remotes()).map((item) => item.name));
    let name = "remote-sync-github";
    for (let suffix = 2; names.has(name); suffix++)
      name = `remote-sync-github-${suffix}`;
    await backend.configureRemote(branch, name, normalized, target);
    if (credentials) await this.saveCredentials(name, credentials);
    return name;
  }
  async removeRemote(remote: string) {
    const state = await this.state();
    this.requireWritable(state);
    const name = remoteName(remote);
    const backend = await this.git();
    const configured = await backend.remotes();
    if (!configured.some((item) => item.name === name))
      throw new Error(
        "This Git remote is no longer configured. Refresh and try again.",
      );
    await backend.removeRemote(name);
    await this.forgetCredentials(name);
  }
  private async upstream(state: ViewState, pushing = false) {
    if (!state.repo.remote || !state.repo.upstream)
      throw new Error("Set a GitHub upstream for this branch first.");
    const remote = remoteName(state.repo.remote);
    const backend = await this.git();
    const url = await backend.remoteUrl(remote);
    if (pushing) {
      const destination = await backend.remoteUrl(remote, true);
      if (
        !url ||
        !destination ||
        githubUrl(url).toLowerCase() !== githubUrl(destination).toLowerCase()
      )
        throw new Error(
          "Use the same GitHub HTTPS repository for fetch and push.",
        );
    }
    if (!url) throw new Error("Configure a GitHub HTTPS remote first.");
    return {
      url: githubUrl(url),
      remote,
      branch: branchName(state.repo.upstream),
    };
  }
  private validateTree(tree: GitFile[]) {
    const names = new Map<string, string>();
    for (const { path, mode } of tree) {
      relative(path);
      if (this.protected(path) || within(key(this.privateDir), key(path)))
        throw new Error(`Git contains a protected path: ${path}`);
      if (mode !== 0o100644 && (mode !== 0o100755 || !Platform.isDesktopApp))
        throw new Error(
          `Git contains an unsupported symlink, submodule or file mode: ${path}`,
        );
      const parts = path.split("/");
      for (let i = 1; i <= parts.length; i++) {
        const prefix = parts.slice(0, i).join("/");
        if (names.has(key(prefix)) && names.get(key(prefix)) !== prefix)
          throw new Error(
            `Git contains a case or Unicode collision: ${prefix}`,
          );
        names.set(key(prefix), prefix);
      }
    }
  }
  private async checkAncestors(path: string, allowMissing = true) {
    const guard = await desktopGuard(this.vault, "");
    await guard(path);
    const parts = path.split("/");
    let base = "";
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const listing = await this.adapter.list(base);
      const name = base ? `${base}/${part}` : part;
      const entries = [...listing.files, ...listing.folders].filter(
        (item) => key(item) === key(name),
      );
      if (entries.some((item) => item !== name))
        throw this.conflict(`Case or Unicode collision at ${name}.`);
      const stat = await this.adapter.stat(name);
      if (!stat && allowMissing) return;
      if (i < parts.length - 1 && stat?.type !== "folder")
        throw this.conflict(`A file blocks the folder ${name}.`);
      base = name;
    }
  }
  private async checkIncoming(
    paths: string[],
    state: ViewState,
    oldTree: GitFile[],
  ) {
    const scope = await this.scope();
    const old = new Set(oldTree.map(({ path }) => path));
    const outside = paths.filter((path) => !this.inScope(path, scope));
    if (outside.length)
      throw new Error(
        `Pull affects paths outside the Git selection: ${outside.slice(0, 4).join(", ")}. Review the selection before pulling.`,
      );
    if (state.status.some((row) => !row.untracked))
      throw this.conflict(
        "Pull paused because the repository has staged or unstaged changes. Commit or set them aside first.",
      );
    for (const path of paths) {
      await this.checkAncestors(path);
      const stat = await this.adapter.stat(path);
      if (stat && (!old.has(path) || stat.type !== "file"))
        throw this.conflict(
          `Pull would overwrite a local file or folder: ${path}.`,
        );
    }
  }
  async fetch(auth: GitAuth) {
    const state = await this.state();
    this.requireWritable(state);
    const { url, remote, branch } = await this.upstream(state);
    const target = await (await this.git()).fetch(url, remote, branch, auth);
    if (!target) throw new Error("The GitHub branch does not exist.");
    return target;
  }
  async planPull(auth: GitAuth): Promise<PullPlan | null> {
    const backend = await this.git();
    const state = await this.state();
    this.requireWritable(state);
    const { url, remote, branch } = await this.upstream(state);
    const head = state.repo.head;
    if (!head)
      throw new Error(
        "The local branch has no commits. Clone or attach the remote repository first.",
      );
    const target = await backend.fetch(url, remote, branch, auth);
    if (!target) throw new Error("The GitHub branch does not exist.");
    if (head === target || (await backend.ancestry(target, head))) return null;
    if (!(await backend.ancestry(head, target)))
      throw this.conflict(
        "Git conflict: the vault branch and GitHub branch have diverged.",
      );
    const [before, after] = await Promise.all([
      backend.tree(head),
      backend.tree(target),
    ]);
    this.validateTree(before);
    this.validateTree(after);
    const old = new Map(before.map((item) => [item.path, item]));
    const next = new Map(after.map((item) => [item.path, item]));
    const paths = [...new Set([...old.keys(), ...next.keys()])]
      .filter(
        (path) =>
          old.get(path)?.oid !== next.get(path)?.oid ||
          old.get(path)?.mode !== next.get(path)?.mode,
      )
      .sort();
    await this.checkIncoming(paths, state, before);
    return { state, target, paths };
  }
  async pull(plan: PullPlan) {
    const state = await this.fresh(plan.state, true);
    const backend = await this.git();
    await this.checkIncoming(
      plan.paths,
      state,
      await backend.tree(state.repo.head!),
    );
    const marker = `${this.privateDir}/git-pull-in-progress.json`;
    if (await this.adapter.exists(marker))
      throw this.conflict(
        "An earlier pull was interrupted. Check the checkout before clearing the pull warning.",
      );
    await this.adapter.write(
      marker,
      JSON.stringify({ before: state.repo.head, target: plan.target }),
    );
    try {
      await backend.advance(state.repo, plan.target);
      const after = await this.state();
      if (
        after.repo.head !== plan.target ||
        after.status.some((row) => !row.untracked)
      )
        throw new Error("Git checkout did not reach the expected clean state.");
      await this.adapter.remove(marker);
    } catch {
      throw this.conflict(
        "Git pull did not complete. Check the current branch, index and vault files.",
      );
    }
  }
  async interrupted() {
    return this.adapter.exists(`${this.privateDir}/git-pull-in-progress.json`);
  }
  async clearInterrupted() {
    const state = await this.state();
    this.requireWritable(state);
    if (state.status.some((row) => !row.untracked))
      throw this.conflict(
        "There are still staged or unstaged changes to review.",
      );
    if (await this.interrupted())
      await this.adapter.remove(`${this.privateDir}/git-pull-in-progress.json`);
  }
  async planPush(auth: GitAuth): Promise<PushPlan | null> {
    const backend = await this.git();
    const state = await this.state();
    this.requireWritable(state);
    const head = state.repo.head;
    if (!head) throw new Error("Create a commit before pushing.");
    const { url, remote, branch } = await this.upstream(state, true);
    const target = await backend.fetch(url, remote, branch, auth);
    if (target === head) return null;
    if (target && !(await backend.ancestry(target, head))) {
      if (await backend.ancestry(head, target))
        throw new Error(
          "The vault branch is behind GitHub. Pull before pushing.",
        );
      throw this.conflict(
        "Git conflict: the vault branch and GitHub branch have diverged.",
      );
    }
    const commits = await backend.history(
      MAX_OUTGOING + 1,
      head,
      [],
      target ?? undefined,
    );
    if (commits.length > MAX_OUTGOING)
      throw new Error(
        `Review and push this branch with native Git. The plugin previews up to ${MAX_OUTGOING} outgoing commits.`,
      );
    for (const commit of commits) {
      const paths = await backend.tree(commit.oid);
      if (
        paths.some(
          ({ path }) =>
            this.protected(path) || within(key(this.privateDir), key(path)),
        )
      )
        throw new Error(
          "Outgoing Git history contains Remote Sync private data. Review the branch in native Git before pushing.",
        );
    }
    return { state, url, branch, commits };
  }
  async push(plan: PushPlan, auth: GitAuth) {
    const state = await this.fresh(plan.state);
    const { url, remote, branch } = await this.upstream(state, true);
    if (url !== plan.url || branch !== plan.branch)
      throw new Error("The GitHub destination changed. Review the push again.");
    const backend = await this.git();
    await backend.push(url, branch, state.repo.head!, auth);
    await backend.updateRemoteRef(remote, branch, state.repo.head!);
  }
  async setup(
    url: string,
    branch: string,
    auth: GitAuth,
    mode: "clone" | "attach",
    approve: (summary: {
      branch: string;
      incoming: string[];
      matching: number;
    }) => Promise<boolean>,
  ) {
    if (await this.hasRepository())
      throw new Error(
        "This vault already has Git history. Open it in the Git page.",
      );
    const dir = `${this.privateDir}/git-setup-${crypto.randomUUID()}`;
    const root = await this.adapter.list("");
    const before = [...root.files, ...root.folders].filter(
      (path) => path !== this.vault.configDir,
    );
    if (mode === "clone" && before.length)
      throw new Error(
        "This vault already contains files or folders. Use Attach to existing notes.",
      );
    await this.adapter.mkdir(dir);
    try {
      const backend = await this.backend(dir);
      await backend.clone(
        githubUrl(url),
        auth,
        branch.trim() ? branchName(branch.trim()) : undefined,
      );
      const repo = await backend.repo();
      const setupBranch = repo.head ? repo.branch : branch.trim() || "main";
      if (!setupBranch)
        throw new Error("The GitHub source must be a named branch.");
      const files = repo.head ? await backend.tree(repo.head) : [];
      this.validateTree(files);
      if (repo.head) await backend.materialize(setupBranch);
      else await backend.prepareEmpty(setupBranch);
      const inspect = async () => {
        const incoming: string[] = [];
        let matching = 0;
        const collisions: string[] = [];
        for (const { path } of files) {
          await this.checkAncestors(path);
          const existing = await this.adapter.stat(path);
          if (!existing) {
            incoming.push(path);
            continue;
          }
          if (existing.type === "file") {
            const candidate = await this.adapter.stat(`${dir}/${path}`);
            if (candidate?.size === existing.size) {
              const [a, b] = await Promise.all([
                this.adapter
                  .readBinary(path)
                  .then((data) => contentHashes(data)),
                this.adapter
                  .readBinary(`${dir}/${path}`)
                  .then((data) => contentHashes(data)),
              ]);
              if (a.sha256 === b.sha256) {
                matching++;
                continue;
              }
            }
          }
          collisions.push(path);
        }
        if (collisions.length)
          throw this.conflict(
            `Setup found different files at the same paths: ${collisions.slice(0, 5).join(", ")}. Reconcile or rename those files before trying again.`,
          );
        return { branch: setupBranch, incoming, matching };
      };
      const preview = await inspect();
      if (!(await approve(preview))) return false;
      if (
        (await this.hasRepository()) ||
        JSON.stringify(await inspect()) !== JSON.stringify(preview)
      )
        throw new Error("The vault changed during setup. Review again.");
      for (const path of preview.incoming) {
        // FileManager does not expose an exclusive vault write. The adapter's
        // copy operation fails if another writer has created the destination.
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i++) {
          const folder = parts.slice(0, i).join("/");
          const stat = await this.adapter.stat(folder);
          if (!stat) await this.adapter.mkdir(folder);
          else if (stat.type !== "folder")
            throw new Error(`A file blocks ${folder}.`);
        }
        await this.checkAncestors(path);
        await this.adapter.copy(`${dir}/${path}`, path);
      }
      if (await this.hasRepository())
        throw new Error(
          "A Git repository appeared during setup. Refresh the vault.",
        );
      await this.adapter.rename(`${dir}/.git`, ".git");
      return true;
    } finally {
      if (await this.adapter.exists(dir)) await this.adapter.rmdir(dir, true);
    }
  }
}
