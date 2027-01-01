import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type RemoteSyncPlugin from "../src/main";
import type { SyncExecutor } from "../src/sync/SyncExecutor";
import { SyncReviewModal } from "../src/ui/SyncReviewModal";
import { reconcile } from "../src/sync/ReconciliationEngine";
import { baseline, file, memoryStore, snapshot } from "./helpers";
import { Modal, UiElement } from "./ui-host";
import { dismissNotifications } from "../src/ui/Notifications";
import type { Operation, Review } from "../src/sync/types";

function fixture(loaded = true) {
  const local = snapshot(
    Array.from({ length: 28 }, (_, i) => file(`images/${i}.jpg`)),
  );
  const remote = snapshot();
  const review = {
    local,
    remote,
    changes: reconcile(local, remote, {}),
    context: "test",
  };
  const state = memoryStore();
  const apply = vi.fn<SyncExecutor["apply"]>(async () => []);
  let pending = Promise.resolve();
  const plugin = {
    localFolder: "materials",
    localFolders: ["materials", ""],
    selectLocalFolder: vi.fn(async (_path: string) => {}),
    credentials: { unlocked: true, credentials: { folderName: "Test" } },
    state,
    context: () => "test",
    executor: { apply, cancel: vi.fn() },
    scan: vi.fn<RemoteSyncPlugin["scan"]>(async () => review),
    run: (task: () => Promise<void>) => {
      pending = task();
    },
  };
  const modal = new SyncReviewModal(
    {} as App,
    plugin as unknown as RemoteSyncPlugin,
    loaded ? review : undefined,
  );
  const content = modal.contentEl as unknown as UiElement;
  const button = (text: string, root = content) => {
    const found = root.all(
      (el) =>
        el.tag === "button" &&
        (el.textContent === text || el.attributes["aria-label"] === text),
    )[0];
    if (!found) throw new Error(`Missing button: ${text}`);
    return found;
  };
  const suggestions = () =>
    content.all(
      (el) => el.attributes["aria-label"] === "Apply Suggestions",
    )[0]!;
  const suggest = (enabled = true) => {
    const input = suggestions();
    input.checked = enabled;
    input.listeners.change!();
  };
  const action = (path: string) =>
    content.all(
      (el) => el.attributes["aria-label"] === `Action for ${path}`,
    )[0]!;
  const choose = (path: string, value: string) => {
    const select = action(path);
    select.value = value;
    select.listeners.change!();
  };
  const openFile = (path = "images/0.jpg") => {
    const folder = path.slice(0, path.lastIndexOf("/"));
    if (folder && button(folder).attributes["aria-expanded"] === "false")
      button(folder).listeners.click!();
  };
  const rows = () =>
    content.all((el) => el.classes.has("remote-sync-tree-entry"));
  const status = () => content.querySelector('[role="status"]')!.textContent;
  const filterOption = (id: string) =>
    content
      .querySelector(".remote-sync-filter-section")!
      .all((el) => el.attributes["data-value"] === id)[0]!;
  const side = (label: "Local" | "Remote") =>
    content
      .querySelector(".remote-sync-filter-sides")!
      .all((el) => el.attributes["aria-label"] === label)[0]!;
  const showSide = (label: "Local" | "Remote", checked: boolean) => {
    const input = side(label);
    input.checked = checked;
    input.listeners.change!();
  };
  return {
    modal,
    content,
    button,
    suggestions,
    suggest,
    action,
    choose,
    openFile,
    rows,
    status,
    filterOption,
    side,
    showSide,
    plugin,
    apply,
    review,
    done: () => pending,
  };
}

