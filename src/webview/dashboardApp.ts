import {
  DashboardAccountQuotaSummary,
  DashboardSummary
} from "../types";
import {
  createDefaultDashboardState,
  DashboardLoadProgress,
  DashboardRendererState,
  renderDashboardView
} from "./dashboardRenderer";

declare function acquireVsCodeApi(): {
  postMessage(msg: unknown): void;
};

const vscodeApi = acquireVsCodeApi();

interface StandaloneState {
  locale: "zh-CN" | "en";
  summary: DashboardSummary | null;
  progress: DashboardLoadProgress | null;
  refreshingQuotas: boolean;
  refreshProgress: { completed: number; total: number } | null;
  ui: DashboardRendererState;
}

const state: StandaloneState = {
  locale: "zh-CN",
  summary: null,
  progress: null,
  refreshingQuotas: false,
  refreshProgress: null,
  ui: createDefaultDashboardState()
};

function render(): void {
  const root = document.getElementById("dashboard-root");
  if (!root) return;
  const activeEl = document.activeElement as HTMLInputElement | null;
  const restoreSearchFocus = Boolean(activeEl && activeEl.id === "dash-req-search");
  const searchCaret = restoreSearchFocus ? activeEl?.selectionStart ?? null : null;
  root.replaceChildren();

  renderDashboardView(root, {
    embedded: false,
    locale: state.locale,
    summary: state.summary,
    progress: state.progress,
    state: state.ui,
    onRerender: () => render(),
    onRefresh: () => {
      state.progress = { scanned: 0, total: 0, done: false };
      render();
      vscodeApi.postMessage({ type: "refresh" });
    },
    onSetFilter: (filter) => {
      state.progress = { scanned: 0, total: 0, done: false };
      render();
      vscodeApi.postMessage({ type: "set-filter", ...filter });
    },
    onForkSession: (conversationId) =>
      vscodeApi.postMessage({ type: "fork-session", conversationId }),
    onExportSession: (conversationId) =>
      vscodeApi.postMessage({ type: "export-session", conversationId }),
    onRefreshQuotas: () => {
      if (state.refreshingQuotas) return;
      state.refreshingQuotas = true;
      render();
      vscodeApi.postMessage({ type: "refresh-quotas" });
    },
    refreshingQuotas: state.refreshingQuotas,
    refreshProgress: state.refreshProgress,
    onCopyText: (text) => vscodeApi.postMessage({ type: "copy-text", text })
  });

  if (restoreSearchFocus) {
    const nextSearch = document.getElementById("dash-req-search") as HTMLInputElement | null;
    if (nextSearch) {
      nextSearch.focus();
      if (searchCaret !== null) {
        nextSearch.setSelectionRange(searchCaret, searchCaret);
      }
    }
  }
}

window.addEventListener("message", (event) => {
  const msg = event.data as {
    type?: string;
    locale?: "zh-CN" | "en";
    summary?: DashboardSummary;
    progress?: DashboardLoadProgress;
    accounts?: DashboardAccountQuotaSummary[];
    refreshingQuotas?: boolean;
    refreshProgress?: { completed: number; total: number } | null;
  };
  if (msg?.type === "summary-loading") {
    state.locale = msg.locale || state.locale;
    state.progress = msg.progress || { scanned: 0, total: 0, done: false };
    render();
  } else if (msg?.type === "summary" && msg.summary) {
    state.locale = msg.locale || state.locale;
    state.summary = msg.summary;
    state.progress = msg.progress || { scanned: 0, total: 0, done: true };
    render();
  } else if (msg?.type === "accounts-update" && Array.isArray(msg.accounts)) {
    if (msg.refreshingQuotas !== undefined) {
      state.refreshingQuotas = msg.refreshingQuotas;
    }
    if (msg.refreshProgress !== undefined) {
      state.refreshProgress = msg.refreshProgress;
    }
    if (state.summary) {
      state.summary = { ...state.summary, accounts: msg.accounts };
    }
    if (state.ui.activeTab === "quota") {
      render();
    }
  }
});

vscodeApi.postMessage({ type: "ready" });
