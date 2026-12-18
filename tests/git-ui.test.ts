import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VaultGit } from "../src/git/VaultGit";
import type RemoteSyncPlugin from "../src/main";
import { GitModal } from "../src/ui/GitModal";
import { Modal, type UiElement } from "./ui-host";

const head = "a".repeat(40);
function overview(overrides: Record<string, unknown> = {}) {
  return {
    repo: {
      branch: "main",
      head,
      remote: "origin",
      upstream: "main",
      pending: false,
    },
    status: [],
    index: "",
    scope: ["Notes"],
    scopeChoices: ["Notes", "Projects"],
    savedCredentials: [],
    remotes: [
      { name: "origin", url: "https://github.com/example/vault.git" },
      { name: "backup", url: "https://github.com/example/backup.git" },
    ],
    identity: { name: "sehbeygi79", email: "author@example.test" },
    tracked: [],
    changes: [
      {
        path: "Notes/Draft.md",
        staged: true,
        unstaged: true,
        untracked: false,
      },
    ],
    outsideStaged: 0,
    history: [
      {
        oid: head,
        author: "Author",
        timestamp: 1,
        subject: "Pushed commit",
        pushed: true,
      },
      {
        oid: "b".repeat(40),
        author: "Author",
        timestamp: 2,
        subject: "Local commit",
        pushed: false,
      },
    ],
    ...overrides,
  } as Awaited<ReturnType<VaultGit["overview"]>>;
}
async function openModal(info = overview()) {
  vi.spyOn(VaultGit.prototype, "hasRepository").mockResolvedValue(true);
  vi.spyOn(VaultGit.prototype, "interrupted").mockResolvedValue(false);
  vi.spyOn(VaultGit.prototype, "overview").mockResolvedValue(info);
  let operation: Promise<void> | undefined;
  const unlockGit = vi.fn(async () => {});
  const unlockGitIfStored = vi.fn(async () => {});
  const plugin = {
    app: { vault: {} },
    privateDirectory: ".obsidian/remote-sync",
    credentials: { unlocked: true },
    unlockGit,
    unlockGitIfStored,
    gitCredentialSource: () =>
      ({
        list: () => [],
        load: async () => null,
        save: async () => {},
        forget: async () => {},
      }) as ReturnType<RemoteSyncPlugin["gitCredentialSource"]>,
    run: (task: () => Promise<void>) => {
      operation = task();
    },
  } as unknown as RemoteSyncPlugin;
  const modal = new GitModal(plugin);
  modal.open();
  await operation;
  const content = modal.contentEl as unknown as UiElement;
  const done = async () => {
    await operation;
  };
  const text = (element: UiElement = content) =>
    element
      .all(() => true)
      .map((el) => el.textContent)
      .join("\n");
  const button = (label: string, root: UiElement = content) => {
    const found = root.all(
      (el) =>
        el.tag === "button" &&
        (el.textContent === label ||
          el.attributes["aria-label"] === label ||
          el.attributes.title === label),
    )[0];
    if (!found) throw new Error(`Missing button: ${label}`);
    return found;
  };
  return {
    modal,
    content,
    text,
    button,
    done,
    unlockGit,
    unlockGitIfStored,
  };
}

beforeEach(() => {
  Modal.opened = [];
});
afterEach(() => vi.restoreAllMocks());

