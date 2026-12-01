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
  buildPkUserMapXml,
  collectPkUids,
  mergePkUserProfiles,
  parsePkUserMapXml,
} from "../src/pk_nickname_xml.js";

/**
 * PK 昵称后处理：flush 先写本地 <pk_users>，文件闭合后只查仍缺真实昵称的 uid。
 *
 * 这里必须用**真实文件**：整个模块的价值就在「文件已闭合后如何安全重写」，
 * 用 mock 的 fs 测不到 rename 原子性、多字节字符边界与旧映射块合并。
 */

let dir: string;

beforeEach(async () => {
  dir = path.join(os.tmpdir(), `pk-backfill-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await fs.mkdir(dir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** 造一份已闭合 XML；`filler` 用于把文件撑大，覆盖大文件与中文边界。 */
function buildXml(opts: {
  users?: Array<[string, string, string?]>;
  pkUids?: string[];
  pkb?: Array<[string, string, string?]>;
  pkf?: Array<[string, string, string?]>;
  legacyPending?: string[];
  filler?: string;
  close?: boolean;
}): string {
  const users = (opts.users ?? [])
    .map(([uid, nick, avatar]) => {
      const attrs = [
        `uid="${uid}"`,
        ...(nick ? [`nick="${nick}"`] : []),
        ...(avatar ? [`a="${avatar}"`] : []),
      ];
      return `<user ${attrs.join(" ")}></user>`;
    })
    .join("");
  const pk = opts.pkUids?.length
    ? `<pk battle_id="b1">${opts.pkUids.map((uid) => `<player uid="${uid}" score="10" rank="1"></player>`).join("")}</pk>`
    : "";
  const pkb = opts.pkb?.length
    ? `<pkb battle_id="b1">${opts.pkb.map(([uid, nick, avatar]) => `<player uid="${uid}"${nick ? ` nick="${nick}"` : ""}${avatar ? ` a="${avatar}"` : ""}></player>`).join("")}</pkb>`
    : "";
  const pkf = opts.pkf?.length
    ? `<pkf battle_id="b1">${opts.pkf.map(([uid, nick, avatar]) => `<player uid="${uid}"${nick ? ` nick="${nick}"` : ""}${avatar ? ` a="${avatar}"` : ""}></player>`).join("")}</pkf>`
    : "";
  const body = opts.filler ?? "<d>弹幕</d>";
  const legacy = opts.legacyPending?.length
    ? `<!--pk_pending ${opts.legacyPending.join(",")}-->`
    : "";
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<i>\n${body}\n${pk}${pkb}${pkf}` +
    (opts.users ? `<pk_users>${users}</pk_users>\n` : "") +
    (opts.close === false ? "" : "</i>") +
    legacy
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

function parsedUsers(content: string): any[] {
  const parsed = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@@" }).parse(
    content,
  );
  const users = parsed.i.pk_users?.user ?? [];
  return Array.isArray(users) ? users : [users];
}

describe("PK 映射表纯函数", () => {
  it("合并档案时保留已有真实昵称，只用后续消息补缺失头像", () => {
    const profiles = new Map([["1", { nickname: "甲" }]]);
    mergePkUserProfiles(profiles, [
      ["1", { nickname: "", avatarUri: "aweme-avatar/a" }],
      ["2", { nickname: "乙" }],
    ]);
    expect(profiles.get("1")).toEqual({ nickname: "甲", avatarUri: "aweme-avatar/a" });
    expect(profiles.get("2")).toEqual({ nickname: "乙" });
  });

  it("buildPkUserMapXml 支持纯头像条目，昵称/头像都转义，uid 占位不写成昵称", () => {
    const xml = buildPkUserMapXml(
      new Map([
        ["1", { nickname: 'A&B"<C>', avatarUri: "aweme-avatar/a&b" }],
        ["2", { nickname: "", avatarUri: "aweme-avatar/only-avatar" }],
        ["3", { nickname: "3", avatarUri: "aweme-avatar/placeholder" }],
        ["4", { nickname: "" }],
      ]),
    );

    expect(xml).toContain("&amp;");
    expect(xml).toContain("&quot;");
    expect(xml).toContain("&lt;");
    expect(xml).not.toContain('a=""');
    const parsed = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@@" }).parse(xml);
    const users = Array.isArray(parsed.pk_users.user)
      ? parsed.pk_users.user
      : [parsed.pk_users.user];
    expect(users).toHaveLength(3);
    expect(users.find((u) => String(u["@@uid"]) === "1")).toMatchObject({
      "@@nick": 'A&B"<C>',
      "@@a": "aweme-avatar/a&b",
    });
    expect(users.find((u) => String(u["@@uid"]) === "2")?.["@@nick"]).toBeUndefined();
    expect(users.find((u) => String(u["@@uid"]) === "3")?.["@@nick"]).toBeUndefined();
    expect(xml).not.toContain('uid="4"');
  });

  it("parsePkUserMapXml 合并多个旧映射块，collectPkUids 只收集 PK 节点", () => {
    const xml =
      `<i><pk_users><user uid="1" nick="甲"></user></pk_users>` +
      `<pk><player uid="1"></player><player uid="2"></player></pk>` +
      `<pkb><player uid="3" nick="丙"></player></pkb>` +
      `<pkf><player uid="2"></player></pkf>` +
      `<pk_users><user uid="1" a="aweme-avatar/a"></user><user uid="4" nick="丁"></user></pk_users></i>`;
    const profiles = parsePkUserMapXml(xml);
    expect(profiles.get("1")).toEqual({ nickname: "甲", avatarUri: "aweme-avatar/a" });
    expect(profiles.get("4")).toEqual({ nickname: "丁" });
    expect(collectPkUids(xml)).toEqual(["1", "2", "3"]);
  });
});

describe("backfillPkNicknames", () => {
  it("没有缺失昵称时返回 no-missing，且不发起任何查询", async () => {
    const original = buildXml({ users: [["1", "甲"]], pkUids: ["1"] });
    const file = await writeXml("a.xml", original);
    const query = vi.fn(async () => ({ nickname: "新昵称" }));

    const result = await backfillPkNicknames(file, { query });

    expect(result).toEqual({ status: "no-missing", total: 0, resolved: 0, remaining: 0 });
    expect(query).not.toHaveBeenCalled();
    expect(await fs.readFile(file, "utf8")).toBe(original);
  });

  it("文件不存在时按 no-missing 处理（不抛错）", async () => {
    const result = await backfillPkNicknames(path.join(dir, "nope.xml"), {
      query: async () => ({ nickname: "x" }),
    });
    expect(result.status).toBe("no-missing");
  });

  it("只查缺失 uid，结果合并进已有映射表并保持单张 <pk_users>", async () => {
    const file = await writeXml(
      "b.xml",
      buildXml({ users: [["1", "甲", "aweme-avatar/local"]], pkUids: ["1", "2", "3"] }),
    );
    const query = vi.fn(async (uid: string) => ({ nickname: uid === "2" ? "乙" : "丙" }));

    const result = await backfillPkNicknames(file, { query });

    expect(result).toEqual({ status: "resolved", total: 2, resolved: 2, remaining: 0 });
    expect(query.mock.calls.map(([uid]) => uid)).toEqual(["2", "3"]);
    const content = await fs.readFile(file, "utf8");
    expect(content.match(/<pk_users\b/g)).toHaveLength(1);
    expect(parsedUsers(content)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ "@@uid": "1", "@@nick": "甲", "@@a": "aweme-avatar/local" }),
        expect.objectContaining({ "@@uid": "2", "@@nick": "乙" }),
        expect.objectContaining({ "@@uid": "3", "@@nick": "丙" }),
      ]),
    );
    expect(content.endsWith("</i>")).toBe(true);
    assertParsable(content);
  });

  it("部分补到：本地映射保留，重跑只查剩余 uid", async () => {
    const file = await writeXml(
      "c.xml",
      buildXml({ users: [["1", "甲"]], pkUids: ["1", "2", "3"] }),
    );

    const first = await backfillPkNicknames(file, {
      query: async (uid) => (uid === "2" ? { nickname: "乙" } : null),
    });
    expect(first).toEqual({ status: "partial", total: 2, resolved: 1, remaining: 1 });
    const afterFirst = await fs.readFile(file, "utf8");
    expect(parsedUsers(afterFirst).map((u) => u["@@uid"])).toEqual(["1", "2"]);

    const query = vi.fn(async () => ({ nickname: "丙" }));
    const second = await backfillPkNicknames(file, { query });
    expect(second.status).toBe("resolved");
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith("3");
    const afterSecond = await fs.readFile(file, "utf8");
    expect(afterSecond).toContain('nick="甲"');
    expect(afterSecond).toContain('nick="乙"');
    expect(afterSecond).toContain('nick="丙"');

    const third = await backfillPkNicknames(file, {
      query: async () => ({ nickname: "不该被调用" }),
    });
    expect(third.status).toBe("no-missing");
    expect(await fs.readFile(file, "utf8")).toBe(afterSecond);
  });

  it("一个都没补到：文件字节完全不变，本地映射仍保留", async () => {
    const original = buildXml({ users: [["1", "甲"]], pkUids: ["1", "2"] });
    const file = await writeXml("d.xml", original);

    const result = await backfillPkNicknames(file, { query: async () => null });

    expect(result).toEqual({ status: "unresolved", total: 1, resolved: 0, remaining: 1 });
    expect(await fs.readFile(file, "utf8")).toBe(original);
  });

  it("query 抛错只影响该 uid（其余照常补），不中断整批", async () => {
    const file = await writeXml("e.xml", buildXml({ pkUids: ["2", "3"] }));

    const result = await backfillPkNicknames(file, {
      query: async (uid) => {
        if (uid === "2") throw new Error("boom");
        return { nickname: "丙" };
      },
    });

    expect(result).toEqual({ status: "partial", total: 2, resolved: 1, remaining: 1 });
    expect(await fs.readFile(file, "utf8")).toContain('nick="丙"');
  });

  it("昵称等于 uid 不算补齐，文件保持不变", async () => {
    const original = buildXml({ pkUids: ["2"] });
    const file = await writeXml("uid-placeholder.xml", original);

    const result = await backfillPkNicknames(file, { query: async () => ({ nickname: "2" }) });

    expect(result.status).toBe("unresolved");
    expect(await fs.readFile(file, "utf8")).toBe(original);
  });

  it("纯头像本地条目仍会补查昵称，接口缺头像时保留本地头像", async () => {
    const file = await writeXml(
      "avatar-only.xml",
      buildXml({ users: [["1", "", "aweme-avatar/local"]], pkUids: ["1"] }),
    );

    const result = await backfillPkNicknames(file, { query: async () => ({ nickname: "甲" }) });

    expect(result.status).toBe("resolved");
    expect(parsedUsers(await fs.readFile(file, "utf8"))[0]).toMatchObject({
      "@@uid": "1",
      "@@nick": "甲",
      "@@a": "aweme-avatar/local",
    });
  });

  it("幂等：连续补两次，第二次是 no-missing，文件不再变化", async () => {
    const file = await writeXml("f.xml", buildXml({ pkUids: ["2"] }));
    const opts = { query: async () => ({ nickname: "乙" }) };

    const first = await backfillPkNicknames(file, opts);
    const afterFirst = await fs.readFile(file, "utf8");
    const second = await backfillPkNicknames(file, opts);

    expect(first.status).toBe("resolved");
    expect(second.status).toBe("no-missing");
    expect(await fs.readFile(file, "utf8")).toBe(afterFirst);
  });

  it("大文件也能正确合并映射，中文内容原样保留", async () => {
    const filler = `<d>${"中文弹幕内容".repeat(20000)}</d>`;
    const file = await writeXml("g.xml", buildXml({ users: [["1", "甲"]], pkUids: ["2"], filler }));
    expect((await fs.stat(file)).size).toBeGreaterThan(128 * 1024);

    const result = await backfillPkNicknames(file, { query: async () => ({ nickname: "乙" }) });

    expect(result.status).toBe("resolved");
    const content = await fs.readFile(file, "utf8");
    assertParsable(content);
    expect(content).toContain('nick="乙"');
    expect(content).toContain("中文弹幕内容".repeat(3));
  });

  it("没有 </i> 的破损文件：返回 aborted，原文件不动且不查接口", async () => {
    const broken = buildXml({ pkUids: ["2"], close: false });
    const file = await writeXml("h.xml", broken);
    let queried = false;

    const result = await backfillPkNicknames(file, {
      query: async () => {
        queried = true;
        return { nickname: "乙" };
      },
    });

    expect(result.status).toBe("aborted");
    expect(queried).toBe(false);
    expect(await fs.readFile(file, "utf8")).toBe(broken);
  });

  it("临时文件不会残留（成功路径）", async () => {
    const file = await writeXml("i.xml", buildXml({ pkUids: ["2"] }));
    await backfillPkNicknames(file, { query: async () => ({ nickname: "乙" }) });
    const entries = await fs.readdir(dir);
    expect(entries.some((name) => name.includes(".pkbackfill.tmp"))).toBe(false);
  });

  it("合并多个旧映射块，并清理旧产物留下的 pk_pending 注释", async () => {
    const file = await writeXml(
      "legacy.xml",
      `<i><pk><player uid="1"></player><player uid="2"></player><player uid="3"></player></pk>` +
        `<pk_users><user uid="1" nick="甲"></user></pk_users>` +
        `<pk_users><user uid="1" a="aweme-avatar/a"></user><user uid="2" nick="乙"></user></pk_users>` +
        `</i><!--pk_pending 3,4-->`,
    );

    const result = await backfillPkNicknames(file, { query: async () => ({ nickname: "丙" }) });

    expect(result.status).toBe("resolved");
    const content = await fs.readFile(file, "utf8");
    expect(content.match(/<pk_users\b/g)).toHaveLength(1);
    expect(content).not.toContain("pk_pending");
    expect(parsedUsers(content)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ "@@uid": "1", "@@nick": "甲", "@@a": "aweme-avatar/a" }),
        expect.objectContaining({ "@@uid": "2", "@@nick": "乙" }),
        expect.objectContaining({ "@@uid": "3", "@@nick": "丙" }),
      ]),
    );
    assertParsable(content);
  });
});

