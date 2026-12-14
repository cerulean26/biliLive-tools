import * as fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";

import { XMLValidator } from "fast-xml-parser";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createRecordExtraDataController } from "../src/xml_stream_controller";

/**
 * 贡献榜写入 XML 的护栏 —— 测试 `src/xml_stream_controller.ts` 的真实实现。
 *
 * 核心契约（都由实测数据驱动，而不是想象）：
 * 1. 服务端把这条消息当**状态广播**：30 秒收到 21 条，其中只有 3 个 msgId 且内容逐字相同
 *    ⇒ 必须去重，否则一次半小时录制能塞进上千个一模一样的节点。
 * 2. 键是**保序**的 `(uid, 昵称, 头像框)` 序列：排序后「名次互换」会与「没变」算成同一个键而被吃掉；
 *    只用 uid 时「两个匿名成员互换」也会被吃掉（匿名占位 uid `111111` 被多个身份共用）。
 *    头像框必须进键，否则「首条无框、后续才有框」会被去重吃掉。
 *    金额已从数据源与 XSL 中移除：切到字段 2（`ranks`）后不再写 `score`，旧 XML 也不显示。
 * 3. 去重状态必须**跨批持久**（`lastRank`），否则每次 flush 都会重写当前榜。
 *
 * ⚠️ `flush()` 是**收尾**（置 `hasCompleted`、清定时器），调用后 `addMessage` 全部被丢弃。
 * 所以跨批次场景一律用假定时器推进 10 秒周期，不能靠连调 `flush()` ——
 * 那样第二轮消息根本没进 pendingMessages，断言会**真空通过**。
 */
const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  restoreWrites();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/**
 * 劫持 `fs.promises` 的写入方法，把真实 I/O 的 promise 收起来。
 *
 * 为什么必须这么做：`writeToFile` 由 `setInterval` 触发且**不被 await**，而假定时器只推进时间、
 * 不等真实磁盘 I/O 完成。若靠「等几轮 setImmediate」来同步，断言会读到**上一次**的文件内容 ——
 * 实测就踩过：第三批已 append 83 B，读文件却还是旧内容，于是把「写对了」误判成「没写」。
 */
const realFsPromises = fsSync.promises as unknown as Record<string, unknown>;
let pendingWrites: Promise<unknown>[] = [];
const origAppendFile = realFsPromises.appendFile;
const origWriteFile = realFsPromises.writeFile;

function patchWrites() {
  const wrap =
    (orig: unknown) =>
    (...args: unknown[]) => {
      const p = (orig as (...a: unknown[]) => Promise<unknown>)(...args);
      pendingWrites.push(p);
      return p;
    };
  realFsPromises.appendFile = wrap(origAppendFile);
  realFsPromises.writeFile = wrap(origWriteFile);
}

function restoreWrites() {
  realFsPromises.appendFile = origAppendFile;
  realFsPromises.writeFile = origWriteFile;
}

async function makeController() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "xml-rank-"));
  tempDirs.push(tempDir);
  const savePath = path.join(tempDir, "record.xml");
  const controller = createRecordExtraDataController(savePath);
  return { controller, savePath, start: controller.data.meta.recordStartTimestamp };
}

/** 推进一个 10 秒写入周期，并**等它真正落盘**（含 await 之后的 `lastRank` 赋值） */
async function tick() {
  await vi.advanceTimersByTimeAsync(10_000);
  const writes = pendingWrites;
  pendingWrites = [];
  await Promise.all(writes);
  // writeToFile 在 await 之后才写 lastRank / 合并首见表，这里把那段微任务放完
  await Promise.resolve();
  await Promise.resolve();
}

