import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";

import { afterEach, describe, expect, it } from "vitest";

import {
  ALL_XML_SECTIONS,
  buildXmlHeader,
  createRecordExtraDataController,
} from "../src/xml_stream_controller";

/**
 * 平台列集合的护栏（2026-12-05）。
 *
 * 徽章 / 等级 / 粉丝团 / 礼物头像 / 礼物图标五列全部来自抖音字段
 * （`PublicAreaBadgeInfo`、相对 uri 的 `sender.avatar`、`imageUri`），
 * 其他平台没有对应数据 —— B站 `sender.avatar` 是绝对 URL 且无用户等级，
 * 斗鱼/虎牙只有昵称。此前无平台判据，B站产物里就留下两列恒 0 的「等级/粉丝团」
 * 与一列破图「头像」，即用户所说的「遗留抖音字段」。
 *
 * 上游（renmu123）只有一套平台无关模板，列集合为：
 * - 弹幕：用户名 / 出现时间 / 用户ID / 弹幕 / 参数
 * - 礼物：用户名 / 用户ID / 礼物名 / 礼物数量 / 出现时间
 *
 * 约定：`platform` 缺省按抖音处理（漏传方向安全），只有 `"DouYin"` 启用抖音列。
 */

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeController(platform?: string) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "xml-platform-"));
  tempDirs.push(tempDir);
  const savePath = path.join(tempDir, "record.xml");
  const controller = createRecordExtraDataController(savePath, ALL_XML_SECTIONS, platform);
  return { controller, savePath, start: controller.data.meta.recordStartTimestamp };
}