describe("补全结果的日志留痕", () => {
  function collect() {
    const entries: string[] = [];
    return {
      entries,
      onLog: (text: string) => entries.push(text),
    };
  }

  it("全部补到：一条日志，含条数与文件名", async () => {
    const file = await writeXml("log-ok.xml", buildXml({ pkUids: ["2", "3"] }));
    const { entries, onLog } = collect();

    await backfillPkNicknames(file, { query: async () => ({ nickname: "乙" }), onLog });

    expect(entries).toHaveLength(1);
    expect(entries[0]).toContain("[PK] 昵称补全：2/2 已写入");
    expect(entries[0]).toContain("log-ok.xml");
  });

  it("部分补到：日志带上剩余数量", async () => {
    const file = await writeXml("log-part.xml", buildXml({ pkUids: ["2", "3"] }));
    const { entries, onLog } = collect();

    await backfillPkNicknames(file, {
      query: async (uid) => (uid === "2" ? { nickname: "乙" } : null),
      onLog,
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]).toContain("1/2 已写入");
    expect(entries[0]).toContain("1 个仍缺昵称");
  });

  it("一个都没补到：也要留痕，并说明保留本地映射", async () => {
    const file = await writeXml("log-none.xml", buildXml({ pkUids: ["2"] }));
    const { entries, onLog } = collect();

    await backfillPkNicknames(file, { query: async () => null, onLog });

    expect(entries).toHaveLength(1);
    expect(entries[0]).toContain("1 个全部未取到");
    expect(entries[0]).toContain("保留本地映射");
  });

  it("没有缺失时不打日志（绝大多数分段都是这个结果）", async () => {
    const file = await writeXml("log-idle.xml", buildXml({ users: [["1", "甲"]], pkUids: ["1"] }));
    const { entries, onLog } = collect();

    await backfillPkNicknames(file, { query: async () => ({ nickname: "乙" }), onLog });

    expect(entries).toHaveLength(0);
  });
});

describe("enqueuePkNicknameBackfill", () => {
  it("同一文件重复入队只跑一次", async () => {
    const file = await writeXml("j.xml", buildXml({ pkUids: ["2"] }));
    const query = vi.fn(async () => ({ nickname: "乙" }));

    const first = enqueuePkNicknameBackfill(file, { query });
    const second = enqueuePkNicknameBackfill(file, { query });
    await Promise.all([first, second]);
    await waitForPkNicknameBackfillIdle();

    expect(await second).toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("任务异常不会打断队列后续任务", async () => {
    const bad = path.join(dir, "k.xml");
    const good = await writeXml("l.xml", buildXml({ pkUids: ["2"] }));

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
    const base = path.join(dir, "a");
    expect(resolveXmlPathFromVideoPath(`${base}.flv`)).toBe(`${base}.xml`);
    const part = path.join(dir, "a-PART001");
    expect(resolveXmlPathFromVideoPath(`${part}.ts`)).toBe(`${base}-PART001.xml`);
  });
});
