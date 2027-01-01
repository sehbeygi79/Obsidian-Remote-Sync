import { setIcon } from "obsidian";
import {
  ACTION_LABELS,
  ALL_DIFFERENCES,
  matchesReviewScope,
  type Decision,
  type ReviewNode,
  type ReviewScope,
  type ReviewTreeModel,
} from "./ReviewTreeModel";
import type { Action, Change } from "../sync/types";

export const REVIEW_CHANGE_TYPES = {
  addition: ["Added", "plus"],
  modification: ["Modified", "pencil"],
  deletion: ["Deleted", "trash-2"],
  rename: ["Moved", "move"],
  conflict: ["Conflicts", "circle-alert"],
} as const;

const ACTION_TONES = {
  upload: "upload",
  download: "download",
  "use-local": "upload",
  "use-remote": "download",
  "trash-local": "delete",
  "trash-remote": "delete",
  "local-path": "move",
  "remote-path": "move",
  accept: "accept",
  skip: "skip",
} as const satisfies Record<Action, string>;

const ACTION_ICONS = {
  upload: "arrow-up",
  download: "arrow-down",
  delete: "trash-2",
  move: "move",
  accept: "check",
  review: "circle-alert",
  skip: "minus",
  mixed: "layers",
} as const;

const percentage = new Intl.NumberFormat(undefined, {
  style: "percent",
  maximumFractionDigits: 1,
});

function icon(parent: HTMLElement, name?: string): HTMLElement {
  const el = parent.createSpan({
    cls: "remote-sync-tree-icon",
    attr: { "aria-hidden": "true" },
  });
  if (name) setIcon(el, name);
  return el;
}

function button(parent: HTMLElement, text: string): HTMLButtonElement {
  return parent.createEl("button", { text, attr: { type: "button" } });
}

interface Row {
  control: HTMLElement;
  select?: HTMLSelectElement;
  actionIcon?: HTMLElement;
  displayedIcon?: string;
  updateDetails?(decision: Decision): void;
  setExpanded(open: boolean): void;
}

export interface TreeExpansion {
  overrides: Map<string, boolean>;
  collapsed: boolean;
}

interface TreeOptions {
  applying: boolean;
  sharedFolders?: Readonly<Record<string, boolean>>;
  expansion: Record<"all" | "conflict", TreeExpansion>;
  setFilter(filter: "all" | "conflict"): void;
  change(): void;
  fileDetails(
    parent: HTMLElement,
    change: Change,
    suggestion: Decision,
    reviewed: boolean,
  ): (decision: Decision) => void;
}

export class ReviewTree {
  private scope: ReviewScope = ALL_DIFFERENCES;
  private readonly rows = new Map<ReviewNode, Row>();
  private readonly filteredCounts = new Map<ReviewNode, number>();
  private readonly allButton: HTMLButtonElement;
  private readonly conflictsButton: HTMLButtonElement;
  private readonly empty: HTMLElement;
  private readonly branches: HTMLElement;
  private roots: ReviewNode[] = [];

  constructor(
    header: HTMLElement,
    list: HTMLElement,
    private model: ReviewTreeModel,
    private options: TreeOptions,
  ) {
    const summary = header.createDiv({ cls: "remote-sync-tree-summary" });
    const total = summary.createDiv({ cls: "remote-sync-tree-total" });
    const synchronized = total.createSpan({ cls: "remote-sync-tree-in-sync" });
    synchronized.createEl("strong", {
      text: String(model.synchronized.length),
    });
    synchronized.createSpan({ text: " In Sync" });
    const changed = total.createSpan({ cls: "remote-sync-tree-changed" });
    changed.createEl("strong", { text: String(model.total) });
    changed.createSpan({
      text: model.total === 1 ? " changed file" : " changed files",
    });
    const meter = summary.createDiv({
      cls: "remote-sync-tree-meter",
      attr: { "aria-hidden": "true" },
    });
    const legend = summary.createDiv({ cls: "remote-sync-tree-legend" });
    let remaining = model.total;
    for (const key of Object.keys(
      REVIEW_CHANGE_TYPES,
    ) as (keyof typeof REVIEW_CHANGE_TYPES)[]) {
      const count = model.changeCounts[key];
      const [label, symbol] = REVIEW_CHANGE_TYPES[key];
      remaining -= count;
      const cls = `remote-sync-tone-${key}`;
      if (count) meter.createSpan({ cls }).style.flexGrow = String(count);
      const item = legend.createSpan({ cls });
      icon(item, symbol);
      item.createSpan({ text: `${count} ${label}` });
      item.title = `${percentage.format(model.total ? count / model.total : 0)} of changed files`;
    }
    if (remaining) meter.createSpan().style.flexGrow = String(remaining);
    const toolbar = header.createDiv({ cls: "remote-sync-tree-toolbar" });
    this.allButton = button(toolbar, "All differences");
    this.allButton.addEventListener("click", () => options.setFilter("all"));
    this.conflictsButton = button(
      toolbar,
      `Conflicts ${model.changeCounts.conflict}`,
    );
    this.conflictsButton.addEventListener("click", () =>
      options.setFilter("conflict"),
    );
    this.allButton.disabled = this.conflictsButton.disabled = options.applying;
    const collapse = button(toolbar, "");
    collapse.addClass("remote-sync-tree-collapse");
    collapse.setAttribute("aria-label", "Collapse all groups");
    collapse.title = "Collapse all groups";
    icon(collapse, "chevrons-up-down");
    collapse.addEventListener("click", () => {
      const expansion = this.expansion();
      expansion.collapsed = true;
      expansion.overrides.clear();
      for (const row of this.rows.values()) row.setExpanded(false);
    });
    this.branches = list.createDiv({
      cls: "remote-sync-tree",
      attr: { "aria-label": "File changes" },
    });
    this.empty = list.createDiv({ cls: "remote-sync-empty" });
  }

