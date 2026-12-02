import { describe, expect, it } from "vitest";
import { douyin } from "../src/proto";
// 导入即执行 index.ts 顶层的 Long 注入（util.Long = Long; configure()）
import "../src/index";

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
function lenDelim(fieldNo: number, body: number[]): number[] {
  return [...varint(BigInt((fieldNo << 3) | 2)), ...varint(BigInt(body.length)), ...body];
}

/**
 * 真实 chat 报文里 NinePatchSetting 的原始 wire：
 * field 1 (packed uint64) 的 4 字节 00 00 3E 12 -> [0, 0, 62, 18]。
 * 50 个样本、6381 次出现，FlexSettingList 与 TextSettingList 取值完全一致。
 */
const REAL_NINE_PATCH_WIRE = [0x0a, 0x04, 0x00, 0x00, 0x3e, 0x12];
const REAL_VALUES = ["0", "0", "62", "18"];

describe("NinePatchSetting 九宫格参数", () => {
  it("正例：packed uint64 解出真实样本中的 [0,0,62,18]", () => {
    const bytes = Uint8Array.from(REAL_NINE_PATCH_WIRE);
    const json = douyin.NinePatchSetting.decode(bytes).toJSON() as {
      settingListList?: string[];
    };

    expect(json.settingListList).toEqual(REAL_VALUES);
  });

  it("Image 的 FlexSettingList(10) 与 TextSettingList(11) 都能读到参数", () => {
    const flex = lenDelim(10, REAL_NINE_PATCH_WIRE);
    const text = lenDelim(11, REAL_NINE_PATCH_WIRE);
    const bytes = Uint8Array.from([...flex, ...text]);
    const json = douyin.Image.decode(bytes).toJSON() as {
      FlexSettingList?: { settingListList?: string[] };
      TextSettingList?: { settingListList?: string[] };
    };

    expect(json.FlexSettingList?.settingListList).toEqual(REAL_VALUES);
    expect(json.TextSettingList?.settingListList).toEqual(REAL_VALUES);
  });

  it("负例：字段号从 1 改为 2 后不再解出 settingListList", () => {
    const bytes = Uint8Array.from([0x12, ...REAL_NINE_PATCH_WIRE.slice(1)]);
    const json = douyin.NinePatchSetting.decode(bytes).toJSON() as {
      settingListList?: string[];
    };

    expect(json.settingListList).toBeUndefined();
  });
});