it("gives one Git section the content area and keeps Graph View empty", async () => {
  const f = await openModal();
  const toggles = () =>
    f.content.all((el) => el.classes.has("remote-sync-git-section-toggle"));
  const panels = () => f.content.all((el) => el.attributes.role === "region");
  const expectOpen = (index: number) => {
    expect(toggles().map((el) => el.attributes["aria-expanded"])).toEqual(
      [0, 1, 2].map((i) => String(i === index)),
    );
    expect(panels().map((el) => el.hidden)).toEqual(
      [0, 1, 2].map((i) => i !== index),
    );
  };

  expectOpen(0);
  expect(panels()[0]!.all((el) => el.textContent === "Draft.md")).toHaveLength(
    2,
  );
  const message = panels()[0]!.all((el) => el.tag === "input")[0]!;
  expect(message.attributes["aria-label"]).toBe("Commit message");
  expect(message.attributes.placeholder).toBe("Commit message");
  expect(
    panels()[0]!.all(
      (el) => el.attributes["aria-label"] === "Unstage all files",
    ),
  ).toHaveLength(1);
  toggles()[1]!.listeners.click!();
  expectOpen(1);
  expect(
    panels()[1]!.all((el) => el.textContent === "Pushed commit"),
  ).toHaveLength(1);
  const entries = panels()[1]!.all((el) =>
    el.classes.has("remote-sync-git-entry"),
  );
  expect(entries.map((el) => [...el.classes].sort())).toEqual([
    ["is-pushed", "remote-sync-git-entry"],
    ["is-unpushed", "remote-sync-git-entry"],
  ]);
  expect(
    entries[0]!.all((el) => el.classes.has("remote-sync-git-pending-icon")),
  ).toHaveLength(0);
  expect(
    entries[1]!.all((el) => el.classes.has("remote-sync-git-pending-icon")),
  ).toHaveLength(1);
  expect(entries[1]!.attributes.title).toBe("Waiting to push");
  const pushedIcon = entries[0]!.all((el) => el.tag === "summary")[0]!
    .children[0]!;
  expect(pushedIcon.classes.has("remote-sync-git-commit-icon")).toBe(true);
  expect(pushedIcon.classes.has("remote-sync-git-pending-icon")).toBe(false);
  expect(pushedIcon.attributes["data-icon"]).toBe("git-commit-horizontal");
  const pendingIcon = entries[1]!.all((el) => el.tag === "summary")[0]!
    .children[0]!;
  expect(pendingIcon.classes.has("remote-sync-git-commit-icon")).toBe(true);
  expect(pendingIcon.classes.has("remote-sync-git-pending-icon")).toBe(true);
  expect(pendingIcon.attributes["data-icon"]).toBe("arrow-up");
  expect(pendingIcon.attributes.title).toBe("Waiting to push");
  toggles()[2]!.listeners.click!();
  expectOpen(2);
  expect(panels()[2]!.children).toHaveLength(0);
  toggles()[0]!.listeners.click!();
  expectOpen(0);
  f.modal.close();
});

it("hides the staged changes heading when nothing is staged", async () => {
  const f = await openModal(
    overview({
      changes: [
        {
          path: "Notes/Draft.md",
          staged: false,
          unstaged: true,
          untracked: false,
        },
      ],
    }),
  );
  const headings = f.content
    .all(
      (el) =>
        el.tag === "summary" &&
        ["Staged changes", "Working tree"].includes(el.textContent),
    )
    .map((el) => el.textContent);
  expect(headings).toEqual(["Working tree"]);
  f.modal.close();
});

it("shows branch and upstream beside local and remote repository selectors", async () => {
  const selectScope = vi
    .spyOn(VaultGit.prototype, "selectScope")
    .mockResolvedValue();
  const bindRemote = vi
    .spyOn(VaultGit.prototype, "bindRemote")
    .mockResolvedValue();
  const f = await openModal();
  const locations = f.content.querySelector(".remote-sync-git-locations")!;
  expect(locations).not.toBeNull();
  expect(
    f.content
      .all((el) => el.classes.has("remote-sync-selector-heading"))
      .map((el) => el.textContent),
  ).toEqual(["Local Repository", "Remote Repository"]);
  expect(f.text(locations)).toContain("main -> origin:main");
  expect(f.text(locations)).toContain("example/vault");
  expect(f.text(locations)).toContain("origin · sehbeygi79");
  expect(f.text(locations)).toContain("backup · sehbeygi79");
  expect(f.text(locations)).not.toContain("https://github.com/example/vault");
  const option = (value: string) =>
    f.content.all(
      (el) =>
        el.classes.has("remote-sync-selector-option") &&
        el.attributes["data-value"] === value,
    )[0]!;
  expect(option("Notes")).toBeDefined();
  expect(option("Projects")).toBeDefined();
  option("Projects").listeners.click!();
  await f.done();
  expect(selectScope).toHaveBeenCalledWith("Projects");
  option("backup").listeners.click!();
  await f.done();
  expect(bindRemote).toHaveBeenCalledWith("backup");
  f.modal.close();
});