describe("sync review modal", () => {
  afterEach(() => dismissNotifications());
  beforeEach(() => {
    Modal.opened = [];
  });

  it("starts with 28 additions collapsed into one folder and none queued", () => {
    const f = fixture();
    expect(() => f.modal.open()).not.toThrow();
    expect(f.rows()).toHaveLength(1);
    expect(f.action("images").value).toBe("skip");
    expect(f.suggestions().checked).toBe(false);
    expect(
      f.content
        .all((el) => el.attributes.type === "checkbox")
        .map((el) => el.attributes["aria-label"]),
    ).toEqual(["Apply Suggestions", "Local", "Remote"]);
    expect(f.side("Local").checked).toBe(true);
    expect(f.side("Remote").checked).toBe(true);
    expect(f.button("Apply Selected").disabled).toBe(true);
    expect(f.status()).toBe("Selected operations: 0");
    expect(f.apply).not.toHaveBeenCalled();
  });

  it("places settings in a collapsible pane and actions in the top bar", () => {
    const f = fixture();
    f.modal.open();
    const pane = () => f.content.querySelector(".remote-sync-review-overview")!;
    const menu = () => f.button("Review settings");
    expect(pane().hidden).toBe(false);
    expect(menu().attributes["aria-expanded"]).toBe("true");
    expect(pane().querySelector(".remote-sync-locations")).not.toBeNull();
    expect(pane().querySelector(".remote-sync-filter-section")).not.toBeNull();
    expect(pane().contains(f.button("History"))).toBe(true);
    expect(
      pane()
        .querySelector(".remote-sync-filter-section")!
        .contains(f.button("History")),
    ).toBe(false);
    expect(
      pane()
        .querySelector(".remote-sync-filter-section")!
        .querySelector(".remote-sync-photo-selector"),
    ).not.toBeNull();
    expect(pane().parentElement).toBe(
      f.content.querySelector(".remote-sync-review-main")!.parentElement,
    );
    const top = f.content.querySelector(".remote-sync-review-top-actions")!;
    expect(top.contains(f.suggestions())).toBe(true);
    expect(top.all((el) => el.textContent === "Last Sync")).toHaveLength(1);
    expect(top.all((el) => el.textContent === "Scan")).toHaveLength(1);
    expect(
      f.content.all(
        (el) => el.attributes["aria-label"] === "Close review settings",
      ),
    ).toHaveLength(0);
    menu().listeners.click!();
    expect(pane().hidden).toBe(true);
    expect(menu().attributes["aria-expanded"]).toBe("false");
    menu().listeners.click!();
    expect(pane().hidden).toBe(false);
  });

  it("opens immediately with an indeterminate bar, then shows the completed review", async () => {
    const f = fixture(false);
    let finish!: (review: Review) => void;
    const pending = new Promise<Review>((resolve) => {
      finish = resolve;
    });
    f.plugin.scan.mockImplementation(async (onStatus) => {
      onStatus?.("Checking Google Drive…");
      return pending;
    });
    f.modal.open();
    expect(Modal.opened).toContain(f.modal);
    expect(
      f.content.querySelector("progress")!.attributes.value,
    ).toBeUndefined();
    expect(f.suggestions().disabled).toBe(true);
    expect(f.content.querySelector(".remote-sync-locations")).not.toBeNull();
    expect(
      f.content.querySelector(".remote-sync-filter-section"),
    ).not.toBeNull();
    expect(
      f.content.querySelector(".remote-sync-review-footer"),
    ).not.toBeNull();
    expect(
      f.content.querySelector(".remote-sync-scan-state")!.parentElement,
    ).toBe(f.content.querySelector(".remote-sync-files"));
    expect(f.plugin.scan).not.toHaveBeenCalled();
    const loading = f.modal.loadReview();
    await vi.waitFor(() => expect(f.plugin.scan).toHaveBeenCalledOnce());
    expect(f.status()).toBe("Checking Google Drive…");
    expect(
      f.content.querySelector(".remote-sync-scan-state")!.attributes[
        "aria-busy"
      ],
    ).toBe("true");
    expect(f.apply).not.toHaveBeenCalled();
    finish(f.review);
    await loading;
    expect(f.rows()).toHaveLength(1);
    expect(f.suggestions().disabled).toBe(false);
    expect(f.content.querySelector(".remote-sync-scan-state")).toBeNull();
  });

  it("shows a failed scan with retry instead of leaving an empty or stale review", async () => {
    const f = fixture(false);
    f.plugin.scan.mockRejectedValueOnce(new Error("Network unavailable"));
    f.modal.open();
    await expect(f.modal.loadReview()).rejects.toThrow("Network unavailable");
    expect(f.status()).toBe("Network unavailable");
    expect(f.content.querySelector(".remote-sync-scan-progress")).toBeNull();
    expect(f.rows()).toHaveLength(0);
    f.button("Retry").listeners.click!();
    await f.done();
    expect(f.rows()).toHaveLength(1);
    expect(f.apply).not.toHaveBeenCalled();
  });

  it("does not reopen or render a review that was closed during scanning", async () => {
    const f = fixture(false);
    let finish!: (review: Review) => void;
    f.plugin.scan.mockReturnValue(
      new Promise<Review>((resolve) => {
        finish = resolve;
      }),
    );
    f.modal.open();
    const loading = f.modal.loadReview();
    await vi.waitFor(() => expect(f.plugin.scan).toHaveBeenCalledOnce());
    f.modal.close();
    finish(f.review);
    await loading;
    expect(f.content.children).toHaveLength(0);
    expect(Modal.opened).not.toContain(f.modal);
    expect(f.apply).not.toHaveBeenCalled();
  });

  it("separates the folder metadata and keeps file evidence collapsed", () => {
    const f = fixture();
    f.modal.open();
    const locations = f.content.querySelector(".remote-sync-locations")!;
    expect(locations.children).toHaveLength(2);
    expect(f.content.all((el) => el.textContent === "Last Sync")).toHaveLength(
      1,
    );
    expect(
      f.content.all((el) => /Last scan:/i.test(el.textContent)),
    ).toHaveLength(0);
    expect(
      f
        .button("images")
        .all((el) => el.attributes["data-icon"] === "chevron-right"),
    ).toHaveLength(1);
    f.openFile();
    const toggle = f.button("Why is this file listed? images/0.jpg");
    const card = toggle.parentElement!.parentElement!;
    const fileChevrons = () =>
      toggle.all(
        (el) => el.attributes["data-icon"]?.startsWith("chevron-") === true,
      );
    expect(fileChevrons()).toHaveLength(0);
    expect(card.querySelector("strong")!.textContent).toBe("0.jpg");
    expect(toggle.attributes["aria-expanded"]).toBe("false");
    expect(
      card.all((el) =>
        el.textContent.includes(f.review.changes[0]!.explanation),
      ),
    ).toHaveLength(0);
    toggle.listeners.click!();
    expect(toggle.attributes["aria-expanded"]).toBe("true");
    expect(fileChevrons()).toHaveLength(0);
    expect(
      card.all((el) => el.textContent === f.review.changes[0]!.explanation),
    ).toHaveLength(1);
    expect(card.querySelector("pre")).toBeNull();
  });

  it("keeps the scrolled position when selecting, deselecting and changing the selection in bulk", () => {
    const f = fixture();
    f.modal.open();
    const list = () => f.content.querySelector(".remote-sync-files")!;
    f.openFile();
    list().scrollTop = 1380;
    const action = f.action("images/20.jpg");
    f.choose("images/20.jpg", "upload");
    expect(list().scrollTop).toBe(1380);
    expect(f.action("images/20.jpg")).toBe(action);
    expect(f.status()).toBe("Selected operations: 1");
    expect(f.button("Apply Selected").disabled).toBe(false);
    f.choose("images/20.jpg", "skip");
    expect(list().scrollTop).toBe(1380);
    expect(f.status()).toBe("Selected operations: 0");
    expect(f.button("Apply Selected").disabled).toBe(true);
    f.choose("images", "upload");
    expect(list().scrollTop).toBe(1380);
    f.choose("images", "skip");
    expect(list().scrollTop).toBe(1380);
  });

  it("updates file and group selections and the settings pane without rebuilding the review", () => {
    const f = fixture();
    f.modal.open();
    f.openFile();
    const list = f.content.querySelector(".remote-sync-files")!,
      pane = f.content.querySelector(".remote-sync-review-overview")!,
      first = f.action("images/0.jpg"),
      group = f.action("images");
    f.choose("images/0.jpg", "upload");
    expect(f.content.querySelector(".remote-sync-files")).toBe(list);
    expect(f.action("images/0.jpg")).toBe(first);
    expect(f.status()).toBe("Selected operations: 1");
    expect(group.value).toBe("mixed");
    f.choose("images", "upload");
    expect(f.status()).toBe("Selected operations: 28");
    expect(f.content.querySelector(".remote-sync-files")).toBe(list);
    expect(f.action("images")).toBe(group);
    expect(first.value).toBe("upload");
    f.choose("images", "skip");
    expect(f.status()).toBe("Selected operations: 0");
    f.suggest();
    expect(f.status()).toBe("Selected operations: 28");
    expect(f.content.querySelector(".remote-sync-files")).toBe(list);
    f.button("Review settings").listeners.click!();
    expect(pane.hidden).toBe(true);
    expect(f.content.querySelector(".remote-sync-review-overview")).toBe(pane);
    expect(f.content.querySelector(".remote-sync-files")).toBe(list);
    f.button("Review settings").listeners.click!();
    expect(pane.hidden).toBe(false);
    expect(f.content.querySelector(".remote-sync-files")).toBe(list);
  });

  it("keeps decisions across filtering and collapse and clears them on scan", async () => {
    const f = fixture();
    f.modal.open();
    f.openFile();
    f.choose("images/0.jpg", "upload");
    expect(f.status()).toBe("Selected operations: 1");
    f.button("Collapse all groups").listeners.click!();
    f.button("Conflicts 0").listeners.click!();
    f.button("All differences").listeners.click!();
    expect(f.button("images").attributes["aria-expanded"]).toBe("false");
    f.openFile();
    expect(f.action("images/0.jpg").value).toBe("upload");
    expect(f.button("Apply Selected").disabled).toBe(false);
    f.suggest();
    expect(f.status()).toBe("Selected operations: 28");
    f.suggest(false);
    expect(f.status()).toBe("Selected operations: 0");
    f.suggest();
    f.button("Scan").listeners.click!();
    await f.done();
    expect(f.plugin.scan).toHaveBeenCalledOnce();
    expect(f.action("images/0.jpg").value).toBe("skip");
    expect(f.button("Apply Selected").disabled).toBe(true);
    expect(f.apply).not.toHaveBeenCalled();
  });

  it.each([
    ["upload", "uploads", "Uploads"],
    ["download", "downloads", "Downloads"],
  ])(
    "requires confirmation and submits only the chosen %s",
    async (action, summaryClass, summaryTitle) => {
      const f = fixture();
      if (action === "download") {
        f.review.local = snapshot();
        f.review.remote = snapshot(
          ["images/0.jpg", "images/1.jpg"].map((path) =>
            file(path, "original", true),
          ),
        );
        f.review.changes = reconcile(f.review.local, f.review.remote, {});
      }
      f.modal.open();
      f.openFile();
      f.choose("images/0.jpg", action);
      f.button("Apply Selected").listeners.click!();
      expect(f.apply).not.toHaveBeenCalled();
      const confirmation = Modal.opened.at(-1)!;
      const summary = confirmation.contentEl.querySelector(
        `.remote-sync-summary-${summaryClass}`,
      )!;
      expect(summary.querySelector("h3")!.textContent).toBe(summaryTitle);
      expect(
        summary
          .querySelector(".remote-sync-summary-add")!
          .querySelector("strong")!.textContent,
      ).toBe("1");
      f.button("Confirm", confirmation.contentEl).listeners.click!();
      await f.done();
      expect(f.apply).toHaveBeenCalledOnce();
      const selected = f.apply.mock.calls[0]![1];
      expect(selected).toHaveLength(1);
      expect(selected[0]).toMatchObject({
        action,
        change: { path: "images/0.jpg" },
      });
    },
  );

  it("shows file progress beneath the status and retains the completed summary", async () => {
    const f = fixture();
    f.apply.mockImplementation(
      async (_review, selected, _confirmed, _mass, onProgress) => {
        const results: Operation[] = selected.map(({ change, action }, i) => ({
          id: String(i),
          session: "test",
          at: 1,
          context: "test",
          path: change.path,
          action,
          status: i === 20 ? "Failed" : "Success",
          before: { local: change.local, remote: change.remote },
        }));
        for (const [i, op] of results.entries()) {
          onProgress!(op, i + 1, selected.length);
          if (i === 19) {
            expect(f.status()).toBe("20/28 completed · 20 succeeded");
            const bar = f.content.querySelector("progress")!;
            expect(bar.hidden).toBe(false);
            expect(bar.value).toBe(20);
            expect(bar.max).toBe(28);
            expect(
              f.content.querySelector(".remote-sync-review-footer")!
                .children[1],
            ).toBe(bar);
          }
        }
        return results;
      },
    );
    f.modal.open();
    f.suggest();
    f.button("Apply Selected").listeners.click!();
    f.button("Confirm", Modal.opened.at(-1)!.contentEl).listeners.click!();
    await f.done();
    expect(f.status()).toBe("28/28 completed · 27 succeeded · 1 failed");
    expect(f.content.querySelector("progress")!.attributes["data-tone"]).toBe(
      "error",
    );
  });

  it("does not report unstarted cancelled files as completed", async () => {
    const f = fixture();
    f.apply.mockImplementation(async (_review, selected) =>
      selected.map(({ change, action }, i) => ({
        id: String(i),
        session: "test",
        at: 1,
        context: "test",
        path: change.path,
        action,
        status: i < 2 ? "Success" : "Cancelled",
        before: { local: change.local, remote: change.remote },
      })),
    );
    f.modal.open();
    f.suggest();
    f.button("Apply Selected").listeners.click!();
    f.button("Confirm", Modal.opened.at(-1)!.contentEl).listeners.click!();
    await f.done();
    expect(f.status()).toBe("2/28 completed · 2 succeeded · 26 cancelled");
    expect(f.content.querySelector("progress")!.value).toBe(2);
    expect(f.content.querySelector("progress")!.attributes["data-tone"]).toBe(
      "warning",
    );
    f.openFile();
    expect(
      f
        .rows()
        .filter(
          (row) =>
            row.children[0]!.querySelector("select")?.value === "upload" &&
            row.attributes["data-node"]?.startsWith("file:"),
        ),
    ).toHaveLength(26);
  });

  it("shows current-file bytes separately and waits for verification before counting success", async () => {
    const f = fixture();
    f.apply.mockImplementation(
      async (_review, selected, _confirmed, _mass, onProgress, onTransfer) => {
        const path = selected[0]!.change.path,
          total = 64 * 1024 * 1024;
        onTransfer!([
          {
            path,
            direction: "upload",
            transferred: 16 * 1024 * 1024,
            total,
            phase: "transferring",
          },
        ]);
        const bar = f.content.querySelector(
          ".remote-sync-file-transfer-progress",
        )!;
        expect(
          f.content.querySelector(".remote-sync-file-transfer")!.hidden,
        ).toBe(false);
        expect(bar.value).toBe(16 * 1024 * 1024);
        expect(bar.max).toBe(total);
        expect(
          f.content.querySelector(".remote-sync-file-transfer-label")!
            .textContent,
        ).toContain("16.00 MiB / 64.00 MiB · 25%");
        expect(f.status()).toBe("0/1 completed · 0 succeeded");
        onTransfer!([
          {
            path,
            direction: "upload",
            transferred: total,
            total,
            phase: "verifying",
          },
        ]);
        expect(
          f.content.querySelector(".remote-sync-file-transfer-label")!
            .textContent,
        ).toContain("Verifying");
        expect(f.status()).toBe("0/1 completed · 0 succeeded");
        const op: Operation = {
          id: "test",
          session: "test",
          at: 1,
          context: "test",
          path,
          action: "upload",
          status: "Success",
          before: { local: selected[0]!.change.local, remote: null },
        };
        onTransfer!([]);
        onProgress!(op, 1, 1);
        return [op];
      },
    );
    f.modal.open();
    f.openFile();
    f.choose("images/0.jpg", "upload");
    f.button("Apply Selected").listeners.click!();
    f.button("Confirm", Modal.opened.at(-1)!.contentEl).listeners.click!();
    await f.done();
    expect(f.status()).toBe("1/1 completed · 1 succeeded");
    expect(f.content.querySelector(".remote-sync-file-transfer")!.hidden).toBe(
      true,
    );
  });
});

