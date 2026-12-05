import fs from "node:fs";

import { describe, it, expect } from "vitest";

import { buildRoomRankMessage } from "../src/index";

/**
 * `room_rank` 消息构造的护栏 —— 测试 `src/index.ts` 的真实实现。
 *
 * 抽成纯函数的原因与 `buildRoomStatsMessage` 相同：取数口径与「空榜不产消息」这类不变量
 * 埋在 `client.on("roomRank")` 回调里就没法断言。
 *
 * ⚠️ 覆盖边界：纯函数覆盖不到「调用点有没有传对参数」，所以补了一组**源码级护栏**
 * （见文件末尾）：`save` 开关与 `useServerTimestamp` 的接线一旦被删，这里会红。
 */

type RankUserInput = { id?: string; nickName?: string; uri?: string; frame?: string };

/** 字段 2（`ranks`）里 user 的真实形状：`AvatarThumb` 首字母大写，`Border` 首字母大写 */
function userOf(u: RankUserInput) {
  return {
    ...(u.id === undefined ? {} : { id: u.id }),
    ...(u.nickName === undefined ? {} : { nickName: u.nickName }),
    ...(u.uri === undefined ? {} : { AvatarThumb: { uri: u.uri } }),
    ...(u.frame === undefined ? {} : { Border: { icon: { uri: u.frame } } }),
  };
}

/** 真实 wire 形状：`ranks[].user` 的头像字段是 `AvatarThumb`（首字母大写，proto 原样） */
function rankMsg(users: RankUserInput[]) {
  return {
    ranks: users.map((u) => ({ user: userOf(u) })),
    common: { createTime: "1792908437124" },
  };
}

/**
 * 字段 3（proto `audience_ranks`）的真实形状：9 条、带 `score`。
 *
 * `score` 运行时是 protobufjs 的 Long 对象，这里用带 `toString` 的对象模拟 ——
 * 直接塞 number 会掩盖「实现里有没有 String() 转换」这个要点。
 */
function audienceRankMsg(users: (RankUserInput & { score?: string })[]) {
  return {
    // 字段 2 同时存在且只有 3 条：读错字段就会漏掉 score，或把 9 人截成 3 人
    ranks: users.slice(0, 3).map((u) => ({ user: userOf(u) })),
    audienceRanks: users.map((u) => ({
      user: userOf(u),
      ...(u.score === undefined ? {} : { score: { toString: () => String(u.score) } }),
    })),
    common: { createTime: "1792908437124" },
  };
}

const AVATAR = "100x100/aweme-avatar/tos-cn-avt-0015_08e62e839eb076980778c931c83a74ce";

describe("buildRoomRankMessage:: 取值与顺序", () => {
  it("数组顺序即名次，字段归一为 uid/nick/avatarUri", () => {
    const out = buildRoomRankMessage(
      rankMsg([
        { id: "97814778350", nickName: "米大王", uri: AVATAR },
        { id: "7630365130980066353", nickName: "神秘人•S" },
        { id: "432566925526460", nickName: "黎嗲域" },
      ]),
      { useServerTimestamp: false },
    );

    expect(out).not.toBeNull();
    expect(out?.type).toBe("room_rank");
    // ⚠️ 保序是核心契约：名次完全由这个顺序承载，排序会让「名次互换」永远不可见
    expect(out?.users.map((u) => u.uid)).toEqual([
      "97814778350",
      "7630365130980066353",
      "432566925526460",
    ]);
    expect(out?.users[0].nick).toBe("米大王");
    expect(out?.users[0].avatarUri).toBe(AVATAR);
  });

  it("id 位数不统一时必须原样保留（11/19/15 位实测都出现过，转数字会丢精度）", () => {
    const out = buildRoomRankMessage(
      rankMsg([{ id: "7630365130980066353" }, { id: "97814778350" }, { id: "432566925526460" }]),
      { useServerTimestamp: false },
    );

    expect(out?.users[0].uid).toBe("7630365130980066353");
    expect(typeof out?.users[0].uid).toBe("string");
  });

  it("缺 AvatarThumb 时不产出 avatarUri 键（而不是空串）", () => {
    const out = buildRoomRankMessage(rankMsg([{ id: "1", nickName: "a" }]), {
      useServerTimestamp: false,
    });

    expect(out?.users[0]).not.toHaveProperty("avatarUri");
  });

  it("昵称缺失时退化为空串，由 XSL 侧按 uid 兜底", () => {
    const out = buildRoomRankMessage(rankMsg([{ id: "1" }]), { useServerTimestamp: false });

    expect(out?.users[0].nick).toBe("");
  });
});

