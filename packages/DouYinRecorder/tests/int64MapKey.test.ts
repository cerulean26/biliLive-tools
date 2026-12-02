import { describe, expect, it } from "vitest";

import { decodeInt64MapKey, normalizeInt64MapKeys } from "../src/int64MapKey";

/**
 * 按 protobufjs `LongBits.toHash()` 的布局造哈希串：低 4 字节在前、高 4 字节在后，
 * 各按小端写入，再以 latin1 取字符。仅用于造 fixture —— 断言值都是写死的十进制 uid。
 */
function hashOf(uid: string): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(uid), 0);
  return buf.toString("latin1");
}

describe("decodeInt64MapKey", () => {
  /**
   * 取自真实抓包（花花果果⁵²⁹⁹，PublicAreaBadgeInfo.badgeInfoMap，92 条样本中的两条）。
   * 服务端下发的键就是这些 8 字符乱码，`badgeList` 是同一套编号 —— 两者必须对齐。
   */
  it("还原真实样本里的徽章键：乱码 → 与 badgeList 元素相同", () => {
    const sample = {
      badgeList: ["6", "30"],
      keys: ["\u0006\0\0\0\0\0\0\0", "\u001e\0\0\0\0\0\0\0"],
    };

    expect(sample.keys.map(decodeInt64MapKey)).toEqual(sample.badgeList);
    // 反向确认这串确实是「乱码」（0x1e=30、0x06=6 落在首字节，其余为 0）
    expect(sample.keys[1]).toEqual("\u001e\0\0\0\0\0\0\0");
    expect(sample.keys[1].length).toBe(8);
  });

  it("19 位 uid 不丢精度：解出的字符串与原始 uid 完全相等", () => {
    const uid = "7704696342085850131";
    expect(decodeInt64MapKey(hashOf(uid))).toBe(uid);
    // 护栏的动机：相邻的 19 位 uid 走 number 会塌成同一个值，所以全程必须用字符串
    expect(Number("7704696342085850131")).toBe(Number("7704696342085850132"));
    expect(String(Number(uid))).not.toBe(uid);
  });

  it("高位为 1 时按无符号解释（uid 是 uint64 语义，不能解成负数）", () => {
    const uid = "9223372036854775808"; // 2^63
    expect(decodeInt64MapKey(hashOf(uid))).toBe(uid);
  });

  it("不是哈希串的键返回 null（由调用方保留原键）", () => {
    for (const key of ["", "30", "h1", "123456789", "\u0001\u0002"]) {
      expect(decodeInt64MapKey(key)).toBeNull();
    }
  });
});

describe("normalizeInt64MapKeys", () => {
  it("整张表按键解成十进制，值与条数不变", () => {
    const map = {
      [hashOf("111")]: { nick: "甲" },
      [hashOf("222")]: { nick: "乙" },
    };
    const out = normalizeInt64MapKeys(map);

    expect(Object.keys(out).sort()).toEqual(["111", "222"]);
    expect(out["111"].nick).toBe("甲");
    expect(out["222"].nick).toBe("乙");
  });

  it("解不出的键原样保留，绝不丢记录", () => {
    const out = normalizeInt64MapKeys({ h1: "甲", [hashOf("9")]: "乙" });
    // 键顺序不做保证（整数样键会被 JS 排在前面），只比集合内容
    expect(Object.values(out).sort()).toEqual(["乙", "甲"].sort());
    expect(Object.keys(out)).toContain("h1");
    expect(Object.keys(out)).toContain("9");
    expect(Object.keys(out)).toHaveLength(2);
  });

  it("键为 __proto__ 时记录不丢（无原型对象聚合）", () => {
    // 普通对象字面量里 `{ __proto__: x }` 只是设原型、不产生自有属性 ⇒ 必须用无原型对象造输入
    const map: Record<string, string> = Object.create(null);
    map["__proto__"] = "甲";
    const out = normalizeInt64MapKeys(map);
    expect(Object.prototype.hasOwnProperty.call(out, "__proto__")).toBe(true);
    expect(Object.values(out)).toEqual(["甲"]);
  });

  it("undefined 输入原样返回 undefined", () => {
    expect(normalizeInt64MapKeys(undefined)).toBeUndefined();
  });
});