it("keeps already synchronized files inspectable and individually actionable in In sync", async () => {
  const f = fixture();
  const original = baseline("images/unchanged.jpg");
  f.review.local = snapshot([original.local!]);
  f.review.remote = snapshot([original.remote!]);
  f.review.changes = reconcile(f.review.local, f.review.remote, {
    [original.key]: original,
  });
  f.modal.open();
  expect(f.rows()).toHaveLength(0);
  expect(f.content.querySelector(".remote-sync-empty")!.textContent).toBe(
    "Everything is up to date",
  );
  expect(f.suggestions().disabled).toBe(true);
  const inSync = f.content.querySelector(".remote-sync-tree-in-sync")!;
  expect(inSync.querySelector("strong")!.textContent).toBe("1");
  const option = f.filterOption("equal");
  expect(
    option.querySelector(".remote-sync-selector-icon")!.attributes["data-icon"],
  ).toBe("check");
  option.listeners.click!();
  expect(f.rows()).toHaveLength(1);
  f.choose(original.path, "accept");
  expect(f.status()).toBe("Selected operations: 1");
  f.button("Apply Selected").listeners.click!();
  f.button("Confirm", Modal.opened.at(-1)!.contentEl).listeners.click!();
  await f.done();
  expect(f.apply.mock.calls[0]![1]).toEqual([
    { change: f.review.changes[0], action: "accept" },
  ]);
});

