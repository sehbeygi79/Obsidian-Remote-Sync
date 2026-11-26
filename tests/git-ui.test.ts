import { afterEach, expect, it, vi } from "vitest";
import { VaultGit } from "../src/git/VaultGit";
import type RemoteSyncPlugin from "../src/main";
import { GitModal } from "../src/ui/GitModal";
import type { UiElement } from "./ui-host";

afterEach(() => vi.restoreAllMocks());

it("gives one Git section the content area and keeps Graph View empty", async () => {
  vi.spyOn(VaultGit.prototype, "hasRepository").mockResolvedValue(true);
  vi.spyOn(VaultGit.prototype, "interrupted").mockResolvedValue(false);
  vi.spyOn(VaultGit.prototype, "overview").mockResolvedValue({
    repo: {
      branch: "main",
      head: "a".repeat(40),
      remote: null,
      upstream: null,
      pending: false,
    },
    status: [],
    index: "",
    remote: null,
    scope: [""],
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
        oid: "a".repeat(40),
        author: "Author",
        timestamp: 1,
        subject: "First commit",
      },
    ],
  });
  let operation: Promise<void> | undefined;
  const plugin = {
    app: { vault: {} },
    privateDirectory: ".obsidian/remote-sync",
    run: (task: () => Promise<void>) => {
      operation = task();
    },
  } as unknown as RemoteSyncPlugin;
  const modal = new GitModal(plugin);
  modal.open();
  await operation;
  const content = modal.contentEl as unknown as UiElement;
  const toggles = () =>
    content.all((el) => el.classes.has("remote-sync-git-section-toggle"));
  const panels = () => content.all((el) => el.attributes.role === "region");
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
  const search = panels()[0]!.all((el) => el.tag === "input")[0]!;
  search.value = "missing";
  search.listeners.input!();
  expect(panels()[0]!.all((el) => el.textContent === "Draft.md")).toHaveLength(
    1,
  );
  expect(
    panels()[0]!.all((el) => el.textContent === "No matching changes."),
  ).toHaveLength(1);
  expect(
    panels()[0]!.all(
      (el) => el.attributes["aria-label"] === "Unstage all files",
    ),
  ).toHaveLength(1);
  toggles()[1]!.listeners.click!();
  expectOpen(1);
  expect(
    panels()[1]!.all((el) => el.textContent === "First commit"),
  ).toHaveLength(1);
  toggles()[2]!.listeners.click!();
  expectOpen(2);
  expect(panels()[2]!.children).toHaveLength(0);
  toggles()[0]!.listeners.click!();
  expectOpen(0);
  modal.close();
});
