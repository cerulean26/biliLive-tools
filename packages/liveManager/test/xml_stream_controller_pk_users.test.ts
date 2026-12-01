import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { XMLParser } from "fast-xml-parser";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";

import { buildXmlHeader, createRecordExtraDataController } from "../src/xml_stream_controller";
import { backfillPkNicknames } from "../src/pk_nickname_backfill";
import type { PkBattle, PkFinish, PkScore } from "../src/common";

/**
 * flush 先把本地昵称/头像写进 <pk_users>，文件闭合后的后补只查仍缺真实昵称的 uid。
 *
 * 这里用真实文件：映射表位置、闭合标签、原子重写、XML 可解析性都是 mock 测不到的。
 */

let dir: string;
let file: string;

beforeEach(async () => {
  dir = path.join(os.tmpdir(), `pk-users-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await fs.ensureDir(dir);
  file = path.join(dir, "rec.xml");
});

afterEach(async () => {
  await fs.remove(dir).catch(() => {});
});

const pkScore = (uids: string[], battleId: string | undefined = "b1"): PkScore => ({
  type: "pk_score",
  timestamp: Date.now(),
  battleId,
  players: uids.map((uid) => ({ uid, score: "10", rank: "1" })),
});

const pkBattle = (
  players: { uid: string; nick: string; avatarUri?: string }[],
  battleId: string | undefined = "b1",
): PkBattle => ({
  type: "pk_battle",
  timestamp: Date.now(),
  battleId,
  players,
});

const pkFinish = (
  players: { uid: string; nick: string; avatarUri?: string }[],
  battleId: string | undefined = "b1",
): PkFinish => ({
  type: "pk_finish",
  timestamp: Date.now(),
  battleId,
  players,
});

function parseUsers(content: string): any[] {
  const parsed = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@@" }).parse(
    content,
  );
  const users = parsed.i.pk_users?.user ?? [];
  return Array.isArray(users) ? users : [users];
}

describe("flush 侧：先写本地 <pk_users>", () => {
  it("只有快照时不写映射表，文件以 </i> 结束", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkScore(["111", "222", "111"]));
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(content).not.toContain("<pk_users>");
    expect(content).not.toContain("pk_pending");
    expect(content.trimEnd().endsWith("</i>")).toBe(true);
  });

  it("pkb/pkf 的昵称与头像在 </i> 前汇总成映射表", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkScore(["111", "222"]));
    ctrl.addMessage(
      pkBattle([
        { uid: "111", nick: "已有昵称", avatarUri: "100x100/aweme-avatar/a" },
        { uid: "222", nick: "" },
      ]),
    );
    ctrl.addMessage(pkFinish([{ uid: "222", nick: "结束昵称" }]));
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(content.indexOf("<pk_users>")).toBeGreaterThan(-1);
    expect(content.indexOf("<pk_users>")).toBeLessThan(content.indexOf("</i>"));
    expect(content).not.toContain("pk_pending");
    expect(parseUsers(content)).toEqual([
      expect.objectContaining({
        "@@uid": "111",
        "@@nick": "已有昵称",
        "@@a": "100x100/aweme-avatar/a",
      }),
      expect.objectContaining({ "@@uid": "222", "@@nick": "结束昵称" }),
    ]);
    expect(() => new XMLParser().parse(content)).not.toThrow();
  });

  it("同一 uid 跨场复用本地档案，映射表只保留一条", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkBattle([{ uid: "111", nick: "本地昵称" }], "b-A"));
    ctrl.addMessage(pkScore(["111"], "b-B"));
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(parseUsers(content)).toEqual([
      expect.objectContaining({ "@@uid": "111", "@@nick": "本地昵称" }),
    ]);
    expect(content).not.toContain("pk_pending");
  });

  it("同一 uid 的已有昵称不被空昵称覆盖，后续消息只补头像", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkBattle([{ uid: "111", nick: "开赛昵称" }], "b-A"));
    ctrl.addMessage(pkFinish([{ uid: "111", nick: "", avatarUri: "aweme-avatar/finish" }], "b-A"));
    await ctrl.flush();

    expect(parseUsers(await fs.readFile(file, "utf-8"))).toEqual([
      expect.objectContaining({
        "@@uid": "111",
        "@@nick": "开赛昵称",
        "@@a": "aweme-avatar/finish",
      }),
    ]);
  });

  it("只有头像没有昵称的本地条目也先落盘", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkBattle([{ uid: "111", nick: "", avatarUri: "aweme-avatar/only" }]));
    await ctrl.flush();

    const users = parseUsers(await fs.readFile(file, "utf-8"));
    expect(users).toHaveLength(1);
    expect(users[0]["@@uid"]).toBe("111");
    expect(users[0]["@@nick"]).toBeUndefined();
    expect(users[0]["@@a"]).toBe("aweme-avatar/only");
  });

  it("pk 段被裁（savePk=false）时不写映射表", async () => {
    const ctrl = createRecordExtraDataController(file, ["gift"]);
    ctrl.addMessage(pkScore(["111"]));
    ctrl.addMessage(pkBattle([{ uid: "111", nick: "甲" }]));
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(content).not.toContain("<pk_users>");
    expect(content).not.toContain("pk_pending");
    expect(content.trimEnd().endsWith("</i>")).toBe(true);
  });

  it("没有 PK 消息时不写映射表", async () => {
    const ctrl = createRecordExtraDataController(file);
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(content).not.toContain("<pk_users>");
    expect(content).not.toContain("pk_pending");
  });

  it("XSL 对昵称与头像都有 pk_users 第三级兜底，且排在就地数据之后", () => {
    const header = buildXmlHeader();
    expect(header).toContain('<z:key name="pkUserByUid" match="pk_users/user" use="@uid"/>');
    expect(header).toContain('name="n3" select="key(\'pkUserByUid\',$uid)[1]/@nick"');
    expect(header).toContain('name="a3" select="key(\'pkUserByUid\',$uid)[1]/@a"');
    const n1 = header.indexOf('name="n1"');
    const n2 = header.indexOf('name="n2"');
    const n3 = header.indexOf('name="n3"');
    expect(n1).toBeGreaterThan(-1);
    expect(n1).toBeLessThan(n2);
    expect(n2).toBeLessThan(n3);
    const p1 = header.indexOf('name="p1"');
    const a3 = header.indexOf('name="a3"');
    const av = header.indexOf('<z:variable name="av">');
    expect(p1).toBeGreaterThan(-1);
    expect(p1).toBeLessThan(a3);
    expect(a3).toBeLessThan(av);
    expect(header).toContain('<z:otherwise><z:value-of select="$a3"/>');
  });
});

describe("本地映射 + 闭合后补查", () => {
  it("后补只查映射表里仍缺昵称的 uid，本地条目不重复请求", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkBattle([{ uid: "111", nick: "本地昵称" }], "b-A"));
    ctrl.addMessage(pkScore(["111", "222"], "b-B"));
    await ctrl.flush();

    const queried: string[] = [];
    const result = await backfillPkNicknames(file, {
      query: async (uid) => {
        queried.push(uid);
        return { nickname: "接口昵称" };
      },
    });

    expect(result.status).toBe("resolved");
    expect(queried).toEqual(["222"]);
    const content = await fs.readFile(file, "utf-8");
    expect(content.match(/<pk_users\b/g)).toHaveLength(1);
    expect(parseUsers(content)).toEqual([
      expect.objectContaining({ "@@uid": "111", "@@nick": "本地昵称" }),
      expect.objectContaining({ "@@uid": "222", "@@nick": "接口昵称" }),
    ]);
  });

  it("接口失败时本地映射仍完整保留，文件字节不变", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkBattle([{ uid: "111", nick: "本地昵称" }], "b-A"));
    ctrl.addMessage(pkScore(["111", "222"], "b-B"));
    await ctrl.flush();
    const before = await fs.readFile(file, "utf-8");

    const result = await backfillPkNicknames(file, { query: async () => null });

    expect(result.status).toBe("unresolved");
    expect(await fs.readFile(file, "utf-8")).toBe(before);
    expect(parseUsers(before)).toEqual([
      expect.objectContaining({ "@@uid": "111", "@@nick": "本地昵称" }),
    ]);
  });
});