const A = { uid: "97814778350", nick: "米大王", avatarUri: "100x100/aweme-avatar/a" };
const B = { uid: "7630365130980066353", nick: "神秘人•S", avatarUri: "100x100/aweme-avatar/b" };
const C = { uid: "432566925526460", nick: "黎嗲域" };
const D = { uid: "999999999999999", nick: "新面孔", avatarUri: "100x100/aweme-avatar/d" };
/** 匿名占位 uid：实测同一份录制里 3 个互不相干的身份共用它（见 avatarKey 的注释） */
const ANON_UID = "111111";
const N1 = { uid: ANON_UID, nick: "dou7702128", avatarUri: "100x100/aweme-avatar/n1" };
const N2 = { uid: ANON_UID, nick: "神秘人397543", avatarUri: "100x100/aweme-avatar/n2" };
const N3 = { uid: ANON_UID, nick: "dou1669765" };

/** `<u>` 上可选的头像框：字段 2 的 `Border.icon.uri`，缺值时不写属性 */
type RankUser = typeof A & { frameUri?: string };
function rank(users: RankUser[], timestamp: number) {
  return { type: "room_rank" as const, timestamp, users };
}

/** `<rank ` 带空格，不会误命中历史 `<rank_users>` */
const countRank = (xml: string) => (xml.match(/<rank /g) ?? []).length;
const countU = (xml: string) => (xml.match(/<u /g) ?? []).length;

