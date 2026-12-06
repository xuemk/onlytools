import type {
  ComposerOverlayAccountSummary,
  ComposerOverlayConversation,
  ComposerOverlayPayload,
  ContextCategoryItem,
  SpeedSparkPoint
} from "../types";

const VERSION = "1.6.0";
const STYLE_ID = "onlytools-composer-style";
const STRIP_ATTR = "data-onlytools-composer";
const POPOVER_ATTR = "data-onlytools-popover";
const SWITCH_BAR_ATTR = "data-onlytools-switch";
const INSTANCE_KEY = "__onlyToolsComposerV1";
const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type PopoverKind = "context" | "stats" | "quota" | null;
type MountMode = "composer-model-anchor" | "composer-fallback" | "dock" | "unmounted";

interface ModelRefreshSummary {
  refreshed: boolean;
  loginGateVisible?: boolean;
  email: string | null;
  tierName: string | null;
  modelCount: number;
}

interface OverlayInstance {
  version: string;
  cleanup: () => void;
  update: (payload: ComposerOverlayPayload) => void;
  getMountInfo: () => {
    version: string;
    mode: MountMode;
    mounted: boolean;
    count: number;
    activeConversationId: string | null;
    isNewChat: boolean;
  };
}

interface GlobalWithComposer {
  __onlyToolsComposerV1?: OverlayInstance;
  __onlyToolsUpdate?: (payload: ComposerOverlayPayload) => void;
  __onlyToolsGetMountInfo?: () => {
    version: string;
    mode: MountMode;
    mounted: boolean;
    count: number;
    activeConversationId: string | null;
    isNewChat: boolean;
  };
  __onlyToolsRefreshModels?: (expectedEmail?: string) => Promise<ModelRefreshSummary>;
  __onlyToolsAction?: (payloadJson: string) => void;
}

const CSS_TEXT = `
[${STRIP_ATTR}="1"] {
  --pt-fg: #111827;
  --pt-fg-2: #1f2937;
  --pt-fg-muted: #6b7280;
  --pt-bg: rgba(255, 255, 255, 0.92);
  --pt-bg-hover: rgba(17, 24, 39, 0.06);
  --pt-bg-muted: rgba(17, 24, 39, 0.05);
  --pt-border: rgba(17, 24, 39, 0.11);
  --pt-ok: #10b981;
  --pt-warn: #f59e0b;
  --pt-danger: #ef4444;
  --pt-blue: #2563eb;
  --pt-shadow: 0 2px 8px rgba(0, 0, 0, 0.08);
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  max-width: 100%;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 11px;
  line-height: 1;
  user-select: none;
  z-index: 20;
}
[${STRIP_ATTR}="1"][data-ot-theme="dark"],
[${POPOVER_ATTR}="1"][data-ot-theme="dark"] {
  --pt-fg: #f3f4f6;
  --pt-fg-2: #d1d5db;
  --pt-fg-muted: #9ca3af;
  --pt-bg: rgba(30, 31, 36, 0.96);
  --pt-bg-card-alt: rgba(255, 255, 255, 0.035);
  --pt-bg-hover: rgba(255, 255, 255, 0.09);
  --pt-bg-muted: rgba(255, 255, 255, 0.07);
  --pt-border: rgba(255, 255, 255, 0.12);
  --pt-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
}
[${STRIP_ATTR}="1"][data-ot-theme="light"],
[${POPOVER_ATTR}="1"][data-ot-theme="light"] {
  --pt-fg: #111827;
  --pt-fg-2: #1f2937;
  --pt-fg-muted: #6b7280;
  --pt-bg: #ffffff;
  --pt-bg-card-alt: #f8fafc;
  --pt-bg-hover: rgba(15, 23, 42, 0.06);
  --pt-bg-muted: rgba(15, 23, 42, 0.055);
  --pt-border: rgba(15, 23, 42, 0.11);
  --pt-ok: #059669;
  --pt-warn: #d97706;
  --pt-danger: #dc2626;
  --pt-blue: #2563eb;
  --pt-shadow: 0 10px 30px rgba(15, 23, 42, 0.14);
}
[${STRIP_ATTR}="1"].ot-dock {
  position: fixed;
  right: 12px;
  bottom: 10px;
  z-index: 2147483630;
  padding: 3px 5px;
  border-radius: 999px;
  background: var(--pt-bg);
  border: 1px solid var(--pt-border);
  box-shadow: var(--pt-shadow);
  backdrop-filter: blur(8px);
}
.ot-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 6px;
  border-radius: 999px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--pt-fg-2);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
.ot-pill:hover {
  background: var(--pt-bg-hover);
  color: var(--pt-fg);
}
.ot-pill[aria-expanded="true"] {
  background: var(--pt-bg-muted);
  border-color: var(--pt-border);
  color: var(--pt-fg);
}
.ot-pill-val.ok { color: var(--pt-ok); }
.ot-pill-val.warn { color: var(--pt-warn); }
.ot-pill-val.danger { color: var(--pt-danger); }
.ot-sep {
  opacity: 0.4;
  font-size: 10px;
}

[${POPOVER_ATTR}="1"] {
  position: fixed;
  z-index: 2147483640;
  width: 318px;
  max-width: calc(100vw - 16px);
  max-height: min(76vh, 560px);
  overflow-y: auto;
  overflow-x: hidden;
  background: var(--pt-bg);
  color: var(--pt-fg);
  border: 1px solid var(--pt-border);
  border-radius: 12px;
  padding: 11px 12px;
  box-shadow: var(--pt-shadow);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 12px;
  line-height: 1.45;
  font-variant-numeric: tabular-nums;
}
[${POPOVER_ATTR}="1"]::-webkit-scrollbar { width: 5px; }
[${POPOVER_ATTR}="1"]::-webkit-scrollbar-thumb {
  background: var(--pt-border);
  border-radius: 999px;
}

.ot-pop-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}
.ot-pop-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--pt-fg-muted);
  font-weight: 500;
}
.ot-badge {
  font-size: 10.5px;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--pt-bg-muted);
  color: var(--pt-fg-muted);
  white-space: nowrap;
}
.ot-badge.accent {
  background: rgba(37, 99, 235, 0.14);
  color: var(--pt-blue);
}
.ot-headline {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 7px;
}
.ot-headline-pct {
  font-size: 13px;
  font-weight: 700;
  color: var(--pt-fg);
}
.ot-headline-cap {
  font-size: 11.5px;
  color: var(--pt-fg-muted);
  white-space: nowrap;
}
.ot-ctx-bar {
  display: flex;
  height: 7px;
  gap: 1px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--pt-bg-muted);
  margin-bottom: 8px;
}
.ot-ctx-seg {
  height: 100%;
  cursor: pointer;
  transition: opacity 0.14s ease, filter 0.14s ease;
}
.ot-ctx-seg[data-active="true"] { filter: brightness(1.14); }
.ot-ctx-seg[data-dimmed="true"] { opacity: 0.48; }
.ot-ctx-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.ot-ctx-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 3.5px 6px;
  margin: 0 -6px;
  border-radius: 6px;
  font-size: 11.5px;
  color: var(--pt-fg);
  border: none;
  background: transparent;
  width: calc(100% + 12px);
  text-align: left;
  transition: background-color 0.12s ease, opacity 0.14s ease;
}
.ot-ctx-row.expandable { cursor: pointer; }
.ot-ctx-row:hover,
.ot-ctx-row[data-active="true"] { background: var(--pt-bg-hover); }
.ot-ctx-row[data-dimmed="true"] { opacity: 0.72; }
.ot-swatch {
  width: 10px;
  height: 10px;
  border-radius: 2.5px;
  flex-shrink: 0;
}
.ot-swatch.free { box-shadow: inset 0 0 0 1px var(--pt-border); }
.ot-name-wrap {
  flex: 1;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.ot-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--pt-fg-2);
}
.ot-chev {
  width: 10px;
  height: 10px;
  flex-shrink: 0;
  color: var(--pt-fg-muted);
  opacity: 0.72;
  transition: transform 0.14s ease;
}
.ot-ctx-row[aria-expanded="true"] .ot-chev,
.ot-collapse[aria-expanded="true"] .ot-chev {
  transform: rotate(90deg);
  opacity: 1;
  color: var(--pt-fg);
}
.ot-tok {
  color: var(--pt-fg-muted);
  font-size: 11px;
  white-space: nowrap;
}
.ot-pct {
  font-weight: 600;
  min-width: 40px;
  text-align: right;
  white-space: nowrap;
}
.ot-children {
  margin: 1px 0 4px 4px;
  padding: 0 2px 0 13px;
  border-left: 1px solid var(--pt-border);
  display: flex;
  flex-direction: column;
  gap: 1px;
  max-height: 185px;
  overflow-y: auto;
}
.ot-child-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 2px 0;
  font-size: 10.5px;
  color: var(--pt-fg-muted);
}
.ot-child-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ot-divider {
  height: 1px;
  background: var(--pt-border);
  margin: 8px -12px;
}
.ot-cache-sec {
  margin-top: 7px;
  padding-top: 7px;
  border-top: 1px solid var(--pt-border);
}
.ot-cache-bar {
  display: flex;
  height: 6px;
  gap: 2px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--pt-bg-muted);
  margin-bottom: 5px;
}
.ot-cache-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 2px 0;
  font-size: 11.5px;
}
.ot-cache-row .ot-name {
  flex: 1;
  min-width: 0;
}
.ot-cache-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}
.ot-sec-title {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--pt-fg-muted);
  margin-bottom: 6px;
}
.ot-lanes {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.ot-lane {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.ot-lane-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11.5px;
}
.ot-lane-left {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1;
}
.ot-lane-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  border: 1.5px solid var(--pt-fg-muted);
}
.ot-lane-dot.active {
  border: none;
  background: var(--pt-blue);
}
.ot-lane-tag {
  font-size: 10px;
  padding: 0 4px;
  border-radius: 4px;
  background: var(--pt-bg-muted);
  color: var(--pt-fg-muted);
  flex-shrink: 0;
}
.ot-lane-tag.current {
  background: rgba(37, 99, 235, 0.14);
  color: var(--pt-blue);
  font-weight: 600;
}
.ot-lane-comp {
  font-size: 10px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--pt-bg-muted);
  color: var(--pt-fg-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.ot-lane-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--pt-fg-2);
}
.ot-lane-name.active {
  color: var(--pt-fg);
  font-weight: 600;
}
.ot-lane-pct {
  font-weight: 600;
  color: var(--pt-fg);
  white-space: nowrap;
}
.ot-lane-bot {
  display: flex;
  align-items: center;
  gap: 7px;
}
.ot-track {
  flex: 1;
  height: 4px;
  border-radius: 999px;
  background: var(--pt-bg-muted);
  overflow: hidden;
}
.ot-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--pt-blue);
}
.ot-fill.muted { opacity: 0.6; }
.ot-fill.warn { background: #f59e0b; }
.ot-fill.danger { background: #ef4444; }
.ot-fill.high { background: #10b981; }
.ot-fill.med { background: #f59e0b; }
.ot-fill.low { background: #f43f5e; }
.ot-lane-cap {
  font-size: 10.5px;
  color: var(--pt-fg-muted);
  white-space: nowrap;
}

.ot-stat-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 3.5px 2px;
  font-size: 11.5px;
}
.ot-stat-row.indent { padding-left: 14px; }
.ot-stat-k { color: var(--pt-fg-muted); }
.ot-stat-v { color: var(--pt-fg); font-weight: 500; white-space: nowrap; }

.ot-spark-card {
  margin: 5px 0 6px;
  padding: 8px 9px 7px;
  border-radius: 8px;
  border: 1px solid var(--pt-border);
  background: var(--pt-bg-card-alt);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.ot-spark-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 10.5px;
  min-height: 15px;
}
.ot-spark-hl { color: var(--pt-fg-muted); white-space: nowrap; }
.ot-spark-hl.active { color: var(--pt-fg); font-weight: 600; }
.ot-spark-hr {
  color: var(--pt-fg-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ot-spark-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding-top: 4px;
  border-top: 1px solid var(--pt-border);
  font-size: 10px;
  color: var(--pt-fg-muted);
}
.ot-spark-tag {
  padding: 0 5px;
  border-radius: 4px;
  background: var(--pt-bg-muted);
  color: var(--pt-fg-2);
  font-size: 9.5px;
  line-height: 1.5;
}
.ot-collapse {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: calc(100% + 12px);
  margin: 2px -6px;
  padding: 4px 6px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--pt-fg);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
}
.ot-collapse:hover { background: var(--pt-bg-hover); }
.ot-model-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 3px 2px 3px 14px;
  font-size: 11px;
  color: var(--pt-fg-muted);
}
.ot-q-acc-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 6px;
}
.ot-q-email {
  font-weight: 600;
  font-size: 12px;
  color: var(--pt-fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ot-tier-pill {
  font-size: 9.5px;
  font-weight: 700;
  padding: 2px 6px;
  border-radius: 5px;
  background: #2563eb;
  color: #ffffff;
  flex-shrink: 0;
}
.ot-tier-pill.ultra { background: #7c3aed; }
.ot-tier-pill.trial { background: rgba(217, 119, 6, 0.16); color: #d97706; }
.ot-tier-pill.free { background: var(--pt-bg-muted); color: var(--pt-fg-muted); }

.ot-q-grid {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ot-q-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.ot-q-item-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
}
.ot-switch-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-height: 150px;
  overflow-y: auto;
}
.ot-switch-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  padding: 5px 7px;
  border-radius: 7px;
  border: 1px solid var(--pt-border);
  background: var(--pt-bg-card-alt);
  color: var(--pt-fg);
  font-size: 11px;
  cursor: pointer;
  text-align: left;
}
.ot-switch-btn:hover:not(:disabled) { background: var(--pt-bg-hover); }
.ot-switch-btn:disabled { opacity: 0.6; cursor: default; }
.ot-pop-actions {
  display: flex;
  gap: 6px;
  margin-top: 8px;
}
.ot-action-btn {
  flex: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 26px;
  border-radius: 7px;
  border: 1px solid var(--pt-border);
  background: var(--pt-bg-card-alt);
  color: var(--pt-fg);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}
.ot-action-btn:hover:not(:disabled) { background: var(--pt-bg-hover); }
.ot-action-btn:disabled { opacity: 0.8; cursor: progress; }
.ot-action-btn.done {
  color: var(--pt-ok);
  border-color: var(--pt-ok);
}
.ot-action-btn.primary {
  background: var(--pt-blue);
  color: #ffffff;
  border-color: transparent;
}
.ot-footer-link {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: calc(100% + 12px);
  margin: 2px -6px -3px;
  padding: 5px 6px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--pt-fg-muted);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.ot-footer-link:hover {
  background: var(--pt-bg-hover);
  color: var(--pt-blue);
}

@keyframes ot-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
@keyframes ot-sheen {
  0% { background-position: 100% 0; }
  100% { background-position: -100% 0; }
}
.ot-spin {
  animation: ot-spin 0.85s linear infinite;
  flex-shrink: 0;
}
[${SWITCH_BAR_ATTR}="1"] {
  --pt-sw-fg: #1e293b;
  --pt-sw-bg: rgba(37, 99, 235, 0.08);
  --pt-sw-border: rgba(37, 99, 235, 0.18);
  --pt-sw-accent: #2563eb;
  --pt-sw-track: rgba(15, 23, 42, 0.09);
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  box-sizing: border-box;
  padding: 6px 10px 0;
  background: var(--pt-sw-bg);
  color: var(--pt-sw-fg);
  border-bottom: 1px solid var(--pt-sw-border);
  border-radius: 10px 10px 0 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 11px;
  line-height: 1.3;
  overflow: hidden;
}
[${SWITCH_BAR_ATTR}="1"][data-ot-theme="dark"] {
  --pt-sw-fg: #e2e8f0;
  --pt-sw-bg: rgba(59, 130, 246, 0.14);
  --pt-sw-border: rgba(96, 165, 250, 0.25);
  --pt-sw-accent: #60a5fa;
  --pt-sw-track: rgba(255, 255, 255, 0.12);
}
[${SWITCH_BAR_ATTR}="1"][data-phase="done"] {
  --pt-sw-bg: rgba(16, 185, 129, 0.1);
  --pt-sw-border: rgba(16, 185, 129, 0.26);
  --pt-sw-accent: #10b981;
}
[${SWITCH_BAR_ATTR}="1"][data-phase="error"] {
  --pt-sw-bg: rgba(239, 68, 68, 0.12);
  --pt-sw-border: rgba(239, 68, 68, 0.28);
  --pt-sw-accent: #ef4444;
}
[${SWITCH_BAR_ATTR}="1"].dock-mode {
  position: fixed;
  right: 12px;
  bottom: 42px;
  width: min(320px, calc(100vw - 24px));
  z-index: 2147483635;
  border: 1px solid var(--pt-sw-border);
  border-radius: 10px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
  backdrop-filter: blur(8px);
}
.ot-sw-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ot-sw-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
  font-weight: 500;
}
.ot-sw-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ot-sw-pct {
  font-size: 10.5px;
  font-weight: 700;
  color: var(--pt-sw-accent);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}
.ot-sw-rail {
  width: calc(100% + 20px);
  margin: 0 -10px;
  height: 2.5px;
  background: var(--pt-sw-track);
  overflow: hidden;
}
.ot-sw-fill {
  height: 100%;
  background: var(--pt-sw-accent);
  transition: width 260ms ease;
}
[${SWITCH_BAR_ATTR}="1"][data-phase="running"] .ot-sw-fill {
  background-image: linear-gradient(90deg, var(--pt-sw-accent) 0%, rgba(255,255,255,0.45) 50%, var(--pt-sw-accent) 100%);
  background-size: 200% 100%;
  animation: ot-sheen 1.2s linear infinite;
}
`;

