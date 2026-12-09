import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import crypto from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import {
  ALL_XML_SECTIONS,
  buildXmlHeader,
  createRecordExtraDataController,
  pickXmlSections,
  type XmlSection,
} from "../src/xml_stream_controller";

/**
 * 模板内容一致性的护栏（2026-11-05 统一后）。
 *
 * 三件事各自都曾有两个以上实现并存：
 * 1. 时间列：礼物/上船/SC 直接输出 `@ts` 裸值（`0`、`6822.715`），弹幕与其余表各自格式化 ⇒ 同文件两种时间格式。
 * 2. 弹幕的「出现时间 / 用户ID」由一段内联 `<script>` 后处理 ⇒ 385 B 脚本、DCL 慢 40%、链接畸形。
 * 3. 用户ID：`<a rel href="">`、`<span rel href="">`、JS 拼的畸形 `<a … "">` 三种写法，全都点不动。
 *
 * 现在的约定：**含时间的表只走 `fmtTs`；用户ID 一律纯文本 `@uid`；模板里没有内联脚本**。
 * 这些断言检查的是模板文本本身——XSLT 的运行时行为由无头浏览器对照验证，见 .workbuddy/tmp/render-compare.mjs。
 */

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function header() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "xml-tpl-"));
  tempDirs.push(tempDir);
  const savePath = path.join(tempDir, "record.xml");
  const controller = createRecordExtraDataController(savePath);
  await controller.flush();
  return fs.readFile(savePath, "utf8");
}

describe("模板内容一致性", () => {
  it("模板里没有内联 <script>", async () => {
    const xml = await header();
    expect(xml).not.toContain("<script");
  });

  it("任何表都不裸输出 @ts（必须经 fmtTs）", async () => {
    const xml = await header();
    expect(xml).not.toMatch(/<z:value-of select="@ts"\s*\/>/);
    // 反向确认：fmtTs 确实被引用（防「删了裸输出也删了模板」的空洞通过）
    expect((xml.match(/<z:call-template name="fmtTs">/g) ?? []).length).toBeGreaterThanOrEqual(7);
  });

  it("弹幕时间取 @p 首段，而不是 JS 后处理", async () => {
    const xml = await header();
    expect(xml).toContain(`<z:with-param name="ts" select="substring-before(@p,',')"/>`);
    // 旧实现留的空单元格就是脚本挂载点，出现即说明回退了
    expect(xml).not.toContain("<td></td><td></td>");
  });

  it("用户ID 列没有 a/span 包裹（无死链）", async () => {
    const xml = await header();
    expect(xml).not.toContain(`rel="nofollow`);
    expect(xml).not.toContain(`href=""`);
    expect(xml).not.toContain(`<span rel=`);
    expect(xml).not.toContain(`<z:attribute name="href">`);
  });

  it("7 张表都有时间列", async () => {
    const xml = await header();
    // 表头文案固定，逐表断言：任一张表被改成裸值或漏掉时间列都会失败
    for (const th of ["变化时间", "PK时间", "出现时间"]) {
      expect(xml).toContain(`<th>${th}</th>`);
    }
    // 出现时间 ×4（弹幕/上船/SC/礼物）+ 变化时间 ×2（在线人数/贡献榜）+ PK时间 ×1
    expect((xml.match(/<th>出现时间<\/th>/g) ?? []).length).toBe(4);
    expect((xml.match(/<th>变化时间<\/th>/g) ?? []).length).toBe(2);
    expect((xml.match(/<th>PK时间<\/th>/g) ?? []).length).toBe(1);
  });

  /**
   * 头像的第三级兜底：后补 `<pk_users>/user/@a` 只在 pkb/pkf 都缺头像时才生效。
   * 顺序错了不会报错，只会让「接口头像盖掉录制期头像」或整列不显示 —— 静默变丑。
   */
  it("pkPlayer 头像按 pkb → pkf → pk_users 三级兜底", async () => {
    const xml = await header();
    expect(xml).toContain('<z:key name="pkUserByUid" match="pk_users/user" use="@uid"/>');
    expect(xml).toContain('name="a3" select="key(\'pkUserByUid\',$uid)[1]/@a"');
    const p1 = xml.indexOf('name="p1"');
    const p2 = xml.indexOf('name="p2"');
    const a3 = xml.indexOf('name="a3"');
    expect(p1).toBeGreaterThan(-1);
    expect(p1).toBeLessThan(p2);
    expect(p2).toBeLessThan(a3);
    expect(xml).toContain('<z:when test="string($p1/@a)"><z:value-of select="$p1/@a"/>');
    expect(xml).toContain('<z:when test="string($p2/@a)"><z:value-of select="$p2/@a"/>');
    expect(xml).toContain('<z:otherwise><z:value-of select="$a3"/>');
    // API 的 uri 不带 `100x100/` 前缀，必须走 starts-with 分支才能和就地 @a 拼出同一个 URL
    expect(xml).toContain("<z:when test=\"starts-with($av,'aweme-avatar/')\">");
  });
});