/** 解析 `<rank>/<u>` 上内联的头像行。 */
const rankAvatarRows = (xml: string) =>
  [...xml.matchAll(/<u\s([^>]*)>/g)]
    .map((m) => {
      const attrs: Record<string, string> = {};
      for (const a of m[1].matchAll(/([a-z_]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
      return attrs;
    })
    .filter((attrs) => attrs.a);

/** 解析每个 `<rank>` 节点下的 uid 序列（保序） */
const rankSeqs = (xml: string) =>
  [...xml.matchAll(/<rank\s[^>]*>([\s\S]*?)<\/rank>/g)].map((m) =>
    [...m[1].matchAll(/<u\s+uid="([^"]*)"/g)].map((x) => x[1]),
  );

/** 解析每个 `<rank>` 节点下的昵称序列（保序）—— 昵称取自 `<u>` 自身，不查表 */
const rankNicks = (xml: string) =>
  [...xml.matchAll(/<rank\s[^>]*>([\s\S]*?)<\/rank>/g)].map((m) =>
    [...m[1].matchAll(/<u\s+[^>]*?nick="([^"]*)"/g)].map((x) => x[1]),
  );

/** 解析每个 `<rank>` 节点下的 score 序列（保序）；`<u>` 没有 score 属性时给空串 */
const rankScores = (xml: string) =>
  [...xml.matchAll(/<rank\s[^>]*>([\s\S]*?)<\/rank>/g)].map((m) =>
    [...m[1].matchAll(/<u\s[^>]*>/g)].map((x) => /score="([^"]*)"/.exec(x[0])?.[1] ?? ""),
  );

describe("贡献榜：只记变化（键是保序的 (uid, 昵称) 序列）", () => {
  it("同一条快照重推 21 次，只写出 1 个 <rank>（对应真实产物 21 行 = 1 个状态）", async () => {
    const { controller, savePath, start } = await makeController();

    // 实测：30 秒收到 21 条，只有 3 个 msgId，且这三个 payload 逐字相同
    for (let i = 0; i < 21; i++) {
      controller.addMessage(rank([A, B, C], start + i * 1400));
    }
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(countRank(xml)).toBe(1);
    expect(countU(xml)).toBe(3);
    expect(rankSeqs(xml)).toEqual([[A.uid, B.uid, C.uid]]);
    // 首见头像只写一次，21 次重推不该重复内联；C 没有头像，因此只有 A/B 两行
    expect(rankAvatarRows(xml)).toHaveLength(2);
  });

  it("名次互换要写出新节点（把键排序的实现会在这一条上失败）", async () => {
    const { controller, savePath, start } = await makeController();

    controller.addMessage(rank([A, B, C], start + 1000));
    // 同一批人、只有顺序变了 —— 键若排序过，这里会被判成「没变」
    controller.addMessage(rank([B, A, C], start + 2000));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(countRank(xml)).toBe(2);
    expect(rankSeqs(xml)).toEqual([
      [A.uid, B.uid, C.uid],
      [B.uid, A.uid, C.uid],
    ]);
  });

  it("人相同、名次整体轮转（不是两两互换）也要写出新节点", async () => {
    // 「互换」这个词容易让人以为只有两两对调才算变化。实际规则是保序序列任一位置
    // 不同就写 —— 整体轮转、单向升降都在内，这条用例把轮转单独钉住。
    const { controller, savePath, start } = await makeController();

    controller.addMessage(rank([A, B, C], start + 1000));
    controller.addMessage(rank([B, C, A], start + 2000));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(countRank(xml)).toBe(2);
    expect(rankSeqs(xml)).toEqual([
      [A.uid, B.uid, C.uid],
      [B.uid, C.uid, A.uid],
    ]);
  });

  it("换人要写出新节点，并只为首见的新面孔内联一次头像", async () => {
    const { controller, savePath, start } = await makeController();

    controller.addMessage(rank([A, B, C], start + 1000));
    controller.addMessage(rank([A, B, D], start + 2000));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(countRank(xml)).toBe(2);
    // A/B 已写过头像，只有 D 是新的；C 始终没有头像
    expect(
      rankAvatarRows(xml)
        .map((r) => r.uid)
        .sort(),
    ).toEqual([A.uid, B.uid, D.uid].sort());
    expect(xml).toContain(`uid="${D.uid}"`);
    expect(xml).toContain(`nick="${D.nick}"`);
  });

  it("同一批内重复出现的 uid 只内联一次头像", async () => {
    const { controller, savePath, start } = await makeController();

    // 两条不同快照但都在同一批里，A/B/C 各出现两次
    controller.addMessage(rank([A, B, C], start + 1000));
    controller.addMessage(rank([B, C, A], start + 2000));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(countRank(xml)).toBe(2);
    expect(rankAvatarRows(xml)).toHaveLength(2);
  });

  it("同一 uid 改名 ⇒ 新节点直接写新昵称，历史节点仍显示当时的昵称", async () => {
    const { controller, savePath, start } = await makeController();
    const renamed = { ...C, nick: "黎嗲域（改名后）" };

    controller.addMessage(rank([A, B, C], start + 1000));
    // 名次变了 ⇒ 写第二个节点；昵称也变了 ⇒ 新节点直接显示新昵称，不查旧定义
    controller.addMessage(rank([A, renamed, B], start + 2000));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(rankAvatarRows(xml)).toHaveLength(2);
    // 每行显示「该次快照里他叫什么」，而不是被首见值锁死
    expect(rankNicks(xml)).toEqual([
      [A.nick, B.nick, C.nick],
      [A.nick, renamed.nick, B.nick],
    ]);
  });
});

describe("贡献榜：匿名占位 uid `111111` 被多个身份共用", () => {
  it("同一快照里两个匿名成员各内联一次头像（只按 uid 去重会串成同一个人）", async () => {
    const { controller, savePath, start } = await makeController();

    controller.addMessage(rank([A, N1, N2], start + 1000));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    // A + 两个匿名身份，各写一次头像；若键只有 uid，这里会是 2
    expect(rankAvatarRows(xml)).toHaveLength(3);
    expect(rankAvatarRows(xml)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ uid: ANON_UID, nick: N1.nick, a: N1.avatarUri }),
        expect.objectContaining({ uid: ANON_UID, nick: N2.nick, a: N2.avatarUri }),
      ]),
    );
    // `<u>` 上必须带昵称，否则 XSL 的 concat 键拼不出来
    expect(rankNicks(xml)[0]).toContain(N1.nick);
  });

  it("两个匿名成员互换名次要写出新节点（键只含 uid 时这次变化会被吞掉）", async () => {
    const { controller, savePath, start } = await makeController();

    controller.addMessage(rank([A, N1, N2], start + 1000));
    // 三个人、uid 序列都是「A,111111,111111」—— 只看 uid 的键完全一样
    controller.addMessage(rank([A, N2, N1], start + 2000));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(countRank(xml)).toBe(2);
    expect(rankNicks(xml)).toEqual([
      [A.nick, N1.nick, N2.nick],
      [A.nick, N2.nick, N1.nick],
    ]);
  });

  it("匿名成员先上榜后被同名者顶替（同 uid 同昵称）视为没变", async () => {
    const { controller, savePath, start } = await makeController();

    controller.addMessage(rank([A, N3, N1], start + 1000));
    // 同一组 (uid, 昵称)，只有内部重推 —— 不应写第二个节点
    controller.addMessage(rank([A, N3, N1], start + 2400));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(countRank(xml)).toBe(1);
    expect(rankAvatarRows(xml)).toHaveLength(2);
  });
});

