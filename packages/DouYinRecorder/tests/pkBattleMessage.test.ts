import { describe, it, expect } from "vitest";
import { buildPkBattleMessage, buildPkFinishMessage } from "../src/index";

/**
 * `pk_battle` / `pk_finish` 消息构造 —— 测试 `src/messages.ts` 的真实实现。
 *
 * 这两个节点是 PK 昵称与胜负的唯一载体（`<pk>` 分数快照只带 uid），
 * 一旦字段映射错了，产物里就是「有表没名」或「有结果没胜负标记」，
 * 而且不会报错 —— 只能靠这里的落点断言拦住。
 *
 * 样例值取自 2026-11-04 22:51 的真实录制（4 场 PK / 8 条结束消息）。
 */

const START_MS = "1793803965352";
const CREATE_MS = "1793803966883";

const userInfos = {
  "65305021017": {
    user: {
      userId: "65305021017",
      userIdStr: "65305021017",
      nickName: "迪士尼在逃公主👸",
      avatarThumb: { uri: "100x100/aweme-avatar/tos-cn-avt-0015_333" },
    },
    pkResult: 1,
  },
  "3694827470324157": {
    user: {
      userId: "3694827470324157",
      userIdStr: "3694827470324157",
      nickName: "李青青🌻",
      avatarThumb: { uri: "100x100/aweme-avatar/tos-cn-avt-0015_8ec" },
    },
    pkResult: 2,
  },
};

describe("buildPkBattleMessage", () => {
  it("带出 battle_id/start/dur/init 与选手的 uid+nick+头像", () => {
    const out = buildPkBattleMessage(
      {
        battleSettings: {
          battleId: "7704329355459105846",
          startTimeMs: START_MS,
          duration: "300",
          initiatorId: "65305021017",
        },
        userInfos,
        common: { createTime: CREATE_MS },
      },
      true,
    );

    expect(out).toMatchObject({
      type: "pk_battle",
      battleId: "7704329355459105846",
      startTimeMs: START_MS,
      duration: "300",
      initiatorId: "65305021017",
      timestamp: Number(CREATE_MS),
    });
    expect(out && "players" in out && out.players).toHaveLength(2);
    const players = (out as { players: { uid: string; nick: string; avatarUri?: string }[] })
      .players;
    expect(players.find((p) => p.uid === "65305021017")).toEqual({
      uid: "65305021017",
      nick: "迪士尼在逃公主👸",
      avatarUri: "100x100/aweme-avatar/tos-cn-avt-0015_333",
    });
  });

  it("选手按 uid 升序排列 —— 解码顺序不稳定，不排序会让同一场写出不同字节", () => {
    // ⚠️ 用例必须用**真实长度（19 位 / ≥11 位）的 uid**：`"111"` 这类短数字串是
    // JS 的「数组索引型键」，`Object.values` 会自动按数值升序返回 —— 用它做样本，
    // 删掉排序函数测试照样通过（变异测试实测过）。11 位以上才不受这条规则影响。
    // 同一批选手、两种插入顺序，产出必须一致（否则去重/比对全部失效）。
    const a = buildPkBattleMessage(
      {
        battleSettings: { battleId: "b" },
        userInfos: {
          "65305021017": { user: { userId: "65305021017", nickName: "前" } },
          "3694827470324157": { user: { userId: "3694827470324157", nickName: "后" } },
        },
        common: { createTime: CREATE_MS },
      },
      true,
    );
    const b = buildPkBattleMessage(
      {
        battleSettings: { battleId: "b" },
        userInfos: {
          "3694827470324157": { user: { userId: "3694827470324157", nickName: "后" } },
          "65305021017": { user: { userId: "65305021017", nickName: "前" } },
        },
        common: { createTime: CREATE_MS },
      },
      true,
    );
    const uids = (m: typeof a) => (m as { players: { uid: string }[] }).players.map((p) => p.uid);
    expect(uids(a)).toEqual(["3694827470324157", "65305021017"]);
    expect(uids(b)).toEqual(["3694827470324157", "65305021017"]);
  });

  it("uid 优先取 userIdStr（user_id 是 int64，19 位时被 float64 舍入丢低位）", () => {
    const out = buildPkBattleMessage(
      {
        battleSettings: { battleId: "b" },
        // 模拟被舍入的 user_id：末尾三位变成 0
        userInfos: {
          x: { user: { userId: "6912345678901230000", userIdStr: "6912345678901234567" } },
        },
        common: { createTime: CREATE_MS },
      },
      true,
    );
    expect((out as { players: { uid: string }[] }).players[0].uid).toBe("6912345678901234567");
  });

  it("缺 userIdStr 时退回 userId；两者都缺的条目整条丢弃", () => {
    const out = buildPkBattleMessage(
      {
        battleSettings: { battleId: "b" },
        userInfos: {
          a: { user: { userId: "123", nickName: "甲" } },
          b: { user: { nickName: "没有 uid" } },
        },
        common: { createTime: CREATE_MS },
      },
      true,
    );
    const players = (out as { players: { uid: string; nick: string }[] }).players;
    expect(players).toEqual([{ uid: "123", nick: "甲" }]);
  });

  it("既无 battleId 也无选手时返回 null（写出去会是一个空节点）", () => {
    expect(buildPkBattleMessage({ userInfos: {} }, true)).toBeNull();
  });

  it("battleType 只在数字时带出（实测 1v1 不下发）", () => {
    const withType = buildPkBattleMessage(
      { battleSettings: { battleId: "b", battleType: 1 }, common: { createTime: CREATE_MS } },
      true,
    );
    expect((withType as { battleType?: number }).battleType).toBe(1);
    const without = buildPkBattleMessage(
      { battleSettings: { battleId: "b" }, common: { createTime: CREATE_MS } },
      true,
    );
    expect("battleType" in (without as object)).toBe(false);
  });

  it("createTime 是秒时乘 1000（与 gift/room_rank 同一口径）", () => {
    const out = buildPkBattleMessage(
      { battleSettings: { battleId: "b" }, common: { createTime: "1793803966" } },
      true,
    );
    expect((out as { timestamp: number }).timestamp).toBe(1_793_803_966_000);
  });
});

