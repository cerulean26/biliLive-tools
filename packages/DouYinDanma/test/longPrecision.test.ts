import { describe, it, expect } from "vitest";
import * as pb from "protobufjs/minimal.js";
import { douyin } from "../src/proto";
import "../src/index";

/**
 * 回归测试：19 位 uint64 ID 精度（守护线上曾发生的事故）
 *
 * == 历史事故 ==
 * 同一场 PK，Go 版抓到 roomId = 7694659564742265636（真实值），本项目曾记成
 * 7694659564742266000（= Number(真实值).toString()）。
 *
 * == 现状 ==
 * protobufjs 8.8.1 的 util/minimal.js 改用普通 `require("long")` 加载 long（打包器可见），
 * **不再需要** index.ts 显式注入。但 `Reader._configure` 里
 * `var fn = util.Long ? "toLong" : "toNumber"` 仍只求值一次：util.Long 为空时 uint64 在
 * decode 阶段就被读成浮点、低位抹零。本用例群守住「精度没退化」这条底线。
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

/** 构造只含单个 varint 字段的 message 字节 */
function uint64Field(fieldNo: number, value: bigint): Uint8Array {
  return Uint8Array.from([...varint(BigInt((fieldNo << 3) | 0)), ...varint(value)]);
}

const util = pb.util as unknown as { Long: unknown };

describe("19 位 uint64 精度（线上事故回归）", () => {
  // 真实值取自 Go 版对同一直播间的抓取
  const REAL_ROOM = "7694659564742265636";
  const REAL_CHAN = "7694666908159841321";
  // 线上曾产出的错误值，恰好等于 Number(真实值).toString()
  const ROUNDED_ROOM = "7694659564742266000";

  // Common.room_id = 3 / Common.channel_id = 21（均为 uint64）
  const roomIdBytes = uint64Field(3, BigInt(REAL_ROOM));
  const chanIdBytes = uint64Field(21, BigInt(REAL_CHAN));

  const decodeRoomId = (): string =>
    (douyin.Common.toObject(douyin.Common.decode(roomIdBytes), { longs: String }) as any)
      .roomId as string;

  it("protobufjs 8.x 已自动加载 Long", () => {
    expect(util.Long).toBeTruthy();
  });

  it("roomId 解码结果与 Go 版真实值一致", () => {
    expect(decodeRoomId()).toBe(REAL_ROOM);
  });

  it("channelId 解码精确", () => {
    const obj: any = douyin.Common.toObject(douyin.Common.decode(chanIdBytes), {
      longs: String,
    });
    expect(obj.channelId).toBe(REAL_CHAN);
  });

  it("反向验证：置空 util.Long 后必须复现线上错误值", () => {
    const saved = util.Long;
    try {
      util.Long = null;
      pb.configure(); // 重新绑定 Reader 的 fn = "toNumber"
      const got = decodeRoomId();
      expect(got).toBe(ROUNDED_ROOM);
      expect(got).not.toBe(REAL_ROOM);
    } finally {
      util.Long = saved;
      pb.configure();
    }
    // 恢复后必须回到精确
    expect(decodeRoomId()).toBe(REAL_ROOM);
  });

  it.each([
    ["2^53-1（float64 精确上限）", 9007199254740991n],
    ["2^53", 9007199254740992n],
    ["2^53+1", 9007199254740993n],
    ["2^62", 4611686018427387904n],
    ["2^63", 9223372036854775808n],
    ["2^64-1（uint64 上限）", 18446744073709551615n],
  ])("边界 %s 精确", (_name, v) => {
    const obj: any = douyin.Common.toObject(douyin.Common.decode(uint64Field(3, v)), {
      longs: String,
    });
    expect(obj.roomId).toBe(v.toString());
  });

  it("int64 负数（Message.msgId）保留符号", () => {
    const NEG = -1234567890123456789n;
    const twos = BigInt.asUintN(64, NEG);
    const obj: any = douyin.Message.toObject(douyin.Message.decode(uint64Field(3, twos)), {
      longs: String,
    });
    expect(obj.msgId).toBe(NEG.toString());
  });

  it("long 包满足 protobufjs 的运行时期待", () => {
    const L = util.Long as any;
    expect(typeof L.isLong).toBe("function");
    const v = L.fromValue(REAL_ROOM);
    expect(L.isLong(v)).toBe(true);
    expect(v.toString()).toBe(REAL_ROOM);
    // fromObject 会「构造后赋值 unsigned」，所以它必须是可写字段
    v.unsigned = true;
    expect(v.unsigned).toBe(true);
  });
});

/**
 * 19 位精度端到端护栏：通过 `proto.js` 解码一个真实量级的 channelId。
 * protobufjs 8.x 在 minimal.js 里自动 `require("long")`；此用例确认
 * `proto.js` 的解码路径确实拿到了 64 位精度（而非退化成浮点）。
 */
it("proto.js 解码 19 位 channelId 精确（无浮点退化）", () => {
  const REAL = "7694659564742265636";
  // LinkMicBattleFinish.battle_settings = 2，BattleSettings.channel_id = 6
  function varintOf(n: bigint): number[] {
    const out: number[] = [];
    let v = n;
    while (v > 127n) {
      out.push(Number(v & 127n) | 128);
      v >>= 7n;
    }
    out.push(Number(v));
    return out;
  }
  const settings = [...varintOf((6n << 3n) | 0n), ...varintOf(BigInt(REAL))];
  // LinkMicBattleFinish.battle_settings(2) = BattleSettings{ channel_id(6) = REAL }
  // 只包一层 length-delimited；多包一层会让 channelId 落在 BattleSettings 的未知字段里，
  // 8.x 的 toObject 用 hasOwnProperty 过滤掉 prototype 默认值后就会读成 undefined。
  const bytes = Uint8Array.from([
    ...varintOf((2n << 3n) | 2n),
    ...varintOf(BigInt(settings.length)),
    ...settings,
  ]);

  const decoded = douyin.LinkMicBattleFinish.decode(bytes);
  const channelId = (decoded.toJSON() as { battleSettings?: { channelId?: unknown } })
    .battleSettings?.channelId;
  expect(channelId).toBe(REAL);
});