const CONTEXT_PALETTE: Record<string, string> = {
  "Chat Messages": "#2563eb",
  "System Prompt": "#ea580c",
  Tools: "#0d9488",
  "MCP Tools": "#64748b",
  "MCP tools": "#64748b",
  "Mcp Tools": "#64748b",
  Skills: "#78716c",
  Subagents: "#6366f1",
  Plugins: "#8b5cf6",
  Rules: "#94a3b8",
  Memories: "#a1a1aa",
  "Memory files": "#a1a1aa",
  Unspecified: "#9ca3af",
  输入上下文: "#2563eb"
};
const CONTEXT_PALETTE_LOWER: Record<string, string> = Object.fromEntries(
  Object.entries(CONTEXT_PALETTE).map(([k, v]) => [k.trim().toLowerCase(), v])
);
const CONTEXT_FALLBACK_COLORS = ["#64748b", "#78716c", "#94a3b8", "#a1a1aa"];

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: "$",
  CNY: "¥",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
  HKD: "HK$",
  TWD: "NT$"
};

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: { className?: string; text?: string; title?: string },
  children?: HTMLElement[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props?.className) node.className = props.className;
  if (props?.text !== undefined) node.textContent = props.text;
  if (props?.title) node.title = props.title;
  if (children) {
    for (const c of children) node.appendChild(c);
  }
  return node;
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number>,
  children?: SVGElement[]
): SVGElementTagNameMap[K] {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
  }
  if (children) {
    for (const c of children) node.appendChild(c);
  }
  return node;
}

function fmtCompactTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtDurationHuman(ms: number | null | undefined, isZh: boolean): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}${isZh ? "秒" : "s"}`;
  const totalSec = Math.round(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return isZh ? `${hours}小时${mins}分${secs}秒` : `${hours}h ${mins}m ${secs}s`;
  }
  return isZh ? `${mins}分${secs}秒` : `${mins}m ${secs}s`;
}

function fmtLatencyHuman(ms: number | null | undefined, isZh: boolean): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}${isZh ? "秒" : "s"}`;
  return fmtDurationHuman(ms, isZh);
}

function fmtMoney(usd: number | null | undefined, currency: string, fxRates: Record<string, number>): string {
  if (usd == null || !Number.isFinite(usd)) return "—";
  const rate = fxRates?.[currency] || 1;
  const sym = CURRENCY_SYMBOLS[currency] || "$";
  const val = usd * rate;
  if (currency === "JPY") return `${sym}${Math.round(val).toLocaleString("en-US")}`;
  return `${sym}${val.toFixed(2)}`;
}

function formatResetShort(iso: string | undefined, isZh: boolean): string {
  if (!iso) return "";
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return isZh ? "即将" : "due";
  const mins = Math.floor(ms / 60_000);
  if (mins >= 1440) return `${Math.floor(mins / 1440)}d${Math.floor((mins % 1440) / 60)}h`;
  if (mins >= 60) return `${Math.floor(mins / 60)}h${mins % 60}m`;
  return `${Math.max(1, mins)}m`;
}

function detectTheme(): "dark" | "light" {
  const html = document.documentElement;
  if (html.classList.contains("dark") || html.getAttribute("data-theme") === "dark") {
    return "dark";
  }
  if (html.classList.contains("light") || html.getAttribute("data-theme") === "light") {
    return "light";
  }
  try {
    const bg = getComputedStyle(document.body || html).backgroundColor;
    const match = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (match) {
      const r = Number(match[1]);
      const g = Number(match[2]);
      const b = Number(match[3]);
      if (r + g + b > 0) {
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        return luma < 128 ? "dark" : "light";
      }
    }
  } catch {
    // ignore computed style error
  }
  return window.matchMedia?.("(prefers-color-scheme: dark)")?.matches ? "dark" : "light";
}

function contextCategoryDisplayName(raw: string, isZh: boolean): string {
  const clean = String(raw || "").trim();
  const lower = clean.toLowerCase();
  const enMap: Record<string, string> = {
    "chat messages": "Messages",
    "system prompt": "System prompt",
    tools: "System tools",
    "mcp tools": "MCP tools",
    skills: "Skills",
    subagents: "Subagents",
    plugins: "Plugins",
    rules: "Rules",
    memories: "Memory files",
    "memory files": "Memory files",
    unspecified: "Other",
    输入上下文: "Input context",
    剩余空间: "Free space"
  };
  const zhMap: Record<string, string> = {
    "chat messages": "消息",
    "system prompt": "系统提示",
    tools: "系统工具",
    "mcp tools": "MCP 工具",
    skills: "技能",
    subagents: "子智能体",
    plugins: "插件",
    rules: "规则",
    memories: "记忆文件",
    "memory files": "记忆文件",
    unspecified: "其他开销",
    输入上下文: "输入上下文",
    剩余空间: "剩余空间"
  };
  return (isZh ? zhMap[lower] : enMap[lower]) || clean;
}

