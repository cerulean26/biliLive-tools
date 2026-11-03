/**
 * 录制器侧的日志级别（fork 新增）。
 *
 * 为什么单独定义一份、不复用 `@biliLive-tools/shared` 的类型：依赖方向是
 * `shared → manager`（shared 依赖本包），本包反向 import 会成环；而且本包不依赖
 * electron-log（落盘只有 shared / app 能做，各包的 node_modules 布局里也只有它们有）。
 * 所以这里只负责**级别与事件负载的形状**，真正的分级写日志由上层完成。
 *
 * ⚠️ `RecorderLogLevel` 必须与 `shared/src/utils/recorderLog.ts` 保持一致。
 */
import type { DebugLog } from "./recorder.js";

export type RecorderLogLevel = "debug" | "info" | "warn" | "error";

/** 从低到高 */
export const RECORDER_LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export function isRecorderLogLevel(value: unknown): value is RecorderLogLevel {
  return typeof value === "string" && (RECORDER_LOG_LEVELS as readonly string[]).includes(value);
}

/**
 * `DebugLog` 的 fork 扩展负载：附带可选 `level`。
 *
 * **不修改上游的 `DebugLog` 接口**（那会与上游产生无谓分歧，且上游合并不认这个字段）。
 * 这里构造的是结构上兼容的**超集**：上游监听器只读 `type` / `text` 时行为完全不变，
 * 只有 fork 侧的监听器会读 `level` 做分级。
 */
export type RecorderDebugLogPayload = DebugLog & { level?: RecorderLogLevel };

/**
 * 构造一条带级别的调试日志负载。
 *
 * 默认级别是 `info`，而不是 `debug`：省略级别的调用点（绝大多数既有代码）应当保持
 * 改造前的可见性，只有显式声明 `debug` 的地方才会在收紧 logLevel 后消失。
 */
export function buildRecorderDebugLog(
  text: string,
  level: RecorderLogLevel = "info",
  type: DebugLog["type"] = "common",
): RecorderDebugLogPayload {
  return { type, text, level };
}