it("switches local folders with the shared selector and clears stale selections", async () => {
  const f = fixture();
  f.plugin.selectLocalFolder.mockImplementation(async (path) => {
    f.plugin.localFolder = path;
  });
  f.modal.open();
  f.suggest();
  const trigger = f.content.all(
    (element) => element.attributes["aria-label"] === "Local folder",
  )[0]!;
  expect(trigger.tag).toBe("summary");
  expect(
    f.content.all((el) => el.classes.has("remote-sync-selector-heading"))[0]!
      .textContent,
  ).toBe("Local Folder");
  const rootOption = f.content.all(
    (element) => element.attributes["data-value"] === "",
  )[0]!;
  rootOption.listeners.click!();
  await f.done();
  expect(f.plugin.selectLocalFolder).toHaveBeenCalledWith("");
  expect(f.plugin.scan).toHaveBeenCalledOnce();
  expect(f.status()).toBe("Selected operations: 0");
  expect(f.apply).not.toHaveBeenCalled();
});

it("switches remote profiles through a fresh scan and clears the previous file selection", async () => {
  const f = fixture();
  const profiles = [
    { id: "first", name: "First remote", accountRef: "one" },
    { id: "second", name: "Second remote", accountRef: "two" },
  ];
  let active = profiles[0]!;
  Object.assign(f.plugin.credentials, {
    remotes: profiles,
    account: (ref: string) => ({ accountEmail: `${ref}@example.test` }),
  });
  Object.defineProperty(f.plugin.credentials, "activeRemote", {
    get: () => active,
  });
  Object.assign(f.review, {
    profileId: "first",
    remoteName: "First remote",
    selectionVersion: 0,
  });
  const selectRemote = vi.fn(async (id: string) => {
    active = profiles.find((p) => p.id === id)!;
    extended.selectionVersion++;
  });
  const extended = Object.assign(f.plugin, {
    selectionVersion: 0,
    selectRemote,
  });
  f.plugin.scan.mockImplementation(async () => ({
    ...f.review,
    profileId: active.id,
    remoteName: active.name,
    selectionVersion: extended.selectionVersion,
  }));
  f.modal.open();
  f.suggest();
  const selector = f.content.all(
    (el) => el.attributes["aria-label"] === "Remote profile",
  )[0]!;
  expect(selector.tag).toBe("summary");
  expect(
    f.content.all((el) => el.classes.has("remote-sync-selector-heading"))[1]!
      .textContent,
  ).toBe("Remote Folder");
  const option = f.content.all(
    (el) => el.attributes["data-value"] === "second",
  )[0]!;
  option.listeners.click!();
  await f.done();
  expect(selectRemote).toHaveBeenCalledWith("second");
  expect(f.plugin.scan).toHaveBeenCalledOnce();
  expect(f.status()).toBe("Selected operations: 0");
  expect(f.apply).not.toHaveBeenCalled();
  f.suggest();
  f.button("Apply Selected").listeners.click!();
  expect(
    f.content.all((el) => el.attributes["aria-label"] === "Remote profile")[0]!
      .attributes["aria-disabled"],
  ).toBe("true");
  Modal.opened.at(-1)!.contentEl.all((el) => el.textContent === "Cancel")[0]!
    .listeners.click!();
  await f.done();
  f.modal.close();
});