function categorySortRank(label: string): number {
  const lower = String(label || "").trim().toLowerCase();
  if (lower === "chat messages" || lower === "输入上下文") return 0;
  if (lower === "system prompt") return 1;
  if (lower === "tools") return 2;
  if (lower === "rules") return 3;
  if (lower === "skills") return 4;
  if (lower === "subagents") return 5;
  if (lower === "plugins") return 6;
  if (lower === "mcp tools") return 7;
  if (lower === "memories" || lower === "memory files") return 8;
  if (lower === "unspecified") return 9;
  if (lower === "剩余空间") return 99;
  return 10;
}

function contextChildDisplayName(raw: string, isZh: boolean): string {
  const clean = String(raw || "").trim();
  const norm = clean.toLowerCase().replace(/[\s-]+/g, "_");
  const aliases: Record<string, string> = {
    chat_messages: "Chat Messages",
    messages: "Chat Messages",
    system_prompt: "System Prompt",
    tools: "Tools",
    system_tools: "Tools",
    mcp_tools: "MCP Tools",
    skills: "Skills",
    subagents: "Subagents",
    plugins: "Plugins",
    rules: "Rules",
    memories: "Memories",
    memory_files: "Memory files",
    unspecified: "Unspecified"
  };
  if (aliases[norm]) return contextCategoryDisplayName(aliases[norm], isZh);
  if (norm === "tool_calls") return isZh ? "工具调用" : "Tool calls";

  if (isZh) {
    const zhChildMap: Record<string, string> = {
      guidelines: "行为准则 (guidelines)",
      artifacts: "产出物规范 (artifacts)",
      slash_commands: "斜杠命令 (slash_commands)",
      communication_style: "回复风格 (communication_style)",
      messaging: "消息通信 (messaging)",
      user_information: "用户信息 (user_information)",
      conversation_transcript: "对话记录 (transcript)",
      identity: "角色身份 (identity)",
      user_rules: "用户规则 (user_rules)",
      featured_plugins: "推荐插件 (featured_plugins)",
      mcp_servers: "MCP 服务器 (mcp_servers)"
    };
    if (zhChildMap[norm]) return zhChildMap[norm];

    const stepMatch = clean.match(/^(\d+):\s*(PLANNER_RESPONSE|USER_INPUT|GENERIC|ERROR_MESSAGE)$/i);
    if (stepMatch) {
      const kindMap: Record<string, string> = {
        PLANNER_RESPONSE: "助手回复",
        USER_INPUT: "用户消息",
        GENERIC: "工具返回",
        ERROR_MESSAGE: "异常信息"
      };
      return `第 ${stepMatch[1]} 步 · ${kindMap[stepMatch[2].toUpperCase()] || stepMatch[2]}`;
    }
  }
  return clean;
}

function createChevronSvg(): SVGSVGElement {
  return svgEl(
    "svg",
    {
      width: 10,
      height: 10,
      viewBox: "0 0 12 12",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": 1.75,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      class: "ot-chev",
      "aria-hidden": "true"
    },
    [svgEl("path", { d: "M4.25 2.5L7.75 6L4.25 9.5" })]
  );
}

function createBotSvg(): SVGSVGElement {
  return svgEl(
    "svg",
    {
      width: 13,
      height: 13,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": 1.9,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true"
    },
    [
      svgEl("path", { d: "M12 8V4H8" }),
      svgEl("rect", { width: 16, height: 12, x: 4, y: 8, rx: 2 }),
      svgEl("path", { d: "M2 14h2" }),
      svgEl("path", { d: "M20 14h2" }),
      svgEl("path", { d: "M15 13v2" }),
      svgEl("path", { d: "M9 13v2" })
    ]
  );
}

function createContextRingSvg(percent: number | null | undefined, color: string): SVGSVGElement {
  const r = 5.5;
  const c = 2 * Math.PI * r;
  const pct = percent == null ? 0 : Math.min(100, Math.max(0, percent));
  const offset = c * (1 - pct / 100);
  return svgEl(
    "svg",
    {
      width: 15,
      height: 15,
      viewBox: "0 0 16 16",
      fill: "none",
      "aria-hidden": "true"
    },
    [
      svgEl("circle", {
        cx: 8,
        cy: 8,
        r,
        stroke: "currentColor",
        "stroke-opacity": 0.22,
        "stroke-width": 2.1
      }),
      svgEl("circle", {
        cx: 8,
        cy: 8,
        r,
        stroke: color,
        "stroke-width": 2.1,
        "stroke-linecap": "round",
        "stroke-dasharray": c.toFixed(2),
        "stroke-dashoffset": offset.toFixed(2),
        transform: "rotate(-90 8 8)"
      })
    ]
  );
}

function createSpeedSvg(): SVGSVGElement {
  return svgEl(
    "svg",
    {
      width: 13,
      height: 13,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": 2,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true"
    },
    [
      svgEl("path", { d: "m12 14 4-4" }),
      svgEl("path", { d: "M3.34 19a10 10 0 1 1 17.32 0" })
    ]
  );
}

function createSpinnerSvg(color = "currentColor"): SVGSVGElement {
  return svgEl(
    "svg",
    {
      width: 12,
      height: 12,
      viewBox: "0 0 16 16",
      fill: "none",
      class: "ot-spin",
      "aria-hidden": "true"
    },
    [
      svgEl("circle", {
        cx: 8,
        cy: 8,
        r: 5.5,
        stroke: color,
        "stroke-opacity": 0.25,
        "stroke-width": 2
      }),
      svgEl("path", {
        d: "M8 2.5a5.5 5.5 0 0 1 5.5 5.5",
        stroke: color,
        "stroke-width": 2,
        "stroke-linecap": "round"
      })
    ]
  );
}

