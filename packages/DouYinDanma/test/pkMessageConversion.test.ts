import { describe, it, expect } from "vitest";
import { douyin } from "../src/proto";
// 导入即执行 index.ts（protobufjs 8.x 会自动加载 long，无需显式注入）
import "../src/index";
import { gzipSync } from "node:zlib";
import DouYinDanmaClient from "../src/index";

/**
 * 回归护栏：PK 消息的 decode→toJSON 转换路径。
 *
 * == 背景（一次被推翻的注释）==
 * 这里原先写成 `LinkMicMethod.toObject(decode(...), { longs: String })`，
 * 并附注释称「必须用 toObject({longs:String})，否则 toJSON() 默认转 Number 会丢精度」。
 * 实测证伪了该注释：
 *   - protobufjs 的 `util.toJSONOptions` 默认就是 `{ longs: String, enums: String,
 *     bytes: String, json: true }`（dist/minimal/protobuf.js:2150），
 *     而 `Message.prototype.toJSON` 内部正是 `toObject(this, util.toJSONOptions)`；
 *   - 用真实 19 位值对照，`toJSON()` 与 `toObject({longs:String})` 输出**完全一致**。
 * 真正会出问题的路径是 `toObject()` **不传 options** —— 它会原样返回 Long 对象
 * `{low, high, unsigned}`，被 JSON.stringify 后 uid 不可用。
 *
 * == 本测试的作用 ==
 * 把上述事实钉住：① 两条路径输出一致（可安全统一为 toJSON）；
 * ② 不传 options 确实会退化成 Long 对象（防止有人误改）。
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

/** 真实值（与 Go 版同一直播间对照得到，19 位，超出 2^53） */
const REAL_ROOM = "7694659564742265636";
const REAL_CHAN = "7694666908159841321";

/**
 * 构造 LinkMicBattleFinish 字节：
 *   battle_settings = 2 (BattleSettings)，其中 channel_id = 6
 */
function buildFinish(): Uint8Array {
  const settings = [
    ...fVarint(2, 777888999n), // battle_id
    ...fVarint(6, BigInt(REAL_CHAN)), // channel_id（19 位）
  ];
  // battle_settings(2) = BattleSettings{...}，只包一层 length-delimited。
  // 8.x 的 toObject 用 hasOwnProperty 过滤 prototype 默认值；多包一层会让
  // channelId 变成未知字段，toJSON 输出 battleSettings:{} —— 7.x 因不过滤而掩盖了这个 fixture 错误。
  return Uint8Array.from([...fLenDelim(2, settings)]);
}

describe("PK 消息的 decode → toJSON 转换路径", () => {
  it("toJSON() 与 toObject({longs:String}) 输出完全一致", () => {
    const m = douyin.LinkMicBattleFinish.decode(buildFinish());
    const viaJson = JSON.stringify(m.toJSON());
    const viaObj = JSON.stringify(douyin.LinkMicBattleFinish.toObject(m, { longs: String }));

    expect(viaJson).toBe(viaObj);
    // 两条路径都必须保留 19 位精度
    expect(viaJson).toContain(REAL_CHAN);
  });

  it("toJSON() 对 19 位 uint64 精确（不转 Number）", () => {
    const m = douyin.LinkMicBattleFinish.decode(buildFinish());
    const json = m.toJSON() as {
      battleSettings?: { channelId?: unknown; battleId?: unknown };
    };
    expect(json.battleSettings?.channelId).toBe(REAL_CHAN);
    expect(typeof json.battleSettings?.channelId).toBe("string");
    expect(json.battleSettings?.battleId).toBe("777888999");
  });

  it("toObject() 不传 options 会返回 Long 对象（uid 不可用）", () => {
    const m = douyin.LinkMicBattleFinish.decode(buildFinish());
    const noOpts = douyin.LinkMicBattleFinish.toObject(m) as {
      battleSettings?: { channelId?: unknown };
    };
    // 这正是「不能用裸 toObject」的原因：序列化后是 {low,high,unsigned}
    expect(typeof noOpts.battleSettings?.channelId).toBe("object");
    expect(noOpts.battleSettings?.channelId).toMatchObject({ unsigned: true });
  });

  it("嵌套 Common 的 19 位 roomId 同样精确", () => {
    // LinkMicBattleFinish.common = 1，Common.roomId = 3
    const common = [
      ...fVarint(1, 0n), // method（占位）
      ...fVarint(3, BigInt(REAL_ROOM)), // roomId 19 位
    ];
    const bytes = Uint8Array.from([...fLenDelim(1, common)]);
    const m = douyin.LinkMicBattleFinish.decode(bytes);
    const json = m.toJSON() as { common?: { roomId?: unknown } };
    expect(json.common?.roomId).toBe(REAL_ROOM);
  });
});

