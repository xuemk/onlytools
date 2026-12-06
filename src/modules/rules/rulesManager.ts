import * as fs from "node:fs";
import { OnlyToolsPaths, writeFileAtomicUtf8 } from "../../core/paths";
import { RulesToggleState } from "../../types";

const BLOCK_START = "<!-- ONLYTOOLS-RULES:START -->";
const BLOCK_END = "<!-- ONLYTOOLS-RULES:END -->";
const LEGACY_BLOCK_START = "<!-- IDE-POWERTOOLS-RULES:START -->";
const LEGACY_BLOCK_END = "<!-- IDE-POWERTOOLS-RULES:END -->";
const STAGE_MARKER = "## [OnlyTools] 阶段汇报（Stage Updates）";
const IO_MARKER = "## [OnlyTools] 高效并行检索（Efficient Parallel I/O）";

const STAGE_SECTION = `${STAGE_MARKER}
- 执行超过 2 个工具调用的多步骤任务时，先用 1 句简短中文说明当前阶段目标与下一步动作，在关键发现或阶段切换时简明同步进展（不逐条播报单个命令）。`;

const IO_SECTION = `${IO_MARKER}
- 在单轮内将相互独立的只读文件读取、搜索与环境探查工具调用合并并发发起，减少串行往返延迟。`;

export class RulesManager {
  constructor(private readonly paths: OnlyToolsPaths) {}

  public getState(): RulesToggleState {
    const filePath = this.paths.globalGeminiRulesPath;
    if (!fs.existsSync(filePath)) {
      return { stageUpdates: false, efficientIo: false, targetFilePath: filePath };
    }
    try {
      const content = fs.readFileSync(filePath, "utf8");
      const block = extractManagedBlock(content);
      return {
        stageUpdates: block.includes(STAGE_MARKER),
        efficientIo: block.includes(IO_MARKER),
        targetFilePath: filePath
      };
    } catch {
      return { stageUpdates: false, efficientIo: false, targetFilePath: filePath };
    }
  }

  public setRules(options: { stageUpdates: boolean; efficientIo: boolean }): RulesToggleState {
    const filePath = this.paths.globalGeminiRulesPath;
    const existing = fs.existsSync(filePath)
      ? fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "")
      : "";

    const cleaned = stripManagedBlock(existing).trimEnd();
    const sections: string[] = [];
    if (options.stageUpdates) {
      sections.push(STAGE_SECTION);
    }
    if (options.efficientIo) {
      sections.push(IO_SECTION);
    }

    let nextContent = cleaned;
    if (sections.length > 0) {
      const managedBlock = `${BLOCK_START}\n${sections.join("\n\n")}\n${BLOCK_END}`;
      nextContent = cleaned ? `${cleaned}\n\n${managedBlock}\n` : `${managedBlock}\n`;
    } else if (nextContent) {
      nextContent = `${nextContent}\n`;
    }

    if (nextContent || fs.existsSync(filePath)) {
      writeFileAtomicUtf8(filePath, nextContent);
    }
    return this.getState();
  }
}

function extractManagedBlock(content: string): string {
  const start = content.indexOf(BLOCK_START);
  const end = content.indexOf(BLOCK_END);
  if (start >= 0 && end > start) {
    return content.slice(start, end + BLOCK_END.length);
  }
  return "";
}

function stripManagedBlock(content: string): string {
  let next = content;
  for (const [bStart, bEnd] of [
    [BLOCK_START, BLOCK_END],
    [LEGACY_BLOCK_START, LEGACY_BLOCK_END]
  ] as const) {
    const start = next.indexOf(bStart);
    const end = next.indexOf(bEnd);
    if (start >= 0 && end > start) {
      const before = next.slice(0, start).trimEnd();
      const after = next.slice(end + bEnd.length).trimStart();
      next = before && after ? `${before}\n\n${after}` : before || after;
    }
  }
  return next;
}