it("removes saved Git paths and GitHub remotes after confirmation", async () => {
  const removeScope = vi
    .spyOn(VaultGit.prototype, "removeScope")
    .mockResolvedValue();
  const removeRemote = vi
    .spyOn(VaultGit.prototype, "removeRemote")
    .mockResolvedValue();
  const f = await openModal();
  expect(f.button("Remove · Entire vault (./)").disabled).toBe(true);
  const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() };

  f.button("Remove · Notes").listeners.click!(event);
  let confirmation = Modal.opened.at(-1)!;
  expect(f.text(confirmation.contentEl)).toContain("Remove Git path");
  f.button("Confirm", confirmation.contentEl).listeners.click!();
  await f.done();
  expect(removeScope).toHaveBeenCalledWith("Notes");

  f.button("Remove · example/backup").listeners.click!(event);
  confirmation = Modal.opened.at(-1)!;
  expect(f.text(confirmation.contentEl)).toContain("Remove Git remote");
  f.button("Confirm", confirmation.contentEl).listeners.click!();
  await f.done();
  expect(removeRemote).toHaveBeenCalledWith("backup");
  f.modal.close();
});

it("adds local paths and GitHub repositories from the selectors", async () => {
  const selectScope = vi
    .spyOn(VaultGit.prototype, "selectScope")
    .mockResolvedValue();
  const addRemote = vi
    .spyOn(VaultGit.prototype, "addRemote")
    .mockResolvedValue("remote-sync-github");
  const f = await openModal();
  const addButtons = () =>
    f.content.all(
      (el) => el.tag === "button" && el.classes.has("remote-sync-selector-add"),
    );
  const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
  addButtons()[0]!.listeners.click!(event);
  let form = Modal.opened.at(-1)!;
  expect(f.text(form.contentEl)).toContain("Add Git path");
  form.contentEl.querySelector("input")!.value = "Journal";
  form.contentEl.querySelector("form")!.listeners.submit!({
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  });
  await f.done();
  expect(selectScope).toHaveBeenCalledWith("Journal");

  addButtons()[1]!.listeners.click!(event);
  form = Modal.opened.at(-1)!;
  expect(f.text(form.contentEl)).toContain("Add GitHub repository");
  const inputs = form.contentEl.all((el) => el.tag === "input");
  expect(inputs).toHaveLength(4);
  inputs[0]!.value = "https://github.com/example/new.git";
  inputs[1]!.value = "release";
  inputs[2]!.value = "new-user";
  inputs[3]!.value = "new-token";
  form.contentEl.querySelector("form")!.listeners.submit!({
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  });
  await f.done();
  expect(f.unlockGit).toHaveBeenCalled();
  expect(addRemote).toHaveBeenCalledWith(
    "https://github.com/example/new.git",
    "release",
    { username: "new-user", token: "new-token" },
  );
  f.modal.close();
});

it("uses saved remote credentials for fetch without prompting", async () => {
  const load = vi
    .spyOn(VaultGit.prototype, "loadCredentials")
    .mockResolvedValue({ username: "saved", token: "saved-token" });
  const fetch = vi.spyOn(VaultGit.prototype, "fetch").mockResolvedValue(head);
  const forget = vi
    .spyOn(VaultGit.prototype, "forgetCredentials")
    .mockResolvedValue();
  const f = await openModal(overview({ savedCredentials: ["origin"] }));
  expect(f.button("Forget token · example/vault")).toBeDefined();
  f.button("Fetch").listeners.click!();
  await f.done();
  expect(f.unlockGit).toHaveBeenCalled();
  expect(load).toHaveBeenCalledWith("origin");
  expect(fetch).toHaveBeenCalledWith({
    username: "saved",
    token: "saved-token",
  });
  expect(Modal.opened).toHaveLength(1);
  f.button("Forget token · example/vault").listeners.click!({
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  });
  let confirmation = Modal.opened.at(-1)!;
  expect(f.text(confirmation.contentEl)).toContain("Forget GitHub token");
  f.button("Cancel", confirmation.contentEl).listeners.click!();
  await f.done();
  expect(forget).not.toHaveBeenCalled();
  f.button("Forget token · example/vault").listeners.click!({
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  });
  confirmation = Modal.opened.at(-1)!;
  f.button("Confirm", confirmation.contentEl).listeners.click!();
  await f.done();
  expect(f.unlockGitIfStored).toHaveBeenCalled();
  expect(forget).toHaveBeenCalledWith("origin");
  f.modal.close();
});

it("offers token removal for each saved remote and uses cloud icons", async () => {
  const forget = vi
    .spyOn(VaultGit.prototype, "forgetCredentials")
    .mockResolvedValue();
  const f = await openModal(
    overview({ savedCredentials: ["origin", "backup"] }),
  );
  const option = f.content.all(
    (el) => el.attributes["data-value"] === "backup",
  )[0]!;
  expect(
    option.all((el) => el.attributes["data-icon"] === "cloud"),
  ).toHaveLength(1);
  f.button("Forget token · example/backup").listeners.click!({
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  });
  const confirmation = Modal.opened.at(-1)!;
  expect(f.text(confirmation.contentEl)).toContain("backup");
  f.button("Confirm", confirmation.contentEl).listeners.click!();
  await f.done();
  expect(forget).toHaveBeenCalledWith("backup");
  f.modal.close();
});

