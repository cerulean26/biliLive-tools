import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";

import { XMLValidator } from "fast-xml-parser";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildXmlHeader, createRecordExtraDataController } from "../src/xml_stream_controller";

/**
 * 弹幕徽章首见内联的护栏。
 *
 * `pick` 白名单漏掉 `"@@badges"` / `"@@starGuard"` 时属性会**静默消失**；
 * 首见判定退回单键或 key() 退回单键时，XSL 查不到地址，预览徽章列静默变空。
 * 这些失效都不会报错，因此直接用产物 XML 断言。
 */

const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeController() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "xml-badges-"));
  tempDirs.push(tempDir);
  const savePath = path.join(tempDir, "record.xml");
  const controller = createRecordExtraDataController(savePath);
  return { controller, savePath, start: controller.data.meta.recordStartTimestamp };
}

const BADGES = "1=webcast/webcast_admin_badge.png|6=webcast/new_user_grade_level_v1_25.png";

function comment(opts: {
  uid: string;
  name: string;
  text: string;
  timestamp: number;
  badgeUris?: string;
  starGuardName?: string;
  level?: string;
  clubLevel?: string;
}) {
  return {
    type: "comment" as const,
    timestamp: opts.timestamp,
    text: opts.text,
    sender: {
      uid: opts.uid,
      name: opts.name,
      extra: {
        level: opts.level ?? "25",
        clubLevel: opts.clubLevel ?? "11",
        ...(opts.badgeUris ? { badgeUris: opts.badgeUris } : {}),
        ...(opts.starGuardName ? { starGuardName: opts.starGuardName } : {}),
      },
    },
  };
}

function gift(opts: {
  uid: string;
  name: string;
  timestamp: number;
  badgeUris?: string;
  starGuardName?: string;
  level?: string;
  clubLevel?: string;
}) {
  return {
    type: "give_gift" as const,
    timestamp: opts.timestamp,
    name: "棒棒糖",
    count: 1,
    price: 1,
    color: "#ffffff",
    giftId: "1",
    sender: {
      uid: opts.uid,
      name: opts.name,
      extra: {
        level: opts.level ?? "25",
        clubLevel: opts.clubLevel ?? "11",
        ...(opts.badgeUris ? { badgeUris: opts.badgeUris } : {}),
        ...(opts.starGuardName ? { starGuardName: opts.starGuardName } : {}),
      },
    },
  };
}

