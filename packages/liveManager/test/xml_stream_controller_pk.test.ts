import { execFileSync, spawnSync } from "node:child_process";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  buildXmlHeader,
  createRecordExtraDataController,
  XmlStreamController,
} from "../src/xml_stream_controller";
import { parsePkPendingComment } from "../src/pk_nickname_xml";
import type { PkBattle, PkFinish, PkScore } from "../src/common";
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";

// 用系统临时目录（与 shared 测试的惯例一致），避免污染仓库
let tempDir: string;
let savePath: string;

/**
 * PK 分数消息只带 uid 与分数 —— **昵称不进消息体，也不进 `<pk>` 节点**。
 * 昵称/头像由 `<pkb>`（开赛）与 `<pkf>`（收尾）承载，XSL 按 battle_id 反查。
 * 所以这里的快照消息永远不带昵称，下面的断言也据此检查「`<player>` 里没有 nick」。
 */
const pkMessage = (timestamp: number, uids: string[]): PkScore => ({
  type: "pk_score",
  timestamp,
  players: uids.map((uid) => ({
    uid,
    score: "10",
    rank: "1",
    teamScore: "10",
    teamRank: "1",
  })),
});

/** 一场真实 PK 的开局（值取自 2026-11-04 22:51 的录制） */
const pkBattleMessage = (over: Partial<PkBattle> = {}): PkBattle => ({
  type: "pk_battle",
  timestamp: 1793803966883,
  battleId: "7704329355459105846",
  startTimeMs: "1793803965352",
  duration: "300",
  initiatorId: "65305021017",
  players: [
    {
      uid: "65305021017",
      nick: "迪士尼在逃公主👸",
      avatarUri: "100x100/aweme-avatar/tos-cn-avt-0015_333e8ec5fc3e29764e118bf1dc38f287",
    },
    { uid: "3694827470324157", nick: "李青青🌻" },
  ],
  ...over,
});

const pkFinishMessage = (over: Partial<PkFinish> = {}): PkFinish => ({
  type: "pk_finish",
  timestamp: 1793804111003,
  battleId: "7704329355459105846",
  endReason: 1,
  players: [
    { uid: "65305021017", nick: "迪士尼在逃公主👸", result: 1 },
    { uid: "3694827470324157", nick: "李青青🌻", result: 2 },
  ],
  ...over,
});