/**
 * 按需裁剪：`buildXmlHeader(sections)` 的护栏。
 *
 * 模板被切成 28 个片段后，任何顺序错位、漏拼、把某段的开关接到另一个段上，都只会表现为
 * 产物体积变化或浏览器里少一张表 —— 都不报错。所以用三类断言钉住：
 * 1. 全量输出**逐字节固定**（sha256 + 字节数）—— 拼接顺序或空白动一下就会红；
 * 2. 64 种段组合下，`call-template` / `key()` / 顶层变量的引用都能在同串里找到定义；
 * 3. 每段的导航行与段落由同一个位控制（不能出现「导航有链接、点进去没段落」）。
 */
const GOLDEN_SHA = "4216670a98b303d8c347f6128b08f7155711ca6ced523ca502e84edb0712ec94";
const GOLDEN_BYTES = 21060;

/** 引用 → 声明的兜底扫描：缺一个就是 XSLT 编译期错误，浏览器整页显示错误而不是表格。 */
function assertResolvable(header: string, label: string) {
  const tpls = new Set([...header.matchAll(/<z:template name="([^"]+)"/g)].map((m) => m[1]));
  const calls = new Set([...header.matchAll(/<z:call-template name="([^"]+)"/g)].map((m) => m[1]));
  for (const c of calls) expect(tpls.has(c), `${label}: call-template "${c}" 无定义`).toBe(true);

  const keyDecls = new Set([...header.matchAll(/<z:key name="([^"]+)"/g)].map((m) => m[1]));
  const keyRefs = new Set([...header.matchAll(/key\('([^']+)'/g)].map((m) => m[1]));
  for (const k of keyRefs) expect(keyDecls.has(k), `${label}: key('${k}') 无声明`).toBe(true);

  for (const v of ["expandLimit", "hasAv", "hasGi", "hasBadges", "hasLevel", "hasClub"]) {
    expect(
      header.includes(`<z:variable name="${v}"`),
      `${label}: 变量 $${v} 引用与声明不一致`,
    ).toBe(header.includes(`$${v}`));
  }
}

function* allSubsets(): Generator<XmlSection[]> {
  const all = ALL_XML_SECTIONS;
  for (let mask = 0; mask < 1 << all.length; mask++) {
    yield all.filter((_, i) => mask & (1 << i));
  }
}

describe("buildXmlHeader 按需裁剪", () => {
  it("全量输出逐字节固定", () => {
    const all = buildXmlHeader();
    expect(buildXmlHeader([...ALL_XML_SECTIONS]).length).toBe(all.length);
    expect(Buffer.byteLength(all)).toBe(GOLDEN_BYTES);
    expect(crypto.createHash("sha256").update(all).digest("hex")).toBe(GOLDEN_SHA);
  });

  it("64 种段组合下引用都能解析", () => {
    for (const sections of allSubsets()) {
      assertResolvable(buildXmlHeader(sections), `[${sections.join(",") || "无"}]`);
    }
  });

  it("导航行与段落同生共死", () => {
    for (const section of ALL_XML_SECTIONS) {
      const on = buildXmlHeader([section]);
      const off = buildXmlHeader(ALL_XML_SECTIONS.filter((s) => s !== section));
      expect(on, `${section} 开启时应有导航链接`).toContain(`href="#${section}"`);
      expect(on, `${section} 开启时应有段落`).toContain(`<h2 id="${section}"`);
      expect(off, `${section} 关闭时不应有导航链接`).not.toContain(`href="#${section}"`);
      expect(off, `${section} 关闭时不应有段落`).not.toContain(`<h2 id="${section}"`);
    }
  });

  it("裁到只剩弹幕时仍然可用", () => {
    const min = buildXmlHeader([]);
    assertResolvable(min, "[无]");
    // 弹幕表与它的时间/ID 列必须还在
    expect(min).toContain('<h2 id="d">弹幕</h2>');
    expect(min).toContain(`substring-before(@p,',')`);
    // 徽章列的无条件 `<z:if test="$hasBadges">` 属于弹幕段，必须保留；其余段的 z:if 都要裁掉
    expect(min).toContain('<z:if test="$hasBadges">');
    expect(min).not.toContain('<z:if test="/i/');
    // 全量头部 → 只剩弹幕；这个数字是「按需裁剪」的实际收益
    expect(Buffer.byteLength(min)).toBe(4210);
  });

  it("头部以换行结尾，数据不会贴在 </RecorderXmlStyle> 后面", async () => {
    // 头部与数据是两次独立写入（首写 `header + content`，之后 `appendFile`），而
    // `XMLBuilder.build()` 的输出**开头不带换行**。少了这个 `\n`，第一条数据（真实产物里
    // 常常是 `<gift>` / `<rank>`）会贴成 `</RecorderXmlStyle><gift …>`，整份文件只有头部有缩进。
    for (const sections of [[], ALL_XML_SECTIONS]) {
      expect(buildXmlHeader(sections).endsWith("</RecorderXmlStyle>\n")).toBe(true);
    }

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "xml-nl-"));
    tempDirs.push(tempDir);
    const savePath = path.join(tempDir, "record.xml");
    const controller = createRecordExtraDataController(savePath);
    controller.addMessage({
      type: "give_gift",
      timestamp: Date.now() + 1000,
      name: "小心心",
      count: 1,
      price: 1,
      giftId: "1",
      imageUri: "webcast/x.png",
      sender: { name: "甲", uid: "111" },
    });
    await controller.flush();
    const xml = await fs.readFile(savePath, "utf8");
    expect(xml).toContain("</RecorderXmlStyle>\n<");
    // 每一行都是从标签开始（`<metadata>` 子元素带 2 空格缩进），没有被贴到上一行尾部
    expect(xml.split("\n").filter((line) => line && !/^\s*</.test(line))).toEqual([]);
  });

  it("工厂把它透传到产物头部", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "xml-tpl-"));
    tempDirs.push(tempDir);
    const savePath = path.join(tempDir, "record.xml");
    const controller = createRecordExtraDataController(savePath, ["pk"]);
    await controller.flush();
    const xml = await fs.readFile(savePath, "utf8");
    expect(xml).toContain('<h2 id="pk">PK分数</h2>');
    expect(xml).not.toContain('<h2 id="gift"');
    expect(xml).toContain('<h2 id="d">弹幕</h2>');
  });
});