it("shows separate upload/download bars and removes only the completed transfer", async () => {
  const f = fixture();
  f.apply.mockImplementation(
    async (_review, _selected, _confirmed, _mass, _onProgress, onTransfer) => {
      const upload = {
        path: "images/a.jpg",
        direction: "upload" as const,
        transferred: 4,
        total: 8,
        phase: "transferring" as const,
      };
      const download = {
        path: "other/a.jpg",
        direction: "download" as const,
        transferred: 2,
        total: 8,
        phase: "transferring" as const,
      };
      onTransfer!([upload, download]);
      const rows = () =>
        f.content.all((element) =>
          element.classes.has("remote-sync-transfer-row"),
        );
      expect(rows()).toHaveLength(2);
      expect(rows()[0]!.children[0]!.textContent).toContain(
        "Uploading · images/a.jpg",
      );
      expect(rows()[1]!.children[0]!.textContent).toContain(
        "Downloading · other/a.jpg",
      );
      expect(rows().map((row) => row.children[1]!.value)).toEqual([4, 2]);
      expect(f.status()).toBe("0/1 completed · 0 succeeded");
      f.button("Cancel Transfers").listeners.click!();
      expect(f.plugin.executor.cancel).toHaveBeenCalledOnce();
      onTransfer!([download]);
      expect(rows()).toHaveLength(1);
      expect(rows()[0]!.children[0]!.textContent).toContain("Downloading");
      expect(
        f.content.querySelector(".remote-sync-file-transfer")!.hidden,
      ).toBe(false);
      onTransfer!([]);
      expect(rows()).toHaveLength(0);
      expect(
        f.content.querySelector(".remote-sync-file-transfer")!.hidden,
      ).toBe(true);
      return [];
    },
  );
  f.modal.open();
  f.openFile();
  f.choose("images/0.jpg", "upload");
  f.button("Apply Selected").listeners.click!();
  f.button("Confirm", Modal.opened.at(-1)!.contentEl).listeners.click!();
  await f.done();
});