/** 解析标签上的属性（属性名按 XML 实际拼写） */
const attrsOf = (xml: string, tag: string) =>
  [...xml.matchAll(new RegExp(`<${tag}\\s([^>]*)>`, "g"))].map((m) => {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([a-zA-Z_]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
    return attrs;
  });

describe("模板列集合按平台分叉", () => {
  it("抖音（显式）与缺省输出逐字节相同 —— 抖音模板不受影响", () => {
    expect(buildXmlHeader(ALL_XML_SECTIONS, "DouYin")).toBe(buildXmlHeader());
    expect(buildXmlHeader(undefined, "DouYin")).toBe(buildXmlHeader(undefined));
  });

  it("抖音保留徽章/等级/粉丝团/头像/图标五列", () => {
    const header = buildXmlHeader(ALL_XML_SECTIONS, "DouYin");
    for (const th of ["徽章", "等级", "粉丝团", "头像", "图标"]) {
      expect(header).toContain(`<th>${th}</th>`);
    }
  });

  it("非抖音按上游 5 列，且不残留抖音专属 key/变量/模板", () => {
    for (const platform of ["Bilibili", "DouYu", "HuYa", "TikTok", "XHS"]) {
      const header = buildXmlHeader(ALL_XML_SECTIONS, platform);
      for (const th of ["徽章", "等级", "粉丝团", "头像", "图标"]) {
        expect(header, `${platform} 不应有「${th}」列`).not.toContain(`<th>${th}</th>`);
      }
      // 只删列不删声明是 XSLT 编译期硬失败；两边必须一起消失
      expect(header, platform).not.toContain("badgeImages");
      expect(header, platform).not.toContain("badgeByUser");
      expect(header, platform).not.toContain("giftIconByGift");
      expect(header, platform).not.toContain("giftAvatarByUser");
      expect(header, platform).not.toContain("$hasBadges");
      expect(header, platform).not.toContain("$hasAv");
      expect(header, platform).not.toContain("$hasGi");
      expect(header, platform).not.toContain("$hasLevel");
      expect(header, platform).not.toContain("$hasClub");
      // 灰态标记是抖音专属，非抖音模板连样式分支都不能留
      expect(header, platform).not.toContain("club_state");
      // 弹幕表 5 列 + 礼物表 5 列
      expect(header, platform).toContain(
        "<th>用户名</th><th>出现时间</th><th>用户ID</th><th>弹幕</th><th>参数</th>",
      );
      expect(header, platform).toContain(
        "<th>用户名</th><th>用户ID</th><th>礼物名</th><th>礼物数量</th><th>出现时间</th>",
      );
    }
  });

  it("非抖音下 64 种段组合的引用仍能解析", () => {
    const tpls = (h: string) =>
      new Set([...h.matchAll(/<z:template name="([^"]+)"/g)].map((m) => m[1]));
    const all = ALL_XML_SECTIONS;
    for (let mask = 0; mask < 1 << all.length; mask++) {
      const sections = all.filter((_, i) => mask & (1 << i));
      const header = buildXmlHeader(sections, "Bilibili");
      const declared = tpls(header);
      for (const c of new Set(
        [...header.matchAll(/<z:call-template name="([^"]+)"/g)].map((m) => m[1]),
      )) {
        expect(declared.has(c), `[${sections.join(",")}] 缺 ${c}`).toBe(true);
      }
      const keys = new Set([...header.matchAll(/<z:key name="([^"]+)"/g)].map((m) => m[1]));
      for (const k of new Set([...header.matchAll(/key\('([^']+)'/g)].map((m) => m[1]))) {
        expect(keys.has(k), `[${sections.join(",")}] 缺 key ${k}`).toBe(true);
      }
    }
  });
});

describe("非抖音产物不写抖音专属属性", () => {
  it("B站弹幕/礼物只留上游属性集", async () => {
    const { controller, savePath, start } = await makeController("Bilibili");
    controller.addMessage({
      type: "comment",
      timestamp: start + 1000,
      text: "hi",
      sender: {
        uid: "190127486",
        name: "甲",
        avatar: "https://i2.hdslb.com/bfs/face/x.webp",
        // B站没有这两个字段；即便上游塞进来也不该落到非抖音产物里
        extra: { level: "25", clubLevel: "11" },
      },
    });
    controller.addMessage({
      type: "give_gift",
      timestamp: start + 2000,
      name: "粉丝团灯牌",
      count: 1,
      price: 1,
      giftId: "1",
      imageUri: "webcast/x.png",
      sender: { uid: "65726600", name: "乙", avatar: "https://i2.hdslb.com/bfs/face/y.webp" },
    });
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    const [d] = attrsOf(xml, "d");
    expect(Object.keys(d).sort()).toEqual(["p", "timestamp", "uid", "user"]);
    const [gift] = attrsOf(xml, "gift");
    expect(Object.keys(gift).sort()).toEqual([
      "giftcount",
      "giftname",
      "price",
      "timestamp",
      "ts",
      "uid",
      "user",
    ]);
  });

  it("抖音仍写等级/粉丝团/头像/图标/徽章", async () => {
    const { controller, savePath, start } = await makeController("DouYin");
    controller.addMessage({
      type: "comment",
      timestamp: start + 1000,
      text: "hi",
      sender: {
        uid: "1",
        name: "甲",
        extra: { level: "25", clubLevel: "11", badgeUris: "6=webcast/a.png" },
      },
    });
    // 灰态粉丝团（写法 B）：等级照写，另附 `club_state="gray"` 供模板置灰
    controller.addMessage({
      type: "comment",
      timestamp: start + 1500,
      text: "灰",
      sender: {
        uid: "2",
        name: "乙",
        extra: { level: "14", clubLevel: "3", clubState: "gray" },
      },
    });
    controller.addMessage({
      type: "give_gift",
      timestamp: start + 2000,
      name: "小心心",
      count: 1,
      price: 1,
      giftId: "1",
      imageUri: "webcast/x.png",
      sender: {
        uid: "1",
        name: "甲",
        avatar: "webcast/y.png",
        // 礼物侧同样支持灰态：与弹幕共用属性写入路径
        extra: { level: "25", clubLevel: "11", clubState: "gray" },
      },
    });
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    const [d, grayD] = attrsOf(xml, "d");
    expect(d.level).toBe("25");
    expect(d.club_level).toBe("11");
    expect(d.badges).toBe("6=webcast/a.png");
    // 公开粉丝团不写 club_state：缺省即公开
    expect(d).not.toHaveProperty("club_state");
    // 灰态：等级照写（写法 B），另带 club_state 供模板置灰
    expect(grayD.level).toBe("14");
    expect(grayD.club_level).toBe("3");
    expect(grayD.club_state).toBe("gray");
    const [gift] = attrsOf(xml, "gift");
    expect(gift.level).toBe("25");
    expect(gift.club_level).toBe("11");
    expect(gift.club_state).toBe("gray");
    expect(gift.a).toBe("webcast/y.png");
    expect(gift.icon).toBe("webcast/x.png");
    expect(gift.giftid).toBe("1");
  });
});

describe("saveBadge 关闭后的产物（采集层返回空 extra）", () => {
  it("抖音也不写等级/粉丝团/徽章，两列随 $hasLevel/$hasClub 消失", async () => {
    const { controller, savePath, start } = await makeController("DouYin");
    // `pickBadgeAssets(info, { saveBadge: false })` 的返回值就是这个空对象
    controller.addMessage({
      type: "comment",
      timestamp: start + 1000,
      text: "hi",
      sender: { uid: "1", name: "甲", extra: {} },
    });
    controller.addMessage({
      type: "give_gift",
      timestamp: start + 2000,
      name: "小心心",
      count: 1,
      price: 1,
      giftId: "1",
      imageUri: "webcast/x.png",
      sender: { uid: "1", name: "甲", avatar: "webcast/y.png", extra: {} },
    });
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    const [d] = attrsOf(xml, "d");
    // ⛔ 曾经这里有 `?? "0"` 兜底，关掉开关会写出一排 level="0"；空属性集才是正确形态
    for (const key of ["level", "club_level", "badges", "starGuard"]) {
      expect(d, `<d> 不应有 ${key}`).not.toHaveProperty(key);
    }
    const [gift] = attrsOf(xml, "gift");
    for (const key of ["level", "club_level", "badges", "starGuard"]) {
      expect(gift, `<gift> 不应有 ${key}`).not.toHaveProperty(key);
    }
    // 头像与图标开关没动，仍应保留
    expect(gift.a).toBe("webcast/y.png");
    expect(gift.icon).toBe("webcast/x.png");
  });

  it("等级属性缺失时，无徽章用户不再出现 0 占位", async () => {
    const { controller, savePath, start } = await makeController("DouYin");
    // 一条有等级、一条没有（平台没下发键 6）：后者不该被兜底成 "0"
    controller.addMessage({
      type: "comment",
      timestamp: start + 1000,
      text: "有等级",
      sender: { uid: "1", name: "甲", extra: { level: "25" } },
    });
    controller.addMessage({
      type: "comment",
      timestamp: start + 2000,
      text: "无等级",
      sender: { uid: "2", name: "乙", extra: {} },
    });
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    const ds = attrsOf(xml, "d");
    expect(ds[0].level).toBe("25");
    expect(ds[1]).not.toHaveProperty("level");
  });
});
