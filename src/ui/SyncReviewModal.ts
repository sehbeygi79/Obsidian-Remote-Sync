import { App, Modal, Setting, setIcon } from "obsidian";
import type { ButtonComponent } from "obsidian";
import type RemoteSyncPlugin from "../main";
import type { Change, Review, TransferProgress } from "../sync/types";
import { massDeletion } from "../sync/SyncExecutor";
import { confirm, form } from "./Dialogs";
import { FolderBrowser } from "./FolderBrowser";
import { HistoryModal } from "./HistoryModal";
import { size, stamp } from "./format";
import { notify, notifySyncResult } from "./Notifications";
import { photoSelector } from "./PhotoSelector";
import { pageHeader } from "./PageHeader";
import { renderOperationSummary } from "./OperationSummary";
import { syncCommits } from "./HistoryGroups";
import { tokenExpiredMessage } from "./TokenStatus";
import {
  REVIEW_CHANGE_TYPES,
  ReviewTree,
  type TreeExpansion,
} from "./ReviewTree";
import {
  ACTION_LABELS,
  ALL_DIFFERENCES,
  ReviewTreeModel,
  type Decision,
  type ReviewFilter,
  type ReviewScope,
} from "./ReviewTreeModel";
const FILTERS = {
  all: ["All differences", "list-filter"],
  ...REVIEW_CHANGE_TYPES,
  equal: ["In sync", "check"],
} as const satisfies Record<ReviewFilter, readonly [string, string]>;
interface BatchProgress {
  total: number;
  completed: number;
  success: number;
  failed: number;
  rescan: number;
  skipped: number;
  cancelled: number;
  path: string;
  phase: "running" | "complete" | "stopped" | "failed";
}
function metadata(parent: HTMLElement, label: string, value: string): void {
  const row = parent.createDiv({ cls: "remote-sync-meta-row" });
  row.createEl("span", { text: label, cls: "remote-sync-meta-label" });
  row.createEl("span", { text: value, cls: "remote-sync-meta-value" });
}
function actionWarning(action: Decision): string {
  if (action === "use-local") return "Replaces the remote file’s contents.";
  if (action === "use-remote") return "Replaces the local file’s contents.";
  if (action === "trash-local") return "Moves the local file to trash.";
  if (action === "trash-remote") return "Moves the remote file to Drive trash.";
  return "";
}
export class SyncReviewModal extends Modal {
  private decisions?: ReviewTreeModel;
  private filterScope: ReviewScope = ALL_DIFFERENCES;
  private settingsOpen = true;
  private applying = false;
  private expansion: Record<"all" | "conflict", TreeExpansion> = {
    all: { overrides: new Map(), collapsed: false },
    conflict: { overrides: new Map(), collapsed: false },
  };
  private batchProgress: BatchProgress | null = null;
  private progressStatusEl?: HTMLElement;
  private progressFileEl?: HTMLElement;
  private progressTrackEl?: HTMLProgressElement;
  private scanning = false;
  private closed = false;
  private scanError: string | null = null;
  private scanStatusEl?: HTMLElement;
  private fileTransfers: TransferProgress[] = [];
  private fileTransferEl?: HTMLElement;
  private suggestionsEl?: HTMLInputElement;
  private pendingEl?: HTMLElement;
  private applyButton?: ButtonComponent;
  constructor(
    app: App,
    private plugin: RemoteSyncPlugin,
    private review?: Review,
  ) {
    super(app);
  }
  onOpen(): void {
    this.modalEl.addClass("remote-sync-review");
    this.contentEl.addClass("remote-sync-review-content");
    this.render();
  }
  onClose(): void {
    this.closed = true;
    if (this.applying) this.plugin.executor?.cancel();
    this.contentEl.empty();
  }
  private render(): void {
    const el = this.contentEl;
    const fileScrollTop =
      el.querySelector<HTMLElement>(".remote-sync-files")?.scrollTop ?? 0;
    el.empty();
    this.suggestionsEl = undefined;
    this.pendingEl = undefined;
    this.applyButton = undefined;
    const topbar = el.createDiv({ cls: "remote-sync-review-topbar" });
    const menu = topbar.createEl("button", {
      cls: "remote-sync-review-menu",
      attr: {
        type: "button",
        "aria-label": "Review settings",
        "aria-expanded": String(this.settingsOpen),
        "aria-controls": "remote-sync-review-settings",
      },
    });
    setIcon(menu, "menu");
    const header = pageHeader(topbar, "Review Status");
    header.addClass("remote-sync-review-header");
    header.createSpan({
      cls: "remote-sync-tree-direction",
      text: "Local ↔ Remote",
    });
    const layout = el.createDiv({ cls: "remote-sync-review-layout" });
    const overview = layout.createDiv({
      cls: "remote-sync-review-overview",
      attr: {
        id: "remote-sync-review-settings",
        "aria-label": "Review settings",
      },
    });
    overview.hidden = !this.settingsOpen;
    menu.addEventListener("click", () => {
      this.settingsOpen = !this.settingsOpen;
      overview.hidden = !this.settingsOpen;
      menu.setAttribute("aria-expanded", String(this.settingsOpen));
    });
    const main = layout.createDiv({ cls: "remote-sync-review-main" });
    const review = this.review;
    const unlocked = this.plugin.credentials.unlocked;
    const context = review?.context ?? (unlocked ? this.plugin.context() : "");
    const ready =
      !!review &&
      !this.scanning &&
      !this.scanError &&
      unlocked &&
      !!this.plugin.executor &&
      this.plugin.context() === review.context &&
      (review.selectionVersion === undefined ||
        review.selectionVersion === this.plugin.selectionVersion) &&
      (!review.profileId ||
        review.profileId === this.plugin.credentials.activeRemote?.id);
    const decisions = ready
      ? (this.decisions ??= new ReviewTreeModel(review.changes))
      : undefined;
    let last = 0;
    for (const baseline of Object.values(
      this.plugin.state.state.baselines[context] ?? {},
    ))
      last = Math.max(last, baseline.syncedAt);
    const topActions = topbar.createDiv({
      cls: "remote-sync-review-top-actions",
    });
    metadata(topActions, "Last Sync", stamp(last));
    const locations = overview.createEl("section", {
      cls: "remote-sync-locations",
      attr: { "aria-label": "Sync folders" },
    });
    const localField = locations.createDiv({ cls: "remote-sync-scope-field" });
    const selectedLocal = this.plugin.localFolder;
    photoSelector(
      localField,
      this.plugin.localFolders.map((path) => ({
        id: path,
        title: path ? `${path}/` : "Entire vault (./)",
        description: path ? "Folder in this vault" : "All vault folders",
        icon: path ? "folder" : "vault",
      })),
      selectedLocal,
      "Local folder",
      (path) => {
        this.plugin.run(async () => {
          await this.plugin.selectLocalFolder(path);
          this.review = undefined;
          await this.loadReview();
        });
      },
      this.applying || this.scanning,
      {
        heading: "Local Folder",
        hideNativeTooltips: true,
        addLabel: "Add local",
        onAdd: () =>
          this.plugin.run(async () => {
            const input = await form(
              this.app,
              "Add local folder",
              [
                {
                  key: "path",
                  label: "Vault-relative folder path",
                  value: "./",
                },
              ],
              "Enter a vault-relative folder path, or ./ for the entire vault.",
            );
            if (!input) return;
            await this.plugin.addLocalFolder(input.path!);
            this.review = undefined;
            await this.loadReview();
            if (!this.closed) this.render();
          }),
        onRemove: (path) =>
          this.plugin.run(async () => {
            if (
              await confirm(
                this.app,
                "Remove local folder",
                `Remove ${path ? `${path}/` : "the entire vault"} from the saved choices? Files and sync history are kept.`,
              )
            ) {
              await this.plugin.removeLocalFolder(path);
              this.review = undefined;
              await this.loadReview();
              if (!this.closed) this.render();
            }
          }),
        canRemove: () => this.plugin.localFolders.length > 1,
      },
    );
    const remoteField = locations.createDiv({ cls: "remote-sync-scope-field" });
    const profiles = unlocked ? (this.plugin.credentials.remotes ?? []) : [];
    const accountTokenError = (accountRef: string): string => {
      try {
        const status = this.plugin.tokenStatus?.(accountRef);
        return status ? tokenExpiredMessage(status) : "";
      } catch {
        return "";
      }
    };
    if (profiles.length) {
      photoSelector(
        remoteField,
        profiles.map((remote) => {
          const account = this.plugin.credentials.account(remote.accountRef);
          const error = accountTokenError(remote.accountRef);
          return {
            id: remote.id,
            title: remote.name,
            description: `${account.accountEmail}${error ? ` · ${error}` : ""}`,
            account,
            error,
          };
        }),
        this.plugin.credentials.activeRemote?.id ?? "",
        "Remote profile",
        (id) => {
          if (this.plugin.working || this.plugin.executor?.busy) {
            notify(
              "Remote Sync: finish or cancel the active operation before switching remotes.",
              "warning",
            );
            return;
          }
          this.plugin.run(async () => {
            try {
              await this.plugin.selectRemote(id);
              this.review = undefined;
              await this.loadReview();
            } finally {
              if (!this.closed) this.render();
            }
          });
        },
        this.applying || this.scanning,
        {
          heading: "Remote Folder",
          hideNativeTooltips: true,
          addLabel: "Add remote",
          onAdd: () =>
            new FolderBrowser(
              this.app,
              this.plugin,
              async () => {
                this.review = undefined;
                await this.loadReview();
                if (!this.closed) this.render();
              },
              this.plugin.credentials.activeRemote?.accountRef,
            ).open(),
          onRename: (id) =>
            this.plugin.run(async () => {
              await this.plugin.renameRemote(id);
              this.review = undefined;
              await this.loadReview();
              if (!this.closed) this.render();
            }),
          onRemove: (id) =>
            this.plugin.run(async () => {
              await this.plugin.removeRemote(id);
              this.review = undefined;
              await this.loadReview();
              if (!this.closed) this.render();
            }),
        },
      );
    } else {
      photoSelector(
        remoteField,
        [
          {
            id: "__no_remote__",
            title: unlocked ? "No remote selected" : "Unlock to add a remote",
            description: "Browse Google Drive folders",
            icon: "cloud",
          },
        ],
        "__no_remote__",
        "Remote profile",
        () => {},
        this.applying || this.scanning,
        {
          heading: "Remote Folder",
          hideNativeTooltips: true,
          addLabel: "Add remote",
          onAdd: () =>
            new FolderBrowser(
              this.app,
              this.plugin,
              async () => {
                this.review = undefined;
                await this.loadReview();
                if (!this.closed) this.render();
              },
              this.plugin.credentials.activeRemote?.accountRef ??
                (unlocked
                  ? (this.plugin.credentials.configuration.activeAccountId ??
                    this.plugin.credentials.accounts[0]?.id)
                  : undefined),
            ).open(),
        },
      );
    }
    const filterSection = overview.createEl("section", {
      cls: "remote-sync-filter-section",
      attr: { "aria-label": "Filter" },
    });
    filterSection.createEl("h3", {
      text: "Filter",
      cls: "remote-sync-selector-heading",
    });
    let tree: ReviewTree | undefined;
    const showPreview = () => {
      tree?.show(this.filterScope);
      decisions?.setSuggestionScope(this.filterScope);
      this.updateSuggestionControl(decisions);
    };
    const setFilter = (filter: ReviewFilter) => {
      if (this.filterScope.filter === filter) return;
      this.filterScope = { ...this.filterScope, filter };
      categorySelector.setValue(filter);
      showPreview();
    };
    const categorySelector = photoSelector(
      filterSection,
      Object.entries(FILTERS).map(([id, [title, icon]]) => ({
        id,
        title,
        description: "",
        icon,
      })),
      this.filterScope.filter,
      "Filter file status",
      (value) => setFilter(value as ReviewFilter),
      this.applying || !ready,
      { hideNativeTooltips: true },
    );
    const sideFilters = filterSection.createDiv({
      cls: "remote-sync-filter-sides",
      attr: { role: "group", "aria-label": "Change side" },
    });
    for (const [side, text] of [
      ["local", "Local"],
      ["remote", "Remote"],
    ] as const) {
      const label = sideFilters.createEl("label");
      const input = label.createEl("input", {
        type: "checkbox",
        attr: { "aria-label": text },
      });
      label.createSpan({ text });
      input.checked = this.filterScope[side];
      input.disabled = this.applying || !ready;
      input.addEventListener("change", () => {
        if (input.disabled) return;
        this.filterScope = { ...this.filterScope, [side]: input.checked };
        showPreview();
      });
    }
    const suggestions = topActions.createEl("label", {
      cls: "remote-sync-tree-suggestions",
      attr: {
        title:
          "Apply suggestions to files matching the current filters, including collapsed groups.",
      },
    });
    const suggestionsInput = suggestions.createEl("input", {
      type: "checkbox",
      attr: { "aria-label": "Apply Suggestions" },
    });
    suggestions.createSpan({ text: "Apply Suggestions" });
    this.suggestionsEl = suggestionsInput;
    suggestionsInput.addEventListener("change", () => {
      if (!decisions || this.applying || suggestionsInput.disabled) return;
      tree?.update(decisions.applySuggestions(suggestionsInput.checked));
      this.updateDecisions(decisions);
    });
    const scanControls = new Setting(
      topActions.createDiv({ cls: "remote-sync-top-scan" }),
    );
    scanControls.addButton((b) => {
      b.setButtonText("Scan")
        .setDisabled(this.applying || this.scanning)
        .onClick(() => {
          this.plugin.run(async () => {
            await this.loadReview();
          });
        });
      b.buttonEl.addClass("remote-sync-icon-button", "remote-sync-scan-button");
      setIcon(
        b.buttonEl.createEl("span", {
          cls: "remote-sync-button-icon",
          attr: { "aria-hidden": "true" },
        }),
        "refresh-cw",
      );
    });
    const controls = new Setting(
      overview.createDiv({ cls: "remote-sync-review-history" }),
    );
    controls.addButton((b) => {
      b.setButtonText("History").onClick(() =>
        new HistoryModal(this.app, this.plugin.state, "", context).open(),
      );
      b.buttonEl.addClass("remote-sync-icon-button");
      setIcon(
        b.buttonEl.createEl("span", {
          cls: "remote-sync-button-icon",
          attr: { "aria-hidden": "true" },
        }),
        "history",
      );
    });
    const warnings = main.createDiv({ cls: "remote-sync-warnings" });
    if (ready) {
      const blocked = decisions?.changeCounts.blocked ?? 0;
      if (blocked)
        warnings.createEl("p", {
          text: `${blocked} blocked ${blocked === 1 ? "entry cannot" : "entries cannot"} be synchronized. See All differences for details.`,
          cls: "remote-sync-warning",
        });
      for (const warning of [
        ...review!.local.warnings,
        ...review!.remote.warnings,
      ])
        warnings.createEl("p", { text: warning, cls: "remote-sync-warning" });
      const latestCommit = syncCommits(
        this.plugin.state.state.operations,
        this.plugin.state.state.journal,
      ).find((commit) => commit.context === context);
      const needsReview = latestCommit
        ? new Set([
            ...latestCommit.unresolved,
            ...latestCommit.operations
              .filter((operation) =>
                ["Running", "Failed", "Needs Rescan", "Cancelled"].includes(
                  operation.status,
                ),
              )
              .map((operation) => operation.id),
          ]).size
        : 0;
      if (needsReview)
        warnings.createEl("p", {
          text: `${needsReview} operation${needsReview === 1 ? "" : "s"} in the latest sync need review. Inspect history and both sides; no operation is resumed automatically.`,
          cls: "remote-sync-warning",
        });
    }
    const treeHeader = main.createDiv({ cls: "remote-sync-tree-header" });
    const files = main.createDiv({ cls: "remote-sync-files" });
    files.setAttribute(
      "aria-busy",
      String(this.scanning || (!review && !this.scanError)),
    );
    if (!ready)
      this.renderScanState(
        files,
        !!review && !this.scanning && !this.scanError,
      );
    if (decisions) {
      tree = new ReviewTree(treeHeader, files, decisions, {
        applying: this.applying,
        sharedFolders: review!.remote.folderShared,
        expansion: this.expansion,
        setFilter,
        change: () => this.updateDecisions(decisions),
        fileDetails: (parent, change, suggestion, reviewed) =>
          this.renderFileDetails(parent, change, context, suggestion, reviewed),
      });
      showPreview();
    }
    const footer = main.createDiv({ cls: "remote-sync-review-footer" });
    this.progressStatusEl = footer.createEl("p", {
      cls: "remote-sync-progress-status",
      attr: { role: "status", "aria-live": "polite" },
    });
    this.progressTrackEl = footer.createEl("progress", {
      cls: "remote-sync-progress",
      attr: { "aria-label": "File operations completed" },
    });
    this.progressFileEl = footer.createEl("div", {
      cls: "remote-sync-progress-file",
    });
    this.fileTransferEl = footer.createDiv({
      cls: "remote-sync-file-transfer",
    });
    this.pendingEl = footer.createDiv({ cls: "remote-sync-tree-pending" });
    this.updateFileTransfer();
    new Setting(footer)
      .addButton((b) =>
        b
          .setButtonText(this.applying ? "Cancel Transfers" : "Close")
          .onClick(() => {
            if (this.applying) this.plugin.executor?.cancel();
            else this.close();
          }),
      )
      .addButton((b) => {
        this.applyButton = b;
        b.setButtonText("Apply Selected")
          .setCta()
          .onClick(() => {
            this.plugin.run(async () => {
              if (this.applying || !decisions?.ready || this.closed) return;
              this.applying = true;
              this.batchProgress = null;
              try {
                this.render();
                if (
                  !review ||
                  !ready ||
                  this.scanning ||
                  this.scanError ||
                  !this.plugin.credentials.unlocked ||
                  !this.plugin.executor ||
                  this.plugin.context() !== review.context ||
                  (review.selectionVersion !== undefined &&
                    review.selectionVersion !== this.plugin.selectionVersion)
                )
                  throw new Error(
                    "Credentials locked or configuration changed. Scan before applying.",
                  );
                const executor = this.plugin.executor;
                const selected = decisions.plan();
                const destructive = selected.filter(
                  (s) =>
                    s.action.startsWith("trash") || s.action.startsWith("use-"),
                ).length;
                if (
                  !(await confirm(
                    this.app,
                    "Confirm changes",
                    (container) => {
                      container.createEl("p", {
                        text: `Remote: ${review.remoteName ?? this.plugin.credentials.credentials.folderName}`,
                        cls: "remote-sync-summary-intro",
                      });
                      renderOperationSummary(container, selected);
                      if (decisions.unresolved)
                        container.createEl("p", {
                          text: `${this.conflictsPending(decisions.unresolved)} and will be left unchanged.`,
                        });
                    },
                    destructive > 0,
                  ))
                )
                  return;
                const needsMass = massDeletion(
                  selected,
                  this.plugin.state.state.baselines[review.context] ?? {},
                  review,
                );
                if (
                  needsMass &&
                  !(await confirm(
                    this.app,
                    "Mass deletion protection",
                    "More than 25% of the previously synchronized files in this batch will be trashed. Confirm this additional deletion safeguard.",
                    true,
                  ))
                )
                  return;
                if (this.closed) return;
                this.batchProgress = {
                  total: selected.length,
                  completed: 0,
                  success: 0,
                  failed: 0,
                  rescan: 0,
                  skipped: 0,
                  cancelled: 0,
                  path: "Preparing selected files…",
                  phase: "running",
                };
                this.updateProgress();
                const result = await executor.apply(
                  review,
                  selected,
                  true,
                  needsMass,
                  (op, n, total) => {
                    const progress = this.batchProgress!;
                    progress.completed = n;
                    progress.total = total;
                    progress.path = `${op.path} · ${op.status}`;
                    if (op.status === "Success") progress.success++;
                    if (op.status === "Failed") progress.failed++;
                    if (op.status === "Needs Rescan") progress.rescan++;
                    if (op.status === "Skipped") progress.skipped++;
                    this.updateProgress();
                  },
                  (transfer) => {
                    this.fileTransfers = transfer;
                    this.updateFileTransfer();
                  },
                );
                for (const [index, op] of result.entries()) {
                  const entry = selected[index];
                  if (entry && op.status !== "Cancelled")
                    decisions.markReviewed(entry.change.key);
                }
                const progress = this.batchProgress;
                progress.completed = result.filter(
                  (o) => o.status !== "Cancelled",
                ).length;
                progress.success = result.filter(
                  (o) => o.status === "Success",
                ).length;
                progress.failed = result.filter(
                  (o) => o.status === "Failed",
                ).length;
                progress.rescan = result.filter(
                  (o) => o.status === "Needs Rescan",
                ).length;
                progress.skipped = result.filter(
                  (o) => o.status === "Skipped",
                ).length;
                progress.cancelled = result.filter(
                  (o) => o.status === "Cancelled",
                ).length;
                progress.phase = progress.cancelled ? "stopped" : "complete";
                notifySyncResult(
                  `${progress.success} succeeded · ${progress.failed} failed · ${progress.rescan} need rescan${progress.skipped ? ` · ${progress.skipped} skipped` : ""}${progress.cancelled ? ` · ${progress.cancelled} cancelled` : ""}. See History for details.`,
                  progress.failed
                    ? "error"
                    : progress.rescan || progress.cancelled || progress.skipped
                      ? "warning"
                      : "success",
                );
              } catch (error) {
                if (this.batchProgress) this.batchProgress.phase = "failed";
                throw error;
              } finally {
                this.applying = false;
                this.fileTransfers = [];
                if (!this.closed) this.render();
              }
            });
          });
        setIcon(
          b.buttonEl.createSpan({
            cls: "remote-sync-tree-icon",
            attr: { "aria-hidden": "true" },
          }),
          "arrow-right",
        );
      });
    this.updateDecisionControls(decisions);
    this.updateProgress();
    files.scrollTop = fileScrollTop;
  }
  private conflictsPending(count: number): string {
    return `${count} ${count === 1 ? "conflict needs" : "conflicts need"} a decision`;
  }
  private updateSuggestionControl(decisions?: ReviewTreeModel): void {
    if (!this.suggestionsEl) return;
    const count = decisions?.suggestionCount ?? 0;
    const selected = decisions?.suggestionsSelected ?? 0;
    this.suggestionsEl.checked =
      count > 0 && (!!decisions?.suggestionsEnabled || selected === count);
    this.suggestionsEl.indeterminate =
      selected < count && (selected > 0 || this.suggestionsEl.checked);
    this.suggestionsEl.disabled = this.applying || !count;
  }
  private updateDecisionControls(decisions?: ReviewTreeModel): void {
    this.updateSuggestionControl(decisions);
    if (this.progressStatusEl)
      this.progressStatusEl.textContent = `Selected operations: ${decisions?.ready ?? 0}`;
    if (this.pendingEl) {
      const count = decisions?.unresolved ?? 0;
      this.pendingEl.hidden = !count;
      this.pendingEl.textContent = count ? this.conflictsPending(count) : "";
    }
    this.applyButton?.setDisabled(this.applying || !decisions?.ready);
  }
  private updateDecisions(decisions: ReviewTreeModel): void {
    this.batchProgress = null;
    this.updateDecisionControls(decisions);
    this.updateProgress();
  }
  private renderFileDetails(
    details: HTMLElement,
    change: Change,
    context: string,
    suggestion: Decision,
    reviewed: boolean,
  ): (decision: Decision) => void {
    if (change.localPath !== change.remotePath)
      details.createEl("p", {
        text: `Local: ${change.localPath} · Remote: ${change.remotePath}`,
      });
    details.createEl("p", { text: change.explanation });
    const risk = details.createEl("p", { cls: "remote-sync-file-risk" });
    const detailMetadata = details.createDiv({
      cls: "remote-sync-detail-metadata",
    });
    if (suggestion)
      metadata(detailMetadata, "Suggested action", ACTION_LABELS[suggestion]);
    metadata(
      detailMetadata,
      "Local",
      `${size(change.local?.size)} · ${stamp(change.local?.modifiedAt)}`,
    );
    metadata(
      detailMetadata,
      "Remote",
      `${size(change.remote?.size)} · ${stamp(change.remote?.modifiedAt)}`,
    );
    metadata(
      detailMetadata,
      "Last synchronized",
      stamp(change.baseline?.syncedAt),
    );
    const observed = this.plugin.state.state.seen[context]?.[change.key];
    metadata(detailMetadata, "First observed", stamp(observed?.firstSeenAt));
    metadata(detailMetadata, "Last observed", stamp(observed?.lastSeenAt));
    const technical = details.createEl("details", {
      cls: "remote-sync-technical",
    });
    technical.createEl("summary", { text: "Hashes and technical details" });
    technical.createEl("p", {
      text: "Timestamps are hints. Content hashes and confirmed state determine the classification.",
    });
    technical.addEventListener("toggle", () => {
      if (!technical.open || technical.querySelector("pre")) return;
      technical.createEl("pre", {
        text: JSON.stringify(
          {
            baseline: change.baseline,
            local: change.local,
            remote: change.remote,
          },
          null,
          2,
        ),
      });
    });
    new Setting(details).addButton((b) =>
      b
        .setButtonText("Per-file history")
        .onClick(() =>
          new HistoryModal(
            this.app,
            this.plugin.state,
            change.path,
            context,
          ).open(),
        ),
    );
    if (reviewed)
      details.createEl("p", {
        text: "Reviewed. Scan again to review this path.",
      });
    return (decision) => {
      risk.textContent = actionWarning(decision);
      risk.hidden = !risk.textContent;
    };
  }
  /** Open the window before awaiting credentials, filesystem work or Google. */
  async loadReview(): Promise<void> {
    if (this.scanning || this.applying || this.closed) return;
    this.scanning = true;
    this.scanError = null;
    this.decisions = undefined;
    this.batchProgress = null;
    this.fileTransfers = [];
    this.render();
    try {
      // Allow the loading view to paint before any synchronous hashing begins.
      await new Promise<void>((resolve) => {
        const win = this.contentEl.ownerDocument.defaultView;
        if (win?.requestAnimationFrame)
          win.requestAnimationFrame(() =>
            win.requestAnimationFrame(() => resolve()),
          );
        else setTimeout(resolve, 0);
      });
      if (this.closed) return;
      const review = await this.plugin.scan((message) => {
        if (!this.closed && this.scanStatusEl)
          this.scanStatusEl.textContent = message;
      });
      if (this.closed) return;
      this.review = review;
      this.batchProgress = null;
    } catch (error) {
      this.scanError =
        error instanceof Error
          ? error.message
          : "The scan could not be completed.";
      throw error;
    } finally {
      this.scanning = false;
      if (!this.closed) this.render();
    }
  }
  private renderScanState(parent: HTMLElement, needsUnlock = false): void {
    const error =
      this.scanError ??
      (needsUnlock
        ? "Credentials locked or configuration changed. Scan to refresh status."
        : null);
    const area = parent.createDiv({
      cls: "remote-sync-empty remote-sync-scan-state",
    });
    area.setAttribute("aria-busy", String(!error));
    area.createEl("strong", {
      text: error ? "Could not load file status" : "Checking your files",
    });
    this.scanStatusEl = area.createEl("p", {
      text: error ?? "Preparing the local and Google Drive comparison…",
      attr: { role: "status", "aria-live": "polite" },
    });
    if (!error)
      area.createDiv({ cls: "remote-sync-scan-track" }).createEl("progress", {
        cls: "remote-sync-scan-progress",
        attr: { "aria-label": "Loading file status" },
      });
    if (error)
      new Setting(area).addButton((button) =>
        button
          .setButtonText("Retry")
          .setCta()
          .onClick(() => this.plugin.run(() => this.loadReview())),
      );
  }
  private updateFileTransfer(): void {
    const container = this.fileTransferEl;
    if (!container || this.closed) return;
    container.hidden = this.fileTransfers.length === 0;
    if (this.progressFileEl)
      this.progressFileEl.hidden =
        this.fileTransfers.length > 0 || !this.batchProgress;
    container.empty();
    for (const transfer of this.fileTransfers) {
      const row = container.createDiv({ cls: "remote-sync-transfer-row" });
      const percent = transfer.total
        ? Math.min(
            100,
            Math.floor((transfer.transferred / transfer.total) * 100),
          )
        : 0;
      const phase =
        transfer.phase === "preparing"
          ? "Preparing"
          : transfer.phase === "verifying"
            ? "Verifying"
            : transfer.direction === "upload"
              ? "Uploading"
              : "Downloading";
      row.createEl("div", {
        cls: "remote-sync-file-transfer-label",
        text: `${phase} · ${transfer.path} · ${size(transfer.transferred)} / ${size(transfer.total)}${transfer.phase === "transferring" && transfer.total ? ` · ${percent}%` : ""}`,
      });
      const bar = row.createEl("progress", {
        cls: "remote-sync-progress remote-sync-file-transfer-progress",
        attr: {
          "aria-label": `${transfer.direction === "upload" ? "Upload" : "Download"} bytes transferred: ${transfer.path}`,
        },
      });
      bar.max = Math.max(1, transfer.total);
      bar.value = Math.min(transfer.transferred, transfer.total);
    }
  }
  private updateProgress(): void {
    const progress = this.batchProgress;
    if (this.progressTrackEl) this.progressTrackEl.hidden = !progress;
    if (this.progressFileEl) this.progressFileEl.hidden = !progress;
    if (!progress) return;
    const outcomes = [
      `${progress.success} succeeded`,
      ...(progress.failed ? [`${progress.failed} failed`] : []),
      ...(progress.rescan ? [`${progress.rescan} need rescan`] : []),
      ...(progress.skipped ? [`${progress.skipped} skipped`] : []),
      ...(progress.cancelled ? [`${progress.cancelled} cancelled`] : []),
    ].join(" · ");
    if (this.progressStatusEl)
      this.progressStatusEl.textContent = `${progress.completed}/${progress.total} completed · ${outcomes}`;
    if (this.progressFileEl)
      this.progressFileEl.textContent =
        progress.phase === "running"
          ? progress.path
          : progress.phase === "failed"
            ? "Stopped after an error. Inspect History and refresh the scan."
            : progress.phase === "stopped"
              ? "Cancelled. Unstarted files remain pending."
              : "Finished. Scan again to review the remaining changes.";
    if (this.progressTrackEl) {
      this.progressTrackEl.max = progress.total;
      this.progressTrackEl.value = progress.completed;
      this.progressTrackEl.setAttribute(
        "data-tone",
        progress.failed || progress.phase === "failed"
          ? "error"
          : progress.rescan || progress.cancelled || progress.skipped
            ? "warning"
            : progress.phase === "complete"
              ? "success"
              : "info",
      );
    }
  }
}