it("keeps filters in sync and surfaces blocked rows without a dedicated filter", () => {
  const f = fixture();
  f.review.local = snapshot([file("local.md"), file("conflict.md")]);
  f.review.remote = snapshot([file("conflict.md", "edit", true)]);
  f.review.remote.blocked = ["blocked.md"];
  f.review.changes = reconcile(f.review.local, f.review.remote, {});
  f.modal.open();
  const section = f.content.querySelector(".remote-sync-filter-section")!;
  const summary = section.querySelector("summary")!;
  const option = (id: string) =>
    section.all((el) => el.attributes["data-value"] === id)[0]!;
  expect(section.children[0]!.textContent).toBe("Filter");
  expect(summary.querySelector(".remote-sync-selector-heading")).toBeNull();
  expect(option("blocked")).toBeUndefined();
  expect(option("review")).toBeUndefined();
  expect(option("rename").querySelector("strong")!.textContent).toBe("Moved");
  const blockedRow = f.button(
    "Why is this file listed? blocked.md",
  ).parentElement!;
  expect(
    blockedRow.querySelector(".remote-sync-tree-action")!.querySelector("span")!
      .textContent,
  ).toBe("Blocked");
  expect(f.action("blocked.md")).toBeUndefined();
  const checkFilter = (id: string, title: string, rows: number) => {
    expect(summary.querySelector("strong")!.textContent).toBe(title);
    expect(option(id).attributes["aria-selected"]).toBe("true");
    expect(f.rows()).toHaveLength(rows);
    expect(f.button("All differences").attributes["aria-pressed"]).toBe(
      String(id === "all"),
    );
  };
  option("addition").listeners.click!();
  checkFilter("addition", "Added", 1);
  expect(
    f.content.querySelector(".remote-sync-warnings")!.children[0]!.textContent,
  ).toContain("1 blocked entry cannot be synchronized");
  option("all").listeners.click!();
  checkFilter("all", "All differences", 3);
  f.button("Conflicts 1").listeners.click!();
  checkFilter("conflict", "Conflicts", 1);
  option("all").listeners.click!();
  checkFilter("all", "All differences", 3);
  option("conflict").listeners.click!();
  checkFilter("conflict", "Conflicts", 1);
  f.button("All differences").listeners.click!();
  checkFilter("all", "All differences", 3);
});