  show(scope: ReviewScope): void {
    this.scope = scope;
    const { filter } = scope;
    this.allButton.setAttribute("aria-pressed", String(filter === "all"));
    this.conflictsButton.setAttribute(
      "aria-pressed",
      String(filter === "conflict"),
    );
    this.rows.clear();
    this.filteredCounts.clear();
    this.branches.empty();
    this.roots =
      filter === "equal"
        ? [...this.model.roots, ...this.model.synchronized]
        : this.model.roots;
    for (const entry of this.roots) {
      if (!this.unfiltered()) this.countMatches(entry);
      if (this.visibleCount(entry)) this.renderRow(this.branches, entry, 0);
    }
    this.updateEmpty();
  }

  update(updated: Set<ReviewNode>): void {
    for (const entry of updated) {
      const row = this.rows.get(entry);
      if (row) this.updateRow(entry, row);
    }
  }

  private countMatches(entry: ReviewNode): number {
    let count = 0;
    if (entry.file) {
      count = matchesReviewScope(entry.file, this.scope) ? 1 : 0;
    } else {
      for (const child of entry.children) count += this.countMatches(child);
    }
    this.filteredCounts.set(entry, count);
    return count;
  }

  private visibleCount(entry: ReviewNode): number {
    if (this.unfiltered()) return entry.count;
    return this.filteredCounts.get(entry) ?? 0;
  }

  private unfiltered(): boolean {
    return this.scope.filter === "all" && this.scope.local && this.scope.remote;
  }

  private expansion(): TreeExpansion {
    return this.options.expansion[
      this.scope.filter === "conflict" ? "conflict" : "all"
    ];
  }

  private updateEmpty() {
    this.empty.hidden = this.roots.some((entry) => this.visibleCount(entry));
    this.empty.textContent =
      this.scope.filter === "conflict" &&
      (this.scope.local || this.scope.remote)
        ? "No conflicts found."
        : this.unfiltered()
          ? "Everything is up to date"
          : "No files match this filter";
  }