describe("xml_stream_controller:: PK 开局 <pkb> 与收尾 <pkf>", () => {
  let ctrl: XmlStreamController;

  beforeEach(async () => {
    tempDir = path.join(os.tmpdir(), `pk-map-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await fs.ensureDir(tempDir);
    savePath = path.join(tempDir, "rec.xml");
    ctrl = createRecordExtraDataController(savePath);
  });

  afterEach(async () => {
    await fs.remove(tempDir).catch(() => {});
  });

  it("开局消息写出 <pkb>，带 battle_id/ts/start/dur/init 与选手昵称", async () => {
    ctrl.addMessage(pkBattleMessage());
    await ctrl.flush();

    const content = await fs.readFile(savePath, "utf-8");
    expect(content).toContain("<pkb");
    expect(content).toContain('battle_id="7704329355459105846"');
    expect(content).toContain('start="1793803965352"');
    expect(content).toContain('dur="300"');
    expect(content).toContain('init="65305021017"');
    // 昵称与头像都落在 pkb 的 player 上
    expect(content).toContain('nick="迪士尼在逃公主👸"');
    expect(content).toContain(
      'a="100x100/aweme-avatar/tos-cn-avt-0015_333e8ec5fc3e29764e118bf1dc38f287"',
    );
    // 必须在闭合标签之前（属于根节点内部）
    expect(content.indexOf("<pkb")).toBeLessThan(content.lastIndexOf("</i>"));
  });

  it("收尾消息写出 <pkf>，带结束时刻/原因与每位选手的胜负", async () => {
    ctrl.addMessage(pkFinishMessage());
    await ctrl.flush();

    const content = await fs.readFile(savePath, "utf-8");
    expect(content).toContain("<pkf");
    expect(content).toContain('end="1793804111003"');
    expect(content).toContain('reason="1"');
    expect(content).toContain('result="1"');
    expect(content).toContain('result="2"');
    // 结束时不写 timestamp：`ts` 已给相对秒，绝对时刻只由 `end` 承载一次
    expect(content).not.toContain("<pkf timestamp=");
  });

  it('缺省字段整个属性省掉（不写 start="" / reason=""），与 team_* 的处理一致', async () => {
    ctrl.addMessage(
      pkBattleMessage({ startTimeMs: undefined, duration: undefined, initiatorId: undefined }),
    );
    ctrl.addMessage(pkFinishMessage({ endReason: undefined }));
    await ctrl.flush();

    const content = await fs.readFile(savePath, "utf-8");
    expect(content).not.toContain("start=");
    expect(content).not.toContain("dur=");
    expect(content).not.toContain("init=");
    expect(content).not.toContain("reason=");
    // 其余照常
    expect(content).toContain('battle_id="7704329355459105846"');
  });

  it("选手没有昵称时只写 uid —— XSL 会退回显示 uid，而不是显示空串", async () => {
    ctrl.addMessage(pkBattleMessage({ players: [{ uid: "123", nick: "" }], battleId: "b-1" }));
    await ctrl.flush();

    const content = await fs.readFile(savePath, "utf-8");
    expect(content).toContain('uid="123"');
    expect(content).not.toContain("nick=");
  });

  it("昵称含 XML 特殊字符时被正确转义", async () => {
    ctrl.addMessage(pkBattleMessage({ players: [{ uid: "u1", nick: 'A&B<C>"D"\'' }] }));
    await ctrl.flush();

    const content = await fs.readFile(savePath, "utf-8");
    expect(content).toContain("&amp;");
    expect(content).toContain("&lt;");
    expect(content).toContain("&quot;");
    expect(content).toContain("&apos;");
  });

  it("flush 不写映射表；本场没有 battle 昵称的 uid 写成待补清单", async () => {
    ctrl.addMessage(pkMessage(Date.now(), ["u1"]));
    ctrl.addMessage(pkBattleMessage());
    await ctrl.flush();

    const content = await fs.readFile(savePath, "utf-8");
    // `<pk_users>` 由文件闭合后的后处理写，flush 阶段永远不写
    expect(content).not.toContain("<pk_users>");
    // 清单在 `</i>` 之后（根元素外），只有 u1 需要补 —— pkb 里两位选手已有昵称
    const tail = content.slice(content.lastIndexOf("</i>"));
    expect(content.indexOf("<!--pk_pending")).toBeGreaterThan(content.indexOf("</i>"));
    expect(parsePkPendingComment(tail)).toEqual(["u1"]);
  });

  it("分数快照的 <player> 仍然不带昵称（昵称只在 pkb/pkf 里各存一份）", async () => {
    ctrl.addMessage(pkMessage(Date.now(), ["65305021017"]));
    ctrl.addMessage(pkBattleMessage());
    await ctrl.flush();

    const content = await fs.readFile(savePath, "utf-8");
    // 取第一个 <player （来自 <pk> 分数快照，pkb 的选手在其之前或之后都不影响判断：
    // 这里直接断言「pk 节点内的 player 没有 nick」）
    const pkStart = content.indexOf("<pk ");
    const pkEnd = content.indexOf("</pk>", pkStart);
    const snapshot = content.slice(pkStart, pkEnd);
    expect(snapshot).toContain('uid="65305021017"');
    expect(snapshot).not.toContain("nick=");
  });

  it("pkf 写出终局分数（与 <pk> 快照同属性名），缺值时不写空属性", async () => {
    ctrl.addMessage(
      pkFinishMessage({
        players: [
          {
            uid: "65305021017",
            nick: "迪士尼在逃公主👸",
            result: 1,
            score: "45654",
            rank: "1",
            teamScore: "45654",
            teamRank: "1",
          },
          { uid: "3694827470324157", nick: "李青青🌻", result: 2, score: "3445", rank: "2" },
        ],
      }),
    );
    await ctrl.flush();

    const content = await fs.readFile(savePath, "utf-8");
    const start = content.indexOf("<pkf");
    const pkf = content.slice(start, content.indexOf("</pkf>", start));
    // ⚠️ 断言必须带前导空格：`toContain('score=')` 会被 `team_score=` 满足（假护栏）。
    const first = pkf.split("\n").find((line) => line.includes('uid="65305021017"')) ?? "";
    expect(first).toContain(' score="45654"');
    expect(first).toContain(' rank="1"');
    expect(first).toContain(' team_score="45654"');
    expect(first).toContain(' team_rank="1"');
    // 第二位没有 team_*：不能写成 team_score=""（与快照同一约定）
    const second = pkf.slice(pkf.indexOf('uid="3694827470324157"'));
    expect(second.slice(0, second.indexOf("/>"))).not.toContain("team_");
  });

  it("没有终局分数时 pkf 里不出现 score/rank（老数据与 endReason=13 的场景）", async () => {
    ctrl.addMessage(pkFinishMessage());
    await ctrl.flush();

    const content = await fs.readFile(savePath, "utf-8");
    const start = content.indexOf("<pkf");
    const pkf = content.slice(start, content.indexOf("</pkf>", start));
    expect(pkf).not.toContain("score=");
    expect(pkf).not.toContain("rank=");
  });

  it("flush 不再提供同步补齐入口（等待已整体移出收尾路径）", () => {
    // 护栏：早期实现有 setNicknameProvider，flush 会 await 它最多 1.5s，
    // 期间 addMessage 首行的 `if (hasCompleted) return` 把消息全丢掉。加回来必须想清楚这点。
    expect("setNicknameProvider" in ctrl).toBe(false);
    expect("registerPkNickname" in ctrl).toBe(false);
  });
});

describe("xml_stream_controller:: PK 团队字段空属性处理", () => {
  let ctrl: XmlStreamController;
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = path.join(os.tmpdir(), `pk-team-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await fs.ensureDir(dir);
    file = path.join(dir, "rec.xml");
    ctrl = createRecordExtraDataController(file);
  });

  afterEach(async () => {
    await fs.remove(dir).catch(() => {});
  });

  it("非团队 PK：不输出空的 team_score / team_rank 属性", async () => {
    // 非团队 PK 的 userScores 不含 team 字段，序列化层应省略这两个属性，
    // 避免每帧每选手白写 team_score="" team_rank=""（约占文件 10-13%）。
    ctrl.addMessage({
      type: "pk_score",
      timestamp: Date.now(),
      players: [
        { uid: "111", score: "10", rank: "1" },
        { uid: "222", score: "5", rank: "2" },
      ],
    });
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(content).not.toContain("team_score=");
    expect(content).not.toContain("team_rank=");
    // 普通字段照常输出
    expect(content).toContain('uid="111"');
    expect(content).toContain('rank="1"');
  });

  it("团队 PK：正常输出 team_score / team_rank 属性", async () => {
    ctrl.addMessage({
      type: "pk_score",
      timestamp: Date.now(),
      players: [
        { uid: "111", score: "10", rank: "1", teamScore: "20", teamRank: "1" },
        { uid: "222", score: "5", rank: "2", teamScore: "8", teamRank: "2" },
      ],
    });
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(content).toContain('team_score="20"');
    expect(content).toContain('team_rank="1"');
    expect(content).toContain('team_score="8"');
    expect(content).toContain('team_rank="2"');
  });
});

const xsltEngine =
  process.platform === "win32" &&
  spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], {
    windowsHide: true,
  }).status === 0
    ? "powershell"
    : spawnSync("xsltproc", ["--version"], { windowsHide: true }).status === 0
      ? "xsltproc"
      : null;

