import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { XMLParser } from "fast-xml-parser";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";

import { buildXmlHeader, createRecordExtraDataController } from "../src/xml_stream_controller";
import { backfillPkNicknames } from "../src/pk_nickname_backfill";
import { parsePkPendingComment } from "../src/pk_nickname_xml";
import type { PkBattle, PkScore } from "../src/common";

/**
 * A1：flush 只负责把「仍缺昵称的 uid」写成 `</i>` 之后的注释清单，
 * 真正的 `<pk_users>` 由文件闭合后的 `backfillPkNicknames` 写入。
 *
 * 这里用真实文件：清单位置、闭合标签、原子重写、XML 可解析性都是 mock 测不到的。
 */

let dir: string;
let file: string;

beforeEach(async () => {
  dir = path.join(os.tmpdir(), `pk-pending-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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
  players: { uid: string; nick: string }[],
  battleId: string | undefined = "b1",
): PkBattle => ({
  type: "pk_battle",
  timestamp: Date.now(),
  battleId,
  players,
});

const tailAfterClose = (content: string): string => content.slice(content.lastIndexOf("</i>"));

describe("A1 待补清单：flush 侧", () => {
  it("只有快照时，全部 uid 写成 </i> 之后的注释清单（不是元素节点）", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkScore(["111", "222", "111"]));
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(parsePkPendingComment(tailAfterClose(content))).toEqual(["111", "222"]);
    expect(content.indexOf("<!--pk_pending")).toBeGreaterThan(content.indexOf("</i>"));
    // 写成元素节点会被 XSLT 内建模板把 uid 原样渲染到页面上
    expect(content).not.toContain("<pk_pending");
    expect(content).not.toContain("<pk_users>");
  });

  it("同场 pkb 里带昵称的 uid 不进清单；nick 为空串的仍要补", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkScore(["111", "222", "333"]));
    ctrl.addMessage(
      pkBattle([
        { uid: "111", nick: "已有昵称" },
        { uid: "222", nick: "" },
      ]),
    );
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(parsePkPendingComment(tailAfterClose(content))).toEqual(["222", "333"]);
  });

  /**
   * 按场次差集的核心反例：XSL 的 `$n1/$n2` 用 `key(..., $bid)` 按场次查，
   * A 场 `<pkb>` 里的昵称 B 场借不到。早期「全局差集」会把该 uid 排除掉，
   * 于是 B 场既没有就地昵称、也不会进清单反查 ⇒ 预览永远退 uid。
   */
  it("同一 uid 在 A 场有就地昵称、B 场只有快照时，仍要进清单反查", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkBattle([{ uid: "111", nick: "已有昵称" }], "b-A"));
    ctrl.addMessage(pkScore(["111"], "b-B"));
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(parsePkPendingComment(tailAfterClose(content))).toEqual(["111"]);
    // 不借鉴 A 场：flush 不把已知昵称复制进全局表，B 场只能靠接口查
    expect(content).not.toContain("<pk_users>");
  });

  it("每场都有就地昵称时不写清单（常规录制零请求）", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkScore(["111", "222"], "b-A"));
    ctrl.addMessage(
      pkBattle(
        [
          { uid: "111", nick: "A" },
          { uid: "222", nick: "B" },
        ],
        "b-A",
      ),
    );
    ctrl.addMessage(pkScore(["333"], "b-B"));
    ctrl.addMessage(pkBattle([{ uid: "333", nick: "C" }], "b-B"));
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(content).not.toContain("pk_pending");
  });

  it("多场次差集按全局 uid 去重、保持首次出现顺序", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkScore(["111", "222"], "b-A"));
    ctrl.addMessage(pkScore(["222", "333"], "b-B"));
    ctrl.addMessage(pkBattle([{ uid: "333", nick: "C" }], "b-B"));
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(parsePkPendingComment(tailAfterClose(content))).toEqual(["111", "222"]);
  });

  it("缺 battleId 的快照独立成组，不被别场的 pkb 昵称排除", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkBattle([{ uid: "111", nick: "已有昵称" }], "b-A"));
    ctrl.addMessage(pkScore(["111"], undefined));
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(parsePkPendingComment(tailAfterClose(content))).toEqual(["111"]);
  });

  it("清单 uid 含连字符时丢弃整条（注释里不能出现 --）", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkScore(["a-b", "456"]));
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(parsePkPendingComment(tailAfterClose(content))).toEqual(["456"]);
    expect(content).not.toContain("a-b-->");
  });

  it("pk 段被裁（savePk=false）时不写清单，后处理也不会跑", async () => {
    const ctrl = createRecordExtraDataController(file, ["gift"]);
    ctrl.addMessage(pkScore(["111"]));
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(content).not.toContain("pk_pending");
    expect(content.trimEnd().endsWith("</i>")).toBe(true);
  });

  it("没有 PK 消息时不写清单", async () => {
    const ctrl = createRecordExtraDataController(file);
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(content).not.toContain("pk_pending");
  });

  it("XSL 对昵称与头像都有 pk_users 第三级兜底，且排在就地数据之后", () => {
    const header = buildXmlHeader();
    expect(header).toContain('name="n3" select="/i/pk_users/user[@uid=$uid]/@nick"');
    expect(header).toContain('name="a3" select="/i/pk_users/user[@uid=$uid]/@a"');
    const n1 = header.indexOf('name="n1"');
    const n2 = header.indexOf('name="n2"');
    const n3 = header.indexOf('name="n3"');
    // pkb($n1) → pkf($n2) → pk_users($n3)：后补值不会盖掉录制期就地写的昵称
    expect(n1).toBeGreaterThan(-1);
    expect(n1).toBeLessThan(n2);
    expect(n2).toBeLessThan(n3);
    // 头像同理：$a3 声明在 $av 之前，但只在 p1/p2 都缺 @a 时才被取用
    const p1 = header.indexOf('name="p1"');
    const a3 = header.indexOf('name="a3"');
    // 礼物段也有一个 `name="av"`，但它带 select；pkPlayer 的是带内容的变量
    const av = header.indexOf('<z:variable name="av">');
    expect(p1).toBeGreaterThan(-1);
    expect(p1).toBeLessThan(a3);
    expect(a3).toBeLessThan(av);
    expect(header).toContain('<z:otherwise><z:value-of select="$a3"/>');
  });
});

describe("A1 后处理：backfill 侧", () => {
  it("把 <pk_users> 插到 </i> 之前、移除清单，文件仍可解析且昵称转义正确", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkScore(["111", "222"]));
    await ctrl.flush();

    const result = await backfillPkNicknames(file, {
      query: async (uid) => ({ nickname: uid === "111" ? 'A&B<C>"D"' : "选手二" }),
    });
    expect(result.status).toBe("resolved");
    expect(result.resolved).toBe(2);

    const content = await fs.readFile(file, "utf-8");
    expect(content.indexOf("<pk_users>")).toBeGreaterThan(-1);
    expect(content.indexOf("<pk_users>")).toBeLessThan(content.indexOf("</i>"));
    expect(content).not.toContain("pk_pending");
    expect(content).toContain("&amp;");
    // 根元素之后只允许注释：映射表不能落到 </i> 之后
    expect(() => new XMLParser().parse(content)).not.toThrow();
    const parsed = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@@" }).parse(
      content,
    );
    expect(parsed.i.pk_users.user).toHaveLength(2);
  });

  it("部分补到：剩余 uid 留在清单里；第二次补完是幂等的", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkScore(["111", "222"]));
    await ctrl.flush();

    const first = await backfillPkNicknames(file, {
      query: async (uid) => (uid === "111" ? { nickname: "选手一" } : null),
    });
    expect(first.status).toBe("partial");
    expect(parsePkPendingComment(tailAfterClose(await fs.readFile(file, "utf-8")))).toEqual([
      "222",
    ]);

    const contentAfterFirst = await fs.readFile(file, "utf-8");
    const second = await backfillPkNicknames(file, {
      query: async () => ({ nickname: "选手二" }),
    });
    expect(second.status).toBe("resolved");
    const contentAfterSecond = await fs.readFile(file, "utf-8");
    // partial 重跑会再追加一张同名表（条目互斥、`string()` 取文档序第一个，功能正确）
    expect(contentAfterSecond).not.toContain("pk_pending");
    expect(contentAfterFirst).toContain("选手一");
    expect(contentAfterSecond).toContain("选手一");
    expect(contentAfterSecond).toContain("选手二");

    const third = await backfillPkNicknames(file, {
      query: async () => ({ nickname: "不该被调用" }),
    });
    expect(third.status).toBe("no-pending");
    expect(await fs.readFile(file, "utf-8")).toBe(contentAfterSecond);
  });

  it("一个都没查到时文件字节不变，清单留在原处", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkScore(["111"]));
    await ctrl.flush();
    const before = await fs.readFile(file, "utf-8");

    const result = await backfillPkNicknames(file, { query: async () => null });
    expect(result.status).toBe("unresolved");
    expect(await fs.readFile(file, "utf-8")).toBe(before);
  });

  it("跨场补齐：全局表只写接口值，A 场 pkb 的就地昵称原样保留", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkBattle([{ uid: "111", nick: "录制期昵称" }], "b-A"));
    ctrl.addMessage(pkScore(["111"], "b-B"));
    await ctrl.flush();

    const result = await backfillPkNicknames(file, {
      query: async () => ({ nickname: "接口昵称", avatarUri: "aweme-avatar/api-a" }),
    });
    expect(result.status).toBe("resolved");

    const content = await fs.readFile(file, "utf-8");
    // 就地节点没被改写：A 场仍显示录制期昵称（$n1 优先于 $n3）
    expect(content).toContain('nick="录制期昵称"');
    const map = content.slice(content.indexOf("<pk_users>"), content.indexOf("</pk_users>"));
    expect(map).toContain('nick="接口昵称"');
    expect(map).toContain('a="aweme-avatar/api-a"');
    expect(map).not.toContain("录制期昵称");
  });

  it("后补档案同时写入昵称与头像相对 uri（缺头像的账号不写 @a）", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkScore(["111", "222"]));
    await ctrl.flush();

    const result = await backfillPkNicknames(file, {
      query: async (uid) =>
        uid === "111"
          ? { nickname: "选手一", avatarUri: "aweme-avatar/tos-cn-avt-0015_a&b" }
          : { nickname: "选手二" },
    });
    expect(result.status).toBe("resolved");

    const content = await fs.readFile(file, "utf-8");
    const map = content.slice(content.indexOf("<pk_users>"), content.indexOf("</pk_users>"));
    // 只存相对 uri，不存带尺寸模板/签名的绝对地址；uri 里的 & 同样要转义
    expect(map).not.toContain("http");
    expect(map).toContain("&amp;");
    const parsed = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@@" }).parse(
      content,
    );
    const users = Array.isArray(parsed.i.pk_users.user)
      ? parsed.i.pk_users.user
      : [parsed.i.pk_users.user];
    const one = users.find((u) => String(u["@@uid"]) === "111");
    const two = users.find((u) => String(u["@@uid"]) === "222");
    expect(one?.["@@nick"]).toBe("选手一");
    expect(one?.["@@a"]).toBe("aweme-avatar/tos-cn-avt-0015_a&b");
    expect(two?.["@@nick"]).toBe("选手二");
    expect(two?.["@@a"]).toBeUndefined();
  });

  /** 防「清单被移除、条目却被 buildPkUserMapXml 过滤掉」的假成功 */
  it("只有头像没有昵称时不算补齐：清单保留、文件字节不变", async () => {
    const ctrl = createRecordExtraDataController(file);
    ctrl.addMessage(pkScore(["111"]));
    await ctrl.flush();
    const before = await fs.readFile(file, "utf-8");

    const result = await backfillPkNicknames(file, {
      query: async () => ({ nickname: "", avatarUri: "aweme-avatar/x" }),
    });

    expect(result.status).toBe("unresolved");
    expect(await fs.readFile(file, "utf-8")).toBe(before);
  });
});