describe("buildRoomRankMessage:: 不可用输入", () => {
  it("ranks 缺失时返回 null", () => {
    expect(
      buildRoomRankMessage({ common: { createTime: "1" } }, { useServerTimestamp: false }),
    ).toBeNull();
  });

  it("ranks 为空数组时返回 null（避免写出空榜节点）", () => {
    expect(
      buildRoomRankMessage(
        { ranks: [], common: { createTime: "1" } },
        { useServerTimestamp: false },
      ),
    ).toBeNull();
  });

  it("条目缺 uid 时整条丢弃，其余保留", () => {
    const out = buildRoomRankMessage(
      rankMsg([{ nickName: "无 id" }, { id: "2", nickName: "有 id" }]),
      { useServerTimestamp: false },
    );

    expect(out?.users).toHaveLength(1);
    expect(out?.users[0].uid).toBe("2");
  });

  it("全部条目都缺 uid 时返回 null", () => {
    expect(
      buildRoomRankMessage(rankMsg([{ nickName: "a" }, { nickName: "b" }]), {
        useServerTimestamp: false,
      }),
    ).toBeNull();
  });
});

describe("buildRoomRankMessage:: 开关", () => {
  it("save 为 false 时返回 null（不写 <rank> 节点）", () => {
    const out = buildRoomRankMessage(rankMsg([{ id: "1" }]), {
      useServerTimestamp: false,
      save: false,
    });

    expect(out).toBeNull();
  });

  it("save 缺省时按开启处理（老配置不传该键不影响出数据）", () => {
    const out = buildRoomRankMessage(rankMsg([{ id: "1" }]), { useServerTimestamp: false });

    expect(out).not.toBeNull();
    expect(out?.type).toBe("room_rank");
  });
});

describe("buildRoomRankMessage:: 时间戳口径", () => {
  it("useServerTimestamp 为 true 时毫秒 createTime 直接用", () => {
    const out = buildRoomRankMessage(rankMsg([{ id: "1" }]), { useServerTimestamp: true });

    expect(out?.timestamp).toBe(1792908437124);
  });

  it("useServerTimestamp 为 true 时秒级 createTime 乘 1000", () => {
    const out = buildRoomRankMessage(
      { ranks: [{ user: { id: "1" } }], common: { createTime: "1700000000" } },
      { useServerTimestamp: true },
    );

    expect(out?.timestamp).toBe(1700000000000);
  });

  it("useServerTimestamp 为 false 时用本地时间", () => {
    const before = Date.now();
    const out = buildRoomRankMessage(rankMsg([{ id: "1" }]), { useServerTimestamp: false });

    expect(out?.timestamp).toBeGreaterThanOrEqual(before);
    expect(out?.timestamp).toBeLessThanOrEqual(Date.now());
  });

  it("createTime 缺失时得到 NaN（与上游同构，已知缺陷 U-6）", () => {
    const out = buildRoomRankMessage(
      { ranks: [{ user: { id: "1" } }] },
      { useServerTimestamp: true },
    );

    expect(Number.isNaN(out?.timestamp)).toBe(true);
  });

  it('createTime 为字符串 "0" 时得到 0（与上游同构，已知缺陷 U-6）', () => {
    const out = buildRoomRankMessage(
      { ranks: [{ user: { id: "1" } }], common: { createTime: "0" } },
      { useServerTimestamp: true },
    );

    expect(out?.timestamp).toBe(0);
  });
});

