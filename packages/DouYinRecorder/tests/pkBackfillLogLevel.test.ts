import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * 补全日志的级别透传（源码级护栏）。
 *
 * 这条链路是纯接线：`backfillPkNicknames` 产出 `(text, level)` → 录制器 `emit DebugLog`
 * → shared 监听器按 level 落盘。中间任一环漏掉 level 都**不会报错**，表现只是所有
 * 补全日志又退回 info —— 分级白做。而录制器侧要实例化 `Recorder` 并触发
 * `videoFileCompleted` 才能跑到这行（依赖 ws / downloader），成本远高于收益。
 */
const source = readFileSync(path.join(__dirname, "../src/index.ts"), "utf-8");

describe("补全日志的级别透传", () => {
  it("onLog 把 level 交给 buildRecorderDebugLog", () => {
    expect(source).toContain("buildRecorderDebugLog(text, level)");
  });

  it("没有退回「忽略 level」的旧写法", () => {
    // 旧写法：`onLog: (text) => this.emit("DebugLog", { type: "common", text })`
    // 它不会丢弃日志，只会丢弃级别 —— 正是最难发现的那种退化。
    expect(source).not.toMatch(
      /onLog: \(text\) => this\.emit\("DebugLog", \{ type: "common", text \}\)/,
    );
  });
});