describe("LinkMicMethod.linked_users（45 号，取证用声明）", () => {
  /**
   * 一条 `linked_users` 元素。编号照权威 proto 的 `Data.User`：
   * id(1) / nickname(3) / id_str(1028)。⛔ 不是 `BaseUserInfo` 的 `nick_name`。
   */
  function linkedUser(id: string, nickname: string): number[] {
    return [
      ...fVarint(1, BigInt(id)),
      ...fLenDelim(3, [...Buffer.from(nickname, "utf8")]),
      ...fLenDelim(1028, [...Buffer.from(id, "utf8")]),
    ];
  }

  /** `LinkMicMethod{ user_scores(17), linked_users(45)…, battle_id(104) }` */
  function linkMicPayload(users: number[][]): number[] {
    return [
      ...fLenDelim(17, [
        ...fVarint(1, 46654n),
        ...fVarint(2, BigInt(REAL_CHAN)),
        ...fVarint(8, 1n),
      ]),
      ...users.flatMap((u) => fLenDelim(45, u)),
      ...fVarint(104, 7704368245222380594n),
    ];
  }

  it("解出 id / nickname / id_str，19 位 id 保持字符串", () => {
    const m = douyin.LinkMicMethod.decode(
      Uint8Array.from(linkMicPayload([linkedUser(REAL_CHAN, "迪士尼在逃公主👸")])),
    );
    const json = m.toJSON() as unknown as {
      linkedUsers?: { id?: unknown; nickname?: string; idStr?: string }[];
      userScores?: { score?: unknown; userId?: unknown }[];
      battleId?: unknown;
    };
    expect(json.linkedUsers).toHaveLength(1);
    expect(json.linkedUsers?.[0].id).toBe(REAL_CHAN);
    expect(typeof json.linkedUsers?.[0].id).toBe("string");
    expect(json.linkedUsers?.[0].nickname).toBe("迪士尼在逃公主👸");
    expect(json.linkedUsers?.[0].idStr).toBe(REAL_CHAN);
    // 同消息的既有字段不受影响
    expect(json.userScores).toHaveLength(1);
    expect(json.userScores?.[0].score).toBe("46654");
    expect(json.battleId).toBe("7704368245222380594");
  });

  it("只解析已声明的 3 个字段（多余字段不解析，防止误加声明）", () => {
    // 在元素里多塞一个 Data.User.gender(4)——本仓库未声明，必须不出现
    const body = [...linkedUser(REAL_CHAN, "甲"), ...fVarint(4, 2n)];
    const json = douyin.LinkMicMethod.decode(
      Uint8Array.from([...fLenDelim(45, body)]),
    ).toJSON() as unknown as { linkedUsers?: Record<string, unknown>[] };
    expect(Object.keys(json.linkedUsers?.[0] ?? {}).sort()).toEqual(["id", "idStr", "nickname"]);
  });

  it("未下发 linked_users 时不产生 linkedUsers（消费方必须当作可选）", () => {
    const bytes = Uint8Array.from([
      ...fLenDelim(17, [...fVarint(1, 100n), ...fVarint(2, 123n)]),
      ...fVarint(104, 123n),
    ]);
    const json = douyin.LinkMicMethod.decode(bytes).toJSON() as unknown as {
      linkedUsers?: unknown;
    };
    expect(json.linkedUsers).toBeUndefined();
  });
});

