import { describe, expect, it } from "vitest";
import { reconcile } from "../src/sync/ReconciliationEngine";
import { ReviewTreeModel } from "../src/ui/ReviewTreeModel";
import { baseline, file, snapshot } from "./helpers";

describe("Review Status tree decisions", () => {
  it("aggregates thousands of deeply nested changes and counts each key once", () => {
    const count = 4_000;
    const sample = reconcile(snapshot([file("sample")]), snapshot(), {})[0]!;
    const changes = Array.from({ length: count }, (_, i) => ({
      ...sample,
      key: `file-${i}`,
      path: `Projects/Year/Month/Week/Day/Folder ${i % 20}/file-${i}`,
    }));
    const tree = new ReviewTreeModel([...changes, changes[0]!]);
    expect(tree.total).toBe(count);
    expect(tree.roots).toHaveLength(1);
    const root = tree.roots[0]!;
    expect(root.count).toBe(count);
    expect(root.status?.classification).toBe("Local addition");
    expect(tree.plan()).toEqual([]);
    expect(tree.changeCounts.addition).toBe(count);
    tree.choose(root, "upload");
    expect(tree.plan()).toHaveLength(count);
    const leaf =
      root.children[0]!.children[0]!.children[0]!.children[0]!.children[0]!
        .children[0]!;
    expect(tree.choose(leaf, "skip").size).toBe(7);
    expect(root.decisions).toEqual(
      new Map([
        ["upload", count - 1],
        ["skip", 1],
      ]),
    );
    expect(tree.ready).toBe(count - 1);
    expect(tree.changeCounts.addition).toBe(count);
  });

  it("groups root siblings and keeps different permission sets in separate groups", () => {
    const local = snapshot([file("a.md"), file("b.md"), file("docs/draft")]);
    const denied = file("docs/private", "original", true);
    const remote = snapshot([denied]);
    remote.folderWrite = { "": true, docs: false };
    const changes = reconcile(local, remote, {});
    const tree = new ReviewTreeModel(changes);
    const siblingGroup = tree.roots.find((node) => node.kind === "group")!;
    expect(siblingGroup.count).toBe(2);
    expect(tree.choose(siblingGroup, "download").size).toBe(0);
    tree.choose(siblingGroup, "upload");
    expect(tree.plan().map(({ change }) => change.path)).toEqual([
      "a.md",
      "b.md",
    ]);

    const updated = ["Projects/normal", "Projects/restricted"].map((path) =>
      baseline(path),
    );
    const permitted = snapshot(updated.map(({ remote }) => remote!));
    permitted.files["Projects/restricted"]!.permissions = {
      download: true,
      edit: false,
      trash: false,
      rename: false,
      move: false,
    };
    permitted.folderWrite = { "": true, Projects: true };
    const permissionTree = new ReviewTreeModel(
      reconcile(
        snapshot(updated.map(({ path }) => file(path, "edit"))),
        permitted,
        Object.fromEntries(updated.map((entry) => [entry.key, entry])),
      ),
    );
    const projects = permissionTree.roots[0]!;
    expect(
      projects.children.map(({ status }) => status?.classification),
    ).toEqual(["Local modification", "Local modification"]);
    expect(projects.changeTypes).toBe(2);
    expect(projects.actions).toEqual([]);
    expect(permissionTree.choose(projects, "use-local").size).toBe(0);
    expect(permissionTree.choose(projects.children[1]!, "use-local").size).toBe(
      0,
    );
  });

  it("leaves multi-action modifications blank and protects explicit decisions from suggestions", () => {
    const original = baseline("docs/edit");
    const changes = reconcile(
      snapshot([file(original.path, "new"), file("docs/new")]),
      snapshot([original.remote!]),
      { [original.key]: original },
    );
    const tree = new ReviewTreeModel(changes);
    const modify = tree.roots[0]!.children.find(
      (node) => node.path === original.path,
    )!;
    expect(modify.file!.decision).toBeNull();
    expect(tree.suggestionCount).toBe(1);
    tree.applySuggestions(true);
    expect(tree.plan().map(({ action }) => action)).toEqual(["upload"]);
    tree.choose(modify, "use-local");
    tree.applySuggestions(false);
    expect(tree.plan()).toEqual([
      { change: modify.file!.change, action: "use-local" },
    ]);
    tree.markReviewed(modify.file!.change.key);
    expect(tree.plan()).toEqual([]);
    expect(tree.changeCounts.modification).toBe(1);
  });

  it("supports empty and all-conflict reviews without defaulting to an operation", () => {
    expect(new ReviewTreeModel([]).roots).toEqual([]);
    const tree = new ReviewTreeModel(
      reconcile(
        snapshot([file("conflicts/a"), file("conflicts/b")]),
        snapshot([
          file("conflicts/a", "edit", true),
          file("conflicts/b", "edit", true),
        ]),
        {},
      ),
    );
    expect(tree.unresolved).toBe(2);
    expect(tree.suggestionCount).toBe(0);
    expect(tree.plan()).toEqual([]);
    tree.choose(tree.roots[0]!, "skip");
    expect(tree.unresolved).toBe(0);
    expect(tree.changeCounts.conflict).toBe(2);
    expect(tree.plan()).toEqual([]);
  });
});
