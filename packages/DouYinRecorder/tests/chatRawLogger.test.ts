import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createChatRawLogger } from "../src/index";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "chatraw-"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true }).catch(() => {});
});

const readEntries = async (
  path: string,
): Promise<{ tag: string; at: number; payload: unknown }[]> =>
  (await readFile(path, "utf-8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

describe("createChatRawLogger：开关", () => {
  it('未开启（环境变量非 "1"）时不创建文件', async () => {
    vi.stubEnv("BILILIVE_TOOLS_CHAT_RAW_LOG", "");
    const append = createChatRawLogger();

    await append(join(dir, "off"), "chat", { content: "hello" });

    expect(await readdir(dir)).toEqual([]);
  });

  it('环境变量为 "0" 时同样不开启', async () => {
    vi.stubEnv("BILILIVE_TOOLS_CHAT_RAW_LOG", "0");
    const append = createChatRawLogger();

    await append(join(dir, "zero"), "chat", { content: "hello" });

    expect(await readdir(dir)).toEqual([]);
  });

  it("BILILIVE_TOOLS_CHAT_RAW_LOG=1 时写入完整 payload", async () => {
    vi.stubEnv("BILILIVE_TOOLS_CHAT_RAW_LOG", "1");
    const append = createChatRawLogger();
    const videoPath = join(dir, "on");
    const payload = {
      common: { method: "WebcastChatMessage" },
      user: { id: "123", nickName: "测试用户", PayGrade: { level: "12" } },
      content: "hello",
      eventTime: "1700000000",
    };

    await append(videoPath, "chat", payload);

    const entries = await readEntries(`${videoPath}_chat_raw.jsonl`);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ tag: "chat", payload });
    expect(typeof entries[0].at).toBe("number");
  });
});

describe("createChatRawLogger：消息类型与文件隔离", () => {
  it("普通弹幕与两种飘屏共用同一文件，并按到达顺序记录 tag", async () => {
    const append = createChatRawLogger(true);
    const videoPath = join(dir, "mixed");

    await append(videoPath, "chat", { content: "普通弹幕" });
    await append(videoPath, "privilegeScreenChat", { content: "特权飘屏" });
    await append(videoPath, "screenChat", { content: "全屏飘屏" });

    const entries = await readEntries(`${videoPath}_chat_raw.jsonl`);
    expect(entries.map((entry) => entry.tag)).toEqual([
      "chat",
      "privilegeScreenChat",
      "screenChat",
    ]);
    expect(entries.map((entry) => entry.payload)).toEqual([
      { content: "普通弹幕" },
      { content: "特权飘屏" },
      { content: "全屏飘屏" },
    ]);
  });

  it("两个录制会话各自成文件，互不串台", async () => {
    const a = createChatRawLogger(true);
    const b = createChatRawLogger(true);
    const vA = join(dir, "A");
    const vB = join(dir, "B");

    await a(vA, "chat", { n: 1 });
    await b(vB, "chat", { n: 2 });
    await a(vA, "chat", { n: 3 });

    expect((await readEntries(`${vA}_chat_raw.jsonl`)).map((entry) => entry.payload)).toEqual([
      { n: 1 },
      { n: 3 },
    ]);
    expect((await readEntries(`${vB}_chat_raw.jsonl`)).map((entry) => entry.payload)).toEqual([
      { n: 2 },
    ]);
  });

  it("videoPath 缺失时不创建任何文件", async () => {
    const append = createChatRawLogger(true);

    await append(undefined, "chat", { content: "hello" });

    expect(await readdir(dir)).toEqual([]);
  });

  it("分段模板路径会先剥离占位符", async () => {
    const append = createChatRawLogger(true);

    await append(join(dir, "video-PART%03d.flv"), "chat", { content: "hello" });

    expect(await readdir(dir)).toEqual(["video.flv_chat_raw.jsonl"]);
  });
});
