import { describe, expect, it } from "vitest";

import {
  RECORDER_LOG_LEVELS,
  buildRecorderDebugLog,
  isRecorderLogLevel,
} from "../src/recorder_log.js";

/**
 * 这里的约定是「**不修改上游 `DebugLog` 接口**，只在其结构上加一个可选字段」。
 * 一旦默认值或字段名改动，shared 侧的分流（`resolveRecorderLogLevel`）就会整批退回
 * info —— 表现为所有日志又变成同一级，且没有任何报错。所以默认值与字段名都要锁住。
 */
describe("buildRecorderDebugLog", () => {
  it("默认级别是 info（省略级别的调用点保持改造前的可见性）", () => {
    expect(buildRecorderDebugLog("普通信息")).toEqual({
      type: "common",
      text: "普通信息",
      level: "info",
    });
  });

  it("保留显式传入的级别", () => {
    expect(buildRecorderDebugLog("补全 4/4 已写入", "debug")).toEqual({
      type: "common",
      text: "补全 4/4 已写入",
      level: "debug",
    });
  });

  it("type 可按需指定（ffmpeg 等分类不受影响）", () => {
    expect(buildRecorderDebugLog("x", "warn", "ffmpeg").type).toBe("ffmpeg");
  });

  it("负载仍是 DebugLog 的超集：type / text 字段名不变", () => {
    const payload = buildRecorderDebugLog("x");
    expect(Object.keys(payload).sort()).toEqual(["level", "text", "type"]);
  });
});

describe("isRecorderLogLevel（本包与 shared 的同名实现保持一致）", () => {
  it("只认四个字面量", () => {
    for (const level of RECORDER_LOG_LEVELS) expect(isRecorderLogLevel(level)).toBe(true);
    for (const bad of ["INFO", "trace", "", null, undefined, 1, {}]) {
      expect(isRecorderLogLevel(bad)).toBe(false);
    }
  });
});
