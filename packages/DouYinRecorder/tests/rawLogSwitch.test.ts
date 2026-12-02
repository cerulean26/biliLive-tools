import fs from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, it, expect } from "vitest";

import {
  createChatRawLogger,
  createGiftRawLogger,
  createPkRawLogger,
  createRankRawLogger,
  createRoomRawLogger,
  describeDisabledRawLogs,
  isRawLogEnabled,
  resolveRawLogSwitches,
  shouldReportDisabledRawLogs,
  stripSegmentPlaceholder,
  type RawLogKind,
} from "../src/index";

/**
 * 五路原始报文转储「开关读取」与「全关提示」的护栏 —— 测试 `src/index.ts` 的真实实现。
 *
 * 这两件事原先藏在 `createXxxRawLogger` 的默认参数与 `checkLiveStatusAndRecord` 内部，
 * 无法断言。抽成纯函数后：
 * - `isRawLogEnabled`：固定「哪个 kind 读哪个环境变量」以及「只有 `"1"` 算开启」
 * - `describeDisabledRawLogs`：固定「全关才提示 / 只开一路不提示」
 */

const ALL_KINDS: RawLogKind[] = ["pk", "room", "rank", "gift", "chat"];

/** 五路全关的基线，便于逐路翻转 */
function switches(overrides: Partial<Record<RawLogKind, boolean>> = {}) {
  return {
    pk: false,
    room: false,
    rank: false,
    gift: false,
    chat: false,
    ...overrides,
  } as Record<RawLogKind, boolean>;
}

describe("isRawLogEnabled:: 开关与变量名的对应", () => {
  const expected: Record<RawLogKind, string> = {
    pk: "BILILIVE_TOOLS_PK_RAW_LOG",
    room: "BILILIVE_TOOLS_ROOM_RAW_LOG",
    rank: "BILILIVE_TOOLS_RANK_RAW_LOG",
    gift: "BILILIVE_TOOLS_GIFT_RAW_LOG",
    chat: "BILILIVE_TOOLS_CHAT_RAW_LOG",
  };

  for (const kind of ALL_KINDS) {
    it(`${kind} 只读 ${expected[kind]}`, () => {
      expect(isRawLogEnabled(kind, { [expected[kind]]: "1" })).toBe(true);
      // 变量名写错/串台时这里会红：只设别的路的变量不应把本路点亮
      const others = ALL_KINDS.filter((k) => k !== kind).map((k) => [expected[k], "1"]);
      expect(isRawLogEnabled(kind, Object.fromEntries(others))).toBe(false);
    });
  }
});

describe("isRawLogEnabled:: 取值口径", () => {
  it('只有严格等于 "1" 才算开启', () => {
    expect(isRawLogEnabled("pk", { BILILIVE_TOOLS_PK_RAW_LOG: "1" })).toBe(true);
  });

  it('"0" / 空串 / 其他真值文本 / 未设置 都算关闭', () => {
    for (const value of ["0", "", "true", "yes", " 1", "1 "]) {
      expect(isRawLogEnabled("pk", { BILILIVE_TOOLS_PK_RAW_LOG: value })).toBe(false);
    }
    expect(isRawLogEnabled("pk", {})).toBe(false);
  });
});

describe("describeDisabledRawLogs:: 提示时机", () => {
  it("五路全关时返回提示，且点名五个变量", () => {
    const hint = describeDisabledRawLogs(switches());

    expect(hint).not.toBeNull();
    expect(hint).toContain("[rawLog]");
    expect(hint).toContain("均未启用");
    // 名字由 RAW_LOG_ENV_KEYS 推导：新增/改名一路后这里会跟着变（期望值随之更新）
    expect(hint).toContain("BILILIVE_TOOLS_{PK,ROOM,RANK,GIFT,CHAT}_RAW_LOG");
  });

  it("只要有一路开启就不提示（该路由写入器自己打「已启用」）", () => {
    for (const kind of ALL_KINDS) {
      expect(describeDisabledRawLogs(switches({ [kind]: true }))).toBeNull();
    }
    expect(
      describeDisabledRawLogs(
        switches({ pk: true, room: true, rank: true, gift: true, chat: true }),
      ),
    ).toBeNull();
  });
});

/**
 * 默认状态（五路全关、且没设任何变量）每场录制都会走到这里；若无条件提示，
 * 对绝大多数用户只是噪音。只有「设了变量却没生效」才值得解释。
 */