/** 解析所有 `<d>` 行的属性（属性名按 XML 实际拼写） */
const danmaRows = (xml: string) =>
  [...xml.matchAll(/<d\s([^>]*)>/g)].map((m) => {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([a-zA-Z_]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
    return attrs;
  });

/** 解析所有 `<gift>` 行的属性 */
const giftRows = (xml: string) =>
  [...xml.matchAll(/<gift\s([^>]*)>/g)].map((m) => {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([a-zA-Z_]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
    return attrs;
  });

describe("弹幕徽章首见内联", () => {
  it("同一 (uid,昵称) 的多条弹幕只有第一条带 badges/starGuard", async () => {
    const { controller, savePath, start } = await makeController();
    for (let i = 0; i < 4; i++) {
      controller.addMessage(
        comment({
          uid: "1001",
          name: "甲",
          text: `第${i}条`,
          timestamp: start + i * 1000,
          badgeUris: BADGES,
          starGuardName: "只嘟儿",
        }),
      );
    }
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    const rows = danmaRows(xml);
    expect(rows).toHaveLength(4);
    expect(rows.filter((r) => r.badges)).toHaveLength(1);
    expect(rows.filter((r) => r.starGuard)).toHaveLength(1);
    expect(rows[0].badges).toBe(BADGES);
    expect(rows[0].starGuard).toBe("只嘟儿");
    // 属性顺序由 pick 白名单决定：starGuard 必须紧邻 club_level 之后、排在 badges 之前。
    const firstD = xml.match(/<d\s[^>]*>/)?.[0] ?? "";
    expect(firstD.indexOf("club_level=")).toBeLessThan(firstD.indexOf("starGuard="));
    expect(firstD.indexOf("starGuard=")).toBeLessThan(firstD.indexOf("badges="));
    // 等级与粉丝团等级仍在每条弹幕上（不影响原有列）
    expect(rows.every((r) => r.level === "25" && r.club_level === "11")).toBe(true);
  });

  it("匿名 uid 下不同昵称各写一次，不串徽章", async () => {
    const { controller, savePath, start } = await makeController();
    const others = [
      { uid: "111111", name: "神秘人A", badges: "6=webcast/a.png" },
      { uid: "111111", name: "神秘人B", badges: "6=webcast/b.png" },
      { uid: "111111", name: "神秘人A", badges: "6=webcast/a.png" },
    ];
    others.forEach((o, i) =>
      controller.addMessage(
        comment({
          uid: o.uid,
          name: o.name,
          text: `t${i}`,
          timestamp: start + i * 1000,
          badgeUris: o.badges,
        }),
      ),
    );
    await controller.flush();

    const rows = danmaRows(await fs.readFile(savePath, "utf8"));
    const withBadges = rows.filter((r) => r.badges);
    expect(withBadges).toHaveLength(2);
    expect(withBadges.map((r) => r.badges)).toEqual(["6=webcast/a.png", "6=webcast/b.png"]);
  });

  it("首条弹幕无徽章、后续有徽章时写在首条带徽章的弹幕上", async () => {
    const { controller, savePath, start } = await makeController();
    controller.addMessage(comment({ uid: "1", name: "甲", text: "无徽章", timestamp: start }));
    controller.addMessage(
      comment({ uid: "1", name: "甲", text: "有徽章", timestamp: start + 1000, badgeUris: BADGES }),
    );
    controller.addMessage(
      comment({ uid: "1", name: "甲", text: "再来", timestamp: start + 2000, badgeUris: BADGES }),
    );
    await controller.flush();

    const rows = danmaRows(await fs.readFile(savePath, "utf8"));
    expect(rows[0].badges).toBeUndefined();
    expect(rows[1].badges).toBe(BADGES);
    expect(rows[2].badges).toBeUndefined();
  });

  it("无徽章录制时不产生属性，XSL 判据仍在", async () => {
    const { controller, savePath, start } = await makeController();
    controller.addMessage(comment({ uid: "1", name: "甲", text: "hi", timestamp: start }));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(danmaRows(xml).some((r) => r.badges)).toBe(false);
    expect(xml).toContain('<z:key name="badgeByUser"');
    expect(xml).toContain('<z:variable name="hasBadges"');
    expect(xml).toContain('<z:template name="badgeImages"');
    expect(xml).toContain("<th>徽章</th>");
  });

  it("产出是合法 XML", async () => {
    const { controller, savePath, start } = await makeController();
    controller.addMessage(
      comment({
        uid: "1",
        name: "甲",
        text: "a & b",
        timestamp: start,
        badgeUris: BADGES,
        starGuardName: "只嘟儿",
      }),
    );
    await controller.flush();

    const result = XMLValidator.validate(await fs.readFile(savePath, "utf8"));
    expect(result).toBe(true);
  });

  it("礼物首见内联 badges/starGuard，属性紧邻 club_level", async () => {
    const { controller, savePath, start } = await makeController();
    for (let i = 0; i < 3; i++) {
      controller.addMessage(
        gift({
          uid: "2001",
          name: "乙",
          timestamp: start + i * 1000,
          badgeUris: BADGES,
          starGuardName: "只嘟儿",
        }),
      );
    }
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    const rows = giftRows(xml);
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.badges)).toHaveLength(1);
    expect(rows.filter((r) => r.starGuard)).toHaveLength(1);
    expect(rows[0].badges).toBe(BADGES);
    expect(rows[0].starGuard).toBe("只嘟儿");
    const firstGift = xml.match(/<gift\s[^>]*>/)?.[0] ?? "";
    expect(firstGift.indexOf("club_level=")).toBeLessThan(firstGift.indexOf("starGuard="));
    expect(firstGift.indexOf("starGuard=")).toBeLessThan(firstGift.indexOf("badges="));
    expect(XMLValidator.validate(xml)).toBe(true);
  });

  it("同一 (uid,昵称) 的礼物与弹幕共享首见，只写一次徽章", async () => {
    const { controller, savePath, start } = await makeController();
    controller.addMessage(gift({ uid: "3001", name: "丙", timestamp: start, badgeUris: BADGES }));
    controller.addMessage(
      comment({
        uid: "3001",
        name: "丙",
        text: "hi",
        timestamp: start + 1000,
        badgeUris: BADGES,
      }),
    );
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    // 批内按先映射的弹幕写；礼物表通过共享的 badgeByUser 反查同一节点。
    expect(danmaRows(xml).filter((r) => r.badges)).toHaveLength(1);
    expect(giftRows(xml).filter((r) => r.badges)).toHaveLength(0);
    expect(XMLValidator.validate(xml)).toBe(true);
  });

  it("只有礼物的用户仍能内联徽章", async () => {
    const { controller, savePath, start } = await makeController();
    controller.addMessage(
      gift({
        uid: "4001",
        name: "丁",
        timestamp: start,
        badgeUris: BADGES,
        level: "0",
        clubLevel: "0",
      }),
    );
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(giftRows(xml)[0].badges).toBe(BADGES);
    expect(giftRows(xml)[0].level).toBe("0");
    expect(giftRows(xml)[0].club_level).toBe("0");
  });
});