describe("贡献榜：跨批去重与空榜", () => {
  it("去重状态跨批持久：三批「相同/相同/互换」只产出 2 个节点", async () => {
    vi.useFakeTimers();
    patchWrites();
    const { controller, savePath, start } = await makeController();

    controller.addMessage(rank([A, B, C], start + 1000));
    await tick();
    // 同内容重推：若 `lastRank` 没跨批保留，这里会写出第 2 个节点
    controller.addMessage(rank([A, B, C], start + 11_000));
    await tick();
    // 名次互换：必须写
    controller.addMessage(rank([B, A, C], start + 21_000));
    await tick();

    const xml = await fs.readFile(savePath, "utf8");
    expect(countRank(xml)).toBe(2);
    expect(rankSeqs(xml)).toEqual([
      [A.uid, B.uid, C.uid],
      [B.uid, A.uid, C.uid],
    ]);
  });

  it("没有任何贡献榜消息时不写节点（老产物 / 未开启时不留空表）", async () => {
    const { controller, savePath, start } = await makeController();

    controller.addMessage({
      type: "comment",
      timestamp: start + 1000,
      text: "hi",
      sender: { uid: "1", name: "u" },
    });
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(countRank(xml)).toBe(0);
    expect(xml).not.toMatch(/<rank_users>/);
  });
});

describe("贡献榜：产物结构", () => {
  it("写入后仍是合法 XML", async () => {
    const { controller, savePath, start } = await makeController();

    controller.addMessage(rank([A, B, C], start + 1000));
    controller.addMessage(rank([B, A, C], start + 2000));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(XMLValidator.validate(xml)).toBe(true);
  });

  it("rank 用相对 ts（相对录制开始），不是绝对时间戳", async () => {
    const { controller, savePath, start } = await makeController();

    controller.addMessage(rank([A, B, C], start + 2000));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(xml).toMatch(/<rank ts="2(\.0+)?"/);
  });

  it("缺头像的成员照样有名次（头像列整体按 $hasRankUser 条件渲染）", async () => {
    const { controller, savePath, start } = await makeController();

    // C 没有 avatarUri
    controller.addMessage(rank([A, B, C], start + 1000));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(rankSeqs(xml)).toEqual([[A.uid, B.uid, C.uid]]);
    // C 那一行只写 uid + nick，不写空 a=""
    expect(xml).not.toMatch(/<u uid="432566925526460"[^>]*a=""/);
  });
});

