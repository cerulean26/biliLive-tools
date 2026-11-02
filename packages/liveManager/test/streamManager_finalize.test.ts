import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";

import { afterEach, describe, expect, it } from "vitest";

import { StreamManager } from "../src/downloader/streamManager";

/**
 * 端到端护栏：`handleVideoCompleted` 的收尾不能挂在 `recordStartTime` 上。
 *
 * 真实成因：弹幕可能先于 ffmpeg 启动到达（controller 在 StreamManager 构造函数里就建好，
 * header 在首次批次写入时落盘）；若 ffmpeg 一直没输出启动行（拉流失败），旧逻辑的
 * `if (this.recordStartTime)` 会整段跳过 `flush()`，于是 `</i>` 永远不写 —— 浏览器解析失败、
 * 整份 XML 预览打不开。实测在真实产物上已发生：311 个抖音 XML 中有 8 个缺闭合标签。
 */

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("StreamManager 收尾", () => {
  it("ffmpeg 从未启动时仍写出闭合的 XML", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "sm-finalize-"));
    tempDirs.push(tempDir);
    const savePath = path.join(tempDir, "video");

    const streamManager = new StreamManager(() => savePath, false, false, "ffmpeg", "ts");
    const controller = streamManager.getExtraDataController();
    expect(controller).toBeTruthy();

    // 关键前提：不调用 handleVideoStarted，recordStartTime 保持 undefined
    expect(streamManager.recordStartTime).toBeUndefined();

    controller!.addMessage({
      type: "comment",
      timestamp: controller!.data.meta.recordStartTimestamp + 1000,
      text: "hello",
      sender: { uid: "1", name: "u" },
    });

    await streamManager.handleVideoCompleted();

    const xml = await fs.readFile(`${savePath}.xml`, "utf8");
    expect(xml.trimEnd().endsWith("</i>")).toBe(true);
    expect(xml).toContain("hello");
  });
});