it("shows detected change ratios and styles choices independently of those totals", () => {
  const f = fixture();
  const modified = baseline("modify.md", "before modification");
  const deleted = baseline("delete.md", "before deletion");
  const moved = baseline("move-before.md", "before move");
  const conflictingMove = baseline(
    "conflicting-move.md",
    "before conflicting move",
  );
  f.review.local = snapshot([
    file("local.md"),
    file(modified.path, "after modification"),
    file("move-after.md", "before move"),
    file("conflict.md"),
    conflictingMove.local!,
  ]);
  f.review.remote = snapshot([
    file("remote.md", "new remote content", true),
    modified.remote!,
    deleted.remote!,
    moved.remote!,
    file("conflict.md", "edit", true),
    {
      ...file("conflicting-move-new.md", "after conflicting move", true),
      id: conflictingMove.remoteId,
    },
  ]);
  f.review.changes = reconcile(f.review.local, f.review.remote, {
    [modified.key]: modified,
    [deleted.key]: deleted,
    [moved.key]: moved,
    [conflictingMove.key]: conflictingMove,
  });
  f.modal.open();
  const legend = f.content.querySelector(".remote-sync-tree-legend")!;
  const meter = f.content.querySelector(".remote-sync-tree-meter")!;
  const tone = (path: string) =>
    f.action(path).parentElement!.attributes["data-tone"];
  expect(legend.children.map((el) => el.children.at(-1)!.textContent)).toEqual([
    "2 Added",
    "1 Modified",
    "1 Deleted",
    "1 Moved",
    "2 Conflicts",
  ]);
  const section = f.content.querySelector(".remote-sync-filter-section")!;
  for (const [index, id] of [
    "addition",
    "modification",
    "deletion",
    "rename",
    "conflict",
  ].entries()) {
    const option = section.all((el) => el.attributes["data-value"] === id)[0]!;
    expect(
      option.querySelector(".remote-sync-selector-icon")!.attributes[
        "data-icon"
      ],
    ).toBe(legend.children[index]!.children[0]!.attributes["data-icon"]);
  }
  expect(meter.children.map((el) => el.style.flexGrow)).toEqual([
    "2",
    "1",
    "1",
    "1",
    "2",
  ]);
  expect(tone("conflict.md")).toBe("review");
  expect(tone(conflictingMove.path)).toBe("review");
  expect(tone("local.md")).toBe("skip");
  f.choose("local.md", "upload");
  f.choose("remote.md", "download");
  f.choose("modify.md", "use-local");
  f.choose("delete.md", "trash-remote");
  f.choose("move-before.md", "local-path");
  expect(
    ["local.md", "remote.md", "modify.md", "delete.md", "move-before.md"].map(
      tone,
    ),
  ).toEqual(["upload", "download", "upload", "delete", "move"]);
  expect(meter.children.map((el) => el.style.flexGrow)).toEqual([
    "2",
    "1",
    "1",
    "1",
    "2",
  ]);
  f.button("Conflicts 2").listeners.click!();
  expect(f.rows()).toHaveLength(2);
  expect(f.action(conflictingMove.path)).toBeDefined();
  f.showSide("Local", false);
  expect(f.rows()).toHaveLength(2);
  for (const filter of ["modification", "deletion", "rename"]) {
    f.filterOption(filter).listeners.click!();
    expect(f.rows()).toHaveLength(0);
    f.showSide("Local", true);
    expect(f.rows()).toHaveLength(1);
    f.showSide("Local", false);
  }
  expect(
    f.content
      .querySelector(".remote-sync-review-header")!
      .all((el) => el.attributes["data-icon"] === "refresh-cw"),
  ).toHaveLength(0);
});

it("toggles suggestions only for entries matching the category and side filters", () => {
  const f = fixture();
  f.review.local = snapshot([
    file("Local notes/a.md"),
    file("Local notes/b.md"),
    file("matching.md", "same content"),
  ]);
  f.review.remote = snapshot([
    file("Remote notes/c.md", "remote content", true),
    file("matching.md", "same content", true),
  ]);
  f.review.changes = reconcile(f.review.local, f.review.remote, {});
  f.modal.open();
  f.filterOption("addition").listeners.click!();
  expect(f.rows()).toHaveLength(2);
  f.suggest();
  expect(f.status()).toBe("Selected operations: 3");
  f.suggest(false);
  expect(f.status()).toBe("Selected operations: 0");

  f.showSide("Remote", false);
  expect(f.rows()).toHaveLength(1);
  expect(f.button("Local notes").attributes["aria-expanded"]).toBe("false");
  f.suggest();
  expect(f.action("Local notes").value).toBe("upload");
  expect(f.status()).toBe("Selected operations: 2");

  f.showSide("Local", false);
  expect(f.rows()).toHaveLength(0);
  expect(f.suggestions().disabled).toBe(true);
  f.showSide("Remote", true);
  expect(f.rows()).toHaveLength(1);
  expect(f.action("Remote notes").value).toBe("skip");
  expect(f.suggestions().checked).toBe(false);
  f.suggest();
  expect(f.status()).toBe("Selected operations: 3");

  f.showSide("Local", true);
  f.showSide("Remote", false);
  expect(f.suggestions().checked).toBe(true);
  f.suggest(false);
  expect(f.action("Local notes").value).toBe("skip");
  expect(f.status()).toBe("Selected operations: 1");

  f.button("All differences").listeners.click!();
  expect(f.action("Remote notes")).toBeUndefined();
  f.showSide("Remote", true);
  expect(f.action("Remote notes").value).toBe("download");
  expect(f.action("matching.md").value).toBe("skip");
  f.suggest();
  expect(f.status()).toBe("Selected operations: 4");
  expect(f.apply).not.toHaveBeenCalled();
});

