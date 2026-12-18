import { requestUrl, type DataAdapter } from "obsidian";
import * as git from "isomorphic-git";
import { contentHashes } from "../utils/hashing";
import type { GitAuth, GitBackend, GitRepo } from "./types";

function ioError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

function vaultPath(input: string): string {
  const path = input.split("/").filter((part) => part && part !== ".");
  if (path.some((part) => part === ".." || /[\\\0]/u.test(part)))
    throw new Error("Git path escapes the vault.");
  return path.join("/");
}

function filesystem(adapter: DataAdapter): git.PromiseFsClient {
  const stat = async (input: string) => {
    const path = vaultPath(input);
    const value = await adapter.stat(path);
    if (!value) throw ioError("ENOENT");
    const folder = value.type === "folder";
    return {
      size: value.size,
      mtimeMs: value.mtime,
      ctimeMs: value.ctime,
      mode: folder ? 0o40755 : 0o100644,
      isFile: () => !folder,
      isDirectory: () => folder,
      isSymbolicLink: () => false,
    };
  };
  return {
    promises: {
      stat,
      lstat: stat,
      async readlink() {
        throw ioError("ENOSYS");
      },
      async symlink() {
        throw ioError("ENOSYS");
      },
      async readFile(input: string, options?: string | { encoding?: string }) {
        const path = vaultPath(input);
        const value = await stat(input);
        if (value.isDirectory()) throw ioError("EISDIR");
        const encoding =
          typeof options === "string" ? options : options?.encoding;
        return encoding
          ? adapter.read(path)
          : new Uint8Array(await adapter.readBinary(path));
      },
      async writeFile(input: string, data: string | Uint8Array) {
        const path = vaultPath(input);
        const write = (name: string) =>
          typeof data === "string"
            ? adapter.write(name, data)
            : adapter.writeBinary(name, Uint8Array.from(data).buffer);
        if (!path.split("/").includes(".git")) return write(path);
        const temporary = `${path}.remote-sync-${crypto.randomUUID()}`;
        try {
          await write(temporary);
          await adapter.rename(temporary, path);
        } finally {
          if (await adapter.exists(temporary)) await adapter.remove(temporary);
        }
      },
      async readdir(input: string) {
        const { files, folders } = await adapter.list(vaultPath(input));
        return [...files, ...folders].map((path) => path.split("/").at(-1)!);
      },
      async mkdir(input: string) {
        const path = vaultPath(input);
        if (await adapter.exists(path)) throw ioError("EEXIST");
        await adapter.mkdir(path);
      },
      async unlink(input: string) {
        const path = vaultPath(input);
        if (!(await adapter.exists(path))) throw ioError("ENOENT");
        await adapter.remove(path);
      },
      async rmdir(input: string) {
        const path = vaultPath(input);
        if (!(await adapter.exists(path))) throw ioError("ENOENT");
        const entries = await adapter.list(path);
        if (entries.files.length || entries.folders.length)
          throw ioError("ENOTEMPTY");
        await adapter.rmdir(path, false);
      },
    },
  };
}

