import { describe, it, expect } from "vitest";
import {
  buildBattleKey,
  createPkChannelTracker,
  normalizeUserInfosKeys,
} from "../src/pkBattleTracker";

describe("buildBattleKey", () => {
  it("用 battleId 作键；取不到时返回 null（交由调用方放行，不去重）", () => {
    expect(buildBattleKey({ battleId: "7704696342085850131" })).toBe("b:7704696342085850131");
    expect(buildBattleKey({})).toBeNull();
    expect(buildBattleKey(undefined)).toBeNull();
  });

  it("同一次开播内的多场 PK 键各不相同（不能用 channelId 合并）", () => {
    const keys = ["A", "B", "C"].map((battleId) => buildBattleKey({ battleId }));
    expect(new Set(keys).size).toBe(3);
  });

  it('battleId 为 "0" 或空串时返回 null（uint64 缺省值不能当键，否则并成一场）', () => {
    expect(buildBattleKey({ battleId: "0" })).toBeNull();
    expect(buildBattleKey({ battleId: "" })).toBeNull();
  });

  it("19 位 battleId 保持字符串精度（改走 number 会让相邻场次撞键）", () => {
    const a = "7704696342085850131";
    const b = "7704696342085850132";
    expect(buildBattleKey({ battleId: a })).toBe(`b:${a}`);
    expect(buildBattleKey({ battleId: b })).toBe(`b:${b}`);
    // 护栏的前提：这两个 ID 若经 number 会塌成同一个值，字符串承载是唯一性的必要条件
    expect(Number(a)).toBe(Number(b));
  });
});

describe("createPkChannelTracker", () => {
  it("同一场次只放行第一次，且判定是跨来源的", () => {
    const tracker = createPkChannelTracker();
    expect(tracker.acceptBattle("b:A")).toBe(true);
    expect(tracker.acceptBattle("b:A")).toBe(false);
    // 同一个实例上，开始事件已记录 ⇒ 结束事件也被拦
    expect(tracker.acceptBattleFinish("b:A")).toBe(false);
    expect(tracker.size).toBe(1);
  });

  it("pkb / pkf 必须各用一个实例：共用会让先收到 battle 的场次写不出 pkf", () => {
    const shared = createPkChannelTracker();
    shared.acceptBattle("b:A");
    expect(shared.acceptBattleFinish("b:A")).toBe(false); // 反例：共用时的错误行为

    const battle = createPkChannelTracker();
    const finish = createPkChannelTracker();
    expect(battle.acceptBattle("b:A")).toBe(true);
    expect(finish.acceptBattleFinish("b:A")).toBe(true);
  });

  it("null 场次键一律放行，且不写进已处理集合", () => {
    const tracker = createPkChannelTracker();
    expect(tracker.acceptBattle(null)).toBe(true);
    expect(tracker.acceptBattleFinish(null)).toBe(true);
    expect(tracker.acceptBattle(null)).toBe(true);
    expect(tracker.size).toBe(0);
  });

  it("不设容量上限：超过 2000 场仍全部保留，最旧的场次重复到达仍被拦", () => {
    const tracker = createPkChannelTracker();
    for (let i = 0; i < 2001; i++) {
      expect(tracker.acceptBattle(`b:${i}`)).toBe(true);
    }
    expect(tracker.size).toBe(2001);
    expect(tracker.acceptBattle("b:1000")).toBe(false); // 重复不额外占槽位
    // 若仍保留「淘汰最旧」策略，第 0 场会被当成新场次放行，写出重复的 <pkb>/<pkf>
    expect(tracker.acceptBattle("b:0")).toBe(false);
    expect(tracker.size).toBe(2001);
  });
});

describe("normalizeUserInfosKeys", () => {
  const info = (uid: string, nick: string) => ({
    user: { userIdStr: uid, nickName: nick },
  });

  it("把 int64 哈希键重排成 userIdStr，之后可按 uid 反查", () => {
    const out = normalizeUserInfosKeys({
      "èP&£": info("111", "甲"),
      "\u0001\u0002": info("222", "乙"),
    });
    expect(Object.keys(out)).toEqual(["111", "222"]);
    expect(out["111"].user.nickName).toBe("甲");
  });

  it("userIdStr 缺失时回退 userId", () => {
    const out = normalizeUserInfosKeys({ hash: { user: { userId: "333", nickName: "丙" } } });
    expect(Object.keys(out)).toEqual(["333"]);
  });

  it("uid 为 __proto__ 时记录不丢（无原型对象）", () => {
    const out = normalizeUserInfosKeys({ hash: info("__proto__", "丁") });
    expect(Object.prototype.hasOwnProperty.call(out, "__proto__")).toBe(true);
    expect(Object.values(out)).toHaveLength(1);
  });

  it("uid 碰撞时保留原哈希键，不丢数据", () => {
    const out = normalizeUserInfosKeys({ h1: info("111", "甲"), h2: info("111", "乙") });
    expect(Object.values(out)).toHaveLength(2);
    expect(Object.keys(out)).toContain("h2");
  });

  it("undefined 输入输出 undefined", () => {
    expect(normalizeUserInfosKeys(undefined)).toBeUndefined();
  });
});