describe("buildRoomRankMessage:: 只读字段 2（ranks），放弃金额", () => {
  /** 实测形状：9 名、score 严格降序（2026-11-05 孙恩盛） */
  const nine = [
    { id: "1", nickName: "第一名", score: "57916" },
    { id: "2", nickName: "第二名", score: "57776" },
    { id: "3", nickName: "第三名", score: "43151" },
    { id: "4", nickName: "第四名", score: "32508" },
    { id: "5", nickName: "第五名", score: "30001" },
    { id: "6", nickName: "第六名", score: "29000" },
    { id: "7", nickName: "第七名", score: "28000" },
    { id: "8", nickName: "第八名", score: "27000" },
    { id: "9", nickName: "第九名", score: "26000" },
  ];

  it("同场下发字段 3 时也只读字段 2：前三名一致但产物无 score", () => {
    const out = buildRoomRankMessage(audienceRankMsg(nine), { useServerTimestamp: false });

    expect(out?.users.map((u) => u.nick)).toEqual(["第一名", "第二名", "第三名"]);
    for (const u of out?.users ?? []) expect(u).not.toHaveProperty("score");
  });

  it("Border.icon.uri 采为 frameUri；Border 缺席时不产出该键", () => {
    const out = buildRoomRankMessage(
      rankMsg([
        { id: "1", nickName: "带框", frame: "webcast/frame.png" },
        { id: "2", nickName: "无框" },
      ]),
      { useServerTimestamp: false },
    );

    expect(out?.users[0].frameUri).toBe("webcast/frame.png");
    expect(out?.users[1]).not.toHaveProperty("frameUri");
  });

  it("字段 3 有 9 条时只截前 3（XSL 表只有 3 列，多存只会白占体积）", () => {
    const out = buildRoomRankMessage(audienceRankMsg(nine), { useServerTimestamp: false });

    expect(out?.users).toHaveLength(3);
    expect(out?.users.map((u) => u.uid)).toEqual(["1", "2", "3"]);
  });

  it("前 3 名里有缺 uid 的，用后面的人补位（名额不该被丢弃的条目占掉）", () => {
    const out = buildRoomRankMessage(
      rankMsg([{ id: "1" }, { nickName: "无 id" }, { id: "3" }, { id: "4" }]),
      { useServerTimestamp: false },
    );

    expect(out?.users.map((u) => u.uid)).toEqual(["1", "3", "4"]);
  });

  it("字段 2 恒 3 条：产物里没有 score 键", () => {
    const out = buildRoomRankMessage(
      rankMsg([
        { id: "1", nickName: "a" },
        { id: "2", nickName: "b" },
        { id: "3", nickName: "c" },
      ]),
      { useServerTimestamp: false },
    );

    expect(out?.users).toHaveLength(3);
    for (const u of out?.users ?? []) expect(u).not.toHaveProperty("score");
  });

  it("字段 3 的 score 不再写入（即使超出 Number 安全整数也不读）", () => {
    const out = buildRoomRankMessage(
      audienceRankMsg([{ id: "1", nickName: "a", score: "18446744073709551615" }]),
      { useServerTimestamp: false },
    );

    expect(out?.users[0]).not.toHaveProperty("score");
  });
});

/**
 * 源码级护栏：纯函数测不到「调用点传了什么」。
 *
 * 曾经的风险点：`save` 只存在于 handler 那一行，若被顺手删掉（或退回旧的
 * `buildRoomRankMessage(msg, boolean)` 位置参数写法），开关会**静默失效** ——
 * 用户关掉「贡献榜」后 XML 里照样出表，而上面所有纯函数用例仍然全绿。
 */
describe('client.on("roomRank") 的接线', () => {
  const src = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

  it("把 saveRoomRank 开关传给构造器", () => {
    expect(src).toContain("save: this.saveRoomRank !== false");
  });

  it("仍用服务端时间戳兜底（默认 true）", () => {
    expect(src).toContain("useServerTimestamp: this.useServerTimestamp ?? true");
  });
});
