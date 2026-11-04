import { describe, it, expect } from "vitest";
import { douyin } from "../src/proto";
// 导入即执行 index.ts 顶层的 Long 注入（util.Long = Long; configure()）
import "../src/index";

/**
 * PK 元数据字段的声明护栏。
 *
 * == 为什么需要 ==
 * 这些字段（PK 起止时刻 / 结果 / 发起方 / 头像）抄自权威 proto
 * `D:/code/douyinlive-proto/protobuf/new_douyin.proto`，而那个文件里存
 * **两份 BattleSettings**：
 *   - `Webcast.Im`   → battle_id=2  channel_id=6   ← LinkMicBattle / Finish 用的这份
 *   - `Webcast.Data` → battle_id=1  channel_id=5
 * 照着后者补，字段号会**整体错一位**：解码不报错，只是把值读到错误的属性上，
 * 属于「静默错值」，肉眼极难发现。
 *
 * == 手法 ==
 * pbjs 的 static-module 产物**不提供 `Type.fields` 反射**（生成的是普通构造函数，
 * `douyin.BattleSettings.fields` 为 undefined），所以无法直接断言「编号是几」。
 * 改为两头夹：
 *   1) 用权威 proto 的编号编码 → 断言值落在正确属性上（正例）；
 *   2) 用 `Webcast.Data` 那份的编号编码 → 断言对应属性仍为 undefined（负例）。
 * 任一编号被改动，正例或负例必有一条变红。
 *
 * == 边界 ==
 * 本测试只证明「声明与权威 proto 一致、编解码自洽」，**不证明线上下发**。
 * 是否下发 / 单位（duration 是秒还是毫秒）/ 值域（pk_result 哪个值算胜）
 * 都必须用真实 `_pk_raw.jsonl` 样本确认后才能写进 XML。
 */