describe("shouldReportDisabledRawLogs:: 提示时机", () => {
  const noEnv: NodeJS.ProcessEnv = {};

  it("默认状态（全关 + 未设任何变量）不提示", () => {
    expect(shouldReportDisabledRawLogs(switches(), noEnv)).toBe(false);
  });

  it('设了变量但取值不是 "1"（"0" / 空串 / 其它文本）时提示', () => {
    expect(shouldReportDisabledRawLogs(switches(), { BILILIVE_TOOLS_PK_RAW_LOG: "0" })).toBe(true);
    expect(shouldReportDisabledRawLogs(switches(), { BILILIVE_TOOLS_ROOM_RAW_LOG: "" })).toBe(true);
    expect(shouldReportDisabledRawLogs(switches(), { BILILIVE_TOOLS_GIFT_RAW_LOG: "true" })).toBe(
      true,
    );
    expect(shouldReportDisabledRawLogs(switches(), { BILILIVE_TOOLS_CHAT_RAW_LOG: "0" })).toBe(
      true,
    );
  });

  it("有任意一路已开启时不提示（该路由写入器自己打「已启用」）", () => {
    expect(
      shouldReportDisabledRawLogs(switches({ pk: true }), { BILILIVE_TOOLS_ROOM_RAW_LOG: "0" }),
    ).toBe(false);
  });
});

describe("resolveRawLogSwitches:: 设置页开关与环境变量取或", () => {
  /** 显式传空 env，避免用例结果依赖跑测试时的真实环境变量 */
  const noEnv: NodeJS.ProcessEnv = {};

  it("设置页开启即可生效（GUI 启动拿不到 env 的主路径）", () => {
    const out = resolveRawLogSwitches({ pk: true }, noEnv);

    expect(out.pk).toBe(true);
    // 只开一路不应把其它路带开
    expect(out.room).toBe(false);
    expect(out.rank).toBe(false);
    expect(out.gift).toBe(false);
    expect(out.chat).toBe(false);
  });

  it("环境变量仍可强制开启（兼容命令行取证的既有用法）", () => {
    const out = resolveRawLogSwitches({}, { BILILIVE_TOOLS_GIFT_RAW_LOG: "1" });

    expect(out.gift).toBe(true);
    expect(out.pk).toBe(false);
    expect(out.chat).toBe(false);
  });

  it("弹幕环境变量可单独开启聊天转储", () => {
    const out = resolveRawLogSwitches({}, { BILILIVE_TOOLS_CHAT_RAW_LOG: "1" });

    expect(out.chat).toBe(true);
    expect(out.pk).toBe(false);
  });

  it("两者都为开时结果仍为开（幂等，不因配置 false 关掉 env）", () => {
    const out = resolveRawLogSwitches({ rank: true }, { BILILIVE_TOOLS_RANK_RAW_LOG: "1" });

    expect(out.rank).toBe(true);
  });

  it("环境变量为 0/空时不会关掉设置页已开的开关（取或的语义）", () => {
    const out = resolveRawLogSwitches({ room: true }, { BILILIVE_TOOLS_ROOM_RAW_LOG: "0" });

    expect(out.room).toBe(true);
  });

  it("都不设置时五路全关（含老配置 undefined 的情况）", () => {
    expect(resolveRawLogSwitches({}, noEnv)).toEqual({
      pk: false,
      room: false,
      rank: false,
      gift: false,
      chat: false,
    });
    expect(resolveRawLogSwitches({ pk: undefined, room: undefined }, noEnv)).toEqual({
      pk: false,
      room: false,
      rank: false,
      gift: false,
      chat: false,
    });
  });
});

/**
 * 接线护栏：纯函数测不到「调用点有没有用它们」。
 *
 * 只保留**不会被无关重构打断**的断言：提示确实经注入的回执通道输出、且四个包装都把
 * 通道透传下去。原先那批 `expect(src).toContain("createXxx(rawLogSwitches.pk, reportRawLog)")`
 * 之类的文本匹配已删除 —— 改格式、改参数名就会红，却不验证任何行为。
 *
 * 曾经的盲区是：全关时日志里空白，无法区分「环境变量没传到进程」与「传到了但值为 0」。
 */
describe("checkLiveStatusAndRecord 的接线", () => {
  const src = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

  it("全关提示走 DebugLog 通道（console.log 在打包版没有任何出口）", () => {
    expect(src).toContain("if (disabledRawLogHint) reportRawLog(disabledRawLogHint);");
    expect(src).toContain('this.emit("DebugLog", { type: "rawLog", text })');
    expect(src).not.toContain("console.log(disabledRawLogHint)");
  });

  it("五个包装都把回执通道透传下去", () => {
    for (const create of [
      createPkRawLogger,
      createRoomRawLogger,
      createRankRawLogger,
      createGiftRawLogger,
      createChatRawLogger,
    ]) {
      const lines: string[] = [];
      create(true, (text) => lines.push(text));
      expect(lines.some((line) => line.includes("转储已启用"))).toBe(true);
    }
  });

  it("三类弹幕消息都在 XML 门控之前进入原始转储", () => {
    const chatSection = src.slice(src.indexOf('client.on("chat"'), src.indexOf('client.on("gift"'));

    for (const event of ["chat", "privilegeScreenChat", "screenChat"] as const) {
      const callbackStart = chatSection.indexOf(`client.on("${event}"`);
      const appendAt = chatSection.indexOf(
        `void appendChatRawLog(downloader.videoFilePath, "${event}", msg);`,
      );
      const controllerAt = chatSection.indexOf(
        "const extraDataController = downloader.getExtraDataController();",
        callbackStart,
      );

      expect(callbackStart).toBeGreaterThanOrEqual(0);
      expect(appendAt).toBeGreaterThan(callbackStart);
      expect(controllerAt).toBeGreaterThan(appendAt);
    }
  });
});