describe("pickXmlSections", () => {
  it("缺省保留全部（漏传方向是安全的）", () => {
    expect(pickXmlSections({})).toEqual([...ALL_XML_SECTIONS]);
  });

  it("只有显式 false 才裁掉，顺序与 ALL_XML_SECTIONS 一致", () => {
    const got = pickXmlSections({ guard: false, sc: false, gift: false });
    expect(got).toEqual(["room", "rank", "pk"]);
    // 与构建结果对齐：裁掉的段在头部里彻底消失
    const header = buildXmlHeader(got);
    expect(header).not.toContain('id="gift"');
    expect(header).not.toContain('id="sc"');
    expect(header).not.toContain('id="guard"');
    expect(header).toContain('id="room"');
  });

  it("抖音默认配置：只剩在线人数/贡献榜/PK", () => {
    // 抖音没有 guard 与 sc 的写入路径；saveGiftDanma 默认 false
    const got = pickXmlSections({
      guard: false,
      sc: false,
      gift: false,
      room: true,
      rank: true,
      pk: true,
    });
    expect(got).toEqual(["room", "rank", "pk"]);
    // 相比全量，省掉的部分在 2 KB 以上（礼物段最大）
    expect(GOLDEN_BYTES - Buffer.byteLength(buildXmlHeader(got))).toBeGreaterThan(2000);
  });
});

/**
 * 抖音「预览数据」外观开关：关闭时生成期整块不写对应模板。
 * 变量声明、列 th/td 包裹、反查 key、具名模板必须同生共死 —— 只留引用不留声明
 * 会让 XSLT 编译期硬失败（整页报错），所以每组组合都过 assertResolvable。
 */