describe("XSL 徽章模板的同生共死", () => {
  it("key 定义、查询与变量在所有段组合下都成对出现", () => {
    for (const sections of [[], ["gift"], ["pk"], ["rank"]] as const) {
      const header = buildXmlHeader([...sections] as never);
      expect(header).toContain(
        '<z:key name="badgeByUser" match="d[@badges] | gift[@badges]" use="concat(@uid,\'|\',@user)"/>',
      );
      expect(header).toContain("key('badgeByUser',concat(@uid,'|',@user))");
      expect(header).toContain('<z:variable name="hasBadges"');
      expect(header).toContain("$hasBadges");
      expect(header).toContain('<z:template name="badgeImages"');
      expect(header).toContain('<z:call-template name="badgeImages"');
    }
  });

  it("徽章列 th 与 td 共用同一判据，避免整行错位", () => {
    const header = buildXmlHeader();
    expect(header).toContain('<z:if test="$hasBadges"><th>徽章</th></z:if>');
    expect(header).toContain('<z:if test="$hasBadges"><td><z:variable name="bgFirst"');
  });

  it("礼物表与弹幕表同有徽章列，且共用 badgeByUser", () => {
    const header = buildXmlHeader(["gift"] as never);
    expect((header.match(/<th>徽章<\/th>/g) ?? []).length).toBe(2);
    expect((header.match(/key\('badgeByUser'/g) ?? []).length).toBe(2);
    expect(header).toContain(
      '<z:variable name="hasBadges" select="count(/i/d[@badges] | /i/gift[@badges]) &gt; 0"/>',
    );
  });

  it("星守护名字只作键 12 徽章的 title 悬浮，不再叠加白字", () => {
    const header = buildXmlHeader();
    expect(header).toContain("<z:when test=\"$bk='12' and string($starGuard)\">");
    // 取 badgeImages 模板内的两个分支：title 只能在键 12 分支，不能挂到其它徽章上
    const tplStart = header.indexOf('<z:template name="badgeImages">');
    const badgeTpl = header.slice(tplStart, header.indexOf("</z:template>", tplStart));
    const whenBranch = badgeTpl.slice(
      badgeTpl.indexOf(`<z:when test="$bk='12' and string($starGuard)">`),
      badgeTpl.indexOf("</z:when>"),
    );
    const otherwiseBranch = badgeTpl.slice(
      badgeTpl.indexOf("<z:otherwise>"),
      badgeTpl.indexOf("</z:otherwise>"),
    );
    expect(whenBranch).toContain('title="{$starGuard}"');
    expect(otherwiseBranch).not.toContain("title=");
    // 旧的叠加白字方案彻底移除：relative 容器 / absolute 定位 / 12px 白字都不得残留
    expect(badgeTpl).not.toContain("position:absolute;left:60%");
    expect(badgeTpl).not.toContain("font-size:12px;white-space:nowrap");
    expect(badgeTpl).not.toContain("color:#FFFFFF;font-size:12px");
    expect(header).toContain('<z:if test="string($bgFirst/@badges)">');
  });
});