/**
 * 正向回执：用户勾了开关、录完一场，必须有地方能确认「确实开起来了、写到哪」。
 *
 * 早期两条回执只走 console.log，打包版（无控制台、stdout 不落盘）里等于没有，
 * 因此这里锁住「回执由调用方注入的通道输出」这一契约。
 */
describe("回执通道（注入的 reporter）", () => {
  it("开启后立刻回报「已启用」，首条消息落盘后再回报具体路径", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rawlog-report-"));
    const lines: string[] = [];
    const append = createPkRawLogger(true, (text) => lines.push(text));

    // 不需要等消息：会话一开始就能确认开关生效
    expect(lines.some((l) => l.includes("转储已启用（首条消息到来时才创建文件）"))).toBe(true);

    const videoPath = join(dir, "v");
    await append(videoPath, "pk", { n: 1 });

    expect(lines.some((l) => l.includes(`转储已启用 → ${videoPath}_pk_raw.jsonl`))).toBe(true);

    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("关闭时不产生任何回执", () => {
    const lines: string[] = [];
    createPkRawLogger(false, (text) => lines.push(text));
    expect(lines).toEqual([]);
  });
});

/** 原始报文不再设体积上限：超过旧 50 MB 阈值的消息也必须完整落盘。 */
describe("不限量写入", () => {
  const readLines = async (p: string) =>
    (await readFile(p, "utf-8")).trim().split("\n").filter(Boolean);

  it("超过 50 MB 的单条消息仍写入", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rawlog-unlimited-"));
    const append = createPkRawLogger(true, () => {});
    const videoPath = join(dir, "v");
    const pad = "x".repeat(50 * 1024 * 1024 + 1);

    try {
      await append(videoPath, "pk", { pad });
      expect((await stat(`${videoPath}_pk_raw.jsonl`)).size).toBeGreaterThan(50 * 1024 * 1024);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("正常小文件写入不受影响", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rawlog-limit-ok-"));
    const append = createPkRawLogger(true, () => {});
    const videoPath = join(dir, "v");

    for (let i = 0; i < 5; i++) await append(videoPath, "pk", { n: i });

    expect((await readLines(`${videoPath}_pk_raw.jsonl`)).length).toBe(5);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("切换目标文件时仍正常覆盖写入", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rawlog-target-reset-"));
    const append = createPkRawLogger(true, () => {});
    const a = join(dir, "A");
    const b = join(dir, "B");

    try {
      await append(a, "pk", { n: 1 });
      await append(b, "pk", { n: 2 });
      expect(await readLines(`${a}_pk_raw.jsonl`)).toHaveLength(1);
      expect(await readLines(`${b}_pk_raw.jsonl`)).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

/**
 * 分段模式下 `videoFilePath` 是未展开模板（ffmpeg `-PART%03d` / mesio `-PART%i`），
 * 直接拼文件名会把占位符写进磁盘。视频本体靠 stderr 解析 + rename 命名，转储没有
 * 那条链路，只能在这里剥离。
 */
describe("分段占位符剥离", () => {
  it("剥掉 ffmpeg / mesio 的占位符，保留扩展名", () => {
    expect(stripSegmentPlaceholder("C:/v/video-PART%03d.flv")).toBe("C:/v/video.flv");
    expect(stripSegmentPlaceholder("C:/v/video-PART%i.flv")).toBe("C:/v/video.flv");
    expect(stripSegmentPlaceholder("C:/v/video-PART%d.flv")).toBe("C:/v/video.flv");
  });

  it("非分段路径原样返回", () => {
    for (const p of ["C:/v/video.flv", "C:/v/video-PART001.flv", "C:/v/video-part%03d.flv"]) {
      expect(stripSegmentPlaceholder(p)).toBe(p);
    }
  });

  it("占位符后面没有扩展名时不剥离（避免误伤标题）", () => {
    const p = "C:/v/标题-PART%03d";
    expect(stripSegmentPlaceholder(p)).toBe(p);
  });

  it("端到端：模板路径经写入器落盘后文件名不含 %", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rawlog-seg-"));
    const append = createPkRawLogger(true, () => {});

    await append(join(dir, "video-PART%03d.flv"), "pk", { n: 1 });

    const files = await readdir(dir);
    expect(files).toEqual(["video.flv_pk_raw.jsonl"]);
    expect(files.some((f) => f.includes("%"))).toBe(false);

    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
});
