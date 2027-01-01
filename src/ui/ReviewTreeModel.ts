import { equal } from "../sync/ReconciliationEngine";
import type { Action, Category, Change, Selection } from "../sync/types";

export type ReviewFilter = Exclude<Category, "blocked"> | "all";
export interface ReviewScope {
  readonly filter: ReviewFilter;
  readonly local: boolean;
  readonly remote: boolean;
}
export const ALL_DIFFERENCES: ReviewScope = {
  filter: "all",
  local: true,
  remote: true,
};
export type Decision = Action | null;
export const ACTION_LABELS: Record<Action, string> = {
  upload: "Upload to Drive",
  download: "Download to device",
  "use-local": "Use Local — overwrite remote",
  "use-remote": "Use Remote — overwrite local",
  "trash-local": "Trash Local",
  "trash-remote": "Trash Remote",
  "local-path": "Apply Local Path to Remote",
  "remote-path": "Apply Remote Path to Local",
  accept: "Confirm as in sync",
  skip: "Skip",
};
function isConflict(change: Change): boolean {
  return (
    change.category === "conflict" ||
    (change.category === "rename" &&
      (change.classification === "Conflicting paths" ||
        !equal(change.local, change.remote)))
  );
}

interface ReviewFile {
  change: Change;
  decision: Decision;
  suggestion?: Action;
  category: Category;
  side: "local" | "remote" | "both";
  synchronized: boolean;
  reviewed: boolean;
}

export function matchesReviewScope(
  file: ReviewFile,
  scope: ReviewScope,
): boolean {
  const categoryMatches =
    scope.filter === "all"
      ? !file.synchronized
      : file.category === scope.filter;
  return (
    categoryMatches &&
    ((scope.local && file.side !== "remote") ||
      (scope.remote && file.side !== "local"))
  );
}

export interface ReviewNode {
  id: string;
  kind: "folder" | "group" | "file";
  path: string;
  label: string;
  children: ReviewNode[];
  parent?: ReviewNode;
  file?: ReviewFile;
  status?: Change;
  actions: readonly Action[];
  count: number;
  changeTypes: number;
  decisions: Map<Decision, number>;
  unresolved: number;
}

function node(
  id: string,
  kind: ReviewNode["kind"],
  path: string,
  label: string,
): ReviewNode {
  return {
    id,
    kind,
    path,
    label,
    children: [],
    actions: [],
    count: 0,
    changeTypes: 0,
    decisions: new Map(),
    unresolved: 0,
  };
}

function signature(change: Change): string {
  return JSON.stringify([
    change.category,
    change.classification,
    [...change.actions].sort(),
  ]);
}

interface Folder {
  node: ReviewNode;
  folders: Map<string, Folder>;
  files: Map<string, ReviewNode[]>;
}

function folder(path: string, name: string): Folder {
  return {
    node: node(`folder:${path}`, "folder", path, name),
    folders: new Map(),
    files: new Map(),
  };
}

function finishFolder(current: Folder, root = false): Map<string, Change> {
  const signatures = new Map<string, Change>();
  for (const child of [...current.folders.values()].sort((a, b) =>
    natural.compare(a.node.label, b.node.label),
  )) {
    for (const [key, change] of finishFolder(child))
      signatures.set(key, change);
    current.node.children.push(child.node);
  }
  for (const [key, files] of current.files) {
    files.sort((a, b) => natural.compare(a.label, b.label));
    signatures.set(key, files[0]!.file!.change);
  }
  for (const [key, files] of current.files) {
    if (files.length === 1 || (!root && signatures.size === 1)) {
      for (const file of files) current.node.children.push(file);
    } else {
      const group = node(
        `group:${JSON.stringify([current.node.path, key])}`,
        "group",
        current.node.path,
        `${files.length} sibling files`,
      );
      group.children = files;
      group.status = files[0]!.file!.change;
      group.actions = group.status.actions;
      group.count = files.length;
      group.changeTypes = 1;
      for (const file of files) file.parent = group;
      current.node.children.push(group);
    }
  }
  current.node.count = 0;
  for (const child of current.node.children) {
    child.parent = root ? undefined : current.node;
    current.node.count += child.count;
  }
  current.node.changeTypes = signatures.size;
  if (!root && signatures.size === 1) {
    current.node.status = signatures.values().next().value!;
    current.node.actions = current.node.status.actions;
  }
  return signatures;
}

const natural = new Intl.Collator(undefined, { numeric: true });

function adjust(
  map: Map<Decision, number>,
  decision: Decision,
  amount: number,
) {
  const count = (map.get(decision) ?? 0) + amount;
  if (count) map.set(decision, count);
  else map.delete(decision);
}

export class ReviewTreeModel {
  readonly roots: ReviewNode[];
  readonly synchronized: ReviewNode[] = [];
  readonly changeCounts: Record<Category, number> = {
    addition: 0,
    modification: 0,
    deletion: 0,
    rename: 0,
    conflict: 0,
    equal: 0,
    blocked: 0,
  };
  total = 0;
  unresolved = 0;
  ready = 0;
  suggestionsSelected = 0;
  suggestionsEnabled = false;
  private readonly files = new Map<string, ReviewNode>();
  private readonly suggestions = new Set<ReviewNode>();
  private suggestionScope?: ReviewScope;