/**
 * 真实执行内嵌 XSLT，而不是只断言模板字符串。
 *
 * Windows 用系统自带的 .NET XslCompiledTransform；其它平台装有 xsltproc 时用它。
 * 两者都是 XSLT 1.0 处理器，与浏览器对本模板使用的版本一致。无处理器时跳过，
 * 不引入新的 npm 依赖，也不把「静态断言通过」冒充成「渲染正确」。
 */
describe.skipIf(!xsltEngine)("xml_stream_controller:: PK 空值 XSLT 真实渲染", () => {
  let dir: string;
  const renderIt = (name: string, fn: () => Promise<void>) => it(name, fn, 15000);

  beforeEach(async () => {
    dir = path.join(os.tmpdir(), `pk-xslt-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await fs.ensureDir(dir);
  });

  afterEach(async () => {
    await fs.remove(dir).catch(() => {});
  });

  async function renderPkHtml(body: string): Promise<string> {
    const header = buildXmlHeader(["pk"]);
    const styleStart = header.indexOf("<z:stylesheet");
    const styleEnd = header.indexOf("</z:stylesheet>") + "</z:stylesheet>".length;
    const xslPath = path.join(dir, "style.xsl");
    const xmlPath = path.join(dir, "fixture.xml");
    await fs.writeFile(
      xslPath,
      `<?xml version="1.0" encoding="utf-8"?>\n${header.slice(styleStart, styleEnd)}`,
      "utf8",
    );
    await fs.writeFile(xmlPath, `<?xml version="1.0" encoding="utf-8"?><i>${body}</i>`, "utf8");

    let html: string;
    if (xsltEngine === "powershell") {
      const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
      const script = [
        "$ErrorActionPreference = 'Stop'",
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
        "$transform = New-Object System.Xml.Xsl.XslCompiledTransform",
        `$transform.Load(${quote(xslPath)})`,
        "$settings = New-Object System.Xml.XmlWriterSettings",
        "$settings.OmitXmlDeclaration = $true",
        "$settings.Encoding = [System.Text.Encoding]::UTF8",
        "$builder = New-Object System.Text.StringBuilder",
        "$writer = [System.Xml.XmlWriter]::Create($builder, $settings)",
        `$transform.Transform(${quote(xmlPath)}, $null, $writer)`,
        "$writer.Dispose()",
        "[Console]::Write($builder.ToString())",
      ].join("; ");
      html = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 10 * 1024 * 1024,
      });
    } else {
      html = execFileSync("xsltproc", ["--nonet", xslPath, xmlPath], {
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 10 * 1024 * 1024,
      });
    }

    return html;
  }

  async function renderPkRows(body: string): Promise<string[][]> {
    const html = await renderPkHtml(body);
    const pkAt = html.indexOf('<h2 id="pk">');
    expect(pkAt).toBeGreaterThan(-1);
    const tableAt = html.indexOf("<table>", pkAt);
    const tableEnd = html.indexOf("</table>", tableAt);
    expect(tableAt).toBeGreaterThan(-1);
    expect(tableEnd).toBeGreaterThan(tableAt);
    const table = html.slice(tableAt, tableEnd);
    return [...table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)]
      .map((row) =>
        [...row[1].matchAll(/<td\s*\/>|<td>([\s\S]*?)<\/td>/g)].map((cell) =>
          cell[1] === undefined ? "" : cell[1].replace(/<[^>]*>/g, "").trim(),
        ),
      )
      .filter((cells) => cells.length > 0 && cells[0] !== "PK时间");
  }

  renderIt("PK 表缺就地昵称时回退显示 uid", async () => {
    const rows = await renderPkRows(`
      <pk battle_id="b-1" ts="1">
        <player uid="2207447596678911" score="10" rank="1"/>
      </pk>
    `);
    expect(rows).toHaveLength(1);
    expect(rows[0][1]).toBe("2207447596678911");
  });

  renderIt("快照缺个人分显示 0；整帧排名完整时缺团队分按同队求和", async () => {
    const rows = await renderPkRows(`
      <pk battle_id="b-1" ts="1">
        <player uid="a" rank="1" team_rank="1"/>
        <player uid="b" score="5" rank="2" team_rank="1"/>
        <player uid="c" score="2" rank="3" team_rank="2" team_score="2"/>
      </pk>
    `);
    expect(rows).toHaveLength(3);
    expect(rows[0][3]).toBe("0");
    expect(rows[0][5]).toBe("5");
    expect(rows[1][3]).toBe("5");
    expect(rows[1][5]).toBe("5");
    expect(rows[2][5]).toBe("2");
  });

  renderIt("快照有人缺 team_rank 时不敢按排名分组，缺团队分显示 —", async () => {
    const rows = await renderPkRows(`
      <pk battle_id="b-1" ts="1">
        <player uid="a" score="3" rank="1" team_rank="1"/>
        <player uid="b" score="4" rank="2"/>
      </pk>
    `);
    expect(rows).toHaveLength(2);
    expect(rows[0][5]).toBe("—");
    expect(rows[1][5]).toBe("—");
  });

  renderIt("快照缺 team_rank 时，终局队伍映射证明两队同分才显示 同分", async () => {
    const rows = await renderPkRows(`
      <pk battle_id="b-1" ts="1">
        <player uid="a" score="5" rank="1" team_score="5"/>
        <player uid="b" score="5" rank="2" team_score="5"/>
      </pk>
      <pkf battle_id="b-1">
        <player uid="a" team="1" team_score="5"/>
        <player uid="b" team="2" team_score="5"/>
      </pkf>
    `);
    expect(rows).toHaveLength(4);
    expect(rows[0][6]).toBe("同分");
    expect(rows[1][6]).toBe("同分");
    expect(rows[2][6]).toBe("同分");
    expect(rows[3][6]).toBe("同分");
  });

  renderIt("快照缺 team_rank 但没有终局队伍映射时不猜同分，显示 —", async () => {
    const rows = await renderPkRows(`
      <pk battle_id="b-1" ts="1">
        <player uid="a" score="5" rank="1" team_score="5"/>
        <player uid="b" score="5" rank="2" team_score="5"/>
      </pk>
    `);
    expect(rows).toHaveLength(2);
    expect(rows[0][6]).toBe("—");
    expect(rows[1][6]).toBe("—");
  });

  renderIt("终局多人缺分但团队残差为 0 时全部推导为 0", async () => {
    const rows = await renderPkRows(`
      <pk battle_id="b-1" ts="1"><player uid="a" score="6" rank="1" team_score="6" team_rank="1"/></pk>
      <pkf battle_id="b-1">
        <player uid="a" team="1" score="6" team_score="6" team_rank="1"/>
        <player uid="b" team="1" team_score="6" team_rank="1"/>
        <player uid="c" team="2" score="1" team_score="1" team_rank="2"/>
        <player uid="d" team="2" team_score="1" team_rank="2"/>
      </pkf>
    `);
    expect(rows).toHaveLength(5);
    expect(rows.slice(1).map((row) => row[3])).toEqual(["6", "0", "1", "0"]);
  });

  renderIt("终局全队仅一人缺分时显示团队残差", async () => {
    const rows = await renderPkRows(`
      <pk battle_id="b-1" ts="1"><player uid="a" score="6" rank="1" team_score="10" team_rank="1"/></pk>
      <pkf battle_id="b-1">
        <player uid="a" team="1" score="6" team_score="10" team_rank="1"/>
        <player uid="b" team="1" team_score="10" team_rank="1"/>
      </pkf>
    `);
    expect(rows).toHaveLength(3);
    expect(rows[2][3]).toBe("4");
  });

  renderIt("终局多人缺分且残差大于 0 时不能分摊，显示 —", async () => {
    const rows = await renderPkRows(`
      <pk battle_id="b-1" ts="1"><player uid="a" score="6" rank="1" team_score="10" team_rank="1"/></pk>
      <pkf battle_id="b-1">
        <player uid="a" team="1" score="6" team_score="10" team_rank="1"/>
        <player uid="b" team="1" team_score="10" team_rank="1"/>
        <player uid="c" team="1" team_score="10" team_rank="1"/>
      </pkf>
    `);
    expect(rows).toHaveLength(4);
    expect(rows[2][3]).toBe("—");
    expect(rows[3][3]).toBe("—");
  });

  renderIt("终局缺团队分且全队个人分完整时按 @team 求和", async () => {
    const rows = await renderPkRows(`
      <pk battle_id="b-1" ts="1"><player uid="a" score="6" rank="1"/></pk>
      <pkf battle_id="b-1">
        <player uid="a" team="1" score="6" team_rank="1"/>
        <player uid="b" team="1" score="4" team_rank="1"/>
        <player uid="c" team="2" score="1" team_score="1" team_rank="2"/>
      </pkf>
    `);
    expect(rows).toHaveLength(4);
    expect(rows[1][5]).toBe("10");
    expect(rows[2][5]).toBe("10");
    expect(rows[3][5]).toBe("1");
  });

  renderIt("只有终局带团队字段也出团队列，并渲染可推导的结束行", async () => {
    const rows = await renderPkRows(`
      <pk battle_id="b-1" ts="1"><player uid="a" score="0" rank="1"/></pk>
      <pkf battle_id="b-1"><player uid="a" team="1" team_score="0"/></pkf>
    `);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.length === 7)).toBe(true);
    expect(rows[0][5]).toBe("—");
    expect(rows[1][3]).toBe("0");
    expect(rows[1][5]).toBe("0");
    expect(rows[1][6]).toBe("—");
  });

  renderIt("正常结束不显示结果摘要，标题与分数表保持不变", async () => {
    const html = await renderPkHtml(`
      <pkb battle_id="b-1" ts="1" dur="300"/>
      <pk battle_id="b-1" ts="1"><player uid="a" score="12345" rank="1"/><player uid="b" score="6789" rank="2"/></pk>
      <pkf battle_id="b-1">
        <player uid="a" nick="甲" score="12345" result="1"/>
        <player uid="b" nick="乙" score="6789" result="2"/>
      </pkf>
    `);
    const details = html.match(/<details>([\s\S]*?)<\/details>/)?.[1];
    if (details === undefined) throw new Error("PK details not rendered");
    const summary = details.match(/<summary[^>]*>([\s\S]*?)<\/summary>/)?.[1];
    if (summary === undefined) throw new Error("PK summary not rendered");
    expect(summary.replace(/<[^>]*>/g, "").trim()).toBe(
      "PK 场次 1 · 开始 00:00:01.000 · 时长 300 秒",
    );
    expect(details).not.toContain("<p>结果：");
    expect(details).not.toContain("甲 12,345 分 vs");
    expect(details).toContain("<table>");
    expect(details).toContain("12345");
  });

  renderIt("异常结束不显示结果摘要，标题与分数表保持不变", async () => {
    const html = await renderPkHtml(`
      <pkb battle_id="b-1" ts="1" dur="300"/>
      <pk battle_id="b-1" ts="1"><player uid="a" score="6" rank="1"/><player uid="b" score="1" rank="2"/></pk>
      <pkf battle_id="b-1" reason="1">
        <player uid="a" nick="甲" score="6" result="1"/>
        <player uid="b" nick="乙" score="1" result="2"/>
      </pkf>
    `);
    const details = html.match(/<details>([\s\S]*?)<\/details>/)?.[1];
    if (details === undefined) throw new Error("PK details not rendered");
    const summary = details.match(/<summary[^>]*>([\s\S]*?)<\/summary>/)?.[1];
    if (summary === undefined) throw new Error("PK summary not rendered");
    expect(summary.replace(/<[^>]*>/g, "").trim()).toBe(
      "PK 场次 1 · 开始 00:00:01.000 · 时长 300 秒",
    );
    expect(details).not.toContain("<p>结果：");
    expect(details).not.toContain("甲 6 分 vs");
    expect(details).toContain("<table>");
    expect(details).toContain("结束");
  });
});

describe("xml_stream_controller:: 收尾只写闭合标签", () => {
  let ctrl: XmlStreamController;
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = path.join(os.tmpdir(), `pk-close-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await fs.ensureDir(dir);
    file = path.join(dir, "rec.xml");
    ctrl = createRecordExtraDataController(file);
  });

  afterEach(async () => {
    await fs.remove(dir).catch(() => {});
  });

  it("flush 之后必须存在 </i>（缺了整份 XML 无法解析、预览全废）", async () => {
    ctrl.addMessage(pkMessage(Date.now(), ["u1"]));
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    // A1：flush 会在 `</i>` 之后追加 `<!--pk_pending-->` 清单，末尾不再是 `</i>`；
    // 关键是闭合标签存在、根元素完整闭合
    expect(content).toContain("</i>");
    // 只有一对根标签
    expect(content.match(/<\/i>/g) ?? []).toHaveLength(1);
  });

  it("flush 是幂等的：再次调用不会写出第二个 </i>", async () => {
    ctrl.addMessage(pkMessage(Date.now(), ["u1"]));
    await ctrl.flush();
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(content.match(/<\/i>/g) ?? []).toHaveLength(1);
  });
});

/**
 * 场次标识 `battle_id`：一场直播可打多场 PK，XSL 原先把所有 `<pk>` 拍平成**一张**表，
 * 多场 PK 的比赛会串在一起（选手集合突变但无任何分隔）。带上 battle_id 后按它分组。
 */
describe("xml_stream_controller:: PK 场次标识 battle_id", () => {
  let ctrl: XmlStreamController;
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = path.join(os.tmpdir(), `pk-battle-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await fs.ensureDir(dir);
    file = path.join(dir, "rec.xml");
    ctrl = createRecordExtraDataController(file);
  });

  afterEach(async () => {
    await fs.remove(dir).catch(() => {});
  });

  it("带 battleId 时输出 battle_id 属性", async () => {
    ctrl.addMessage({ ...pkMessage(Date.now(), ["111"]), battleId: "7694677542370301000" });
    await ctrl.flush();
    const content = await fs.readFile(file, "utf-8");
    expect(content).toContain('battle_id="7694677542370301000"');
  });

  it("缺 battleId 时该属性不出现（与 team_* 的省略行为一致）", async () => {
    ctrl.addMessage(pkMessage(Date.now(), ["111"]));
    await ctrl.flush();
    const content = await fs.readFile(file, "utf-8");
    expect(content).not.toContain("battle_id=");
    expect(content).toContain('uid="111"'); // 其余字段照常
  });

  it("同一次开播的多场 PK：两条记录的 battle_id 各不相同（数据层可归属）", async () => {
    const first = pkMessage(Date.now(), ["111"]);
    const second = pkMessage(Date.now() + 1000, ["222"]);
    ctrl.addMessage({ ...first, battleId: "7694677542370301000" });
    ctrl.addMessage({ ...second, battleId: "7694700747398059000" });
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    expect(content).toContain('battle_id="7694677542370301000"');
    expect(content).toContain('battle_id="7694700747398059000"');
  });

  /**
   * 样式表护栏：分组渲染发生在 XSL 层，这里先断言**产出的样式表里确实带着分组定义**。
   * 真实渲染结果由下方「PK 空值 XSLT 真实渲染」用系统 XSLT 处理器执行验证。
   */
  it("产出的样式表含按 battle_id 分组的定义（防误删）", async () => {
    ctrl.addMessage({ ...pkMessage(Date.now(), ["111"]), battleId: "b-1" });
    await ctrl.flush();
    const content = await fs.readFile(file, "utf-8");

    const start = content.indexOf("<RecorderXmlStyle>");
    const end = content.indexOf("</RecorderXmlStyle>") + "</RecorderXmlStyle>".length;
    const style = content.slice(start, end);

    // `string()` 不可省：`use` 求值成**空节点集**时该节点根本不进索引，缺 battle_id 的场次
    // 会整场从预览里消失（实测：全部缺失 ⇒ 0 场次 / 0 张表，而非并成一张）。
    expect(style).toContain('key name="pkByBattle" match="pk" use="string(@battle_id)"');
    expect(style).toContain("key('pkByBattle',string(@battle_id))");

    // 团队列的 th / td 必须同源：都读组级 `$hasTeam`。
    // 曾用 `player/@team_rank`（代表节点=首帧）配 `../player/@team_rank`（本帧），
    // 接口偶发缺字段时表头 5 列而数据行 7 个 td，整表右移。
    expect(style).not.toContain('test="player/@team_rank"');
    expect(style).not.toContain('test="../player/@team_rank"');
    expect(style).toContain(
      'select="$pkRows/player/@team_rank | $pkRows/player/@team_score | $pkFin/player/@team | $pkFin/player/@team_rank | $pkFin/player/@team_score"',
    );
    // 三处都读同一个组级变量：表头 th、快照行 td、结算行 td（2026-11-05 新增）。
    // 结算行必须共用 `$hasTeam` 而不是自己判断 `$pkFin/player/@team_rank`：
    // 两者不同源时，快照行 5 列而结算行 7 个 td，整表右移。
    expect(style.match(/test="\$hasTeam"/g) ?? []).toHaveLength(3);
    expect(style).not.toContain('test="$pkFin/player/@team_rank"');
  });

  /**
   * 2026-11-05：19 位 battle_id 不再写进摘要正文（回放时对观众无信息价值），
   * 改为 `<summary title="battle_id …">` 悬浮提示。
   *
   * 两条都不能丢：
   * - `title` 必须真挂在 `<summary>` 上，且必须在第一个子节点之前输出。XSLT 1.0 规定
   *   元素已有子节点后再 xsl:attribute 属错误，**实测（2026-11-05）Chrome/libxslt 的后果
   *   不是丢属性，而是整页渲染为空**（`--dump-dom` 输出 0 字节，且 stderr 无提示）；
   * - 「未识别场次」文案要保留 —— 缺 battle_id 时没有可悬浮的 ID，只能写在正文里。
   */
  it("battle_id 只进 summary 的 title，正文不再显示；缺 ID 时的提示仍保留", async () => {
    ctrl.addMessage({ ...pkMessage(Date.now(), ["111"]), battleId: "b-1" });
    await ctrl.flush();
    const content = await fs.readFile(file, "utf-8");

    const start = content.indexOf("<RecorderXmlStyle>");
    const end = content.indexOf("</RecorderXmlStyle>") + "</RecorderXmlStyle>".length;
    const style = content.slice(start, end);

    expect(style).toContain(
      '<summary><z:if test="@battle_id"><z:attribute name="title">battle_id ',
    );
    expect(style).not.toContain("（battle_id ");
    expect(style).toContain('<z:if test="not(@battle_id)"><z:text>（未识别场次');
  });

  /**
   * 档案链路护栏：`<pk>` 只带 uid，昵称/头像靠 pkb/pkf 反查，缺就地档案时落到 pk_users。
   * 少一个 key/模板或 XPath，PK 表就会整列退回 uid / 不显示头像（不报错，静默变丑）。
   */
  it("样式表按 battle_id 反查 pkb/pkf 的昵称与头像，并保留 pk_users 第三级兜底", async () => {
    ctrl.addMessage(pkBattleMessage({ battleId: "b-1" }));
    ctrl.addMessage(pkFinishMessage({ battleId: "b-1" }));
    await ctrl.flush();
    const content = await fs.readFile(file, "utf-8");

    const start = content.indexOf("<RecorderXmlStyle>");
    const end = content.indexOf("</RecorderXmlStyle>") + "</RecorderXmlStyle>".length;
    const style = content.slice(start, end);

    expect(style).toContain('key name="pkbByBattle" match="pkb" use="string(@battle_id)"');
    expect(style).toContain('key name="pkfByBattle" match="pkf" use="string(@battle_id)"');
    expect(style).toContain('<z:template name="pkPlayer">');
    // 三级兜底顺序：pkb -> pkf -> 后补写入的 pk_users -> uid（昵称与头像各一条）
    expect(style).toContain("key('pkbByBattle',$bid)/player[@uid=$uid]");
    expect(style).toContain("key('pkfByBattle',$bid)/player[@uid=$uid]");
    expect(style).toContain("/i/pk_users/user[@uid=$uid]/@nick");
    expect(style).toContain("/i/pk_users/user[@uid=$uid]/@a");
    expect(style).toContain('<z:otherwise><z:value-of select="$a3"/>');
  });

  /**
   * PK 预览不展示结果摘要，也不解读 `@reason` 的具体取值。
   *
   * `end_reason` 在 proto 里只是 `int32`、没有枚举，实测只见过 1/4/13，无法排除还有
   * 其它值。`<pkf @reason>` 与 `player/@result` 仍原样写入 XML，供保真与排查，但样式表
   * 不再包含结果模板或结果段落；正常结束与异常结束都只渲染场次信息和分数表。
   */
  it("异常结束的 reason 与 result 原样写盘，但样式表不渲染结果", async () => {
    ctrl.addMessage(pkFinishMessage({ battleId: "b-noreason", endReason: 4 }));
    await ctrl.flush();
    const content = await fs.readFile(file, "utf-8");
    const style = content.slice(content.indexOf("<RecorderXmlStyle>"));

    expect(style).not.toContain("pkResult");
    expect(style).not.toContain("<p>结果：");
    expect(style).not.toContain("@result");
    expect(style).not.toMatch(/@reason\s*=\s*\d/);
    expect(style).not.toContain("提前结束");
    expect(style).not.toContain("结算后补发");
    expect(style).not.toContain("结束原因");
    expect(style).not.toContain("作废");

    expect(content).toContain('reason="4"');
    expect(content).toContain('result="1"');
    expect(content).toContain('result="2"');
  });

  it("正常结算仍保留 result 数据，但预览不渲染结果", async () => {
    ctrl.addMessage(pkFinishMessage({ endReason: undefined }));
    await ctrl.flush();
    const content = await fs.readFile(file, "utf-8");
    const style = content.slice(content.indexOf("<RecorderXmlStyle>"));

    expect(content).not.toContain("reason=");
    expect(content).toContain('result="1"');
    expect(content).toContain('result="2"');
    expect(style).not.toContain("pkResult");
    expect(style).not.toContain("<p>结果：");
    expect(style).not.toContain("@result");
  });
  /**
   * 文档顺序护栏：PK 三类节点必须按 `pkb → pk… → pkf` 穿插。
   *
   * 曾经的实现把三类交给 XMLBuilder 一次性构建，而它按键名分组输出 ⇒ 无论怎么排，
   * 产物都是「所有 `<pk>` 在前、所有 `<pkb>`/`<pkf>` 在后」（实测 597 条快照后又跟 4 组开局收尾）。
   * 这个顺序对 XSL 无影响（全程用 key 反查），但按顺序流式读的第三方会先看到分数、后看到开赛。
   */
  it("同一场按 pkb → pk… → pkf 排列，且 pkf 不会插到快照中间", async () => {
    const t0 = Date.now();
    ctrl.addMessage({ ...pkBattleMessage({ battleId: "b-order" }), timestamp: t0 + 1000 });
    ctrl.addMessage({ ...pkMessage(t0 + 2000, ["111"]), battleId: "b-order" });
    ctrl.addMessage({ ...pkMessage(t0 + 3000, ["111"]), battleId: "b-order" });
    // 收尾的 ts 故意早于最后一条快照（实测差 0.4 s）：按 ts 统一排序会把它插到快照中间
    ctrl.addMessage({ ...pkFinishMessage({ battleId: "b-order" }), timestamp: t0 + 2500 });
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    const pkbAt = content.indexOf('<pkb battle_id="b-order"');
    const firstPkAt = content.indexOf("<pk timestamp=");
    const lastPkAt = content.lastIndexOf("<pk timestamp=");
    const pkfAt = content.indexOf('<pkf battle_id="b-order"');

    expect(pkbAt).toBeGreaterThan(-1);
    expect(pkfAt).toBeGreaterThan(-1);
    expect(pkbAt).toBeLessThan(firstPkAt);
    expect(firstPkAt).toBeLessThan(lastPkAt);
    expect(lastPkAt).toBeLessThan(pkfAt);
  });

  it("多场 PK 各自成段：场 1 的收尾排在场 2 的开局之前", async () => {
    const t0 = Date.now();
    // 故意乱序 addMessage：排序发生在 flush 里，与消息到达顺序无关
    ctrl.addMessage({ ...pkFinishMessage({ battleId: "b-2" }), timestamp: t0 + 8000 });
    ctrl.addMessage({ ...pkMessage(t0 + 7000, ["111"]), battleId: "b-2" });
    ctrl.addMessage({ ...pkBattleMessage({ battleId: "b-2" }), timestamp: t0 + 6000 });
    ctrl.addMessage({ ...pkFinishMessage({ battleId: "b-1" }), timestamp: t0 + 4000 });
    ctrl.addMessage({ ...pkMessage(t0 + 3000, ["111"]), battleId: "b-1" });
    ctrl.addMessage({ ...pkBattleMessage({ battleId: "b-1" }), timestamp: t0 + 2000 });
    await ctrl.flush();

    const content = await fs.readFile(file, "utf-8");
    const at = (tag: string, battleId: string) =>
      content.indexOf(`<${tag} battle_id="${battleId}"`);

    expect(at("pkb", "b-1")).toBeLessThan(at("pkf", "b-1"));
    expect(at("pkf", "b-1")).toBeLessThan(at("pkb", "b-2"));
    expect(at("pkb", "b-2")).toBeLessThan(at("pkf", "b-2"));
  });
});
