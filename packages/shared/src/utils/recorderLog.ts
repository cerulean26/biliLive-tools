/**
 * 带级别的通用调试日志（fork 新增，不经过上游 `DebugLog` 通道）。
 *
 * 上游的 `DebugLog` 事件只有 `{ type, text }`，落到 main.log 时**一律是 info 级**
 * （见 `shared/src/recorder/index.ts` 的 `RecorderDebugLog` 监听器）。于是「补全成功」
 * 这种每段录制都会发生的常态信息，和「补全失败」这种需要人看的信息同级别 ——
 * 一旦把 `logLevel` 收紧到 info，两者只能一起消失。
 *
 * 本模块补上缺失的级别维度。级别语义与 electron-log 一致：
 * - `debug`：常态诊断，只在排查问题时需要
 * - `info`：值得留档，但不需要处理
 * - `warn`：异常，已降级处理（重试、跳过、保留原文件）
 * - `error`：功能受损或任务异常
 *
 * 注意这里是**写日志**，不是发事件：`onLog` 这类回调形式的日志出口仍由调用方
 * 决定落到哪一级（见 `liveManager/src/recorder_log.ts` 的 level 透传）。
 */
import log from "./log.js";

export type RecorderLogLevel = "debug" | "info" | "warn" | "error";

/** 从低到高，用于 `isRecorderLogLevel` 校验与门控比较 */
export const RECORDER_LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

const LEVEL_WEIGHT: Record<RecorderLogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/**
 * 进程内最小输出级别，默认 `debug`（与 `config.logLevel` 的默认值一致）。
 *
 * 这只是**提前短路**：避免 debug 文本在字符串拼接与脱敏上白花 CPU。
 * 真正的落盘过滤仍由 electron-log 的 `transports.file.level` 决定 ——
 * 所以这里放宽不会把日志写进一份本不该记录的级别里。
 */
let minLevel: RecorderLogLevel = "debug";

export function setRecorderLogMinLevel(level: RecorderLogLevel): void {
  minLevel = level;
}

export function getRecorderLogMinLevel(): RecorderLogLevel {
  return minLevel;
}

export function isRecorderLogLevel(value: unknown): value is RecorderLogLevel {
  return typeof value === "string" && (RECORDER_LOG_LEVELS as readonly string[]).includes(value);
}

export function isRecorderLogEnabled(level: RecorderLogLevel): boolean {
  return LEVEL_WEIGHT[level] >= LEVEL_WEIGHT[minLevel];
}

/**
 * 从一个（可能来自其他包的）事件负载里解析级别。
 *
 * 录制器与 shared 分属不同包、不能互相引用对方的类型（shared → recorder 是依赖方向），
 * 所以级别在传输途中是 `unknown`。这里做一次结构化校验：认不出就是 `info`，
 * 与改造前的行为一致，不会因为对端写了错值而丢日志。
 */
export function resolveRecorderLogLevel(payload: unknown): RecorderLogLevel {
  if (typeof payload !== "object" || payload === null) return "info";
  const level = (payload as { level?: unknown }).level;
  return isRecorderLogLevel(level) ? level : "info";
}

/**
 * 写一条录制相关的日志。
 *
 * 前缀固定为 `recorder: `：与上游 `DebugLog` 通道的输出格式一致，便于在同一份
 * main.log 里按同一关键字检索，不因来源不同而分裂成两套格式。
 */
export function recorderLog(text: string, level: RecorderLogLevel = "info"): void {
  if (!isRecorderLogEnabled(level)) return;
  log[level](`recorder: ${text}`);
}

/**
 * 把一条 `RecorderDebugLog` 负载按它自带的级别落盘。
 *
 * 抽成函数而不是写在监听器里，是为了让「非 ffmpeg 才走这条 + 按 level 分流」这件事
 * 可被单测锁住：写在 `manager.on(...)` 回调里就只能靠跑真实 manager 才能验证，
 * 而漏传 level 不会有任何报错（表现是所有日志又退回同一级）。
 *
 * `ffmpeg` 类型**故意不写**：它由监听器的 `debugLevel` 分支补写，两条路径都写会重复。
 */
export function writeRecorderDebugLog(
  entry: { type?: unknown; text: string },
  writer: (text: string, level: RecorderLogLevel) => void = recorderLog,
): void {
  if (entry.type === "ffmpeg") return;
  writer(entry.text, resolveRecorderLogLevel(entry));
}
