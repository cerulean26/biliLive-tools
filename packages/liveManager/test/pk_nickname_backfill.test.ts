import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";

import {
  backfillPkNicknames,
  enqueuePkNicknameBackfill,
  resolveXmlPathFromVideoPath,
  waitForPkNicknameBackfillIdle,
} from "../src/index.js";
import {
  buildPkPendingComment,
  buildPkUserMapXml,
  parsePkPendingComment,
} from "../src/pk_nickname_xml.js";

/**
 * PK 昵称后处理：从 `<!--pk_pending ...-->` 读待补 uid，查完把结果插回 `</i>` 之前。
 *
 * 这里必须用**真实文件**：整个模块的价值就在「文件已闭合后如何安全重写」，
 * 用 mock 的 fs 测不到 rename 原子性、`</i>` 偏移计算、多字节字符边界。
 */

let dir: string;

beforeEach(async () => {
  dir = path.join(os.tmpdir(), `pk-backfill-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await fs.mkdir(dir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** 造一份「已闭合、带/不带待补清单」的 XML；`filler` 用于把文件撑大以跨过回扫块边界 */
function buildXml(opts: {
  users?: Array<[string, string]>;
  pending?: string[];
  filler?: string;
}): string {
  const users = (opts.users ?? [])
    .map(([uid, nick]) => `<user uid="${uid}" nick="${nick}"></user>`)
    .join("");
  const body = opts.filler ?? "<d>弹幕</d>";
  const pending = opts.pending?.length ? buildPkPendingComment(opts.pending) : "";
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<i>\n${body}\n` +
    (users ? `<pk_users>${users}</pk_users>\n` : "") +
    `</i>` +
    pending
  );
}

async function writeXml(name: string, content: string): Promise<string> {
  const file = path.join(dir, name);
  await fs.writeFile(file, content, "utf8");
  return file;
}

/** 解析失败会抛错 —— 用它证明重写后的文件仍是合法 XML */
function assertParsable(content: string): void {
  expect(() => new XMLParser().parse(content)).not.toThrow();
}

describe("待补清单的编码（注释而不是元素）", () => {
  it("去重并过滤含 `-` 的 uid（注释里不能出现 `--`）", () => {
    expect(buildPkPendingComment(["1", "2", "2", "a-b", ""])).toBe("<!--pk_pending 1,2-->");
  });

  it("空输入返回空串（调用方直接 append 无副作用）", () => {
    expect(buildPkPendingComment([])).toBe("");
  });

  it("能解析出注释里的 uid，没有标记时返回 null", () => {
    expect(parsePkPendingComment("<!--pk_pending 11,22-->")).toEqual(["11", "22"]);
    expect(parsePkPendingComment("</i>")).toBeNull();
  });
});

describe("buildPkUserMapXml", () => {
  it("有头像才写 @a；昵称与 uri 都转义；查不到的条目不写占位", () => {
    const xml = buildPkUserMapXml(
      new Map([
        ["1", { nickname: 'A&B"<C>', avatarUri: "aweme-avatar/a&b" }],
        ["2", { nickname: "乙" }],
        ["3", { nickname: "3" }], // nick === uid 视为没查到
      ]),
    );

    // 外部数据必须走 XMLBuilder 转义，漏一处整份 XML 就解析失败
    expect(xml).toContain("&amp;");
    expect(xml).toContain("&quot;");
    expect(xml).toContain("&lt;");
    expect(xml).not.toContain('a=""');
    const parsed = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@@" }).parse(xml);
    const users = Array.isArray(parsed.pk_users.user)
      ? parsed.pk_users.user
      : [parsed.pk_users.user];
    expect(users).toHaveLength(2);
    expect(users.find((u) => String(u["@@uid"]) === "1")).toMatchObject({
      "@@nick": 'A&B"<C>',
      "@@a": "aweme-avatar/a&b",
    });
    // 缺头像的账号只写昵称，@a 这个属性根本不存在
    expect(users.find((u) => String(u["@@uid"]) === "2")?.["@@a"]).toBeUndefined();
    expect(xml).not.toContain('uid="3"');
  });
});

describe("backfillPkNicknames", () => {
  it("没有待补清单时直接返回 no-pending，且不发起任何查询", async () => {
    const file = await writeXml("a.xml", buildXml({ users: [["1", "甲"]] }));
    const query = vi.fn(async () => ({ nickname: "新昵称" }));

    const result = await backfillPkNicknames(file, { query });

    expect(result).toEqual({ status: "no-pending", total: 0, resolved: 0, remaining: 0 });
    expect(query).not.toHaveBeenCalled();
    expect(await fs.readFile(file, "utf8")).toBe(buildXml({ users: [["1", "甲"]] }));
  });

  it("文件不存在时按 no-pending 处理（不抛错）", async () => {
    const result = await backfillPkNicknames(path.join(dir, "nope.xml"), {
      query: async () => ({ nickname: "x" }),
    });
    expect(result.status).toBe("no-pending");
  });

  it("全部补到：结果插入 </i> 之前、清单被移除、文件仍可解析", async () => {
    const file = await writeXml("b.xml", buildXml({ users: [["1", "甲"]], pending: ["2", "3"] }));

    const result = await backfillPkNicknames(file, {
      query: async (uid) => ({ nickname: uid === "2" ? "乙" : "丙" }),
    });

    expect(result).toEqual({ status: "resolved", total: 2, resolved: 2, remaining: 0 });
    const content = await fs.readFile(file, "utf8");
    expect(content).not.toContain("pk_pending");
    expect(content).toContain('nick="乙"');
    expect(content).toContain('nick="丙"');
    // 原有映射表保留（不能被新结果顶掉）
    expect(content).toContain('nick="甲"');
    // 新的一段仍在根元素内，且闭合标签只出现一次、没有被切坏（`<<` 是常见的 off-by-one 迹像）
    expect(content.endsWith("</i>")).toBe(true);
    expect(content.split("</i>").length).toBe(2);
    expect(content).not.toContain("<<");
    assertParsable(content);
  });

  it("部分补到：剩余 uid 写回清单，状态 partial", async () => {
    const file = await writeXml("c.xml", buildXml({ pending: ["2", "3"] }));

    const result = await backfillPkNicknames(file, {
      query: async (uid) => (uid === "2" ? { nickname: "乙" } : null),
    });

    expect(result).toEqual({ status: "partial", total: 2, resolved: 1, remaining: 1 });
    const content = await fs.readFile(file, "utf8");
    expect(content).toContain('nick="乙"');
    expect(content).toContain("<!--pk_pending 3-->");
    assertParsable(content);
  });

  it("一个都没补到：文件字节完全不变（保留清单等下次）", async () => {
    const original = buildXml({ pending: ["2"] });
    const file = await writeXml("d.xml", original);

    const result = await backfillPkNicknames(file, { query: async () => null });

    expect(result).toEqual({ status: "unresolved", total: 1, resolved: 0, remaining: 1 });
    expect(await fs.readFile(file, "utf8")).toBe(original);
  });

  it("query 抛错只影响该 uid（其余照常补），不中断整批", async () => {
    const file = await writeXml("e.xml", buildXml({ pending: ["2", "3"] }));

    const result = await backfillPkNicknames(file, {
      query: async (uid) => {
        if (uid === "2") throw new Error("boom");
        return { nickname: "丙" };
      },
    });

    expect(result).toEqual({ status: "partial", total: 2, resolved: 1, remaining: 1 });
    expect(await fs.readFile(file, "utf8")).toContain('nick="丙"');
  });

  it("幂等：连续补两次，第二次是 no-pending，文件不再变化", async () => {
    const file = await writeXml("f.xml", buildXml({ pending: ["2"] }));
    const opts = { query: async () => ({ nickname: "乙" }) };

    const first = await backfillPkNicknames(file, opts);
    const afterFirst = await fs.readFile(file, "utf8");
    const second = await backfillPkNicknames(file, opts);

    expect(first.status).toBe("resolved");
    expect(second.status).toBe("no-pending");
    expect(await fs.readFile(file, "utf8")).toBe(afterFirst);
  });

  it("超过回扫块大小（>64KB）的文件也能找对 </i>，且中文不被切坏", async () => {
    // 多字节字符 + 跨块边界：按「解码后字符串长度」算偏移会错位，这里正是护栏。
    const filler = `<d>${"中文弹幕内容".repeat(20000)}</d>`;
    const file = await writeXml(
      "g.xml",
      buildXml({ users: [["1", "甲"]], pending: ["2"], filler }),
    );
    expect((await fs.stat(file)).size).toBeGreaterThan(128 * 1024);

    const result = await backfillPkNicknames(file, { query: async () => ({ nickname: "乙" }) });

    expect(result.status).toBe("resolved");
    const content = await fs.readFile(file, "utf8");
    assertParsable(content);
    expect(content).toContain('nick="乙"');
    expect(content).not.toContain("pk_pending");
    // 填充内容必须原样保留（重写只用流复制，不做字符级处理）
    expect(content).toContain("中文弹幕内容".repeat(3));
  });

  it("没有 </i> 的破损文件：返回 aborted，原文件不动", async () => {
    const broken = `<i><d>截断`;
    const file = await writeXml("h.xml", `${broken}<!--pk_pending 2-->`);

    const result = await backfillPkNicknames(file, { query: async () => ({ nickname: "乙" }) });

    expect(result.status).toBe("aborted");
    expect(await fs.readFile(file, "utf8")).toBe(`${broken}<!--pk_pending 2-->`);
  });

  it("临时文件不会残留（成功路径）", async () => {
    const file = await writeXml("i.xml", buildXml({ pending: ["2"] }));
    await backfillPkNicknames(file, { query: async () => ({ nickname: "乙" }) });
    const entries = await fs.readdir(dir);
    expect(entries.some((name) => name.includes(".pkbackfill.tmp"))).toBe(false);
  });
});

/**
 * 录制器侧是 `void enqueuePkNicknameBackfill(...)`，返回值被丢弃 ⇒ 日志是**唯一**能看出
 * 「补全到底有没有生效」的地方。所以每种非 `no-pending` 结果都必须留痕，而常态的
 * `no-pending` 必须安静（分段录制下每段都会走一次，打了就是刷屏）。
 */
describe("补全结果的日志留痕", () => {
  /** 只收文案：`DebugLog` 通道没有级别概念，区分结果靠文案本身 */
  function collect() {
    const entries: string[] = [];
    return {
      entries,
      onLog: (text: string) => entries.push(text),
    };
  }

  it("全部补到：一条日志，含条数与文件名", async () => {
    const file = await writeXml("log-ok.xml", buildXml({ pending: ["2", "3"] }));
    const { entries, onLog } = collect();

    await backfillPkNicknames(file, { query: async () => ({ nickname: "乙" }), onLog });

    expect(entries).toHaveLength(1);
    expect(entries[0]).toContain("[PK] 昵称补全：2/2 已写入");
    expect(entries[0]).toContain("log-ok.xml");
  });

  it("部分补到：日志带上剩余数量（下次还要补）", async () => {
    const file = await writeXml("log-part.xml", buildXml({ pending: ["2", "3"] }));
    const { entries, onLog } = collect();

    await backfillPkNicknames(file, {
      query: async (uid) => (uid === "2" ? { nickname: "乙" } : null),
      onLog,
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]).toContain("1/2 已写入");
    expect(entries[0]).toContain("1 个留待下次");
  });

  it("一个都没补到：也要留痕（否则等同于静默失败）", async () => {
    const file = await writeXml("log-none.xml", buildXml({ pending: ["2"] }));
    const { entries, onLog } = collect();

    await backfillPkNicknames(file, { query: async () => null, onLog });

    expect(entries).toHaveLength(1);
    expect(entries[0]).toContain("1 个全部未取到");
  });

  it("没有待补清单时不打日志（绝大多数分段都是这个结果，打了就是每段刷一条）", async () => {
    const file = await writeXml("log-idle.xml", buildXml({ users: [["1", "甲"]] }));
    const { entries, onLog } = collect();

    await backfillPkNicknames(file, { query: async () => ({ nickname: "乙" }), onLog });

    expect(entries).toHaveLength(0);
  });
});

describe("enqueuePkNicknameBackfill", () => {
  it("同一文件重复入队只跑一次", async () => {
    const file = await writeXml("j.xml", buildXml({ pending: ["2"] }));
    const query = vi.fn(async () => ({ nickname: "乙" }));

    const first = enqueuePkNicknameBackfill(file, { query });
    const second = enqueuePkNicknameBackfill(file, { query });
    await Promise.all([first, second]);
    await waitForPkNicknameBackfillIdle();

    expect(await second).toBeNull(); // 第二次被去重
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("任务异常不会打断队列后续任务", async () => {
    const bad = path.join(dir, "k.xml"); // 不存在 → no-pending，不抛
    const good = await writeXml("l.xml", buildXml({ pending: ["2"] }));

    enqueuePkNicknameBackfill(bad, {
      query: async () => {
        throw new Error("should not be called");
      },
    });
    const result = await enqueuePkNicknameBackfill(good, {
      query: async () => ({ nickname: "乙" }),
    });

    expect(result?.status).toBe("resolved");
  });
});

describe("resolveXmlPathFromVideoPath", () => {
  it("把视频扩展名换成 .xml（分段与不分段都按同基名推导）", () => {
    // 用 path.join 造期望值：Windows 上分隔符是 `\`，写死 `/` 会假失败
    const base = path.join(dir, "a");
    expect(resolveXmlPathFromVideoPath(`${base}.flv`)).toBe(`${base}.xml`);
    const part = path.join(dir, "a-PART001");
    expect(resolveXmlPathFromVideoPath(`${part}.ts`)).toBe(`${part}.xml`);
  });
});