function readJetskiModelContext(): {
  refreshModels: (() => Promise<unknown>) | null;
  email: string | null;
  tierName: string | null;
  modelCount: number;
} {
  const startNodes = [
    document.querySelector('[data-testid="model-selector-trigger"]'),
    document.querySelector(".surface-composer-card")
  ].filter((n): n is Element => Boolean(n));

  for (const node of startNodes) {
    const rec = node as unknown as Record<string, unknown>;
    const fk = Object.keys(rec).find(
      (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")
    );
    let fiber = (fk ? rec[fk] : null) as Record<string, unknown> | null;
    for (let depth = 0; depth < 70 && fiber; depth++) {
      const p = (fiber.memoizedProps || fiber.pendingProps) as Record<string, unknown> | undefined;
      const val = p?.value as Record<string, unknown> | undefined;
      if (val && typeof val === "object" && typeof val.refreshModels === "function") {
        const userStatus = val.userStatus as Record<string, unknown> | undefined;
        const userTier = userStatus?.userTier as Record<string, unknown> | undefined;
        const email =
          typeof userStatus?.email === "string" && userStatus.email.includes("@")
            ? userStatus.email.trim()
            : null;
        const tierName =
          typeof userTier?.name === "string" && userTier.name.trim()
            ? userTier.name.trim()
            : null;
        const modelCount = Array.isArray(val.modelOptions) ? val.modelOptions.length : 0;
        return {
          refreshModels: val.refreshModels as () => Promise<unknown>,
          email,
          tierName,
          modelCount
        };
      }
      fiber = (fiber.return as Record<string, unknown> | null) || null;
    }
  }
  return { refreshModels: null, email: null, tierName: null, modelCount: 0 };
}

function isJetskiLoginGateVisible(): boolean {
  const hasVisibleComposer = Array.from(
    document.querySelectorAll(
      '[data-testid="model-selector-trigger"], .surface-composer-card, [data-testid="agent-input-box"]'
    )
  ).some((node) => !node.closest(`[${STRIP_ATTR}],[${POPOVER_ATTR}]`) && isElementVisible(node));
  if (hasVisibleComposer) {
    return false;
  }
  const candidates = Array.from(document.querySelectorAll("button, a")).filter(
    (node) => !node.closest(`[${STRIP_ATTR}],[${POPOVER_ATTR}]`) && isElementVisible(node)
  );
  return candidates.some((node) =>
    /Continue with Google|Continue with Google Cloud|Sign In with SSO|Having trouble signing in|Verify your account|Complete verification/i.test(
      (node.textContent || "").trim()
    )
  );
}

async function refreshJetskiModelsInFrame(expectedEmail?: string): Promise<ModelRefreshSummary> {
  const ctx = readJetskiModelContext();
  if (!ctx.refreshModels) {
    return {
      refreshed: false,
      loginGateVisible: isJetskiLoginGateVisible(),
      email: null,
      tierName: null,
      modelCount: 0
    };
  }
  try {
    await ctx.refreshModels();
  } catch {
    // non-fatal
  }
  await new Promise((r) => setTimeout(r, 250));
  let after = readJetskiModelContext();

  const targetLower = (expectedEmail || "").trim().toLowerCase();
  if (targetLower && (after.email || "").toLowerCase() !== targetLower) {
    await new Promise((r) => setTimeout(r, 1200));
    const retryCtx = readJetskiModelContext();
    if (retryCtx.refreshModels) {
      try {
        await retryCtx.refreshModels();
      } catch {
        // non-fatal
      }
      await new Promise((r) => setTimeout(r, 250));
      after = readJetskiModelContext();
    }
  }

  return {
    refreshed: true,
    loginGateVisible: isJetskiLoginGateVisible(),
    email: after.email,
    tierName: after.tierName,
    modelCount: after.modelCount
  };
}

function isElementVisible(node: Element): boolean {
  const htmlEl = node as HTMLElement;
  if (!htmlEl.isConnected) return false;
  const rect = htmlEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const st = getComputedStyle(htmlEl);
  return st.display !== "none" && st.visibility !== "hidden";
}

function emitHostAction(action: Record<string, unknown>): void {
  const g = window as unknown as GlobalWithComposer;
  try {
    g.__onlyToolsAction?.(JSON.stringify(action));
  } catch {
    // ignore binding absence
  }
}

function bootstrap(): void {
  const g = window as unknown as GlobalWithComposer;
  if (g[INSTANCE_KEY]) {
    try {
      g[INSTANCE_KEY].cleanup();
    } catch {
      // ignore previous cleanup failure
    }
  }

  let styleEl = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = STYLE_ID;
    (document.head || document.documentElement).appendChild(styleEl);
  }
  styleEl.textContent = CSS_TEXT;

  let currentPayload: ComposerOverlayPayload | null = null;
  let openPopover: PopoverKind = null;
  let activeAnchorBtn: HTMLElement | null = null;
  let stripEl: HTMLElement | null = null;
  let popoverEl: HTMLElement | null = null;
  let switchBarEl: HTMLElement | null = null;
  let currentMode: MountMode = "unmounted";
  let moreStatsExpanded = false;
  let modelsBreakdownExpanded = false;
  const expandedContextKeys = new Set<string>();
  let disposed = false;
  let mountRaf: number | null = null;
  let detectedConversationId: string | null = null;
  let detectedNewChat = false;
  let lastReportedConvKey = "";
  let localRefreshPending = false;
  let lastPayloadRefreshing = false;
  let refreshDoneUntil = 0;
  let refreshDoneTimer: number | null = null;

  const detectActiveComposerConversation = (): {
    conversationId: string | null;
    isNewChat: boolean;
  } => {
    let conversationId: string | null = null;

    try {
      const searchParams = new URLSearchParams(location.search || "");
      for (const paramKey of ["conversationId", "cascadeId", "sessionId"]) {
        const val = (searchParams.get(paramKey) || "").trim();
        if (UUID_EXACT_RE.test(val)) {
          conversationId = val;
          break;
        }
      }
      if (!conversationId) {
        const urlMatch = `${location.pathname || ""}${location.hash || ""}`.match(
          /(?:conversation|cascade|chat)s?[/:=]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
        );
        if (urlMatch?.[1]) {
          conversationId = urlMatch[1];
        }
      }
    } catch {
      // ignore location parse errors
    }

    if (!conversationId) {
      const startNodes = [
        document.querySelector('[data-testid="conversation-view"]'),
        document.querySelector('[data-testid="model-selector-trigger"]'),
        document.querySelector(".surface-composer-card")
      ].filter((n): n is Element => Boolean(n));

      for (const node of startNodes) {
        if (conversationId) break;
        const rec = node as unknown as Record<string, unknown>;
        const fk = Object.keys(rec).find(
          (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")
        );
        let fiber = (fk ? rec[fk] : null) as Record<string, unknown> | null;
        for (let depth = 0; depth < 60 && fiber; depth++) {
          const p = (fiber.memoizedProps || fiber.pendingProps) as Record<string, unknown> | undefined;
          const valObj = p?.value as Record<string, unknown> | undefined;
          const cascadeCtx = valObj?.cascadeContext as Record<string, unknown> | undefined;
          const ctxState = cascadeCtx?.state as Record<string, unknown> | undefined;
          const candidates = [
            p?.conversationId,
            p?.effectiveCascadeId,
            p?.cascadeId,
            valObj?.cascadeId,
            cascadeCtx?.cascadeId,
            ctxState?.conversationId
          ];
          const hit = candidates.find(
            (v): v is string => typeof v === "string" && UUID_EXACT_RE.test(v.trim())
          );
          if (hit) {
            conversationId = hit.trim();
            break;
          }
          fiber = (fiber.return as Record<string, unknown> | null) || null;
        }
      }
    }

    const hasConvView = Boolean(document.querySelector('[data-testid="conversation-view"]'));
    const hasMessageNodes =
      document.querySelectorAll('[data-testid="user-input-step"], [data-testid="agent-response"]')
        .length > 0;
    const isNewChat = !conversationId && !hasConvView && !hasMessageNodes;
    return { conversationId, isNewChat };
  };

  const syncActiveConversation = (): void => {
    if (disposed) return;
    const next = detectActiveComposerConversation();
    detectedConversationId = next.conversationId;
    detectedNewChat = next.isNewChat;
    const key = `${next.conversationId || ""}|${next.isNewChat ? 1 : 0}`;
    if (key !== lastReportedConvKey) {
      lastReportedConvKey = key;
      emitHostAction({
        type: "active-conversation",
        conversationId: next.conversationId,
        isNewChat: next.isNewChat
      });
    }
  };

  const ensureStrip = (): HTMLElement => {
    if (stripEl && stripEl.isConnected) {
      stripEl.setAttribute("data-ot-theme", detectTheme());
      return stripEl;
    }
    const existing = document.querySelector(`[${STRIP_ATTR}="1"]`) as HTMLElement | null;
    if (existing) {
      stripEl = existing;
      stripEl.setAttribute("data-ot-theme", detectTheme());
      return stripEl;
    }
    stripEl = document.createElement("span");
    stripEl.setAttribute(STRIP_ATTR, "1");
    stripEl.setAttribute("data-ot-theme", detectTheme());
    return stripEl;
  };

  const closePopover = (): void => {
    if (popoverEl) {
      popoverEl.remove();
      popoverEl = null;
    }
    openPopover = null;
    activeAnchorBtn = null;
    updateAriaExpanded();
  };

  const updateAriaExpanded = (): void => {
    if (!stripEl) return;
    for (const btn of Array.from(stripEl.querySelectorAll<HTMLButtonElement>(".ot-pill[data-kind]"))) {
      const kind = btn.dataset.kind as PopoverKind;
      btn.setAttribute("aria-expanded", String(Boolean(openPopover && openPopover === kind)));
    }
  };

  const mkRow = (label: string, value: string, opts?: { indent?: boolean; title?: string }) => {
    const row = el("div", {
      className: `ot-stat-row${opts?.indent ? " indent" : ""}`,
      title: opts?.title
    });
    row.append(
      el("span", { className: "ot-stat-k", text: label }),
      el("span", { className: "ot-stat-v", text: value })
    );
    return row;
  };

  const renderContextPopover = (container: HTMLElement, payload: ComposerOverlayPayload) => {
    const isZh = payload.locale === "zh-CN";
    const c: ComposerOverlayConversation | null = payload.conversation;
    const hdr = el("div", { className: "ot-pop-header" }, [
      el("span", { className: "ot-pop-title", text: isZh ? "上下文窗口" : "Context Window" })
    ]);
    const cw = c?.latestContext;
    if (cw?.compactedPending) {
      hdr.appendChild(
        el("span", {
          className: "ot-badge accent",
          text: isZh ? "刚完成压缩（估）" : "Compacted (est.)"
        })
      );
    } else if (c && c.compactionCount > 0) {
      hdr.appendChild(
        el("span", {
          className: "ot-badge",
          text: isZh ? `已压缩 ${c.compactionCount} 次` : `Compacted ${c.compactionCount}x`
        })
      );
    }
    container.appendChild(hdr);

    if (!c || !cw) {
      container.appendChild(
        el("div", {
          className: "ot-stat-k",
          text: detectedNewChat
            ? isZh
              ? "当前为新会话，发送首条消息后将实时展示上下文占用与分类拆解。"
              : "New chat — context usage & breakdown will appear after the first message."
            : isZh
              ? "暂无当前会话上下文数据。"
              : "No active conversation context yet."
        })
      );
      return;
    }

    const pctText =
      cw.usagePercent == null
        ? isZh
          ? `${cw.compactedPending ? "约已使用 " : "已使用 "}${fmtCompactTokens(cw.usedTokens)}`
          : `${cw.compactedPending ? "~" : ""}${fmtCompactTokens(cw.usedTokens)} used`
        : isZh
          ? `${cw.compactedPending ? "约已使用 " : "已使用 "}${cw.usagePercent}%`
          : `${cw.compactedPending ? "~" : ""}${cw.usagePercent}% used`;
    const capText =
      cw.maxTokens != null
        ? `${cw.compactedPending ? "≈" : ""}${fmtCompactTokens(cw.usedTokens)} / ${fmtCompactTokens(cw.maxTokens)}`
        : isZh
          ? "上限未上报"
          : "Limit unreported";
    const capTitle =
      cw.maxTokens == null
        ? isZh
          ? "当前历史记录中未上报窗口上限（例如部分旧会话），以下按已用上下文占比展示各分类；新会话将自动显示精确窗口上限。"
          : "Context capacity was not reported by the backend in this session record; bars reflect share of used context."
        : undefined;
    container.appendChild(
      el("div", { className: "ot-headline" }, [
        el("span", { className: "ot-headline-pct", text: pctText }),
        el("span", { className: "ot-headline-cap", text: capText, title: capTitle })
      ])
    );

    const categories: ContextCategoryItem[] = [...(cw.categories || [])].sort((a, b) => {
      const ra = categorySortRank(a.label);
      const rb = categorySortRank(b.label);
      return ra !== rb ? ra - rb : (b.tokens || 0) - (a.tokens || 0);
    });
    const nonFree = categories.filter((cat) => cat.key !== "free" && cat.tone !== "free");
    const nonFreeSum = nonFree.reduce((s, cat) => s + Math.max(0, cat.tokens || 0), 0);
    const segPct = (cat: ContextCategoryItem) => {
      if (cat.percent != null && Number.isFinite(cat.percent)) return cat.percent;
      if (nonFreeSum > 0 && cat.tokens > 0) return (cat.tokens / nonFreeSum) * 100;
      return 0;
    };
    const colorFor = (cat: ContextCategoryItem, idx: number) =>
      cat.key === "free" || cat.tone === "free"
        ? "var(--pt-bg-muted)"
        : CONTEXT_PALETTE[cat.label] ||
          CONTEXT_PALETTE_LOWER[String(cat.label || "").trim().toLowerCase()] ||
          CONTEXT_FALLBACK_COLORS[idx % CONTEXT_FALLBACK_COLORS.length];

    const segEls: HTMLElement[] = [];
    const rowEls: HTMLElement[] = [];
    const setHovered = (activeKey: string | null) => {
      for (const s of segEls) {
        const k = s.dataset.seg || "";
        if (!activeKey) {
          s.removeAttribute("data-active");
          s.removeAttribute("data-dimmed");
        } else if (k === activeKey) {
          s.setAttribute("data-active", "true");
          s.removeAttribute("data-dimmed");
        } else {
          s.removeAttribute("data-active");
          s.setAttribute("data-dimmed", "true");
        }
      }
      for (const r of rowEls) {
        const k = r.dataset.row || "";
        if (!activeKey) {
          r.removeAttribute("data-active");
          r.removeAttribute("data-dimmed");
        } else if (k === activeKey) {
          r.setAttribute("data-active", "true");
          r.removeAttribute("data-dimmed");
        } else {
          r.removeAttribute("data-active");
          r.setAttribute("data-dimmed", "true");
        }
      }
    };

    const bar = el("div", { className: "ot-ctx-bar" });
    nonFree.forEach((cat, idx) => {
      const w = segPct(cat);
      if (!(w > 0)) return;
      const k = cat.key || cat.label;
      const seg = el("span", { className: "ot-ctx-seg" });
      seg.dataset.seg = k;
      seg.style.width = `${Math.max(0.5, w)}%`;
      seg.style.background = colorFor(cat, idx);
      seg.addEventListener("mouseenter", () => setHovered(k));
      seg.addEventListener("mouseleave", () => setHovered(null));
      segEls.push(seg);
      bar.appendChild(seg);
    });
    container.appendChild(bar);

    const listEl = el("div", { className: "ot-ctx-list" });
    categories.forEach((cat, idx) => {
      const k = cat.key || cat.label;
      const isFree = cat.key === "free" || cat.tone === "free";
      const children = !isFree && Array.isArray(cat.children) ? cat.children.filter((ch) => ch.tokens > 0) : [];
      const expandable = children.length > 0;
      const isExpanded = expandable && expandedContextKeys.has(k);

      const rowNode = el(expandable ? "button" : "div", {
        className: `ot-ctx-row${expandable ? " expandable" : ""}`
      });
      if (expandable) {
        (rowNode as HTMLButtonElement).type = "button";
        rowNode.setAttribute("aria-expanded", String(isExpanded));
        rowNode.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (expandedContextKeys.has(k)) expandedContextKeys.delete(k);
          else expandedContextKeys.add(k);
          renderPopover();
        });
      }
      rowNode.dataset.row = k;
      rowNode.addEventListener("mouseenter", () => setHovered(k));
      rowNode.addEventListener("mouseleave", () => setHovered(null));

      const swatch = el("span", { className: `ot-swatch${isFree ? " free" : ""}` });
      swatch.style.background = colorFor(cat, idx);
      const nameWrap = el("span", { className: "ot-name-wrap" }, [
        el("span", { className: "ot-name", text: contextCategoryDisplayName(cat.label, isZh) })
      ]);
      if (expandable) {
        nameWrap.appendChild(createChevronSvg() as unknown as HTMLElement);
      }

      const displayRowPct =
        cat.percent != null
          ? `${Number(cat.percent).toFixed(1)}%`
          : !isFree && nonFreeSum > 0 && cat.tokens > 0
            ? `${((cat.tokens / nonFreeSum) * 100).toFixed(1)}%`
            : "—";
      rowNode.append(
        swatch,
        nameWrap,
        el("span", { className: "ot-tok", text: fmtCompactTokens(cat.tokens) }),
        el("span", {
          className: "ot-pct",
          text: displayRowPct
        })
      );
      rowEls.push(rowNode);
      listEl.appendChild(rowNode);

      if (isExpanded) {
        const subWrap = el("div", { className: "ot-children" });
        for (const ch of children) {
          const displayChildPct =
            ch.percent != null
              ? `${Number(ch.percent).toFixed(1)}%`
              : nonFreeSum > 0 && ch.tokens > 0
                ? `${((ch.tokens / nonFreeSum) * 100).toFixed(1)}%`
                : "—";
          subWrap.appendChild(
            el("div", { className: "ot-child-row" }, [
              el("span", {
                className: "ot-child-name",
                text: contextChildDisplayName(ch.label, isZh),
                title: ch.label
              }),
              el("span", { className: "ot-tok", text: fmtCompactTokens(ch.tokens) }),
              el("span", {
                className: "ot-pct",
                text: displayChildPct
              })
            ])
          );
        }
        listEl.appendChild(subWrap);
      }
    });
    container.appendChild(listEl);

    const stepCache = cw.cacheReadTokens ?? 0;
    const stepNew = cw.inputTokens ?? 0;
    const stepTotalIn = stepCache + stepNew;
    if (!cw.compactedPending && stepTotalIn > 0) {
      const cachePct = Math.min(100, Math.max(0, (stepCache / stepTotalIn) * 100));
      const newPct = Math.max(0, 100 - cachePct);
      const cacheSec = el("div", { className: "ot-cache-sec" });
      const cacheBar = el("div", { className: "ot-cache-bar" });
      if (cachePct > 0) {
        const seg = el("span");
        seg.style.width = `${cachePct.toFixed(2)}%`;
        seg.style.background = "#2563eb";
        seg.style.borderRadius = newPct > 0 ? "9999px 2px 2px 9999px" : "9999px";
        cacheBar.appendChild(seg);
      }
      if (newPct > 0) {
        const seg = el("span");
        seg.style.width = `${newPct.toFixed(2)}%`;
        seg.style.background = "#d97706";
        seg.style.borderRadius = cachePct > 0 ? "2px 9999px 9999px 2px" : "9999px";
        cacheBar.appendChild(seg);
      }
      const mkCacheRow = (dotColor: string, label: string, tok: number, pctVal: number) => {
        const r = el("div", { className: "ot-cache-row" });
        const dot = el("span", { className: "ot-cache-dot" });
        dot.style.background = dotColor;
        r.append(
          dot,
          el("span", { className: "ot-name", text: label }),
          el("span", { className: "ot-tok", text: fmtCompactTokens(tok) }),
          el("span", { className: "ot-pct", text: `${pctVal.toFixed(1)}%` })
        );
        return r;
      };
      cacheSec.append(
        cacheBar,
        mkCacheRow("#2563eb", isZh ? "缓存复用上下文" : "Cached context", stepCache, cachePct),
        mkCacheRow("#d97706", isZh ? "本步新增输入" : "New input", stepNew, newPct)
      );
      container.appendChild(cacheSec);
    }

    if (c.modelContexts.length > 1 || (c.hasOrchestrator && c.modelContexts.length > 0)) {
      container.appendChild(el("div", { className: "ot-divider" }));
      container.appendChild(
        el("div", {
          className: "ot-sec-title",
          text: c.hasOrchestrator
            ? isZh
              ? "Orchestrator 上下文"
              : "Orchestrator context"
            : isZh
              ? "多模型上下文"
              : "Model contexts"
        })
      );
      const lanesWrap = el("div", { className: "ot-lanes" });
      for (const lane of c.modelContexts) {
        const laneEl = el("div", { className: "ot-lane", title: lane.fullName });
        const top = el("div", { className: "ot-lane-top" });
        const left = el("div", { className: "ot-lane-left" });
        left.appendChild(el("span", { className: `ot-lane-dot${lane.isCurrent ? " active" : ""}` }));
        if (lane.role) {
          left.appendChild(
            el("span", {
              className: "ot-lane-tag",
              text: lane.role === "execution" ? (isZh ? "执行" : "Exec") : isZh ? "规划" : "Plan"
            })
          );
        }
        left.appendChild(
          el("span", {
            className: `ot-lane-name${lane.isCurrent ? " active" : ""}`,
            text: lane.shortName
          })
        );
        if (lane.isCurrent) {
          left.appendChild(el("span", { className: "ot-lane-tag current", text: isZh ? "当前" : "Active" }));
        }
        if (lane.compactions > 0) {
          left.appendChild(
            el("span", {
              className: "ot-lane-comp",
              text: String(lane.compactions),
              title: isZh ? `已压缩 ${lane.compactions} 次` : `Compacted ${lane.compactions}x`
            })
          );
        }
        top.append(
          left,
          el("span", {
            className: "ot-lane-pct",
            text: lane.usedPercent != null ? `${lane.usedPercent.toFixed(1)}%` : "—"
          })
        );
        const pct = Math.min(100, Math.max(0, lane.usedPercent ?? 0));
        const fillTone = pct >= 95 ? " danger" : pct >= 80 ? " warn" : !lane.isCurrent ? " muted" : "";
        const track = el("div", { className: "ot-track" });
        const fill = el("div", { className: `ot-fill${fillTone}` });
        fill.style.width = `${pct}%`;
        track.appendChild(fill);
        laneEl.append(
          top,
          el("div", { className: "ot-lane-bot" }, [
            track,
            el("span", {
              className: "ot-lane-cap",
              text: lane.maxTokens
                ? `${fmtCompactTokens(lane.usedTokens)} / ${fmtCompactTokens(lane.maxTokens)}`
                : fmtCompactTokens(lane.usedTokens)
            })
          ])
        );
        lanesWrap.appendChild(laneEl);
      }
      container.appendChild(lanesWrap);
    }

    if (c.subagents.length > 0) {
      container.appendChild(el("div", { className: "ot-divider" }));
      container.appendChild(
        el("div", { className: "ot-sec-title" }, [
          createBotSvg() as unknown as HTMLElement,
          el("span", { text: isZh ? "子智能体上下文" : "Subagent Contexts" }),
          el("span", { className: "ot-badge", text: String(c.subagents.length) })
        ])
      );
      const subLanes = el("div", { className: "ot-lanes" });
      for (const sub of c.subagents.slice(0, 6)) {
        const subEl = el("div", { className: "ot-lane" });
        const top = el("div", { className: "ot-lane-top" });
        const left = el("div", { className: "ot-lane-left" }, [
          el("span", { className: "ot-lane-dot active" }),
          el("span", { className: "ot-lane-name active", text: sub.title })
        ]);
        if (sub.shortModel) {
          left.appendChild(el("span", { className: "ot-lane-tag", text: sub.shortModel }));
        }
        top.append(
          left,
          el("span", {
            className: "ot-lane-pct",
            text: sub.usedPercent != null ? `${sub.usedPercent.toFixed(1)}%` : "—"
          })
        );
        const pct = Math.min(100, Math.max(0, sub.usedPercent ?? 0));
        const track = el("div", { className: "ot-track" });
        const fill = el("div", {
          className: `ot-fill${pct >= 95 ? " danger" : pct >= 80 ? " warn" : ""}`
        });
        fill.style.width = `${pct}%`;
        track.appendChild(fill);
        subEl.append(
          top,
          el("div", { className: "ot-lane-bot" }, [
            track,
            el("span", {
              className: "ot-lane-cap",
              text: sub.maxTokens
                ? `${fmtCompactTokens(sub.usedTokens)} / ${fmtCompactTokens(sub.maxTokens)}`
                : fmtCompactTokens(sub.usedTokens)
            })
          ])
        );
        subLanes.appendChild(subEl);
      }
      container.appendChild(subLanes);
    }
  };

  const renderSparkline = (
    c: ComposerOverlayConversation,
    isZh: boolean
  ): HTMLElement | null => {
    const series: SpeedSparkPoint[] = c.speedSeries;
    if (!series || series.length < 2) return null;

    const avgTps = c.avgTps;
    const cwW = 244;
    const cwH = 50;
    const padX = 5;
    const padTop = 7;
    const padBot = 5;
    const vals = series.map((pt) => pt.tps);
    const maxVal = Math.max(...vals, avgTps ?? 0, 1) * 1.08;
    const minVal = Math.max(0, Math.min(...vals, avgTps ?? vals[0]) * 0.72);
    const span = Math.max(maxVal - minVal, 1);
    const toY = (v: number) => cwH - padBot - ((v - minVal) / span) * (cwH - padTop - padBot);

    const coords = series.map((pt, i) => ({
      x: padX + (i / Math.max(series.length - 1, 1)) * (cwW - padX * 2),
      y: toY(pt.tps),
      pt
    }));

    let linePath = `M${coords[0].x.toFixed(1)},${coords[0].y.toFixed(1)}`;
    for (let i = 0; i < coords.length - 1; i++) {
      const p0 = coords[i];
      const p1 = coords[i + 1];
      const cx = (p0.x + p1.x) / 2;
      linePath += ` C${cx.toFixed(1)},${p0.y.toFixed(1)} ${cx.toFixed(1)},${p1.y.toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
    }
    const areaPath = `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${cwH - 2} L${coords[0].x.toFixed(1)},${cwH - 2} Z`;

    const card = el("div", { className: "ot-spark-card" });
    const defaultLeft = isZh ? "近期吞吐趋势" : "Recent throughput";
    const defaultRight =
      avgTps != null
        ? isZh
          ? `近 ${series.length} 次 均值 ${avgTps} tok/s`
          : `Last ${series.length} avg ${avgTps} tok/s`
        : isZh
          ? `近 ${series.length} 次`
          : `Last ${series.length}`;
    const headLeft = el("span", { className: "ot-spark-hl", text: defaultLeft });
    const headRight = el("span", { className: "ot-spark-hr", text: defaultRight });
    card.appendChild(el("div", { className: "ot-spark-head" }, [headLeft, headRight]));

    const gradId = `ot-comp-grad-${c.conversationId.slice(0, 8)}`;
    const svg = svgEl("svg", {
      viewBox: `0 0 ${cwW} ${cwH}`,
      style: "width:100%;height:50px;display:block;overflow:visible;cursor:crosshair"
    });
    svg.appendChild(
      svgEl("defs", undefined, [
        svgEl("linearGradient", { id: gradId, x1: 0, y1: 0, x2: 0, y2: 1 }, [
          svgEl("stop", { offset: "0%", "stop-color": "#2563eb", "stop-opacity": "0.24" }),
          svgEl("stop", { offset: "100%", "stop-color": "#2563eb", "stop-opacity": "0" })
        ])
      ])
    );

    if (avgTps != null) {
      const avgY = toY(avgTps).toFixed(1);
      svg.appendChild(
        svgEl("line", {
          x1: padX,
          y1: avgY,
          x2: cwW - padX,
          y2: avgY,
          stroke: "var(--pt-fg-muted)",
          "stroke-width": 1,
          "stroke-dasharray": "3 3",
          opacity: 0.55
        })
      );
    }
    svg.appendChild(svgEl("path", { d: areaPath, fill: `url(#${gradId})` }));
    svg.appendChild(
      svgEl("path", {
        d: linePath,
        fill: "none",
        stroke: "#2563eb",
        "stroke-width": 1.8,
        "stroke-linecap": "round",
        "stroke-linejoin": "round"
      })
    );

    const last = coords[coords.length - 1];
    const latestGroup = svgEl("g", undefined, [
      svgEl("circle", {
        cx: last.x.toFixed(1),
        cy: last.y.toFixed(1),
        r: 4.5,
        fill: "#2563eb",
        opacity: 0.22
      }),
      svgEl("circle", {
        cx: last.x.toFixed(1),
        cy: last.y.toFixed(1),
        r: 2.5,
        fill: "#2563eb"
      })
    ]);
    const crosshair = svgEl("line", {
      x1: 0,
      y1: 2,
      x2: 0,
      y2: cwH - 2,
      stroke: "var(--pt-fg)",
      "stroke-width": 1,
      "stroke-dasharray": "2 2",
      opacity: 0.35,
      style: "display:none"
    });
    const hoverDot = svgEl("circle", {
      cx: 0,
      cy: 0,
      r: 3.5,
      fill: "var(--pt-bg)",
      stroke: "#2563eb",
      "stroke-width": 2,
      style: "display:none"
    });
    svg.append(latestGroup, crosshair, hoverDot);
    card.appendChild(svg);

    const footRow = el("div", { className: "ot-spark-foot" });
    const footLeft = el("div", { className: "ot-spark-hl" });
    footLeft.style.display = "flex";
    footLeft.style.gap = "8px";
    const footRight = el("div");
    footRow.append(footLeft, footRight);
    card.appendChild(footRow);

    const updateFooter = (pt: SpeedSparkPoint) => {
      footLeft.replaceChildren();
      footRight.replaceChildren();
      if (pt.outputTokens > 0) {
        footLeft.appendChild(
          el("span", { text: `${isZh ? "输出" : "Out"} ${fmtCompactTokens(pt.outputTokens)}` })
        );
      }
      if (pt.ttftMs != null && pt.ttftMs > 0) {
        footLeft.appendChild(el("span", { text: `TTFT ${fmtLatencyHuman(pt.ttftMs, isZh)}` }));
      }
      if (pt.tpsMode === "stream" || pt.tpsMode === "whole") {
        footRight.appendChild(
          el("span", {
            className: "ot-spark-tag",
            text:
              pt.tpsMode === "stream"
                ? isZh
                  ? "流式"
                  : "Stream"
                : isZh
                  ? "整包"
                  : "Whole"
          })
        );
      }
    };
    updateFooter(last.pt);

    svg.addEventListener("mousemove", (ev) => {
      const rect = svg.getBoundingClientRect();
      const width = rect.width > 0 ? rect.width : cwW;
      const height = rect.height > 0 ? rect.height : cwH;
      const scale = Math.min(width / cwW, height / cwH);
      const renderedW = cwW * scale;
      const offsetX = (width - renderedW) / 2;
      const relX = renderedW > 0 ? ((ev.clientX - rect.left - offsetX) / renderedW) * cwW : 0;

      let best = coords[0];
      let bestDist = Infinity;
      for (const cPt of coords) {
        const dist = Math.abs(cPt.x - relX);
        if (dist < bestDist) {
          bestDist = dist;
          best = cPt;
        }
      }
      headLeft.className = "ot-spark-hl active";
      headLeft.textContent = `#${best.pt.idx} ${best.pt.tps} tok/s`;
      headRight.textContent = best.pt.model || (isZh ? "单次请求" : "Single request");
      latestGroup.setAttribute("style", "display:none");
      crosshair.setAttribute("x1", best.x.toFixed(1));
      crosshair.setAttribute("x2", best.x.toFixed(1));
      crosshair.setAttribute("style", "display:block");
      hoverDot.setAttribute("cx", best.x.toFixed(1));
      hoverDot.setAttribute("cy", best.y.toFixed(1));
      hoverDot.setAttribute("style", "display:block");
      updateFooter(best.pt);
    });

    svg.addEventListener("mouseleave", () => {
      headLeft.className = "ot-spark-hl";
      headLeft.textContent = defaultLeft;
      headRight.textContent = defaultRight;
      latestGroup.removeAttribute("style");
      crosshair.setAttribute("style", "display:none");
      hoverDot.setAttribute("style", "display:none");
      updateFooter(last.pt);
    });

    return card;
  };

  const renderStatsPopover = (container: HTMLElement, payload: ComposerOverlayPayload) => {
    const isZh = payload.locale === "zh-CN";
    const c = payload.conversation;
    container.appendChild(
      el("div", { className: "ot-pop-header" }, [
        el("span", { className: "ot-pop-title", text: isZh ? "会话统计" : "Session Stats" })
      ])
    );

    if (!c) {
      container.appendChild(
        el("div", {
          className: "ot-stat-k",
          text: detectedNewChat
            ? isZh
              ? "当前为新会话，发送首条消息后将开始记录生成速率与缓存统计。"
              : "New chat — speed & cache stats start after the first response."
            : isZh
              ? "暂无会话统计数据。"
              : "No conversation statistics yet."
        })
      );
      return;
    }

    const savingsTip =
      c.estimatedCacheSavingsUsd > 0
        ? `${isZh ? "缓存预估节省" : "Est. cache savings"}: ${fmtMoney(c.estimatedCacheSavingsUsd, payload.currency, payload.fxRates)}`
        : undefined;

    container.append(
      mkRow(isZh ? "轮次 / 步数" : "Turns / Steps", `${c.turnCount} / ${c.stepCount}`),
      mkRow(isZh ? "累计 Token" : "Total Tokens", fmtCompactTokens(c.totalTokens)),
      mkRow(
        isZh ? "API 参考费用" : "API Est. Cost",
        fmtMoney(c.estimatedCostUsd, payload.currency, payload.fxRates),
        { title: savingsTip }
      ),
      mkRow(isZh ? "平均速度" : "Avg Speed", c.avgTps != null ? `${c.avgTps} tok/s` : "—"),
      mkRow(isZh ? "峰值速度" : "Peak Speed", c.peakTps != null ? `${c.peakTps} tok/s` : "—"),
      mkRow(isZh ? "最近速度" : "Latest Speed", c.latestTps != null ? `${c.latestTps} tok/s` : "—")
    );

    const spark = renderSparkline(c, isZh);
    if (spark) container.appendChild(spark);

    container.appendChild(
      mkRow(
        isZh ? "缓存命中" : "Cache Hit",
        c.avgCacheHitPercent != null ? `${c.avgCacheHitPercent}%` : "—",
        { title: savingsTip }
      )
    );

    const moreBtn = el("button", { className: "ot-collapse" });
    moreBtn.type = "button";
    moreBtn.setAttribute("aria-expanded", String(moreStatsExpanded));
    moreBtn.appendChild(
      el("span", { className: "ot-name-wrap" }, [
        el("span", { text: isZh ? "更多统计" : "More statistics" }),
        createChevronSvg() as unknown as HTMLElement
      ])
    );
    moreBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      moreStatsExpanded = !moreStatsExpanded;
      renderPopover();
    });
    container.appendChild(moreBtn);

    if (moreStatsExpanded) {
      const thinkVal =
        c.totalOutputTokens > 0 && c.totalThinkingTokens > 0
          ? `${fmtCompactTokens(c.totalThinkingTokens)} (${Math.min(100, Math.round((c.totalThinkingTokens / c.totalOutputTokens) * 100))}%)`
          : fmtCompactTokens(c.totalThinkingTokens);
      container.append(
        mkRow(isZh ? "输入" : "Input", fmtCompactTokens(c.totalInputTokens)),
        mkRow(isZh ? "缓存读取" : "Cache Read", fmtCompactTokens(c.totalCacheReadTokens)),
        mkRow(isZh ? "输出" : "Output", fmtCompactTokens(c.totalOutputTokens)),
        mkRow(isZh ? "思考 Token" : "Thinking", thinkVal, { indent: true }),
        mkRow(isZh ? "请求次数" : "Requests", String(c.requestCount)),
        mkRow(isZh ? "错误次数" : "Errors", String(c.errorCount))
      );
      if (c.retryCount > 0) {
        container.appendChild(mkRow(isZh ? "自动重试" : "Auto Retries", String(c.retryCount)));
      }
      container.appendChild(mkRow(isZh ? "工具调用" : "Tool Calls", String(c.toolCount)));

      if (c.modelBreakdown.length > 1) {
        const mbBtn = el("button", { className: "ot-collapse" });
        mbBtn.type = "button";
        mbBtn.setAttribute("aria-expanded", String(modelsBreakdownExpanded));
        mbBtn.append(
          el("span", { className: "ot-name-wrap" }, [
            createChevronSvg() as unknown as HTMLElement,
            el("span", { text: isZh ? "按模型分布" : "By model" })
          ]),
          el("span", { className: "ot-tok", text: String(c.modelBreakdown.length) })
        );
        mbBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          modelsBreakdownExpanded = !modelsBreakdownExpanded;
          renderPopover();
        });
        container.appendChild(mbBtn);

        if (modelsBreakdownExpanded) {
          for (const mb of c.modelBreakdown) {
            container.appendChild(
              el("div", { className: "ot-model-row" }, [
                el("span", { className: "ot-name", text: mb.shortName }),
                el("span", {
                  className: "ot-stat-v",
                  text:
                    mb.costUsd != null
                      ? fmtMoney(mb.costUsd, payload.currency, payload.fxRates)
                      : fmtCompactTokens(mb.totalTokens)
                })
              ])
            );
          }
        }
      }
    }

    container.appendChild(el("div", { className: "ot-divider" }));
    const ttftTip = c.ttftStats
      ? [
          c.ttftStats.lastMs != null ? `${isZh ? "最近" : "Last"} ${fmtLatencyHuman(c.ttftStats.lastMs, isZh)}` : "",
          c.ttftStats.p50Ms != null ? `P50 ${fmtLatencyHuman(c.ttftStats.p50Ms, isZh)}` : "",
          c.ttftStats.p90Ms != null ? `P90 ${fmtLatencyHuman(c.ttftStats.p90Ms, isZh)}` : "",
          c.ttftStats.avgMs != null ? `${isZh ? "均值" : "Avg"} ${fmtLatencyHuman(c.ttftStats.avgMs, isZh)}` : ""
        ]
          .filter(Boolean)
          .join(" | ")
      : undefined;
    container.append(
      mkRow(isZh ? "模型用时" : "Model Time", fmtDurationHuman(c.modelTimeMs, isZh)),
      mkRow(isZh ? "工具用时" : "Tool Time", fmtDurationHuman(c.toolTimeMs, isZh)),
      mkRow(isZh ? "首 Token 延迟" : "First Token Latency", fmtLatencyHuman(c.avgTtftMs, isZh), {
        title: ttftTip || undefined
      })
    );

    const subTot = c.subagentTotals;
    if (subTot && subTot.count > 0) {
      container.appendChild(el("div", { className: "ot-divider" }));
      container.appendChild(
        el("div", { className: "ot-sec-title" }, [
          createBotSvg() as unknown as HTMLElement,
          el("span", { text: isZh ? "子智能体汇总" : "Subagents" }),
          el("span", { className: "ot-badge", text: String(subTot.count) })
        ])
      );
      container.append(
        mkRow(isZh ? "子智能体 Token" : "Subagent Tokens", fmtCompactTokens(subTot.totalTokens)),
        mkRow(
          isZh ? "含子智能体总计" : "Combined Total",
          fmtCompactTokens(c.totalTokens + subTot.totalTokens)
        ),
        mkRow(isZh ? "请求 / 工具调用" : "Requests / Tools", `${subTot.requestCount} / ${subTot.toolCount}`)
      );
      if (subTot.cacheHitPercent != null) {
        container.appendChild(
          mkRow(isZh ? "子智能体缓存命中" : "Subagent Cache Hit", `${subTot.cacheHitPercent}%`)
        );
      }
      if (subTot.costUsd != null) {
        container.append(
          mkRow(
            isZh ? "子智能体参考费用" : "Subagent Est. Cost",
            fmtMoney(subTot.costUsd, payload.currency, payload.fxRates)
          ),
          mkRow(
            isZh ? "含子智能体总费用" : "Combined Est. Cost",
            fmtMoney(c.estimatedCostUsd + subTot.costUsd, payload.currency, payload.fxRates)
          )
        );
      }
    }

    container.appendChild(el("div", { className: "ot-divider" }));
    const dashBtn = el("button", { className: "ot-footer-link" }, [
      el("span", { text: isZh ? "打开用量大看板" : "Open Usage Dashboard" }),
      createChevronSvg() as unknown as HTMLElement
    ]);
    dashBtn.type = "button";
    dashBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      emitHostAction({ type: "open-dashboard" });
      closePopover();
    });
    container.appendChild(dashBtn);
  };

  const mkQuotaBarItem = (label: string, pct: number | undefined, reset: string | undefined, isZh: boolean) => {
    const item = el("div", { className: "ot-q-item" });
    const val = pct == null ? 0 : Math.min(100, Math.max(0, Math.round(pct)));
    const resetTxt = formatResetShort(reset, isZh);
    item.appendChild(
      el("div", { className: "ot-q-item-top" }, [
        el("span", { className: "ot-stat-k", text: label }),
        el("span", {
          className: "ot-stat-v",
          text: pct == null ? "—" : `${resetTxt ? `${resetTxt} · ` : ""}${val}%`
        })
      ])
    );
    const track = el("div", { className: "ot-track" });
    const tone = val >= 50 ? "high" : val >= 15 ? "med" : "low";
    const fill = el("div", { className: `ot-fill ${tone}` });
    fill.style.width = `${pct == null ? 0 : val}%`;
    track.appendChild(fill);
    item.appendChild(track);
    return item;
  };

  const renderQuotaPopover = (container: HTMLElement, payload: ComposerOverlayPayload) => {
    const isZh = payload.locale === "zh-CN";
    const cur: ComposerOverlayAccountSummary | null = payload.currentAccount;
    container.appendChild(
      el("div", { className: "ot-pop-header" }, [
        el("span", { className: "ot-pop-title", text: isZh ? "当前账号额度与切号" : "Account Quota & Switch" })
      ])
    );

    if (!cur) {
      container.appendChild(
        el("div", {
          className: "ot-stat-k",
          text: isZh ? "当前尚未绑定账号，请在右侧 OnlyTools 面板添加或捕获。" : "No active account yet."
        })
      );
    } else {
      const tierUpper = (cur.tier || "FREE").toUpperCase();
      const tierCls = cur.isProTrial
        ? "trial"
        : tierUpper.includes("ULTRA")
          ? "ultra"
          : tierUpper.includes("PRO")
            ? ""
            : "free";
      const tierText = cur.isProTrial
        ? isZh
          ? "PRO · 试用"
          : "PRO · Trial"
        : tierUpper.includes("ULTRA")
          ? "ULTRA"
          : tierUpper.includes("PRO")
            ? "PRO"
            : "FREE";
      const labelDisplay = cur.customLabel ? `${cur.customLabel} (${cur.email})` : cur.email;

      container.appendChild(
        el("div", { className: "ot-q-acc-head" }, [
          el("span", { className: "ot-q-email", text: labelDisplay, title: cur.email }),
          el("span", { className: `ot-tier-pill ${tierCls}`, text: tierText })
        ])
      );

      const qGrid = el("div", { className: "ot-q-grid" });
      qGrid.appendChild(mkQuotaBarItem("✦ G 5H", cur.g5h, cur.g5hReset, isZh));
      if (cur.gWk !== undefined) {
        qGrid.appendChild(mkQuotaBarItem(isZh ? "✦ G 周" : "✦ G Weekly", cur.gWk, cur.gWkReset, isZh));
      }
      if (!cur.isProTrial && (cur.c5h !== undefined || cur.cWk !== undefined)) {
        qGrid.appendChild(mkQuotaBarItem("✴ C 5H", cur.c5h, cur.c5hReset, isZh));
        if (cur.cWk !== undefined) {
          qGrid.appendChild(mkQuotaBarItem(isZh ? "✴ C 周" : "✴ C Weekly", cur.cWk, cur.cWkReset, isZh));
        }
      }
      container.appendChild(qGrid);

      if (cur.quotaError) {
        container.appendChild(
          el("div", {
            className: "ot-stat-k",
            text: `⚠ ${cur.quotaError}`
          })
        );
      }
    }

    const others = payload.switchableAccounts.filter((a) => !a.isCurrent);
    if (others.length > 0) {
      container.appendChild(el("div", { className: "ot-divider" }));
      container.appendChild(
        el("div", {
          className: "ot-sec-title",
          text: isZh ? "一键无感热切号" : "Quick Hot-Switch"
        })
      );
      const swList = el("div", { className: "ot-switch-list" });
      for (const acc of others.slice(0, 6)) {
        const isSwitching = Boolean(payload.switchingAccountId);
        const btn = el("button", { className: "ot-switch-btn" });
        btn.type = "button";
        btn.disabled = isSwitching;
        const leftName = acc.customLabel ? `${acc.customLabel} · ${acc.email}` : acc.email;
        const qHint = [
          acc.g5h !== undefined ? `G ${Math.round(acc.g5h)}%` : "",
          !acc.isProTrial && acc.c5h !== undefined ? `C ${Math.round(acc.c5h)}%` : ""
        ]
          .filter(Boolean)
          .join(" / ");
        btn.append(
          el("span", { className: "ot-name", text: leftName, title: acc.email }),
          el("span", { className: "ot-tok", text: qHint || (isZh ? "切换" : "Switch") })
        );
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          emitHostAction({ type: "switch-account", accountId: acc.id });
          closePopover();
        });
        swList.appendChild(btn);
      }
      container.appendChild(swList);
    }

    const isRefreshing = Boolean(payload.refreshingQuotas || localRefreshPending);
    const isRefreshDone = !isRefreshing && Date.now() < refreshDoneUntil;
    const actions = el("div", { className: "ot-pop-actions" });
    const refBtn = el("button", {
      className: isRefreshDone ? "ot-action-btn done" : "ot-action-btn"
    });
    refBtn.type = "button";
    refBtn.disabled = isRefreshing;
    if (isRefreshing) {
      refBtn.append(
        createSpinnerSvg("currentColor") as unknown as HTMLElement,
        el("span", { text: isZh ? "刷新中…" : "Refreshing..." })
      );
    } else if (isRefreshDone) {
      refBtn.appendChild(el("span", { text: isZh ? "✓ 已刷新" : "✓ Refreshed" }));
    } else {
      refBtn.appendChild(el("span", { text: isZh ? "刷新配额" : "Refresh" }));
    }
    refBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (isRefreshing) return;
      localRefreshPending = true;
      refreshDoneUntil = 0;
      renderPopover();
      emitHostAction({ type: "refresh-quotas" });
    });

    const sbBtn = el("button", {
      className: "ot-action-btn primary",
      text: isZh ? "打开侧边栏" : "Sidebar"
    });
    sbBtn.type = "button";
    sbBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      emitHostAction({ type: "focus-sidebar" });
      closePopover();
    });
    actions.append(refBtn, sbBtn);
    container.appendChild(actions);
  };

  const positionPopover = (pop: HTMLElement, anchor: HTMLElement): void => {
    const aRect = anchor.getBoundingClientRect();
    const pRect = pop.getBoundingClientRect();
    const margin = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = aRect.left + aRect.width / 2 - pRect.width / 2;
    left = Math.max(margin, Math.min(vw - pRect.width - margin, left));

    let top = aRect.top - pRect.height - 8;
    if (top < margin) {
      top = Math.min(vh - pRect.height - margin, aRect.bottom + 8);
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(Math.max(margin, top))}px`;
  };

  const renderPopover = (): void => {
    if (!openPopover || !activeAnchorBtn || !currentPayload) return;
    if (!popoverEl || !popoverEl.isConnected) {
      popoverEl = document.createElement("div");
      popoverEl.setAttribute(POPOVER_ATTR, "1");
      document.body.appendChild(popoverEl);
    }
    popoverEl.setAttribute("data-ot-theme", detectTheme());
    popoverEl.replaceChildren();

    if (openPopover === "context") renderContextPopover(popoverEl, currentPayload);
    else if (openPopover === "stats") renderStatsPopover(popoverEl, currentPayload);
    else renderQuotaPopover(popoverEl, currentPayload);

    positionPopover(popoverEl, activeAnchorBtn);
    updateAriaExpanded();
  };

  const renderStripContent = (): void => {
    const strip = ensureStrip();
    strip.replaceChildren();

    const payload = currentPayload;
    const isZh = payload ? payload.locale === "zh-CN" : true;
    const conv = payload?.conversation ?? null;
    const cw = conv?.latestContext ?? null;
    const curAcc = payload?.currentAccount ?? null;

    // 1) Context Ring Pill
    const ctxBtn = document.createElement("button");
    ctxBtn.type = "button";
    ctxBtn.className = "ot-pill";
    ctxBtn.dataset.kind = "context";
    ctxBtn.title = isZh ? "点击查看多维上下文窗口占比与缓存详情" : "Context window breakdown";
    const ctxPct = cw?.usagePercent ?? null;
    const ctxColor =
      ctxPct == null
        ? "var(--pt-fg-muted)"
        : ctxPct >= 85
          ? "var(--pt-danger)"
          : ctxPct >= 65
            ? "var(--pt-warn)"
            : "var(--pt-ok)";
    const ctxLabel =
      ctxPct != null
        ? `${cw?.compactedPending ? "≈" : ""}${ctxPct}%`
        : cw && cw.usedTokens > 0
          ? `${cw.compactedPending ? "≈" : ""}${fmtCompactTokens(cw.usedTokens)}`
          : detectedNewChat
            ? isZh
              ? "新会话"
              : "New"
            : "—";
    const ctxValCls =
      ctxPct == null ? "" : ctxPct >= 85 ? " danger" : ctxPct >= 65 ? " warn" : "";
    ctxBtn.append(
      createContextRingSvg(ctxPct, ctxColor) as unknown as HTMLElement,
      el("span", { className: `ot-pill-val${ctxValCls}`, text: ctxLabel })
    );
    ctxBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (openPopover === "context") {
        closePopover();
      } else {
        openPopover = "context";
        activeAnchorBtn = ctxBtn;
        renderPopover();
      }
    });
    strip.appendChild(ctxBtn);

    // 2) Speed & Cache Pill
    const statsBtn = document.createElement("button");
    statsBtn.type = "button";
    statsBtn.className = "ot-pill";
    statsBtn.dataset.kind = "stats";
    statsBtn.title = isZh ? "点击查看生成速率曲线与会话统计" : "Generation speed & cache stats";
    const speedVal = conv?.latestTps ?? conv?.avgTps ?? null;
    const cacheVal = conv?.latestCacheHitPercent ?? conv?.avgCacheHitPercent ?? null;
    const statsParts: string[] = [];
    if (speedVal != null) statsParts.push(`${speedVal} tok/s`);
    if (cacheVal != null) statsParts.push(`${cacheVal}%`);
    const statsText = statsParts.length > 0 ? statsParts.join(" · ") : "—";
    statsBtn.append(
      createSpeedSvg() as unknown as HTMLElement,
      el("span", { text: statsText })
    );
    statsBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (openPopover === "stats") {
        closePopover();
      } else {
        openPopover = "stats";
        activeAnchorBtn = statsBtn;
        renderPopover();
      }
    });
    strip.appendChild(statsBtn);

    // 3) G / C Quota Pill
    const quotaBtn = document.createElement("button");
    quotaBtn.type = "button";
    quotaBtn.className = "ot-pill";
    quotaBtn.dataset.kind = "quota";
    quotaBtn.title = isZh ? "点击查看 G/C 双栏配额与快速切号" : "G/C quotas & quick account switch";

    const addQuotaPiece = (prefix: string, pct: number | undefined) => {
      const val = pct == null ? null : Math.round(pct);
      const tone = val == null ? "" : val >= 50 ? " ok" : val >= 15 ? " warn" : " danger";
      quotaBtn.appendChild(
        el("span", {
          className: `ot-pill-val${tone}`,
          text: val == null ? `${prefix} —` : `${prefix} ${val}%`
        })
      );
    };

    if (payload?.switchProgress?.phase === "running") {
      const pct = Math.round(payload.switchProgress.percent);
      quotaBtn.append(
        createSpinnerSvg("var(--pt-blue)") as unknown as HTMLElement,
        el("span", {
          text: isZh ? `切号中 ${pct}%` : `Switching ${pct}%`
        })
      );
    } else if (!curAcc) {
      quotaBtn.appendChild(el("span", { text: isZh ? "未登录" : "No Acct" }));
    } else if (curAcc.isForbidden) {
      quotaBtn.appendChild(el("span", { className: "ot-pill-val danger", text: "⚠ Auth" }));
    } else {
      addQuotaPiece("G", curAcc.g5h);
      if (!curAcc.isProTrial && curAcc.c5h !== undefined) {
        quotaBtn.appendChild(el("span", { className: "ot-sep", text: "·" }));
        addQuotaPiece("C", curAcc.c5h);
      } else if (curAcc.isProTrial) {
        quotaBtn.appendChild(el("span", { className: "ot-sep", text: "·" }));
        quotaBtn.appendChild(el("span", { text: isZh ? "试用" : "Trial" }));
      }
    }
    quotaBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (openPopover === "quota") {
        closePopover();
      } else {
        openPopover = "quota";
        activeAnchorBtn = quotaBtn;
        renderPopover();
      }
    });
    strip.appendChild(quotaBtn);

    updateAriaExpanded();
  };

  const findComposerMountPoint = (): {
    parent: HTMLElement;
    before: Node | null;
    mode: MountMode;
  } | null => {
    const models = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="model-selector-trigger"]')
    ).filter((el) => !el.closest(`[${STRIP_ATTR}],[${POPOVER_ATTR}]`));
    const visibleModels = models.filter(isElementVisible);
    const chosenModel =
      visibleModels.find((m) => m.closest(".surface-composer-card")) || visibleModels[0];

    if (chosenModel) {
      let anchor: HTMLElement = chosenModel;
      while (anchor.parentElement) {
        const pStyle = getComputedStyle(anchor.parentElement);
        if (pStyle.display === "flex" || pStyle.display === "inline-flex") {
          return {
            parent: anchor.parentElement,
            before: anchor.nextSibling,
            mode: "composer-model-anchor"
          };
        }
        anchor = anchor.parentElement;
      }
    }

    const inputCandidates = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-testid="agent-input-box"], [aria-label="Message input"], [data-agy-original-aria-label="Message input"], [contenteditable="true"], textarea'
      )
    ).filter((el) => !el.closest(`[${STRIP_ATTR}],[${POPOVER_ATTR}]`) && isElementVisible(el));

    const inputEl = inputCandidates[0];
    if (inputEl) {
      let card: HTMLElement | null =
        inputEl.closest(".surface-composer-card") || inputEl.parentElement;
      for (let depth = 0; depth < 6 && card && card !== document.body; depth++) {
        const flexRows = Array.from(card.querySelectorAll<HTMLElement>("div, footer")).filter(
          (row) => {
            if (row === inputEl || row.contains(inputEl)) return false;
            const d = getComputedStyle(row).display;
            return (d === "flex" || d === "inline-flex") && row.querySelector("button") !== null;
          }
        );
        const bottomRow = flexRows[flexRows.length - 1];
        if (bottomRow) {
          const submitBtn = bottomRow.querySelector<HTMLElement>(
            'button[type="submit"], button[aria-label*="Send"], button[aria-label*="发送"]'
          );
          return {
            parent: bottomRow,
            before: submitBtn || null,
            mode: "composer-fallback"
          };
        }
        card = card.parentElement;
      }
    }

    if (document.body) {
      return {
        parent: document.body,
        before: null,
        mode: "dock"
      };
    }
    return null;
  };

  const renderSwitchProgressBanner = (): void => {
    const prog = currentPayload?.switchProgress;
    if (!prog) {
      if (switchBarEl) {
        switchBarEl.remove();
        switchBarEl = null;
      }
      for (const stale of Array.from(document.querySelectorAll(`[${SWITCH_BAR_ATTR}="1"]`))) {
        stale.remove();
      }
      return;
    }

    if (!switchBarEl || !switchBarEl.isConnected) {
      const existing = document.querySelector(`[${SWITCH_BAR_ATTR}="1"]`) as HTMLElement | null;
      switchBarEl = existing || document.createElement("div");
      switchBarEl.setAttribute(SWITCH_BAR_ATTR, "1");
    }
    switchBarEl.setAttribute("data-ot-theme", detectTheme());
    switchBarEl.setAttribute("data-phase", prog.phase);

    const visibleCards = Array.from(
      document.querySelectorAll<HTMLElement>(".surface-composer-card")
    ).filter(isElementVisible);
    const hostCard = visibleCards[0] || null;
    if (hostCard) {
      switchBarEl.classList.remove("dock-mode");
      if (switchBarEl.parentElement !== hostCard || hostCard.firstChild !== switchBarEl) {
        hostCard.insertBefore(switchBarEl, hostCard.firstChild);
      }
    } else if (document.body) {
      switchBarEl.classList.add("dock-mode");
      if (switchBarEl.parentElement !== document.body) {
        document.body.appendChild(switchBarEl);
      }
    }

    const left = el("span", { className: "ot-sw-left" });
    if (prog.phase === "running") {
      left.appendChild(createSpinnerSvg("var(--pt-sw-accent)") as unknown as HTMLElement);
    } else {
      left.appendChild(
        el("span", { text: prog.phase === "done" ? "✓" : "⚠" })
      );
    }
    left.appendChild(el("span", { className: "ot-sw-text", text: prog.stepLabel }));

    const rightText =
      prog.phase === "done"
        ? "100%"
        : prog.phase === "error"
          ? "!"
          : `${Math.min(99, Math.max(1, Math.round(prog.percent)))}%`;
    const top = el("div", { className: "ot-sw-top" }, [
      left,
      el("span", { className: "ot-sw-pct", text: rightText })
    ]);

    const pctWidth = Math.min(100, Math.max(4, Math.round(prog.percent)));
    const fill = el("div", { className: "ot-sw-fill" });
    fill.style.width = `${pctWidth}%`;
    const rail = el("div", { className: "ot-sw-rail" }, [fill]);

    switchBarEl.replaceChildren(top, rail);
  };

  const ensureMounted = (): void => {
    if (disposed) return;
    renderSwitchProgressBanner();
    const strip = ensureStrip();
    const target = findComposerMountPoint();
    if (!target) {
      currentMode = "unmounted";
      return;
    }

    const { parent, before, mode } = target;
    currentMode = mode;
    strip.setAttribute("data-mount-mode", mode);
    if (mode === "dock") {
      strip.classList.add("ot-dock");
    } else {
      strip.classList.remove("ot-dock");
    }

    const needsMove =
      strip.parentElement !== parent ||
      (before ? before !== strip && strip.nextSibling !== before : false);

    if (needsMove) {
      parent.insertBefore(strip, before);
    }

    if (strip.childElementCount === 0) {
      renderStripContent();
    }
    syncActiveConversation();
  };

  const scheduleMount = (): void => {
    if (disposed || mountRaf !== null) return;
    mountRaf = window.requestAnimationFrame(() => {
      mountRaf = null;
      ensureMounted();
    });
  };

  const onDocClick = (ev: MouseEvent) => {
    const t = ev.target as Node | null;
    if (!t) return;
    if (popoverEl?.contains(t) || stripEl?.contains(t)) return;
    if (openPopover) closePopover();
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape" && openPopover) {
      closePopover();
    }
  };

  const observer = new MutationObserver(() => {
    scheduleMount();
  });
  if (document.documentElement) {
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
  const heartbeat = window.setInterval(() => {
    ensureMounted();
  }, 2500);

  document.addEventListener("click", onDocClick, true);
  document.addEventListener("keydown", onKeyDown, true);

  const instance: OverlayInstance = {
    version: VERSION,
    update(payload: ComposerOverlayPayload) {
      if (disposed) return;
      const nextRefreshing = Boolean(payload.refreshingQuotas);
      if (nextRefreshing) {
        localRefreshPending = false;
      } else if (lastPayloadRefreshing && !nextRefreshing) {
        localRefreshPending = false;
        refreshDoneUntil = Date.now() + 2000;
        if (refreshDoneTimer !== null) {
          window.clearTimeout(refreshDoneTimer);
        }
        refreshDoneTimer = window.setTimeout(() => {
          refreshDoneTimer = null;
          if (openPopover === "quota") renderPopover();
        }, 2100);
      }
      lastPayloadRefreshing = nextRefreshing;
      currentPayload = payload;
      ensureMounted();
      renderStripContent();
      if (openPopover && stripEl) {
        const nextAnchor = stripEl.querySelector<HTMLElement>(
          `.ot-pill[data-kind="${openPopover}"]`
        );
        if (nextAnchor && nextAnchor.isConnected) {
          activeAnchorBtn = nextAnchor;
          renderPopover();
        } else {
          closePopover();
        }
      }
    },
    getMountInfo() {
      return {
        version: VERSION,
        mode: currentMode,
        mounted: Boolean(stripEl && stripEl.isConnected),
        count: document.querySelectorAll(`[${STRIP_ATTR}="1"]`).length,
        activeConversationId: detectedConversationId,
        isNewChat: detectedNewChat
      };
    },
    cleanup() {
      disposed = true;
      if (mountRaf !== null) {
        window.cancelAnimationFrame(mountRaf);
        mountRaf = null;
      }
      if (refreshDoneTimer !== null) {
        window.clearTimeout(refreshDoneTimer);
        refreshDoneTimer = null;
      }
      window.clearInterval(heartbeat);
      observer.disconnect();
      document.removeEventListener("click", onDocClick, true);
      document.removeEventListener("keydown", onKeyDown, true);
      closePopover();
      for (const node of Array.from(document.querySelectorAll(`[${STRIP_ATTR}="1"]`))) {
        node.remove();
      }
      for (const node of Array.from(document.querySelectorAll(`[${POPOVER_ATTR}="1"]`))) {
        node.remove();
      }
      for (const node of Array.from(document.querySelectorAll(`[${SWITCH_BAR_ATTR}="1"]`))) {
        node.remove();
      }
    }
  };

  g[INSTANCE_KEY] = instance;
  g.__onlyToolsUpdate = (payload: ComposerOverlayPayload) => instance.update(payload);
  g.__onlyToolsGetMountInfo = () => instance.getMountInfo();
  g.__onlyToolsRefreshModels = (expectedEmail?: string) =>
    refreshJetskiModelsInFrame(expectedEmail);

  ensureMounted();
  renderStripContent();
}

bootstrap();