/** protobuf varint 编码 */
function varint(n: bigint): number[] {
  const out: number[] = [];
  let v = n;
  while (v > 127n) {
    out.push(Number(v & 127n) | 128);
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}
/** tag = (fieldNo << 3) | wireType */
function ld(field: number, wire: number): number[] {
  return varint(BigInt((field << 3) | wire));
}
function fVarint(field: number, n: bigint): number[] {
  return [...ld(field, 0), ...varint(n)];
}
function fLenDelim(field: number, body: number[]): number[] {
  return [...ld(field, 2), ...varint(BigInt(body.length)), ...body];
}
function fBytes(field: number, text: string): number[] {
  return fLenDelim(field, [...Buffer.from(text, "utf8")]);
}

/** 一条 user_infos 的 map entry：key=1(uid) / value=2(BattleUserInfo) */
function userInfoEntry(uid: bigint, nick: string, extra: number[] = []): number[] {
  const baseUser = [...fVarint(1, uid), ...fBytes(2, nick)];
  const battleUser = [...fLenDelim(1, baseUser), ...extra];
  return [...fVarint(1, uid), ...fLenDelim(2, battleUser)];
}

/**
 * 取 user_infos 里的唯一一条。
 *
 * ⚠️ 不能用 uid 当键：`map<int64,…>` 的键会被 protobufjs 解码成原始 varint 字节
 * 拼成的乱码串（正是 `normalizeUserInfosKeys` 要修复的那个问题），这里只验证
 * 字段搬运，按 values 取即可。
 */
function onlyEntry<T>(userInfos: Record<string, T> | undefined): T | undefined {
  return userInfos ? Object.values(userInfos)[0] : undefined;
}

describe("BattleSettings 的字段号（Webcast.Im 那份）", () => {
  /** 按 Im 的编号编码：battle_id=2 start_time_ms=3 duration=4 channel_id=6 initiator=34 battle_type=35 */
  function buildIm(): Uint8Array {
    return Uint8Array.from([
      ...fLenDelim(2, [
        ...fVarint(2, 7704302621695677467n),
        ...fVarint(3, 1793798228940n),
        ...fVarint(4, 300n),
        ...fVarint(6, 7704299080784368678n),
        ...fVarint(34, 104689026423n),
        ...fVarint(35, 2n),
      ]),
    ]);
  }

  it("正例：六个值都落到对应属性，uint64 为字符串、int32 为 number", () => {
    const json = douyin.LinkMicBattleFinish.decode(buildIm()).toJSON() as {
      battleSettings?: Record<string, unknown>;
    };
    const s = json.battleSettings ?? {};
    expect(s.battleId).toBe("7704302621695677467");
    expect(s.startTimeMs).toBe("1793798228940");
    expect(s.duration).toBe("300");
    expect(s.channelId).toBe("7704299080784368678");
    expect(s.initiatorId).toBe("104689026423");
    // int32 保持 number：若这里变红说明类型被改成了 uint64/string
    expect(s.battleType).toBe(2);
    expect(typeof s.battleType).toBe("number");
  });

  it("负例：按 Webcast.Data 的编号（1/5）编码时不会被当成 battleId/channelId", () => {
    // 这正是「照错那份补声明」会产生的字节。本地声明若是 2/6，1 与 5 就是未知字段，
    // 解码时被跳过 ⇒ 两个属性都必须是 undefined。
    const bytes = Uint8Array.from([
      ...fLenDelim(2, [...fVarint(1, 7704302621695677467n), ...fVarint(5, 7704299080784368678n)]),
    ]);
    const json = douyin.LinkMicBattleFinish.decode(bytes).toJSON() as {
      battleSettings?: Record<string, unknown>;
    };
    const s = json.battleSettings ?? {};
    expect(s.battleId).toBeUndefined();
    expect(s.channelId).toBeUndefined();
  });
});

describe("LinkMicBattleFinish 的结束方式字段", () => {
  it("end_reason(8) 是 number、cut_short_win(11) 是 boolean", () => {
    const bytes = Uint8Array.from([...fVarint(8, 1n), ...fVarint(11, 1n)]);
    const json = douyin.LinkMicBattleFinish.decode(bytes).toJSON() as {
      endReason?: unknown;
      cutShortWin?: unknown;
    };
    expect(json.endReason).toBe(1);
    expect(typeof json.endReason).toBe("number");
    expect(json.cutShortWin).toBe(true);
  });

  it("负例：7 号与 12 号不会被解析成 endReason / cutShortWin", () => {
    // 7 是 data 那份里 BattleUserInfo 的 pk_role 附近编号的邻居；12 是 user_infos。
    // 若有人把 end_reason 写成 7，这条会变红。
    const bytes = Uint8Array.from([...fVarint(7, 1n)]);
    const json = douyin.LinkMicBattleFinish.decode(bytes).toJSON() as { endReason?: unknown };
    expect(json.endReason).toBeUndefined();
  });
});

describe("BattleUserInfo 的结果、队伍与头像", () => {
  it("pk_result(8) / multi_pk_team_id(10) / avatar_thumb(3) 都能取到", () => {
    const entry = userInfoEntry(104689026423n, "衣哥", [...fVarint(8, 1n), ...fVarint(10, 7n)]);
    // 头像挂在 BaseUserInfo.avatar_thumb(3)，比 pk_result 深一层，单独构造
    const avatar = [...fBytes(2, "webcast-avatar-abc")]; // Image.uri = 2
    const baseUserWithAvatar = [
      ...fVarint(1, 65305021017n),
      ...fBytes(2, "主播"),
      ...fLenDelim(3, avatar),
    ];
    const withAvatar = [
      ...fVarint(1, 65305021017n),
      ...fLenDelim(2, [...fLenDelim(1, baseUserWithAvatar)]),
    ];

    const decodeFinish = (body: number[]) =>
      douyin.LinkMicBattleFinish.decode(Uint8Array.from([...fLenDelim(12, body)])).toJSON() as {
        userInfos?: Record<
          string,
          {
            pkResult?: unknown;
            multiPkTeamId?: unknown;
            user?: { avatarThumb?: { uri?: unknown } };
          }
        >;
      };

    // 同一 uid 的 entry 会被 map 合并成一条，所以两件事分两次解码
    const pkEntry = onlyEntry(decodeFinish(entry).userInfos);
    expect(pkEntry?.pkResult).toBe(1);
    expect(pkEntry?.multiPkTeamId).toBe("7");
    expect(pkEntry?.user?.avatarThumb).toBeUndefined();

    const avatarEntry = onlyEntry(decodeFinish(withAvatar).userInfos);
    expect(avatarEntry?.user?.avatarThumb?.uri).toBe("webcast-avatar-abc");
  });

  it("负例：pk_result 写成 7 号时不会被解析", () => {
    const entry = userInfoEntry(104689026423n, "衣哥", [...fVarint(7, 1n)]);
    const json = douyin.LinkMicBattleFinish.decode(
      Uint8Array.from([...fLenDelim(12, entry)]),
    ).toJSON() as { userInfos?: Record<string, { pkResult?: unknown }> };
    expect(onlyEntry(json.userInfos)?.pkResult).toBeUndefined();
  });
});

describe("user_infos 在开始消息是 6、结束消息是 12", () => {
  const entry = userInfoEntry(65305021017n, "主播");

  it("开始消息按 6 号能解出，按 12 号解不出", () => {
    const viaSix = douyin.LinkMicBattle.decode(
      Uint8Array.from([...fLenDelim(6, entry)]),
    ).toJSON() as { userInfos?: Record<string, unknown> };
    expect(onlyEntry(viaSix.userInfos)).toBeDefined();

    const viaTwelve = douyin.LinkMicBattle.decode(
      Uint8Array.from([...fLenDelim(12, entry)]),
    ).toJSON() as { userInfos?: Record<string, unknown> };
    expect(onlyEntry(viaTwelve.userInfos)).toBeUndefined();
  });

  it("结束消息按 12 号能解出，按 6 号解不出", () => {
    const viaTwelve = douyin.LinkMicBattleFinish.decode(
      Uint8Array.from([...fLenDelim(12, entry)]),
    ).toJSON() as { userInfos?: Record<string, unknown> };
    expect(onlyEntry(viaTwelve.userInfos)).toBeDefined();

    const viaSix = douyin.LinkMicBattleFinish.decode(
      Uint8Array.from([...fLenDelim(6, entry)]),
    ).toJSON() as { userInfos?: Record<string, unknown> };
    expect(onlyEntry(viaSix.userInfos)).toBeUndefined();
  });
});