  private renderRow(
    parent: HTMLElement,
    entry: ReviewNode,
    depth: number,
  ): void {
    const { file, status, path, kind, label } = entry;
    const element = parent.createDiv({
      cls: "remote-sync-tree-entry",
      attr: { "data-node": entry.id },
    });
    const rowEl = element.createDiv({ cls: "remote-sync-tree-row" });
    const shared =
      file?.change.remote?.shared ||
      (!!path && kind !== "file" && this.options.sharedFolders?.[path]);
    if (shared) rowEl.addClass("remote-sync-tree-shared");
    const toggle = button(rowEl, "");
    toggle.addClass("remote-sync-tree-toggle");
    toggle.setAttribute(
      "aria-label",
      file
        ? `Why is this file listed? ${path}`
        : kind === "group"
          ? `${label} — ${status!.classification} — ${path || "./"}`
          : path,
    );
    const chevron = icon(toggle);
    const type = icon(
      toggle,
      kind === "file" ? "file-text" : kind === "group" ? "files" : undefined,
    );
    if (shared) {
      const badge = toggle.createSpan({
        cls: "remote-sync-tree-icon remote-sync-tree-shared-icon",
        attr: {
          role: "img",
          "aria-label": file ? "Shared file" : "Shared folder",
        },
      });
      setIcon(badge, "users");
    }
    const name = toggle.createSpan({ cls: "remote-sync-tree-name" });
    name.createEl("strong", { text: label });
    const permission = file?.change.remote?.shared
      ? file.change.remote.permissions?.edit
        ? "Editable"
        : file.change.remote.permissions?.download
          ? "Read only"
          : "Download restricted"
      : "";
    name.createEl("small", {
      text: [
        status?.classification ?? `${entry.changeTypes} change types`,
        permission,
      ]
        .filter(Boolean)
        .join(" · "),
    });
    if (!file) {
      rowEl.createSpan({
        cls: "remote-sync-tree-count",
        text: String(this.visibleCount(entry)),
      });
    }
    const control = rowEl.createDiv({ cls: "remote-sync-tree-action" });
    let select: HTMLSelectElement | undefined;
    let actionIcon: HTMLElement | undefined;
    if (
      entry.actions.length &&
      entry.decisions.size &&
      (entry.unresolved || entry.actions.some((action) => action !== "skip"))
    ) {
      actionIcon = icon(control);
      select = control.createEl("select", {
        attr: {
          "aria-label": `Action for ${kind === "group" ? `${path || "./"} — ${status!.classification}` : path}`,
        },
      });
      const blank = select.createEl("option", {
        attr: { "aria-label": "No action chosen" },
      });
      blank.value = "";
      blank.disabled =
        !entry.unresolved &&
        entry.actions.filter((action) => action !== "skip").length < 2;
      const mixed = select.createEl("option", { text: "Mixed" });
      mixed.value = "mixed";
      mixed.disabled = true;
      for (const action of entry.actions)
        select.createEl("option", { text: ACTION_LABELS[action] }).value =
          action;
      icon(control, "chevron-down").addClass("remote-sync-tree-action-chevron");
      select.disabled =
        this.options.applying ||
        (!file && this.visibleCount(entry) !== entry.count);
      if (select.disabled && !this.options.applying)
        select.setAttribute(
          "aria-description",
          "Choose individual actions while this group is filtered.",
        );
      select.addEventListener("change", () => {
        if (select!.disabled || select!.value === "mixed") return;
        const value = select!.value as Exclude<Decision, null> | "";
        const updated = this.model.choose(entry, value || null);
        this.update(updated);
        this.options.change();
      });
    } else {
      control.createSpan({
        text: file?.reviewed
          ? "Reviewed"
          : !status
            ? "Mixed"
            : status.category === "blocked"
              ? "Blocked"
              : entry.decisions.has("skip")
                ? "Skip"
                : "",
      });
    }
    const branch = element.createDiv({
      cls: file ? "remote-sync-tree-detail" : "remote-sync-tree-branch",
      attr: { "data-deep": String(depth >= 6) },
    });
    let filled = false;
    const expansion = this.expansion();
    const setExpanded = (open: boolean) => {
      if (toggle.getAttribute("aria-expanded") === String(open)) return;
      branch.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      if (!file) setIcon(chevron, open ? "chevron-down" : "chevron-right");
      if (kind === "folder") setIcon(type, open ? "folder-open" : "folder");
      if (!open || filled) return;
      filled = true;
      if (file) {
        row.updateDetails = this.options.fileDetails(
          branch,
          file.change,
          file.suggestion ?? null,
          file.reviewed,
        );
        row.updateDetails(file.decision);
      } else {
        for (const child of entry.children)
          if (this.visibleCount(child))
            this.renderRow(branch, child, depth + 1);
      }
    };
    toggle.addEventListener("click", () => {
      const open = branch.hidden;
      expansion.overrides.set(entry.id, open);
      setExpanded(open);
    });
    const row: Row = { control, select, actionIcon, setExpanded };
    this.rows.set(entry, row);
    this.updateRow(entry, row);
    setExpanded(
      expansion.overrides.get(entry.id) ??
        (!expansion.collapsed &&
          !file &&
          (this.scope.filter === "conflict" || (!status && depth === 0))),
    );
  }

  private updateRow(entry: ReviewNode, row: Row): void {
    if (entry.file) row.updateDetails?.(entry.file.decision);
    if (!row.select || !row.actionIcon) return;
    const mixed = entry.decisions.size > 1;
    const decision = entry.decisions.keys().next().value;
    row.select.value = mixed ? "mixed" : (decision ?? "");
    const tone = mixed
      ? "mixed"
      : decision
        ? ACTION_TONES[decision]
        : entry.unresolved
          ? "review"
          : "skip";
    row.control.setAttribute("data-tone", tone);
    const iconName = ACTION_ICONS[tone];
    if (row.displayedIcon !== iconName) {
      row.displayedIcon = iconName;
      setIcon(row.actionIcon, iconName);
    }
  }
}