const http: git.HttpClient = {
  async request({ url, method, headers, body, signal }) {
    const target = new URL(url);
    if (
      target.origin !== "https://github.com" ||
      target.username ||
      target.password
    )
      throw new Error("Git requests must go directly to GitHub over HTTPS.");
    signal?.throwIfAborted();
    let payload: ArrayBuffer | undefined;
    if (body) {
      const chunks: Uint8Array[] = [];
      let length = 0;
      for await (const chunk of body) {
        length += chunk.byteLength;
        chunks.push(chunk);
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      payload = bytes.buffer;
    }
    let response: Awaited<ReturnType<typeof requestUrl>>;
    try {
      response = await requestUrl({
        url,
        method,
        headers,
        body: payload,
        throw: false,
      });
    } catch {
      throw new Error(
        "Could not contact GitHub. Check the network and try again.",
      );
    }
    signal?.throwIfAborted();
    async function* readBody() {
      yield new Uint8Array(response.arrayBuffer);
    }
    return {
      url,
      method,
      headers: response.headers,
      statusCode: response.status,
      statusMessage: String(response.status),
      body: readBody(),
    };
  },
};

export class MobileGit implements GitBackend {
  private args: { fs: git.FsClient; dir: string };
  constructor(
    private adapter: DataAdapter,
    dir: string,
  ) {
    this.args = { fs: filesystem(adapter), dir: `/${dir}` };
  }

  private config(path: string) {
    return git.getConfig({ ...this.args, path });
  }
  private network(auth: GitAuth) {
    return {
      http,
      corsProxy: "",
      onAuth: () => ({ username: auth.username, password: auth.token }),
    };
  }
  async resolveRef(ref: string) {
    try {
      return await git.resolveRef({ ...this.args, ref });
    } catch (error) {
      if (error instanceof git.Errors.NotFoundError) return null;
      throw error;
    }
  }
  private async read(path: string) {
    const name = vaultPath(`${this.args.dir}/${path}`);
    return (await this.adapter.exists(name))
      ? new Uint8Array(await this.adapter.readBinary(name))
      : null;
  }
  async repo(): Promise<GitRepo> {
    const [branch, head, format] = await Promise.all([
      git.currentBranch({ ...this.args }),
      this.resolveRef("HEAD"),
      this.config("core.repositoryformatversion"),
    ]);
    if (format !== undefined && format !== "0")
      throw new Error(
        "This repository uses an unsupported Git format on Android. Open it with native Git.",
      );
    const [remote, merge] = branch
      ? await Promise.all([
          this.config(`branch.${branch}.remote`),
          this.config(`branch.${branch}.merge`),
        ])
      : [undefined, undefined];
    return {
      branch: branch ?? null,
      head,
      remote: remote ?? null,
      upstream: merge?.replace(/^refs\/heads\//u, "") ?? null,
      pending: false,
    };
  }
  async status() {
    const rows = await git.statusMatrix({ ...this.args, refresh: false });
    return rows
      .filter(([, head, work, stage]) => head !== work || head !== stage)
      .map(([path, head, work, stage]) => ({
        path,
        stagedCode:
          stage === head ? " " : stage === 0 ? "D" : head === 0 ? "A" : "M",
        workCode:
          head === 0 && stage === 0
            ? "U"
            : work === stage
              ? " "
              : work === 0
                ? "D"
                : stage === 0
                  ? "A"
                  : "M",
        staged: stage !== head,
        unstaged: work !== stage && !(head === 0 && stage === 0),
        untracked: head === 0 && stage === 0,
      }));
  }
  async index() {
    const bytes = await this.read(".git/index");
    if (!bytes) return "";
    return (await contentHashes(Uint8Array.from(bytes).buffer)).sha256;
  }
  tracked() {
    return git.listFiles(this.args);
  }
  async tree(oid: string) {
    const files: Awaited<ReturnType<GitBackend["tree"]>> = [];
    await git.walk({
      ...this.args,
      trees: [git.TREE({ ref: oid })],
      map: async (path, [entry]) => {
        if (!entry || path === ".") return;
        const type = await entry.type();
        if (type !== "tree") {
          files.push({
            path,
            mode: await entry.mode(),
            oid: await entry.oid(),
          });
          return null;
        }
      },
    });
    return files;
  }
  async parent(oid: string) {
    return (
      (await git.readCommit({ ...this.args, oid })).commit.parent[0] ?? null
    );
  }
  async blob(oid: string, path: string) {
    return (await git.readBlob({ ...this.args, oid, filepath: path })).blob;
  }
  async history(
    depth: number,
    oid = "HEAD",
    paths: string[] = [],
    since?: string,
  ) {
    const filtered = paths.length > 0;
    const describe = ({ oid, commit }: git.ReadCommitResult) => ({
      oid,
      subject: commit.message.trim().split("\n")[0] ?? "",
      author: commit.author.name,
      timestamp: commit.committer.timestamp,
    });
    if (since) {
      const pending = [oid],
        visited = new Set<string>(),
        results = [];
      while (pending.length && results.length < depth) {
        const id = pending.pop()!;
        if (visited.has(id)) continue;
        visited.add(id);
        if (await this.ancestry(id, since)) continue;
        const commit = await git.readCommit({ ...this.args, oid: id });
        pending.push(...[...commit.commit.parent].reverse());
        results.push(describe(commit));
      }
      return results;
    }
    const commits = await git.log({
      ...this.args,
      depth: filtered ? depth * 5 : depth,
      ref: oid,
      includeChanges: filtered,
    });
    const results = [];
    for (const item of commits) {
      if (
        filtered &&
        !item.commit.changes?.some(
          ([, , path]) =>
            path &&
            paths.some(
              (prefix) =>
                !prefix || path === prefix || path.startsWith(`${prefix}/`),
            ),
        )
      )
        continue;
      results.push(describe(item));
      if (results.length === depth) break;
    }
    return results;
  }
  async ancestry(ancestor: string, descendant: string) {
    return (
      ancestor === descendant ||
      git.isDescendent({ ...this.args, oid: descendant, ancestor })
    );
  }
  async diff() {
    return null;
  }
  async stage(path: string, deleted: boolean) {
    if (deleted) await git.remove({ ...this.args, filepath: path });
    else await git.add({ ...this.args, filepath: path });
  }
  async unstage(path: string, head: string | null) {
    if (head) await git.resetIndex({ ...this.args, filepath: path, ref: head });
    else await git.remove({ ...this.args, filepath: path });
  }
  commit(message: string, author: { name: string; email: string }) {
    return git.commit({ ...this.args, message, author, committer: author });
  }
  async init() {
    await git.init({ ...this.args, defaultBranch: "main" });
  }
  async clone(url: string, auth: GitAuth, branch?: string) {
    await git.clone({
      ...this.args,
      ...this.network(auth),
      url,
      ref: branch,
      singleBranch: true,
      noTags: true,
      noCheckout: true,
    });
  }
  async prepareEmpty(branch: string) {
    await git.writeRef({
      ...this.args,
      ref: "HEAD",
      value: `refs/heads/${branch}`,
      symbolic: true,
      force: true,
    });
    await git.setConfig({
      ...this.args,
      path: `branch.${branch}.remote`,
      value: "origin",
    });
    await git.setConfig({
      ...this.args,
      path: `branch.${branch}.merge`,
      value: `refs/heads/${branch}`,
    });
  }
  async materialize(branch: string) {
    await git.checkout({ ...this.args, ref: branch, force: true });
  }
  async remotes() {
    return (await git.listRemotes({ ...this.args })).map(({ remote, url }) => ({
      name: remote,
      url,
    }));
  }
  async remoteUrl(name: string, push = false) {
    return (
      (push ? await this.config(`remote.${name}.pushurl`) : undefined) ??
      (await this.config(`remote.${name}.url`)) ??
      null
    );
  }
  async configureRemote(
    branch: string,
    remote: string,
    url: string,
    upstream: string,
  ) {
    for (const [path, value] of [
      [`remote.${remote}.url`, url],
      [`remote.${remote}.fetch`, `+refs/heads/*:refs/remotes/${remote}/*`],
    ] as const)
      await git.setConfig({ ...this.args, path, value });
    await this.bindRemote(branch, remote, upstream);
  }
  async bindRemote(branch: string, remote: string, upstream: string) {
    for (const [path, value] of [
      [`branch.${branch}.remote`, remote],
      [`branch.${branch}.merge`, `refs/heads/${upstream}`],
    ] as const)
      await git.setConfig({ ...this.args, path, value });
  }
  async removeRemote(remote: string) {
    const branches = await git.listBranches({ ...this.args });
    for (const branch of branches)
      if ((await this.config(`branch.${branch}.remote`)) === remote) {
        await git.setConfig({
          ...this.args,
          path: `branch.${branch}.remote`,
          value: undefined,
        });
        await git.setConfig({
          ...this.args,
          path: `branch.${branch}.merge`,
          value: undefined,
        });
      }
    const tracked = await git.listBranches({ ...this.args, remote });
    for (const branch of tracked) {
      try {
        await git.deleteRef({
          ...this.args,
          ref: `refs/remotes/${remote}/${branch}`,
        });
      } catch (error) {
        if (!(error instanceof git.Errors.NotFoundError)) throw error;
      }
    }
    await git.deleteRemote({ ...this.args, remote });
  }
  async identity() {
    const [name, email] = await Promise.all([
      this.config("user.name"),
      this.config("user.email"),
    ]);
    return {
      name: typeof name === "string" ? name.trim() : "",
      email: typeof email === "string" ? email.trim() : "",
    };
  }
  async fetch(url: string, remote: string, branch: string, auth: GitAuth) {
    try {
      return (
        await git.fetch({
          ...this.args,
          ...this.network(auth),
          url,
          remote,
          ref: branch,
          remoteRef: branch,
          singleBranch: true,
          tags: false,
        })
      ).fetchHead;
    } catch (error) {
      if (
        error instanceof git.Errors.NotFoundError &&
        [branch, `refs/heads/${branch}`].includes(error.data.what)
      )
        return null;
      throw error;
    }
  }
  async push(url: string, branch: string, oid: string, auth: GitAuth) {
    const result = await git.push({
      ...this.args,
      ...this.network(auth),
      url,
      ref: oid,
      remoteRef: `refs/heads/${branch}`,
    });
    if (!result.ok)
      throw new Error(
        "GitHub rejected the push. Check branch protection or fetch and resolve divergence in native Git.",
      );
  }
  async updateRemoteRef(remote: string, branch: string, oid: string) {
    await git.writeRef({
      ...this.args,
      ref: `refs/remotes/${remote}/${branch}`,
      value: oid,
      force: true,
    });
  }
  async advance(repo: GitRepo, oid: string) {
    await git.checkout({
      ...this.args,
      ref: oid,
      noUpdateHead: true,
      dryRun: true,
    });
    await git.checkout({ ...this.args, ref: oid, noUpdateHead: true });
    const current = await this.repo();
    if (current.branch !== repo.branch || current.head !== repo.head)
      throw new Error("The branch changed while Git was updating the vault.");
    await git.writeRef({
      ...this.args,
      ref: `refs/heads/${repo.branch}`,
      value: oid,
      force: true,
    });
  }
  async indexBlob(path: string) {
    const oid = await git.walk({
      ...this.args,
      trees: [git.STAGE()],
      map: async (name, [entry]) => {
        if (
          !entry ||
          (name !== path && name !== "." && !path.startsWith(`${name}/`))
        )
          return null;
        if (name === path) return entry.oid();
      },
      reduce: async (value, children) =>
        value ?? (await Promise.all(children)).find(Boolean),
    });
    return typeof oid === "string"
      ? (await git.readBlob({ ...this.args, oid })).blob
      : null;
  }
}