describe("buildXmlHeader 外观开关", () => {
  const allOn = { saveBadge: true, saveGiftIcon: true, saveGiftAvatar: true };
  const allOff = { saveBadge: false, saveGiftIcon: false, saveGiftAvatar: false };

  it("全开与缺省逐字节一致（漏传方向安全）", () => {
    const base = buildXmlHeader();
    expect(buildXmlHeader([...ALL_XML_SECTIONS], "DouYin", allOn)).toBe(base);
    expect(buildXmlHeader([...ALL_XML_SECTIONS], "DouYin", {})).toBe(base);
  });

  it("关闭时变量、列包裹、key、具名模板整块消失，表格骨架仍在", () => {
    const h = buildXmlHeader([...ALL_XML_SECTIONS], "DouYin", allOff);
    for (const v of ["hasAv", "hasGi", "hasBadges", "hasLevel", "hasClub"]) {
      expect(h).not.toContain(`<z:variable name="${v}"`);
      expect(h).not.toContain(`$${v}`);
    }
    expect(h).not.toContain('<z:if test="$hasAv">');
    expect(h).not.toContain('key name="giftAvatarByUser"');
    expect(h).not.toContain('key name="giftIconByGift"');
    expect(h).not.toContain('key name="badgeByUser"');
    expect(h).not.toContain('<z:template name="badgeImages"');
    // 裁的是列，不是段：两张表与各自的固定列必须还在
    expect(h).toContain('<h2 id="gift">礼物</h2>');
    expect(h).toContain('<h2 id="d">弹幕</h2>');
    expect(h).toContain("<th>用户名</th><th>用户ID</th><th>礼物名</th>");
    // 非抖音的 5 列模板不能被外观开关误伤
    expect(buildXmlHeader([...ALL_XML_SECTIONS], "Bilibili", allOff)).toContain(
      "<th>用户名</th><th>用户ID</th><th>礼物名</th>",
    );
  });

  it("三个开关彼此独立", () => {
    const offBadge = buildXmlHeader([...ALL_XML_SECTIONS], "DouYin", { saveBadge: false });
    expect(offBadge).not.toContain('<z:variable name="hasBadges"');
    expect(offBadge).not.toContain('key name="badgeByUser"');
    expect(offBadge).toContain('<z:variable name="hasAv"');
    expect(offBadge).toContain('<z:variable name="hasGi"');
    expect(offBadge).toContain('key name="giftAvatarByUser"');

    const offIcon = buildXmlHeader([...ALL_XML_SECTIONS], "DouYin", { saveGiftIcon: false });
    expect(offIcon).not.toContain('<z:variable name="hasGi"');
    expect(offIcon).not.toContain('key name="giftIconByGift"');
    expect(offIcon).toContain('<z:variable name="hasBadges"');
    expect(offIcon).toContain('key name="giftAvatarByUser"');

    const offAvatar = buildXmlHeader([...ALL_XML_SECTIONS], "DouYin", { saveGiftAvatar: false });
    expect(offAvatar).not.toContain('<z:variable name="hasAv"');
    expect(offAvatar).not.toContain('key name="giftAvatarByUser"');
    expect(offAvatar).toContain('<z:variable name="hasGi"');
    expect(offAvatar).toContain('key name="badgeByUser"');
  });

  it("8 种组合下引用都能解析", () => {
    for (const saveBadge of [true, false]) {
      for (const saveGiftIcon of [true, false]) {
        for (const saveGiftAvatar of [true, false]) {
          const appearance = { saveBadge, saveGiftIcon, saveGiftAvatar };
          assertResolvable(
            buildXmlHeader([...ALL_XML_SECTIONS], "DouYin", appearance),
            JSON.stringify(appearance),
          );
        }
      }
    }
  });

  it("非抖音平台不受外观开关影响", () => {
    const base = buildXmlHeader([...ALL_XML_SECTIONS], "Bilibili");
    expect(buildXmlHeader([...ALL_XML_SECTIONS], "Bilibili", allOff)).toBe(base);
  });

  it("工厂把外观开关透传到产物头部", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "xml-appearance-"));
    tempDirs.push(tempDir);
    const savePath = path.join(tempDir, "record.xml");
    const controller = createRecordExtraDataController(
      savePath,
      [...ALL_XML_SECTIONS],
      "DouYin",
      allOff,
    );
    await controller.flush();
    const xml = await fs.readFile(savePath, "utf8");
    expect(xml).not.toContain('<z:variable name="hasBadges"');
    expect(xml).not.toContain('<z:variable name="hasAv"');
    expect(xml).not.toContain('key name="badgeByUser"');
    expect(xml).toContain('<h2 id="gift">礼物</h2>');
  });

  it("三个外观开关关掉后的实际体积收益", () => {
    const on = buildXmlHeader([...ALL_XML_SECTIONS], "DouYin", allOn);
    const off = buildXmlHeader([...ALL_XML_SECTIONS], "DouYin", allOff);
    // 列包裹 + key + 具名模板 + 变量一起裁掉，收益应明显大于 1 KB
    expect(Buffer.byteLength(on) - Buffer.byteLength(off)).toBeGreaterThan(1000);
  });
});