describe("buildPkFinishMessage", () => {
  it("带出结束原因与每位选手的胜负", () => {
    const out = buildPkFinishMessage(
      {
        battleSettings: { battleId: "7704329355459105846" },
        endReason: 1,
        userInfos,
        common: { createTime: "1793804111003" },
      },
      true,
    );

    expect(out).toMatchObject({
      type: "pk_finish",
      battleId: "7704329355459105846",
      endReason: 1,
    });
    const players = (out as { players: { uid: string; result?: number }[] }).players;
    expect(players.find((p) => p.uid === "65305021017")?.result).toBe(1);
    expect(players.find((p) => p.uid === "3694827470324157")?.result).toBe(2);
  });

  it("作废场次：双方 result=3 且 reason=4 原样透传（不做语义改写）", () => {
    const out = buildPkFinishMessage(
      {
        battleSettings: { battleId: "b" },
        endReason: 4,
        userInfos: {
          "1": { user: { userId: "1", nickName: "甲" }, pkResult: 3 },
          "2": { user: { userId: "2", nickName: "乙" }, pkResult: 3 },
        },
        common: { createTime: CREATE_MS },
      },
      true,
    );
    expect((out as { endReason?: number }).endReason).toBe(4);
    expect((out as { players: { result?: number }[] }).players.map((p) => p.result)).toEqual([
      3, 3,
    ]);
  });

  it("multiPkTeamId 映射到 teamId（1v1 缺失时整个键不出现）", () => {
    const out = buildPkFinishMessage(
      {
        battleSettings: { battleId: "b" },
        userInfos: {
          "1": { user: { userId: "1" }, multiPkTeamId: "7" },
          "2": { user: { userId: "2" } },
        },
        common: { createTime: CREATE_MS },
      },
      true,
    );
    const players = (out as { players: { uid: string; teamId?: string }[] }).players;
    expect(players.find((p) => p.uid === "1")?.teamId).toBe("7");
    expect("teamId" in (players.find((p) => p.uid === "2") as object)).toBe(false);
  });

  it("cutShortWin 只在 true 时带出（false 与缺失同义，不写空属性）", () => {
    const yes = buildPkFinishMessage(
      { battleSettings: { battleId: "b" }, cutShortWin: true, common: { createTime: CREATE_MS } },
      true,
    );
    expect((yes as { cutShortWin?: boolean }).cutShortWin).toBe(true);
    const no = buildPkFinishMessage(
      { battleSettings: { battleId: "b" }, cutShortWin: false, common: { createTime: CREATE_MS } },
      true,
    );
    expect("cutShortWin" in (no as object)).toBe(false);
  });

  it("结算后补发（endReason=13，userInfos 为空）仍产出消息 —— 结局本身要留痕", () => {
    const out = buildPkFinishMessage(
      {
        battleSettings: { battleId: "b" },
        endReason: 13,
        userInfos: {},
        common: { createTime: CREATE_MS },
      },
      true,
    );
    expect(out).toMatchObject({ type: "pk_finish", battleId: "b", endReason: 13 });
    expect((out as { players: unknown[] }).players).toEqual([]);
  });

  it("既无 battleId 也无选手时返回 null", () => {
    expect(buildPkFinishMessage({ userInfos: {} }, true)).toBeNull();
  });

  it("battle_scores 的终局分数按 uid 并入对应选手（与数组顺序无关）", () => {
    const out = buildPkFinishMessage(
      {
        battleSettings: { battleId: "b" },
        userInfos,
        // 故意倒序：匹配必须靠 uid，不能靠位置
        battleScores: [
          {
            score: 3445,
            userId: "3694827470324157",
            userIdStr: "3694827470324157",
            battleRank: "2",
          },
          {
            score: 45654,
            userId: "65305021017",
            userIdStr: "65305021017",
            battleRank: "1",
            multiPkTeamScore: "45654",
            multiPkTeamRank: "1",
          },
        ],
        common: { createTime: CREATE_MS },
      },
      true,
    );
    type P = {
      uid: string;
      score?: string;
      rank?: string;
      teamScore?: string;
      teamRank?: string;
    };
    const players = (out as { players: P[] }).players;
    expect(players.find((p) => p.uid === "65305021017")).toMatchObject({
      score: "45654",
      rank: "1",
      teamScore: "45654",
      teamRank: "1",
    });
    expect(players.find((p) => p.uid === "3694827470324157")).toMatchObject({
      score: "3445",
      rank: "2",
    });
  });

  it("score=0 也照写（用 typeof 判断而非真值判断）", () => {
    const out = buildPkFinishMessage(
      {
        battleSettings: { battleId: "b" },
        userInfos: { "1": { user: { userId: "1", nickName: "甲" } } },
        battleScores: [{ score: 0, userId: "1", battleRank: "1" }],
        common: { createTime: CREATE_MS },
      },
      true,
    );
    const players = (out as { players: { score?: string }[] }).players;
    expect(players[0]?.score).toBe("0");
  });

  it("没有 battleScores 时四个分数键全都不出现（不写空字符串）", () => {
    const out = buildPkFinishMessage(
      { battleSettings: { battleId: "b" }, userInfos, common: { createTime: CREATE_MS } },
      true,
    );
    for (const p of (out as { players: Record<string, unknown>[] }).players) {
      expect("score" in p).toBe(false);
      expect("rank" in p).toBe(false);
      expect("teamScore" in p).toBe(false);
      expect("teamRank" in p).toBe(false);
    }
  });

  it("battle_scores 里的陌生 uid 不新建选手行（pkf 是档案表，不是分数表）", () => {
    const out = buildPkFinishMessage(
      {
        battleSettings: { battleId: "b" },
        userInfos: { "1": { user: { userId: "1", nickName: "甲" } } },
        battleScores: [
          { score: 10, userId: "1", battleRank: "1" },
          { score: 20, userId: "999", battleRank: "2" },
        ],
        common: { createTime: CREATE_MS },
      },
      true,
    );
    const players = (out as { players: { uid: string }[] }).players;
    expect(players.map((p) => p.uid)).toEqual(["1"]);
  });
});