/**
 * 链路级护栏：直接驱动 `DouYinDanmaClient.decode()` 的 `WebcastLinkMicBattleFinishMethod`
 * 分支 —— 即 index.ts 里真正调 `toJSON()` 的那一行。
 *
 * 为什么需要它：上面那些用例只测了 proto.js 的方法本身，
 * 「把 index.ts 的 toJSON 改成裸 toObject」这种变异**不会**让它们变红（护栏有缺口）。
 * 这里构造完整 wire 链路 PushFrame → Response → Message → if-else 分支，
 * 断言 emit 出来的消息里 19 位 ID 是字符串，从而把 index.ts 的那行代码纳入覆盖。
 */
describe("index.ts 的 PK 分支（链路级）", () => {
  /** 构造一条 LinkMicBattleFinish 的 payload：battle_settings.channel_id = 19 位 */
  function finishPayload(): number[] {
    const settings = [...fVarint(2, 777888999n), ...fVarint(6, BigInt(REAL_CHAN))];
    // 与 buildFinish() 一致：battle_settings(2) 只包一层，见其注释
    return [...fLenDelim(2, settings)];
  }

  /** 包成 Message{ method, payload } */
  function wrapMessage(method: string, payload: number[]): number[] {
    return [
      ...(() => {
        const s = [...Buffer.from(method, "utf8")];
        return [...ld(1, 2), ...varint(BigInt(s.length)), ...s];
      })(),
      ...fLenDelim(2, payload),
    ];
  }

  /** Response.messagesList = 1（repeated Message） */
  function wrapResponse(msg: number[]): number[] {
    return [...fLenDelim(1, msg)];
  }

  /**
   * PushFrame.payload = 8。注意：decode() 会对 payload **无条件 gzip 解压**
   * （index.ts：`if (wssPackage.payload instanceof Buffer) decompressGzip(...)`），
   * 所以这里必须真的压缩，否则报 "incorrect header check"。
   */
  function wrapPushFrame(payload: number[]): Uint8Array {
    return Uint8Array.from([...fLenDelim(8, [...gzipSync(Buffer.from(payload))])]);
  }

  it("decode() 走 WebcastLinkMicBattleFinishMethod 分支，19 位 ID 为字符串", async () => {
    const client = new DouYinDanmaClient("123", { autoStart: false });
    const received: unknown[] = [];
    client.on("linkMicBattleFinish", (m) => received.push(m));

    const wire = wrapPushFrame(
      wrapResponse(wrapMessage("WebcastLinkMicBattleFinishMethod", finishPayload())),
    );

    await client.decode(Buffer.from(wire));

    expect(received).toHaveLength(1);
    const msg = received[0] as {
      battleSettings?: { channelId?: unknown; battleId?: unknown };
    };
    expect(msg.battleSettings?.channelId).toBe(REAL_CHAN);
    expect(typeof msg.battleSettings?.channelId).toBe("string");
    expect(msg.battleSettings?.battleId).toBe("777888999");
  });

  it("decode() 走 WebcastLinkMicMethod 分支，linkedUsers 随 toJSON 一起透出", async () => {
    const client = new DouYinDanmaClient("123", { autoStart: false });
    const received: unknown[] = [];
    client.on("linkMic", (m) => received.push(m));

    // linked_users(45) 内：id(1) / nickname(3)
    const user = [
      ...fVarint(1, BigInt(REAL_CHAN)),
      ...fLenDelim(3, [...Buffer.from("臭皮酱", "utf8")]),
    ];
    const payload = [
      ...fLenDelim(17, [...fVarint(1, 999n), ...fVarint(2, BigInt(REAL_CHAN))]),
      ...fLenDelim(45, user),
    ];

    const wire = wrapPushFrame(wrapResponse(wrapMessage("WebcastLinkMicMethod", payload)));
    await client.decode(Buffer.from(wire));

    expect(received).toHaveLength(1);
    const msg = received[0] as {
      linkedUsers?: { id?: unknown; nickname?: string }[];
      userScores?: unknown[];
    };
    // 这条链路正是 _pk_raw.jsonl 的来源：声明生效后转储里才看得到这个字段
    expect(msg.linkedUsers).toHaveLength(1);
    expect(msg.linkedUsers?.[0].id).toBe(REAL_CHAN);
    expect(msg.linkedUsers?.[0].nickname).toBe("臭皮酱");
    expect(msg.userScores).toHaveLength(1);
  });
});