it("pushes after planning without a confirmation dialog", async () => {
  const auth = { username: "saved", token: "saved-token" };
  vi.spyOn(VaultGit.prototype, "loadCredentials").mockResolvedValue(auth);
  const plan = {
    state: { repo: overview().repo, status: [], index: "" },
    url: "https://github.com/example/vault.git",
    branch: "main",
    commits: overview().history,
  };
  const planning = vi
    .spyOn(VaultGit.prototype, "planPush")
    .mockResolvedValue(plan);
  const push = vi.spyOn(VaultGit.prototype, "push").mockResolvedValue();
  const f = await openModal();
  f.button("Push").listeners.click!();
  await f.done();
  expect(planning).toHaveBeenCalledWith(auth);
  expect(push).toHaveBeenCalledWith(plan, auth);
  expect(Modal.opened).toHaveLength(1);
  f.modal.close();
});

it("prompts for missing remote credentials and saves them for later use", async () => {
  const load = vi
    .spyOn(VaultGit.prototype, "loadCredentials")
    .mockResolvedValue(null);
  const save = vi
    .spyOn(VaultGit.prototype, "saveCredentials")
    .mockResolvedValue();
  const fetch = vi.spyOn(VaultGit.prototype, "fetch").mockResolvedValue(head);
  const f = await openModal();
  f.button("Fetch").listeners.click!();
  await vi.waitFor(() => expect(Modal.opened).toHaveLength(2));
  const authentication = Modal.opened.at(-1)!;
  expect(f.text(authentication.contentEl)).toContain("GitHub authentication");
  const inputs = authentication.contentEl.all((el) => el.tag === "input");
  inputs[0]!.value = "entered-user";
  inputs[1]!.value = "entered-token";
  authentication.contentEl.querySelector("form")!.listeners.submit!({
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  });
  await f.done();
  expect(save).toHaveBeenCalledWith("origin", {
    username: "entered-user",
    token: "entered-token",
  });
  expect(fetch).toHaveBeenCalledWith({
    username: "entered-user",
    token: "entered-token",
  });
  f.button("Fetch").listeners.click!();
  await f.done();
  expect(load).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  f.modal.close();
});

it("commits with the status message and asks for Git author fields only when needed", async () => {
  const identity = vi.spyOn(VaultGit.prototype, "identity").mockResolvedValue({
    name: "Configured",
    email: "configured@example.test",
  });
  const commit = vi
    .spyOn(VaultGit.prototype, "commit")
    .mockResolvedValue("b".repeat(40));
  const f = await openModal();
  const messageInput = () =>
    f.content.all(
      (el) =>
        el.tag === "input" && el.attributes["aria-label"] === "Commit message",
    )[0]!;
  f.button("Commit").listeners.click!();
  await f.done();
  expect(f.text(f.content)).toContain("Enter a commit message.");
  let input = messageInput();
  input.value = "Configured commit";
  input.listeners.input!();
  f.button("Commit").listeners.click!();
  expect(Modal.opened).toHaveLength(1);
  await f.done();
  expect(commit).toHaveBeenCalledWith(expect.anything(), "Configured commit", {
    name: "Configured",
    email: "configured@example.test",
  });
  expect(f.text(Modal.opened.at(-1)!.contentEl)).not.toContain(
    "Git author details",
  );

  identity.mockResolvedValue({ name: "", email: "" });
  input = messageInput();
  input.value = "Manual commit";
  input.listeners.input!();
  f.button("Commit").listeners.click!();
  await vi.waitFor(() =>
    expect(f.text(Modal.opened.at(-1)!.contentEl)).toContain(
      "Git author details",
    ),
  );
  const form = Modal.opened.at(-1)!;
  const inputs = form.contentEl.all((el) => el.tag === "input");
  expect(inputs).toHaveLength(2);
  inputs[0]!.value = "Manual Author";
  inputs[1]!.value = "manual@example.test";
  form.contentEl.querySelector("form")!.listeners.submit!({
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  });
  await f.done();
  expect(commit).toHaveBeenLastCalledWith(expect.anything(), "Manual commit", {
    name: "Manual Author",
    email: "manual@example.test",
  });
  f.modal.close();
});
