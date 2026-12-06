/**
 * Browser script bundled into `media/onlytools-inject.js` and copied beside `workbench.html`.
 * STRICT REQUIREMENT:
 * - Must NEVER use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval`, or inline script creation
 *   because Antigravity IDE workbench enforces `require-trusted-types-for 'script'` and `script-src 'self'`.
 * - Only mutates `Text.nodeValue` and safe string attributes (`placeholder`, `title`, `aria-label`)
 *   inside Cascade/workbench chrome while strictly skipping editors, code blocks, markdown bodies, and terminals.
 */
import { buildCascadeLocalizationMap } from "./i18nDict";
import { WorkbenchPatchConfig } from "../../types";

interface InjectedGlobal {
  __ONLYTOOLS_PATCH_CONFIG__?: WorkbenchPatchConfig;
  __onlyToolsPatchLoaded?: boolean;
}

const g = window as unknown as InjectedGlobal;

if (!g.__onlyToolsPatchLoaded) {
  g.__onlyToolsPatchLoaded = true;

  const cfg: WorkbenchPatchConfig = g.__ONLYTOOLS_PATCH_CONFIG__ ?? {
    enabled: true,
    language: "zh-CN",
    compactLayout: true,
    compactLineHeight: 1.42,
    bubbleTint: "subtle",
    customCss: ""
  };

  if (cfg.enabled) {
    applyRootFlags(cfg);
    if (cfg.language !== "off") {
      installCascadeTranslator(cfg.language);
    }
  }
}

function applyRootFlags(cfg: WorkbenchPatchConfig): void {
  const docEl = document.documentElement;
  if (!docEl) return;
  if (cfg.compactLayout) {
    docEl.setAttribute("data-agy-ide-compact", "true");
    docEl.style.setProperty("--agy-ide-line-height", String(cfg.compactLineHeight || 1.42));
  }
  if (cfg.bubbleTint && cfg.bubbleTint !== "off") {
    docEl.setAttribute("data-agy-ide-bubble-tint", cfg.bubbleTint);
  }
}

function shouldSkipElement(el: Element | null): boolean {
  if (!el) return true;
  if (
    el.closest(
      "pre, code, .monaco-editor, .xterm, [data-markdown-root], [contenteditable='true'], script, style, textarea"
    )
  ) {
    return true;
  }
  // Scope translation primarily to Cascade panel, notifications, menus, and dialogs; never rewrite workspace file tabs/tree names
  if (
    el.closest(".explorer-viewlet, .tabs-container, .breadcrumbs-control") &&
    !el.closest(".antigravity-agent-side-panel")
  ) {
    return true;
  }
  return false;
}

function installCascadeTranslator(language: "zh-CN" | "zh-TW"): void {
  const dict = buildCascadeLocalizationMap(language);
  const originalTextMap = new WeakMap<Text, string>();

  const translateString = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const mapped = dict[trimmed];
    if (!mapped || mapped === trimmed) return null;
    return raw.replace(trimmed, mapped);
  };

  const translateAttributes = (el: Element): void => {
    if (shouldSkipElement(el)) return;
    for (const attr of ["placeholder", "title", "aria-label"] as const) {
      const val = el.getAttribute(attr);
      if (!val) continue;
      const next = translateString(val);
      if (next && next !== val) {
        if (!el.hasAttribute(`data-agy-orig-${attr}`)) {
          el.setAttribute(`data-agy-orig-${attr}`, val);
        }
        el.setAttribute(attr, next);
      }
    }
  };

  const processNode = (root: Node): void => {
    if (root.nodeType === Node.TEXT_NODE) {
      const txt = root as Text;
      const parent = txt.parentElement;
      if (shouldSkipElement(parent)) return;
      const val = txt.nodeValue;
      if (!val) return;
      const next = translateString(val);
      if (next && next !== val) {
        if (!originalTextMap.has(txt)) {
          originalTextMap.set(txt, val);
        }
        txt.nodeValue = next;
      }
      return;
    }

    if (root.nodeType !== Node.ELEMENT_NODE) {
      return;
    }
    const rootEl = root as Element;
    if (shouldSkipElement(rootEl)) {
      return;
    }
    translateAttributes(rootEl);

    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let cur: Node | null = walker.nextNode();
    while (cur) {
      if (cur.nodeType === Node.TEXT_NODE) {
        const txt = cur as Text;
        if (!shouldSkipElement(txt.parentElement)) {
          const val = txt.nodeValue;
          if (val) {
            const next = translateString(val);
            if (next && next !== val) {
              if (!originalTextMap.has(txt)) {
                originalTextMap.set(txt, val);
              }
              txt.nodeValue = next;
            }
          }
        }
      } else if (cur.nodeType === Node.ELEMENT_NODE) {
        translateAttributes(cur as Element);
      }
      cur = walker.nextNode();
    }
  };

  let scheduled = false;
  const pendingRoots = new Set<Node>();

  const flush = (): void => {
    scheduled = false;
    const roots = Array.from(pendingRoots);
    pendingRoots.clear();
    for (const r of roots) {
      if (document.contains(r)) {
        processNode(r);
      }
    }
  };

  const enqueue = (node: Node): void => {
    pendingRoots.add(node);
    if (!scheduled) {
      scheduled = true;
      requestAnimationFrame(flush);
    }
  };

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === "characterData") {
        enqueue(m.target);
      } else if (m.type === "attributes" && m.target.nodeType === Node.ELEMENT_NODE) {
        translateAttributes(m.target as Element);
      } else if (m.type === "childList") {
        for (const added of Array.from(m.addedNodes)) {
          enqueue(added);
        }
      }
    }
  });

  const boot = (): void => {
    if (!document.body) return;
    processNode(document.body);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["placeholder", "title", "aria-label"]
    });
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
}