it("aggregates the 342-file design fixture and updates decisions and readiness in place", async () => {
  const f = fixture();
  const paths = (folder: string, count: number) =>
    Array.from({ length: count }, (_, index) => `${folder}/${index}.md`);
  // Additions let us exercise the mock's readiness with single-action suggestions.
  // The engine gives one-sided modifications more than one possible action.
  const outgoing = [
    ...paths("Projects/Website", 48),
    ...paths("Projects/Research", 52),
    ...paths("Projects/Planning", 28),
    ...paths("Daily notes/Oct", 31),
    ...paths("Daily notes/Nov", 30),
    ...paths("Daily notes/Dec", 31),
    ...paths("Daily notes/2027", 4),
    ...paths("Archive", 8),
  ];
  const incoming = [
    ...paths("Resources/Books", 42),
    ...paths("Resources/Reference", 42),
    ...paths("Archive/Meeting notes", 24),
  ];
  const conflicts = ["Archive/Budget.md", "Archive/Roadmap.md"];
  const unchanged = "Projects/Research/unchanged.md";
  const original = baseline(unchanged);
  const local = snapshot([
    ...[...outgoing, ...conflicts].map((path) => file(path)),
    original.local!,
  ]);
  const remote = snapshot([
    ...incoming.map((path) => file(path, "original", true)),
    ...conflicts.map((path) => file(path, "edit", true)),
    original.remote!,
  ]);
  remote.folderShared = { Archive: true };
  f.review.local = local;
  f.review.remote = remote;
  f.review.changes = reconcile(local, remote, { [unchanged]: original });
  f.modal.open();
  expect(f.rows()).toHaveLength(7);
  expect(
    f.content
      .querySelector(".remote-sync-tree-changed")!
      .querySelector("strong")!.textContent,
  ).toBe("342");
  expect(
    f.button("Archive").parentElement!.classes.has("remote-sync-tree-shared"),
  ).toBe(true);
  expect(f.button("Archive").attributes["aria-expanded"]).toBe("true");
  expect(
    f
      .button("2 sibling files — First-sync conflict — Archive")
      .all((el) => el.attributes["data-icon"] === "chevron-right"),
  ).toHaveLength(1);
  expect(f.action("Archive")).toBeUndefined();
  expect(f.action("Archive — First-sync conflict").value).toBe("");
  expect(f.status()).toBe("Selected operations: 0");
  f.suggest();
  expect(f.status()).toBe("Selected operations: 340");
  f.button("Projects").listeners.click!();
  expect(f.rows()).toHaveLength(10);
  f.choose("Projects", "skip");
  expect(f.status()).toBe("Selected operations: 212");
  f.choose("Projects", "upload");
  expect(f.status()).toBe("Selected operations: 340");
  f.button("Projects/Research").listeners.click!();
  expect(f.rows()).toHaveLength(62);
  f.choose("Projects/Research/0.md", "skip");
  expect(f.action("Projects").value).toBe("mixed");
  expect(f.status()).toBe("Selected operations: 339");
  f.button("Conflicts 2").listeners.click!();
  expect(f.rows()).toHaveLength(4);
  expect(f.action("Archive — First-sync conflict").disabled).toBe(false);
  f.choose("Archive/Budget.md", "use-local");
  expect(f.rows()).toHaveLength(4);
  expect(f.action("Archive/Budget.md").value).toBe("use-local");
  expect(f.action("Archive — First-sync conflict").value).toBe("mixed");
  expect(
    f.content.querySelector(".remote-sync-tree-pending")!.textContent,
  ).toBe("1 conflict needs a decision");
  f.button("All differences").listeners.click!();
  expect(f.action("Projects").value).toBe("mixed");
  expect(f.action("Projects/Research/0.md").value).toBe("skip");
  f.button("Apply Selected").listeners.click!();
  expect(f.apply).not.toHaveBeenCalled();
  f.button("Confirm", Modal.opened.at(-1)!.contentEl).listeners.click!();
  await f.done();
  expect(f.apply).toHaveBeenCalledOnce();
  const plan = f.apply.mock.calls[0]![1];
  expect(plan).toHaveLength(340);
  expect(new Set(plan.map(({ change }) => change.key)).size).toBe(340);
  expect(plan.map(({ change }) => change.path)).not.toContain(unchanged);
  expect(plan.map(({ change }) => change.path)).not.toContain(
    "Archive/Roadmap.md",
  );
});