describe("贡献榜：头像框（字段 2 的 Border.icon.uri）", () => {
  it('`<u>` 上写出 frame；缺值时整个属性省掉（不写 frame=""）', async () => {
    const { controller, savePath, start } = await makeController();

    controller.addMessage(rank([{ ...A, frameUri: "webcast/frame.png" }, B, C], start + 1000));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(rankAvatarRows(xml)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          uid: A.uid,
          nick: A.nick,
          frame: "webcast/frame.png",
          a: A.avatarUri,
        }),
      ]),
    );
    expect(xml).toContain(`uid="${B.uid}" nick="${B.nick}"`);
    expect(xml).not.toContain('frame=""');
    // 金额已彻底移除
    expect(xml).not.toContain("score=");
  });

  it("头像框与头像各自首见：首条无框、后续有框也要写 frame", async () => {
    const { controller, savePath, start } = await makeController();

    controller.addMessage(rank([A, B, C], start + 1000));
    controller.addMessage(rank([{ ...A, frameUri: "webcast/frame.png" }, B, C], start + 3000));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(countRank(xml)).toBe(2);
    expect(xml.match(/frame="webcast\/frame\.png"/g)).toHaveLength(1);
    // 头像仍只在首条写一次
    expect(xml.match(/a="100x100\/aweme-avatar\/a"/g)).toHaveLength(1);
  });

  it("同内容重推不写新节点（同内容重推仍被吃光）", async () => {
    const { controller, savePath, start } = await makeController();

    controller.addMessage(rank([A, B, C], start + 1000));
    controller.addMessage(rank([A, B, C], start + 2400));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    expect(countRank(xml)).toBe(1);
  });
});

