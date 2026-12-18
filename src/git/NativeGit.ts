import type { GitAuth, GitBackend, GitRepo } from "./types";

export class NativeGit implements GitBackend {
  constructor(
    private dir: string,
    private hooks: string,
  ) {}

  private run(
    args: string[],
    auth?: GitAuth,
    acceptable: number[] = [],
  ): Promise<{ data: Buffer; code: number }> {
    // Loaded only when the Git page is used on desktop.
    const childProcess = "node:child_process";
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { execFile } = require(
      childProcess,
    ) as typeof import("node:child_process");
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      LC_ALL: "C",
    };
    for (const key of [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_COMMON_DIR",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_PARAMETERS",
    ])
      delete (env as NodeJS.ProcessEnv)[key];
    const config = [
      `core.hooksPath=${this.hooks}`,
      "core.fsmonitor=false",
      "http.followRedirects=false",
      "protocol.allow=never",
      "protocol.https.allow=always",
    ];
    if (auth) {
      const value = Buffer.from(
        `${auth.username}:${auth.token}`,
        "utf8",
      ).toString("base64");
      const entries = [
        ...config,
        "credential.helper=",
        "http.extraHeader=",
        `http.https://github.com/.extraHeader=Authorization: Basic ${value}`,
      ];
      Object.assign(env, { GIT_CONFIG_COUNT: String(entries.length) });
      entries.forEach((item, i) => {
        const equals = item.indexOf("=");
        Object.assign(env, {
          [`GIT_CONFIG_KEY_${i}`]: item.slice(0, equals),
          [`GIT_CONFIG_VALUE_${i}`]: item.slice(equals + 1),
        });
      });
    }
    const options = auth ? [] : config.flatMap((entry) => ["-c", entry]);
    return new Promise((resolve, reject) => {
      execFile(
        "git",
        ["--no-pager", "--literal-pathspecs", ...options, ...args],
        {
          cwd: this.dir,
          env,
          encoding: "buffer",
          maxBuffer: 64 * 1024 * 1024,
          timeout: auth ? 300_000 : 60_000,
          windowsHide: true,
        },
        (error, data, stderr) => {
          if (
            !error ||
            (typeof error.code === "number" && acceptable.includes(error.code))
          ) {
            resolve({ data, code: error ? Number(error.code) : 0 });
            return;
          }
          if (error.code === "ENOENT") {
            reject(
              new Error(
                "Install Git and make it available to Obsidian on PATH.",
              ),
            );
            return;
          }
          const reason = stderr?.toString() ?? "";
          if (auth) {
            reject(
              new Error(
                /non-fast-forward|fetch first|\[rejected\]/iu.test(reason)
                  ? "GitHub rejected the update. Fetch the latest commits and resolve any divergence in native Git."
                  : `Git ${args[0]} failed. Check the GitHub repository, branch, permissions, network and token.`,
              ),
            );
          } else {
            reject(
              new Error(
                reason.trim().slice(0, 400) || `Git ${args[0]} failed.`,
              ),
            );
          }
        },
      );
    });
  }

  private async read(args: string[], acceptable?: number[]): Promise<string> {
    return (await this.run(args, undefined, acceptable)).data.toString("utf8");
  }

  async repo(): Promise<GitRepo> {
    const [branchName, head, flags] = await Promise.all([
      this.read(["symbolic-ref", "--quiet", "--short", "HEAD"], [1]),
      this.read(["rev-parse", "--verify", "--quiet", "HEAD"], [1]),
      this.read([
        "rev-parse",
        "--git-dir",
        "--show-toplevel",
        "--is-inside-work-tree",
      ]),
    ]);
    if (flags.split(/\r?\n/u)[0] !== ".git")
      throw new Error("Git must use a .git directory at this vault root.");
    const branch = branchName.trim() || null;
    const [remote, merge] = branch
      ? await Promise.all([
          this.read(["config", "--get", `branch.${branch}.remote`], [1]),
          this.read(["config", "--get", `branch.${branch}.merge`], [1]),
        ])
      : ["", ""];
    return {
      branch,
      head: head.trim() || null,
      remote: remote.trim() || null,
      upstream: merge.trim().replace(/^refs\/heads\//u, "") || null,
      pending: false,
    };
  }

  async status() {
    const result = await this.read([
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--untracked-files=all",
    ]);
    return result
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const code = entry.slice(0, 2);
        return {
          path: entry.slice(3),
          stagedCode: code[0],
          workCode: code === "??" ? "U" : code[1],
          untracked: code === "??",
          staged: code !== "??" && code[0] !== " ",
          unstaged: code !== "??" && code[1] !== " ",
          conflict: ["DD", "AU", "UD", "UA", "DU", "AA", "UU"].includes(code),
        };
      });
  }
  index() {
    return this.read(["ls-files", "--stage", "-z"]);
  }
  async tracked() {
    return (await this.read(["ls-files", "-z", "--cached"]))
      .split("\0")
      .filter(Boolean);
  }
  async tree(oid: string) {
    return (await this.read(["ls-tree", "-r", "-z", oid]))
      .split("\0")
      .filter(Boolean)
      .map((row) => {
        const tab = row.indexOf("\t");
        const [mode, , oid] = row.slice(0, tab).split(" ");
        return {
          path: row.slice(tab + 1),
          mode: parseInt(mode!, 8),
          oid: oid!,
        };
      });
  }
  async parent(oid: string) {
    const value = await this.read(["rev-list", "--parents", "-n", "1", oid]);
    return value.trim().split(/\s+/u)[1] ?? null;
  }
  async blob(oid: string, path: string) {
    return (await this.run(["cat-file", "blob", `${oid}:${path}`])).data;
  }
  async history(
    depth: number,
    oid = "HEAD",
    paths: string[] = [],
    since?: string,
  ) {
    const range = since ? `${since}..${oid}` : oid;
    const output = await this.read([
      "log",
      "-z",
      `--max-count=${depth}`,
      "--format=%H%x00%ct%x00%an%x00%s",
      range,
      "--",
      ...paths,
    ]);
    const parts = output.split("\0"),
      commits = [];
    for (let i = 0; i + 3 < parts.length; i += 4)
      commits.push({
        oid: parts[i]!,
        timestamp: Number(parts[i + 1]),
        author: parts[i + 2]!,
        subject: parts[i + 3]!,
      });
    return commits;
  }
  async ancestry(ancestor: string, descendant: string) {
    return (
      (
        await this.run(
          ["merge-base", "--is-ancestor", ancestor, descendant],
          undefined,
          [1],
        )
      ).code === 0
    );
  }
  async resolveRef(ref: string) {
    const value = await this.read(
      ["rev-parse", "--verify", "--quiet", ref],
      [1, 128],
    );
    return value.trim() || null;
  }
  diff(path: string, staged: boolean) {
    return this.read([
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      ...(staged ? ["--cached"] : []),
      "--",
      path,
    ]);
  }
  async indexBlob(path: string) {
    const result = await this.run(
      ["cat-file", "blob", `:${path}`],
      undefined,
      [128],
    );
    return result.code === 0 ? result.data : null;
  }
  async stage(path: string) {
    await this.run(["add", "-A", "--", path]);
  }
  async unstage(path: string, head: string | null) {
    await this.run(
      head
        ? ["reset", "--quiet", "HEAD", "--", path]
        : ["rm", "--cached", "-f", "--", path],
    );
  }
  async commit(message: string, author: { name: string; email: string }) {
    await this.run([
      "-c",
      `user.name=${author.name}`,
      "-c",
      `user.email=${author.email}`,
      "commit",
      "-m",
      message,
    ]);
    return (await this.read(["rev-parse", "HEAD"])).trim();
  }
  async init() {
    await this.run(["init", "--initial-branch=main", "."]);
  }
  async clone(url: string, auth: GitAuth, branch?: string) {
    await this.run(
      [
        "clone",
        "--no-checkout",
        "--single-branch",
        "--no-tags",
        ...(branch ? ["--branch", branch] : []),
        "--",
        url,
        ".",
      ],
      auth,
    );
  }
  async prepareEmpty(branch: string) {
    await this.run(["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
    await this.run(["config", "--local", `branch.${branch}.remote`, "origin"]);
    await this.run([
      "config",
      "--local",
      `branch.${branch}.merge`,
      `refs/heads/${branch}`,
    ]);
  }
  async materialize(branch: string) {
    await this.run(["checkout", "--force", branch, "--"]);
  }
  async remotes() {
    const names = (await this.read(["remote"]))
      .split(/\r?\n/u)
      .map((name) => name.trim())
      .filter(Boolean);
    const remotes = [];
    for (const name of names) {
      const url = await this.remoteUrl(name);
      if (url) remotes.push({ name, url });
    }
    return remotes;
  }
  async remoteUrl(name: string, push = false) {
    const result = await this.read(
      ["remote", "get-url", ...(push ? ["--push"] : []), "--", name],
      [2],
    );
    return result.trim() || null;
  }
  async configureRemote(
    branch: string,
    remote: string,
    url: string,
    upstream: string,
  ) {
    await this.run(["config", "--local", `remote.${remote}.url`, url]);
    await this.run([
      "config",
      "--local",
      `remote.${remote}.fetch`,
      `+refs/heads/*:refs/remotes/${remote}/*`,
    ]);
    await this.bindRemote(branch, remote, upstream);
  }
  async bindRemote(branch: string, remote: string, upstream: string) {
    await this.run(["config", "--local", `branch.${branch}.remote`, remote]);
    await this.run([
      "config",
      "--local",
      `branch.${branch}.merge`,
      `refs/heads/${upstream}`,
    ]);
  }
  async removeRemote(remote: string) {
    await this.run(["remote", "remove", "--", remote]);
  }
  async identity() {
    const [name, email] = await Promise.all([
      this.read(["config", "--get", "user.name"], [1]),
      this.read(["config", "--get", "user.email"], [1]),
    ]);
    return { name: name.trim(), email: email.trim() };
  }
  async fetch(url: string, remote: string, branch: string, auth: GitAuth) {
    const advertised = await this.run(
      ["ls-remote", "--exit-code", "--refs", "--", url, `refs/heads/${branch}`],
      auth,
      [2],
    );
    if (advertised.code === 2) return null;
    await this.run(
      [
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--",
        url,
        `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`,
      ],
      auth,
    );
    return (await this.read(["rev-parse", "FETCH_HEAD"])).trim();
  }
  async push(url: string, branch: string, oid: string, auth: GitAuth) {
    await this.run(["push", "--", url, `${oid}:refs/heads/${branch}`], auth);
  }
  async updateRemoteRef(remote: string, branch: string, oid: string) {
    await this.run(["update-ref", `refs/remotes/${remote}/${branch}`, oid]);
  }
  async advance(_repo: GitRepo, oid: string) {
    await this.run([
      "-c",
      "merge.autostash=false",
      "merge",
      "--ff-only",
      "--no-edit",
      oid,
    ]);
  }
}