  constructor(changes: readonly Change[]) {
    const root = folder("", "");
    for (const change of changes) {
      if (this.files.has(change.key)) continue;
      const parts = change.path.split("/");
      const name = parts.pop()!;
      const leaf = node(`file:${change.key}`, "file", change.path, name);
      const conflict = isConflict(change);
      const synchronized = change.classification === "Synchronized";
      const available = change.actions.filter((action) => action !== "skip");
      const suggestion =
        !synchronized &&
        !conflict &&
        available.length === 1 &&
        available[0] === change.suggested
          ? available[0]
          : undefined;
      leaf.file = {
        change,
        category: conflict ? "conflict" : change.category,
        side:
          !conflict && change.classification.startsWith("Local ")
            ? "local"
            : !conflict && change.classification.startsWith("Remote ")
              ? "remote"
              : "both",
        synchronized,
        suggestion,
        reviewed: false,
        decision: conflict || available.length > 1 ? null : "skip",
      };
      leaf.status = change;
      leaf.actions = change.actions;
      leaf.count = 1;
      leaf.changeTypes = 1;
      this.files.set(change.key, leaf);
      if (synchronized) {
        leaf.label = change.path;
        this.synchronized.push(leaf);
        continue;
      }
      let current = root;
      for (const part of parts) {
        let child = current.folders.get(part);
        if (!child) {
          const path = current.node.path
            ? `${current.node.path}/${part}`
            : part;
          child = folder(path, part);
          current.folders.set(part, child);
        }
        current = child;
      }
      const key = signature(change);
      const siblings = current.files.get(key) ?? [];
      siblings.push(leaf);
      current.files.set(key, siblings);
      this.changeCounts[leaf.file.category]++;
      this.total++;
    }
    finishFolder(root, true);
    this.roots = root.node.children;
    for (const leaf of this.files.values()) this.account(leaf, 1);
    this.setSuggestionScope(ALL_DIFFERENCES);
  }

  private account(leaf: ReviewNode, amount: number, updated?: Set<ReviewNode>) {
    const file = leaf.file!;
    const { decision } = file;
    const unresolved =
      file.category === "conflict" && decision === null && !file.reviewed;
    if (decision && decision !== "skip" && !file.reviewed) this.ready += amount;
    if (this.suggestions.has(leaf) && file.suggestion === decision)
      this.suggestionsSelected += amount;
    if (unresolved) this.unresolved += amount;
    // Keep aggregate decisions current without rescanning siblings on an override.
    for (
      let current: ReviewNode | undefined = leaf;
      current;
      current = current.parent
    ) {
      if (updated) updated.add(current);
      if (unresolved) current.unresolved += amount;
      if (!file.reviewed && (!file.synchronized || current === leaf))
        adjust(current.decisions, decision, amount);
    }
  }

  private setFile(
    leaf: ReviewNode,
    decision: Decision,
    updated: Set<ReviewNode>,
  ) {
    const file = leaf.file!;
    if (file.reviewed || file.decision === decision) return;
    this.account(leaf, -1, updated);
    file.decision = decision;
    this.account(leaf, 1);
  }

  choose(target: ReviewNode, decision: Decision): Set<ReviewNode> {
    const updated = new Set<ReviewNode>();
    if (
      !target.actions.length ||
      (decision !== null && !target.actions.includes(decision))
    )
      return updated;
    const visit = (entry: ReviewNode) => {
      if (!entry.file) {
        for (const child of entry.children) visit(child);
      } else if (entry === target || !entry.file.synchronized) {
        this.setFile(entry, decision, updated);
      }
    };
    visit(target);
    return updated;
  }

  get suggestionCount(): number {
    return this.suggestions.size;
  }

  setSuggestionScope(scope: ReviewScope): void {
    const current = this.suggestionScope;
    if (
      current?.filter === scope.filter &&
      current.local === scope.local &&
      current.remote === scope.remote
    )
      return;
    this.suggestionScope = scope;
    this.suggestions.clear();
    this.suggestionsEnabled = false;
    this.suggestionsSelected = 0;
    for (const leaf of this.files.values()) {
      const file = leaf.file!;
      if (!file.suggestion || file.reviewed || !matchesReviewScope(file, scope))
        continue;
      this.suggestions.add(leaf);
      if (file.suggestion === file.decision) this.suggestionsSelected++;
    }
  }

  applySuggestions(enabled: boolean): Set<ReviewNode> {
    this.suggestionsEnabled = enabled;
    const updated = new Set<ReviewNode>();
    for (const leaf of this.suggestions)
      this.setFile(leaf, enabled ? leaf.file!.suggestion! : "skip", updated);
    return updated;
  }

  plan(): Selection[] {
    const selected: Selection[] = [];
    for (const { file } of this.files.values()) {
      const { change, decision, reviewed } = file!;
      if (!reviewed && decision && decision !== "skip")
        selected.push({ change, action: decision });
    }
    return selected;
  }

  markReviewed(key: string): void {
    const leaf = this.files.get(key);
    if (!leaf || leaf.file!.reviewed) return;
    this.account(leaf, -1);
    this.suggestions.delete(leaf);
    leaf.file!.reviewed = true;
    this.account(leaf, 1);
  }
}
