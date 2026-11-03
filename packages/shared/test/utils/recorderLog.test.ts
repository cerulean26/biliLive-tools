import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeEach, describe, expect, it, vi } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * 只验证「函数把哪一级传给了 logger」，所以整体替身掉底层 log 对象。
 * `log.ts` 本身的脱敏逻辑另有 `log.test.ts` 覆盖，这里不重复。
 */
const sink = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("../../src/utils/log", () => ({ default: sink }));

import {
  RECORDER_LOG_LEVELS,
  getRecorderLogMinLevel,
  isRecorderLogEnabled,
  isRecorderLogLevel,
  recorderLog,
  resolveRecorderLogLevel,
  setRecorderLogMinLevel,
  writeRecorderDebugLog,
} from "../../src/utils/recorderLog";

beforeEach(() => {
  vi.clearAllMocks();
  setRecorderLogMinLevel("debug");
});

describe("recorderLog", () => {
  it("按传入级别写日志（不是固定 info）", () => {
    recorderLog("补全 4/4 已写入", "debug");

    expect(sink.debug).toHaveBeenCalledWith("recorder: 补全 4/4 已写入");
    expect(sink.info).not.toHaveBeenCalled();
    expect(sink.warn).not.toHaveBeenCalled();
    expect(sink.error).not.toHaveBeenCalled();
  });

  it("省略级别时默认 info（既有调用点的可见性不变）", () => {
    recorderLog("普通信息");

    expect(sink.info).toHaveBeenCalledWith("recorder: 普通信息");
    expect(sink.debug).not.toHaveBeenCalled();
  });

  it("前缀固定为 recorder: 与上游 DebugLog 通道格式一致", () => {
    recorderLog("x", "warn");
    expect(sink.warn).toHaveBeenCalledWith("recorder: x");
  });

  it("低于最小级别时不调用 logger（提前短路，省掉拼接与脱敏）", () => {
    setRecorderLogMinLevel("info");

    recorderLog("常态诊断", "debug");

    expect(sink.debug).not.toHaveBeenCalled();
  });

  it("高于等于最小级别时照常输出", () => {
    setRecorderLogMinLevel("info");

    recorderLog("部分失败", "info");
    recorderLog("补写失败", "warn");
    recorderLog("任务异常", "error");

    expect(sink.info).toHaveBeenCalledTimes(1);
    expect(sink.warn).toHaveBeenCalledTimes(1);
    expect(sink.error).toHaveBeenCalledTimes(1);
  });
});

describe("级别集合与校验", () => {
  it("按严重程度递增排列", () => {
    expect([...RECORDER_LOG_LEVELS]).toEqual(["debug", "info", "warn", "error"]);
  });

  it("isRecorderLogLevel 只认这四个字面量", () => {
    for (const level of RECORDER_LOG_LEVELS) {
      expect(isRecorderLogLevel(level)).toBe(true);
    }
    for (const bad of ["INFO", "trace", "silly", "", null, undefined, 100, {}]) {
      expect(isRecorderLogLevel(bad)).toBe(false);
    }
  });

  it("isRecorderLogEnabled 与 minLevel 同序比较", () => {
    setRecorderLogMinLevel("warn");
    expect(isRecorderLogEnabled("debug")).toBe(false);
    expect(isRecorderLogEnabled("info")).toBe(false);
    expect(isRecorderLogEnabled("warn")).toBe(true);
    expect(isRecorderLogEnabled("error")).toBe(true);
  });

  it("默认最小级别是 debug（与 config.logLevel 默认值一致）", () => {
    expect(getRecorderLogMinLevel()).toBe("debug");
  });
});

describe("resolveRecorderLogLevel", () => {
  it("认得负载上的合法级别", () => {
    expect(resolveRecorderLogLevel({ level: "debug" })).toBe("debug");
    expect(resolveRecorderLogLevel({ level: "error" })).toBe("error");
  });

  it("缺省 / 非法 / 非对象一律退回 info", () => {
    // 这是**契约**：上游调用点不带 level，改造前后行为必须一致
    expect(resolveRecorderLogLevel({})).toBe("info");
    expect(resolveRecorderLogLevel({ level: "silly" })).toBe("info");
    expect(resolveRecorderLogLevel(null)).toBe("info");
    expect(resolveRecorderLogLevel(undefined)).toBe("info");
    expect(resolveRecorderLogLevel("debug")).toBe("info");
  });
});

/**
 * 监听器（`shared/src/recorder/index.ts`）里只有一行调用，写在回调里就只能靠跑真实
 * manager 才能验证，而「漏传 level」不会报错 —— 表现是所有日志悄悄退回同一级。
 * 所以把决策抽成本函数，在这里锁住。
 */
describe("writeRecorderDebugLog", () => {
  it("把负载上的级别原样交给 writer", () => {
    const writer = vi.fn();
    writeRecorderDebugLog({ type: "common", text: "补全 4/4 已写入", level: "debug" }, writer);
    expect(writer).toHaveBeenCalledWith("补全 4/4 已写入", "debug");
  });

  it("缺 level 时按 info 写（上游调用点行为不变）", () => {
    const writer = vi.fn();
    writeRecorderDebugLog({ type: "common", text: "x" }, writer);
    expect(writer).toHaveBeenCalledWith("x", "info");
  });

  it("ffmpeg 类型不在这里写（由监听器的 debugLevel 分支补写，避免重复）", () => {
    const writer = vi.fn();
    writeRecorderDebugLog({ type: "ffmpeg", text: "x", level: "warn" }, writer);
    expect(writer).not.toHaveBeenCalled();
  });

  it("省略 writer 时走默认落盘（级别仍然生效）", () => {
    writeRecorderDebugLog({ type: "common", text: "默认出口", level: "warn" });
    expect(sink.warn).toHaveBeenCalledWith("recorder: 默认出口");
    expect(sink.info).not.toHaveBeenCalled();
  });
});

/**
 * 防合并回退的源码级护栏。
 *
 * 监听器里只有一行分级接线，行为测试跑不到（要起真实 manager）；而上游每次合并都可能
 * 把这段改回 `logger.info(log.text)` —— 那会让所有日志悄无声息地退回同一级：
 * 不报错、测试全绿，只是 debug 从此不生效。
 */
describe("RecorderDebugLog 监听器的分级接线", () => {
  const source = readFileSync(join(__dirname, "../../src/recorder/index.ts"), "utf-8");

  it("非 ffmpeg 的日志走 writeRecorderDebugLog", () => {
    expect(source).toContain("writeRecorderDebugLog(log)");
  });

  it("没有退回裸 logger.info（那会丢掉级别）", () => {
    expect(source).not.toMatch(/if \(log\.type !== "ffmpeg"\) \{\s*logger\.info/);
  });
});