describe("贡献榜：XSL 模板接线", () => {
  it("模板里有 key / 变量 / 分区锚点，缺一个就渲染不出榜单", async () => {
    const { controller, savePath, start } = await makeController();

    controller.addMessage(rank([A, B, C], start + 1000));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    // key：用 `(uid, 昵称)` 复合键把首见 `<u>` 上的头像反查出来（匿名 uid 共用的前提）
    expect(xml).toContain(
      `name="rankAvatarByUser" match="rank/u[@a or @frame]" use="concat(@uid,'|',@nick)"`,
    );
    expect(xml.match(/key\('rankAvatarByUser',concat\(\$uid,'\|',\$nick\)\)/g) ?? []).toHaveLength(
      1,
    );
    expect(xml).not.toContain(`key('rankAvatarByUser',@uid)`);
    // 昵称模板不再查表：`<u>` 自身没写昵称时才回退 uid
    const rankNick = xml.match(/<z:template name="rankNick">[\s\S]*?<\/z:template>/)?.[0] ?? "";
    expect(rankNick).not.toContain("key(");
    expect(rankNick).toContain('<z:value-of select="$nick"/>');
    expect(rankNick).toContain('<z:value-of select="$uid"/>');
    // `<u>` 必须自带昵称，否则 XSL 的 concat 拼不出头像键
    expect(xml).toMatch(/<u uid="[^"]+" nick="[^"]*"/);
    // 查表与时间格式化都收进命名模板，调用点不再自己拼键（原先 3 处拼键的位置降到 2 处且形状统一）
    for (const t of ["rankAvatar", "rankNick", "fmtTs"]) {
      expect(xml).toContain(`<z:template name="${t}">`);
    }
    // 分区与汇总表入口（2026-11-05 起有真实贡献值，文案回到「贡献榜」）
    expect(xml).toContain(`<h2 id="rank">贡献榜</h2>`);
    expect(xml).toContain(`<a href="#rank">贡献榜</a>`);
    // 与在线人数区块共用同一套壳：变化明细 + 按规模自适应展开（阈值只有 expandLimit 一处）
    expect(xml).toContain("<summary>变化明细（");
    expect(xml).toContain('test="count(/i/rank) &lt;= $expandLimit"');
    expect(xml).toContain('<z:variable name="expandLimit" select="50"/>');
    // 原来的 <p> 说明已并入 summary（「末行即当前榜」的提示不能丢）
    expect(xml).not.toContain("最后一行即当前榜");
    expect(xml).toContain("末行即当前榜");
    // 措辞只列参与判定的字段（成员/名次/昵称/头像框），不枚举事件（「换人/名次互换」）：
    // 事件枚举总会漏（轮转、换回、改名都算不一致），字段集合与 lastRank 的键一一对应
    expect(xml).toContain("次，成员、名次、昵称或头像框有变化才写入，末行即当前榜");
    expect(xml).not.toContain("名次互换");
    // 单一矩阵：行=变化点、列=名次；不再有单独的「当前榜」表（当前榜就是最后一行）
    for (const h of ["第 1 名", "第 2 名", "第 3 名"]) {
      expect(xml).toContain(`<th>${h}</th>`);
    }
    expect(xml).not.toContain(`<z:for-each select="/i/rank[last()]/u">`);
    // 时间列由纯 XSLT 计算（@ts 是距录制开始的秒数），不依赖内联 JS
    expect(xml).toContain("format-number(floor($ts div 3600)");
    // 时间列的表头负责声明「变化」语义（与在线人数表统一），行内不再重复「起 / 至今」
    // ⚠️ 必须与相邻表头一起断言：单独查 `<th>变化时间</th>` 会被在线人数表的那一处蒙过，
    // 导致贡献榜表头被改回「时间」时测试仍然绿（实测踩到）。
    // 模板正文紧贴成一行（无空白），故这里不能用 `\s+`。
    expect(xml).toMatch(/<th>变化时间<\/th><th>第 1 名<\/th>/);
    expect(xml).not.toContain("（至今）");
    // 最后一行即当前榜，靠 class 高亮
    expect(xml).toContain(`<z:attribute name="class">cur</z:attribute>`);
    expect(xml).toContain("tr.cur td{background:#fff8e1}");
    // 金额分支彻底移除：新产物不写 score，旧产物即便有 score 也不显示。
    // 只在 rank 段里查——PK 模板自身仍用 @score 显示 PK 分数，不能误伤。
    const rankBodies = [...xml.matchAll(/<rank\s[^>]*>([\s\S]*?)<\/rank>/g)]
      .map((m) => m[1])
      .join("");
    expect(rankBodies).not.toContain("score=");
    expect(xml).not.toContain("string($u1/@score)");
    // 头像框叠加：头像与框同处一个 relative 容器，框 absolute 覆盖在头像上
    const avatarTpl = xml.match(/<z:template name="rankAvatar">[\s\S]*?<\/z:template>/)?.[0] ?? "";
    expect(avatarTpl).toContain("position:relative;display:inline-block");
    expect(avatarTpl).toContain("$rh/@frame");
    expect(avatarTpl).toContain("position:absolute;left:0;top:0");
    expect(avatarTpl).toContain("https://p3-webcast.douyinpic.com/img/{$rf}~tplv-obj.webp");
    expect((avatarTpl.match(/<img /g) ?? []).length).toBe(4);
  });

  it("每行固定 4 个单元格：表头 4 列、行内 3 个名次格无条件输出（不足 3 人也不错位）", async () => {
    const { controller, savePath, start } = await makeController();

    controller.addMessage(rank([A, B, C], start + 1000));
    await controller.flush();

    const xml = await fs.readFile(savePath, "utf8");
    const block = xml.match(/<h2 id="rank">[\s\S]*?<\/table>/)?.[0] ?? "";
    expect(block).not.toBe("");

    // 表头：变化时间 + 第 1/2/3 名
    expect(block.match(/<th>/g) ?? []).toHaveLength(4);

    // 行：时间格 + 3 个名次格。**单元格数不能由数据决定** —— 早期按
    // `<z:for-each select="u">` 渲染，快照不足 3 人（缺 uid 的成员被丢弃）时列数少于表头、整表错位。
    const row = block.match(/<z:for-each select="\/i\/rank">[\s\S]*?<\/z:for-each>/)?.[0] ?? "";
    expect(row).not.toBe("");
    expect(row.match(/<td>/g) ?? []).toHaveLength(4);
    expect(row).not.toContain(`<z:for-each select="u">`);

    // 三个名次格各由一个位置变量驱动，缺该名次时靠 z:if 留空单元格
    for (const n of [1, 2, 3]) {
      expect(row).toContain(`<z:variable name="u${n}" select="u[${n}]"/>`);
      expect(row).toContain(`<z:if test="$u${n}">`);
    }
  });
});
