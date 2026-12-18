import { execFileSync, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileSystemAdapter,
  Platform,
  requestUrl,
  type DataAdapter,
  type Vault,
} from "obsidian";
import { NativeGit } from "../src/git/NativeGit";
import { MobileGit } from "../src/git/MobileGit";
import { VaultGit } from "../src/git/VaultGit";

const url = "https://github.com/example/vault.git";
const auth = { username: "example", token: "fixture-token" };
const author = { name: "Notes", email: "notes@example.test" };
const privateDir = ".obsidian/plugins/remote-sync/private";

function git(dir: string, ...args: string[]) {
  return execFileSync(
    "git",
    [
      "-C",
      dir,
      "-c",
      `user.name=${author.name}`,
      "-c",
      `user.email=${author.email}`,
      ...args,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}
function adapter(dir: string): DataAdapter {
  const at = (path: string) => join(dir, path);
  const stat = async (path: string) => {
    try {
      const s = await fs.stat(at(path));
      return {
        type: s.isDirectory() ? "folder" : "file",
        ctime: s.ctimeMs,
        mtime: s.mtimeMs,
        size: s.size,
      };
    } catch (e) {
      if (
        ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")
      )
        return null;
      throw e;
    }
  };
  return {
    stat,
    exists: async (path) => !!(await stat(path)),
    list: async (path) => {
      const entries = await fs.readdir(at(path), { withFileTypes: true });
      const name = (item: (typeof entries)[number]) =>
        path ? `${path}/${item.name}` : item.name;
      return {
        files: entries.filter((item) => !item.isDirectory()).map(name),
        folders: entries.filter((item) => item.isDirectory()).map(name),
      };
    },
    read: (path) => fs.readFile(at(path), "utf8"),
    readBinary: async (path) =>
      Uint8Array.from(await fs.readFile(at(path))).buffer,
    write: (path, data) => fs.writeFile(at(path), data),
    writeBinary: (path, data) => fs.writeFile(at(path), new Uint8Array(data)),
    mkdir: (path) => fs.mkdir(at(path)),
    rmdir: async (path, recursive) => {
      if (recursive) await fs.rm(at(path), { recursive: true });
      else await fs.rmdir(at(path));
    },
    remove: (path) => fs.unlink(at(path)),
    rename: (a, b) => fs.rename(at(a), at(b)),
    copy: (a, b) => fs.copyFile(at(a), at(b), 1),
  } as DataAdapter;
}
function localGitTransport(bare: string) {
  const serve = async (input: Parameters<typeof requestUrl>[0]) => {
    const req = typeof input === "string" ? { url: input } : input;
    const address = new URL(req.url);
    const advertise = address.pathname.endsWith("/info/refs");
    const service = advertise
      ? address.searchParams.get("service")
      : address.pathname.split("/").at(-1);
    if (!service || !["git-upload-pack", "git-receive-pack"].includes(service))
      throw new Error("Invalid fixture request.");
    const result = await new Promise<Buffer>((resolve, reject) => {
      const child = spawn("git", [
        service.slice(4),
        "--stateless-rpc",
        ...(advertise ? ["--advertise-refs"] : []),
        bare,
      ]);
      const chunks: Buffer[] = [];
      child.stdout.on("data", (data: Buffer) => chunks.push(data));
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0
          ? resolve(Buffer.concat(chunks))
          : reject(new Error(`Git fixture exited ${code}`)),
      );
      child.stdin.end(
        req.body ? Buffer.from(req.body as ArrayBuffer) : undefined,
      );
    });
    const packet = `# service=${service}\n`;
    const prefix = advertise
      ? Buffer.from(
          `${(packet.length + 4).toString(16).padStart(4, "0")}${packet}0000`,
        )
      : Buffer.alloc(0);
    return {
      status: 200,
      headers: {
        "content-type": `application/x-${service}-${advertise ? "advertisement" : "result"}`,
      },
      arrayBuffer: Uint8Array.from(Buffer.concat([prefix, result])).buffer,
      json: null,
      text: "",
    };
  };
  vi.mocked(requestUrl).mockImplementation((input) => {
    const response = serve(input);
    return Object.assign(response, {
      arrayBuffer: response.then((value) => value.arrayBuffer),
      json: response.then((value) => value.json),
      text: response.then((value) => value.text),
    });
  });
}

describe("Git interoperates with a native vault repository", () => {
  let root: string, desktop: string, mobile: string, bare: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), "remote-sync-git-"));
    desktop = join(root, "desktop");
    mobile = join(root, "android");
    bare = join(root, "remote");
    await Promise.all([
      fs.mkdir(desktop),
      fs.mkdir(join(mobile, privateDir), { recursive: true }),
      fs.mkdir(bare),
    ]);
    git(bare, "init", "--bare", "-b", "main");
    git(desktop, "init", "-b", "main");
    await fs.writeFile(join(desktop, "note.md"), "original\n");
    git(desktop, "add", ".");
    git(desktop, "commit", "-m", "Initial notes");
    git(desktop, "push", bare, "main");
    localGitTransport(bare);
  });
  afterEach(async () => {
    vi.mocked(requestUrl).mockReset();
    await fs.rm(root, { recursive: true, force: true });
  });
  function credentials() {
    const values = new Map<string, { username: string; token: string }>();
    return {
      list: () => [...values.keys()].sort((a, b) => a.localeCompare(b)),
      load: async (remote: string) => values.get(remote) ?? null,
      save: async (
        remote: string,
        auth: { username: string; token: string },
      ) => {
        values.set(remote, auth);
      },
      forget: async (remote: string) => {
        values.delete(remote);
      },
    };
  }
  function service(store = credentials()) {
    return new VaultGit(
      { adapter: adapter(mobile), configDir: ".obsidian" } as Vault,
      privateDir,
      store,
    );
  }

  it("attaches to existing notes and round trips real Android commits through Git's smart HTTP protocol", async () => {
    const vault = service();
    await fs.writeFile(join(mobile, "note.md"), "original\n");
    await fs.writeFile(join(mobile, "local.md"), "leave in vault\n");
    const approve = vi.fn(async () => true);
    expect(await vault.setup(url, "", auth, "attach", approve)).toBe(true);
    expect(approve).toHaveBeenCalledWith({
      branch: "main",
      matching: 1,
      incoming: [],
    });
    expect(git(mobile, "rev-parse", "HEAD")).toBe(
      git(desktop, "rev-parse", "HEAD"),
    );
    expect((await vault.overview()).history[0]?.pushed).toBe(true);
    await vault.saveScope("note.md");
    await fs.writeFile(join(mobile, "note.md"), "android\n");
    await vault.stage("note.md", true);
    expect((await vault.diff("note.md", true)).after).toContain("android");
    const reviewed = await vault.overview();
    const oid = await vault.commit(reviewed, "Edit on Android", author);
    expect(git(mobile, "show", `${oid}:note.md`)).toBe("android");
    expect((await vault.overview()).history[0]).toMatchObject({
      oid,
      pushed: false,
    });
    const push = await vault.planPush(auth);
    expect(push?.commits.map((commit) => commit.oid)).toEqual([oid]);
    await vault.push(push!, auth);
    expect(git(bare, "rev-parse", "refs/heads/main")).toBe(oid);
    expect((await vault.overview()).history[0]).toMatchObject({
      oid,
      pushed: true,
    });

    git(desktop, "pull", "--ff-only", bare, "main");
    await fs.writeFile(join(desktop, "note.md"), "desktop\n");
    git(desktop, "commit", "-am", "Edit on desktop");
    git(desktop, "push", bare, "main");
    await vault.saveScope("local.md");
    await expect(vault.planPull(auth)).rejects.toThrow(
      /outside the Git selection/u,
    );
    expect(await fs.readFile(join(mobile, "note.md"), "utf8")).toBe(
      "android\n",
    );
    await vault.saveScope("note.md");
    const pull = await vault.planPull(auth);
    expect(pull?.paths).toEqual(["note.md"]);
    await vault.pull(pull!);
    expect(await fs.readFile(join(mobile, "note.md"), "utf8")).toBe(
      "desktop\n",
    );
    expect(await fs.readFile(join(mobile, "local.md"), "utf8")).toBe(
      "leave in vault\n",
    );
    expect(git(mobile, "rev-parse", "HEAD")).toBe(
      git(desktop, "rev-parse", "HEAD"),
    );
    expect(git(mobile, "status", "--porcelain", "--untracked-files=no")).toBe(
      "",
    );

    await fs.writeFile(join(mobile, "note.md"), "android divergence\n");
    await vault.stage("note.md", true);
    const diverged = await vault.commit(
      await vault.overview(),
      "Local branch edit",
      author,
    );
    await fs.writeFile(join(desktop, "note.md"), "desktop divergence\n");
    git(desktop, "commit", "-am", "Remote branch edit");
    git(desktop, "push", bare, "main");
    await expect(vault.planPull(auth)).rejects.toThrow(/diverged.*Termux/u);
    expect(git(mobile, "rev-parse", "HEAD")).toBe(diverged);
    expect(await fs.readFile(join(mobile, "note.md"), "utf8")).toBe(
      "android divergence\n",
    );
  });

  it("preserves a colliding note and checks out the same history in a new vault", async () => {
    const vault = service();
    const path = join(mobile, "note.md");
    await fs.writeFile(path, "keep this version\n");
    const approve = vi.fn(async () => true);
    await expect(vault.setup(url, "", auth, "attach", approve)).rejects.toThrow(
      /different files/u,
    );
    expect(await fs.readFile(path, "utf8")).toBe("keep this version\n");
    expect(await vault.hasRepository()).toBe(false);
    expect(approve).not.toHaveBeenCalled();
    await fs.unlink(path);
    expect(await vault.setup(url, "", auth, "clone", approve)).toBe(true);
    expect(await fs.readFile(path, "utf8")).toBe("original\n");
    expect(git(mobile, "rev-parse", "HEAD")).toBe(
      git(desktop, "rev-parse", "HEAD"),
    );
  });

  it("attaches local notes to an empty GitHub repository and pushes the initial commit", async () => {
    const empty = join(root, "empty");
    await fs.mkdir(empty);
    git(empty, "init", "--bare", "-b", "main");
    localGitTransport(empty);
    await fs.writeFile(join(mobile, "note.md"), "first note\n");
    const vault = service();
    expect(await vault.setup(url, "", auth, "attach", async () => true)).toBe(
      true,
    );
    await vault.saveScope("note.md");
    await vault.stage("note.md", true);
    const oid = await vault.commit(
      await vault.overview(),
      "Initial note",
      author,
    );
    await vault.push((await vault.planPush(auth))!, auth);
    expect(git(empty, "rev-parse", "refs/heads/main")).toBe(oid);
  });

  it("preserves the index when viewing native changes and unstages the same entries on Android", async () => {
    const native = new NativeGit(desktop, join(desktop, "disabled-hooks"));
    const android = new MobileGit(adapter(desktop), "");
    expect((await native.repo()).head).toBe((await android.repo()).head);
    const path = join(desktop, "note.md");
    await fs.writeFile(path, "staged\n");
    await native.stage("note.md");
    await fs.writeFile(path, "unstaged\n");
    const index = await fs.readFile(join(desktop, ".git/index"));
    expect(await android.status()).toEqual([
      {
        path: "note.md",
        staged: true,
        unstaged: true,
        untracked: false,
        stagedCode: "M",
        workCode: "M",
      },
    ]);
    expect(await fs.readFile(join(desktop, ".git/index"))).toEqual(index);
    expect((await native.history(10))[0]?.subject).toBe("Initial notes");
    await android.unstage("note.md", (await native.repo()).head);
    expect((await native.status())[0]).toMatchObject({
      path: "note.md",
      staged: false,
      unstaged: true,
    });
  });
  it("loads desktop commit files and diffs against the first parent", async () => {
    const rootCommit = git(desktop, "rev-parse", "HEAD");
    await fs.writeFile(join(desktop, "note.md"), "changed\n");
    git(desktop, "commit", "-am", "Change note");
    const commit = git(desktop, "rev-parse", "HEAD");
    const native = new NativeGit(desktop, join(desktop, "disabled-hooks"));
    expect(await native.parent(rootCommit)).toBeNull();
    expect(await native.parent(commit)).toBe(rootCommit);
    const desktopAdapter = adapter(desktop);
    Object.setPrototypeOf(desktopAdapter, FileSystemAdapter.prototype);
    Object.assign(desktopAdapter, { getBasePath: () => desktop });
    const previous = Platform.isDesktopApp;
    Platform.isDesktopApp = true;
    try {
      const vault = new VaultGit(
        { adapter: desktopAdapter, configDir: ".obsidian" } as Vault,
        privateDir,
        credentials(),
      );
      expect(await vault.commitFiles(commit)).toEqual([
        { path: "note.md", code: "M" },
      ]);
      expect(await vault.commitDiff(commit, "note.md")).toMatchObject({
        before: "original\n",
        after: "changed\n",
      });
    } finally {
      Platform.isDesktopApp = previous;
    }
  });
  it("borrows the configured Git author only when one is needed", async () => {
    const vault = service();
    await vault.setup(url, "", auth, "attach", async () => true);
    await vault.saveScope("note.md");
    await fs.writeFile(join(mobile, "note.md"), "configured author\n");
    await vault.stage("note.md", true);
    expect(await vault.identity()).toEqual({ name: "", email: "" });
    await expect(
      vault.commit(await vault.overview(), "Missing author"),
    ).rejects.toThrow(/author name and email/u);
    git(mobile, "config", "--local", "user.name", "Terminal User");
    git(mobile, "config", "--local", "user.email", "terminal@example.test");
    expect(await vault.identity()).toEqual({
      name: "Terminal User",
      email: "terminal@example.test",
    });
    expect((await vault.overview()).identity).toEqual({
      name: "Terminal User",
      email: "terminal@example.test",
    });
    const oid = await vault.commit(await vault.overview(), "Configured author");
    expect(git(mobile, "log", "-1", "--format=%an <%ae>")).toBe(
      "Terminal User <terminal@example.test>",
    );
    expect(git(mobile, "rev-parse", "HEAD")).toBe(oid);
  });
  it("lists, adds and binds GitHub HTTPS remotes from repository configuration", async () => {
    const vault = service();
    await vault.setup(url, "", auth, "attach", async () => true);
    expect((await vault.overview()).remotes).toEqual([{ name: "origin", url }]);
    await expect(
      vault.addRemote("git@github.com:example/other.git"),
    ).rejects.toThrow(/GitHub HTTPS URL/u);
    expect(await vault.addRemote("https://github.com/example/other")).toBe(
      "remote-sync-github",
    );
    expect(await vault.addRemote("https://github.com/example/third.git")).toBe(
      "remote-sync-github-2",
    );
    const overview = await vault.overview();
    expect(overview.repo.remote).toBe("remote-sync-github-2");
    expect(overview.repo.upstream).toBe("main");
    expect(overview.remotes.map((remote) => remote.name)).toEqual([
      "origin",
      "remote-sync-github",
      "remote-sync-github-2",
    ]);
    await vault.removeRemote("remote-sync-github-2");
    const afterRemove = await vault.overview();
    expect(afterRemove.remotes.map((remote) => remote.name)).toEqual([
      "origin",
      "remote-sync-github",
    ]);
    expect(afterRemove.repo).toMatchObject({ remote: null, upstream: null });
    git(
      mobile,
      "config",
      "--local",
      "remote.origin.pushurl",
      "git@github.com:example/other.git",
    );
    await expect(vault.bindRemote("origin")).rejects.toThrow(
      /GitHub HTTPS URL/u,
    );
    git(mobile, "config", "--local", "--unset", "remote.origin.pushurl");
    await vault.bindRemote("origin");
    expect((await vault.overview()).repo).toMatchObject({
      remote: "origin",
      upstream: "main",
    });
  });
  it("keeps saved Git path choices when switching the active selection", async () => {
    const vault = service();
    await vault.setup(url, "", auth, "attach", async () => true);
    await vault.selectScope("Notes/");
    expect(await vault.overview()).toMatchObject({
      scope: ["Notes"],
      scopeChoices: ["Notes"],
    });
    await vault.selectScope("Projects/Plan.md");
    expect(await vault.overview()).toMatchObject({
      scope: ["Projects/Plan.md"],
      scopeChoices: ["Notes", "Projects/Plan.md"],
    });
    await vault.selectScope("");
    expect(await vault.overview()).toMatchObject({
      scope: [],
      scopeChoices: ["Notes", "Projects/Plan.md"],
    });
    await vault.removeScope("Notes");
    expect(await vault.overview()).toMatchObject({
      scope: [],
      scopeChoices: ["Projects/Plan.md"],
    });
    await vault.selectScope("Notes");
    await vault.removeScope("Notes");
    expect(await vault.overview()).toMatchObject({
      scope: [],
      scopeChoices: ["Projects/Plan.md"],
    });
    await vault.removeScope("Projects/Plan.md");
    expect(await vault.overview()).toMatchObject({
      scope: [],
      scopeChoices: [],
    });
    await expect(vault.removeScope("./")).rejects.toThrow(
      /entire vault cannot be removed/u,
    );
  });
  it("treats the entire vault as the whole Git selection across path switches", async () => {
    const vault = service();
    await vault.setup(url, "", auth, "attach", async () => true);
    await fs.mkdir(join(mobile, "new_folder"));
    await fs.writeFile(join(mobile, "new_folder", "new2.md"), "new note\n");
    await fs.writeFile(join(mobile, "note.md"), "changed\n");
    await vault.selectScope("new_folder/");
    expect(await vault.overview()).toMatchObject({
      scope: ["new_folder"],
      scopeChoices: ["new_folder"],
      tracked: [],
      changes: [
        {
          path: "new_folder/new2.md",
          untracked: true,
          staged: false,
          unstaged: false,
        },
      ],
    });
    await vault.stage("new_folder/new2.md", true);
    expect((await vault.overview()).changes).toMatchObject([
      { path: "new_folder/new2.md", staged: true, unstaged: false },
    ]);
    await vault.stage("new_folder/new2.md", false);
    expect((await vault.overview()).changes).toMatchObject([
      { path: "new_folder/new2.md", untracked: true, staged: false },
    ]);
    await vault.selectScope("./");
    expect(await vault.overview()).toMatchObject({
      scope: [],
      scopeChoices: ["new_folder"],
      tracked: ["note.md"],
      changes: [
        { path: "new_folder/new2.md", untracked: true, staged: false },
        { path: "note.md", staged: false, unstaged: true },
      ],
    });
    await vault.stage("note.md", true);
    expect((await vault.overview()).changes).toMatchObject([
      { path: "new_folder/new2.md", untracked: true, staged: false },
      { path: "note.md", staged: true, unstaged: false },
    ]);
  });
  it("stores GitHub credentials per remote and removes them with the remote", async () => {
    const store = credentials();
    const vault = service(store);
    await vault.setup(url, "", auth, "attach", async () => true);
    expect(await vault.loadCredentials("origin")).toBeNull();
    await vault.saveCredentials("origin", auth);
    expect(await service(store).loadCredentials("origin")).toEqual(auth);
    expect((await vault.overview()).savedCredentials).toEqual(["origin"]);
    const added = await vault.addRemote(
      "https://github.com/example/other.git",
      "main",
      { username: "other", token: "other-token" },
    );
    expect(await vault.loadCredentials(added)).toEqual({
      username: "other",
      token: "other-token",
    });
    expect((await vault.overview()).savedCredentials).toEqual([
      "origin",
      added,
    ]);
    await vault.removeRemote(added);
    expect(await vault.loadCredentials(added)).toBeNull();
    expect((await vault.overview()).savedCredentials).toEqual(["origin"]);
    await vault.forgetCredentials("origin");
    expect(await vault.loadCredentials("origin")).toBeNull();
    expect((await vault.overview()).savedCredentials).toEqual([]);
    await expect(
      vault.saveCredentials("origin", { username: "bad name", token: "x" }),
    ).rejects.toThrow(/GitHub username/u);
    await expect(
      vault.addRemote("https://github.com/example/third.git", "main", {
        username: "valid",
        token: "bad token",
      }),
    ).rejects.toThrow(/personal access token/u);
  });
  it("reads native Git identity and updates remote-tracking refs on desktop", async () => {
    const native = new NativeGit(desktop, join(desktop, "disabled-hooks"));
    const android = new MobileGit(adapter(desktop), "");
    expect(await android.identity()).toEqual({ name: "", email: "" });
    git(desktop, "config", "--local", "user.name", "Native User");
    git(desktop, "config", "--local", "user.email", "native@example.test");
    git(desktop, "remote", "add", "origin", url);
    expect(await native.identity()).toEqual({
      name: "Native User",
      email: "native@example.test",
    });
    expect(await android.identity()).toEqual({
      name: "Native User",
      email: "native@example.test",
    });
    expect(await native.remotes()).toEqual([{ name: "origin", url }]);
    const head = (await native.repo()).head!;
    expect(await native.resolveRef("refs/remotes/origin/main")).toBeNull();
    expect(await android.resolveRef("refs/remotes/origin/main")).toBeNull();
    await android.bindRemote("main", "origin", "main");
    await android.updateRemoteRef("origin", "main", head);
    expect(await native.resolveRef("refs/remotes/origin/main")).toBe(head);
    expect(await android.resolveRef("refs/remotes/origin/main")).toBe(head);
    git(desktop, "remote", "add", "upstream", url);
    await native.removeRemote("upstream");
    expect(await native.remotes()).toEqual([{ name: "origin", url }]);
    await android.removeRemote("origin");
    expect(await native.remotes()).toEqual([]);
    expect((await native.repo()).remote).toBeNull();
    expect((await native.repo()).upstream).toBeNull();
    expect(await android.resolveRef("refs/remotes/origin/main")).toBeNull();
  });
});
