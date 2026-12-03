import { describe, expect, it } from "vitest";
import { douyin } from "../src/proto";
// 导入即执行 index.ts（protobufjs 8.x 会自动加载 long，无需显式注入）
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
function lenDelim(fieldNo: number, body: Uint8Array | number[]): number[] {
  const bytes = Array.from(body);
  return [...varint(BigInt((fieldNo << 3) | 2)), ...varint(BigInt(bytes.length)), ...bytes];
}

function image(uri: string): Uint8Array {
  return douyin.Image.encode({ uri, urlListList: [`https://example.com/${uri}`] }).finish();
}

// 只覆盖实测确认下发的字段：Border(25)、NewRealTimeIconsList(30)、BadgeImageListV2(61)、
// PublicAreaBadgeInfo(78)。未下发字段已从 dy.proto 删除，不再为它们保留测试。
describe("User 已下发徽章字段（权威 proto 字段号）", () => {
  it("Border(25) 解出头像框的 icon/level/thumb_icon/dress_id", () => {
    const border = douyin.Border.encode({
      icon: { uri: "border_big.png" },
      level: 7,
      thumbIcon: { uri: "border_thumb.png" },
      dressId: "dress_1",
    }).finish();
    const bytes = Uint8Array.from(lenDelim(25, border));
    const json = douyin.User.decode(bytes).toJSON() as {
      Border?: {
        icon?: { uri?: string };
        level?: string;
        thumbIcon?: { uri?: string };
        dressId?: string;
      };
    };

    expect(json.Border).toMatchObject({
      icon: { uri: "border_big.png" },
      level: "7",
      thumbIcon: { uri: "border_thumb.png" },
      dressId: "dress_1",
    });
  });

  it.each([
    [30, "NewRealTimeIconsList"],
    [61, "BadgeImageListV2"],
  ] as const)("字段 %i 解码到 %s（repeated Image）", (fieldNo, key) => {
    const first = image(`${key}_1.png`);
    const second = image(`${key}_2.png`);
    const bytes = Uint8Array.from([...lenDelim(fieldNo, first), ...lenDelim(fieldNo, second)]);
    const json = douyin.User.decode(bytes).toJSON() as Record<
      string,
      { uri?: string }[] | undefined
    >;

    expect(json[key]?.map((item) => item.uri)).toEqual([`${key}_1.png`, `${key}_2.png`]);
  });

  it("PublicAreaBadgeInfo(78) 解出公域徽章 map 与 badge_list", () => {
    const publicBadge = douyin.PublicAreaBadgeInfo.encode({
      badgeInfoMap: { "7": { uri: "public_badge.png" } },
      badgeList: [1, 2],
    }).finish();
    const bytes = Uint8Array.from(lenDelim(78, publicBadge));
    const json = douyin.User.decode(bytes).toJSON() as {
      PublicAreaBadgeInfo?: {
        badgeInfoMap?: Record<string, { uri?: string }>;
        badgeList?: string[];
      };
    };

    const map = json.PublicAreaBadgeInfo?.badgeInfoMap ?? {};
    expect(Object.keys(map)).toHaveLength(1);
    expect(Object.values(map)[0]?.uri).toBe("public_badge.png");
    expect(json.PublicAreaBadgeInfo?.badgeList).toEqual(["1", "2"]);
  });

  /**
   * 手写 wire 字节而非用 encode，确保验的是**解码路径**本身：
   * `badge_info_map` 声明为 `map<int64, Image>`，decode 阶段键会经 `longToHash`
   * 变成 8 字符哈希串；但 8.x 的 `toObject`（即 `toJSON` 底层）新增了
   * `longFromKey(...).toString()`，输出的键已是十进制 `"30"`。
   *
   * 7.x 下本用例断言的是 8 字符哈希串；升级后改为十进制串，与线上转储口径一致。
   */
  it("PublicAreaBadgeInfo.badgeInfoMap 的键在 toJSON 后是十进制（map<int64> 经 longFromKey 还原）", () => {
    const img = douyin.Image.encode({
      uri: "league_identity/tier_user_pack_badge_v3.webp",
      urlListList: ["https://p3-webcast.douyinpic.com/img/webcast/league_identity/v3.webp"],
      imageType: 75,
    }).finish();
    // entry = { key = 30 (field 1, varint), value = img (field 2, len-delim) }
    const entry = [...varint(8n), ...varint(30n), ...lenDelim(2, img)];
    // PublicAreaBadgeInfo = { badge_info_map = [entry] (field 1), badge_list = [30] (field 2) }
    const publicBadge = [...lenDelim(1, entry), ...varint(16n), ...varint(30n)];
    const json = douyin.User.decode(Uint8Array.from(lenDelim(78, publicBadge))).toJSON() as {
      PublicAreaBadgeInfo?: {
        badgeInfoMap?: Record<string, { uri?: string; imageType?: number }>;
        badgeList?: string[];
      };
    };

    const map = json.PublicAreaBadgeInfo?.badgeInfoMap ?? {};
    const keys = Object.keys(map);
    expect(keys).toHaveLength(1);
    // 8.x toObject 用 longFromKey(key, false) 把 8 字符哈希还原成十进制
    expect(keys[0]).toBe("30");
    expect(map["30"]?.imageType).toBe(75);
    // 键与 badge_list 元素同源，解码后可直接对齐
    expect(json.PublicAreaBadgeInfo?.badgeList).toEqual(["30"]);
  });

  it("负例：字段 60 的 Image 不会被误当成 BadgeImageListV2(61)", () => {
    const bytes = Uint8Array.from(lenDelim(60, image("not_badge_v2.png")));
    const json = douyin.User.decode(bytes).toJSON() as {
      BadgeImageListV2?: unknown;
    };

    expect(json.BadgeImageListV2).toBeUndefined();
  });

  it("已删除的未下发字段（28/29/34/41/50/57/59/72）不再解析出属性", () => {
    const bytes = Uint8Array.from([
      ...lenDelim(28, image("medal.png")),
      ...lenDelim(29, image("realtime.png")),
      ...lenDelim(57, image("media_badge.png")),
    ]);
    const json = douyin.User.decode(bytes).toJSON() as Record<string, unknown>;

    for (const key of [
      "Medal",
      "RealTimeIconsList",
      "MediaBadgeImageList",
      "PayScore",
      "TotalRechargeDiamondCount",
      "NobleInfo",
      "UserVipInfo",
      "ConsumeDiamondLevel",
    ]) {
      expect(json[key]).toBeUndefined();
    }
  });
});
