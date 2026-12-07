import { describe, expect, it } from "vitest";

import { decodeBadgeMapKey, pickBadgeAssets, type PublicBadgeInfoLike } from "../src/index";

/**
 * 公域徽章采集的护栏 —— 测试 `src/messages.ts` 的真实实现（经 `src/index.ts` 重导出）。
 *
 * 三条 comment 路径都在事件回调里，无法直接覆盖；抽纯函数后，以下不变量才可断言：
 * - 五类徽章全取、按 `badgeList` 解码序，不按 map 插入序；
 * - 键 12 的 `content.name` 是星守护名字，无名字为普通粉丝团；
 * - 等级/粉丝团等级取 `content.level`，没有就不产出；
 * - 灰态粉丝团（写法 B）：无键 12 但有 `FansClub.data.level` 且 `status=2` 时补
 *   `clubLevel` 并置 `clubState="gray"`，与「无粉丝团」区分；
 * - 两种 map 键形态（8.x 十进制串 / 7.x 8 字节小端哈希串）都能还原。
 */

/** 构造哈希键：每个字节按小端逐字节写入 charCode（protobufjs $util.longToHash 的形态） */
function hashKey(value: number): string {
  let out = "";
  let v = value;
  for (let i = 0; i < 8; i++) {
    out += String.fromCharCode(v & 0xff);
    v = Math.floor(v / 256);
  }
  return out;
}

const info = (
  entries: Array<[string, { uri?: string; content?: { name?: string; level?: string } }]>,
  badgeList?: Array<string | number>,
): PublicBadgeInfoLike => ({
  badgeInfoMap: Object.fromEntries(entries),
  badgeList: badgeList ?? entries.map(([k]) => k),
});

describe("decodeBadgeMapKey", () => {
  it("十进制串原样返回", () => {
    expect(decodeBadgeMapKey("30")).toBe("30");
    expect(decodeBadgeMapKey("6")).toBe("6");
  });

  it("8 字节哈希串按小端解出十进制（不能只看首字节）", () => {
    // 值 > 255：只看 charCodeAt(0) 会解错，必须逐字节累加
    expect(decodeBadgeMapKey(hashKey(300))).toBe("300");
    expect(decodeBadgeMapKey(hashKey(65536))).toBe("65536");
    expect(decodeBadgeMapKey(hashKey(30))).toBe("30");
  });
});

describe("pickBadgeAssets:: 五类徽章全取", () => {
  it("按 badgeList 顺序输出键=uri，不按 map 插入序", () => {
    const out = pickBadgeAssets(
      info(
        [
          ["30", { uri: "webcast/league_identity/tier_user_pack_badge_v3.webp" }],
          ["1", { uri: "webcast/webcast_admin_badge.png" }],
          ["6", { uri: "webcast/new_user_grade_level_v1_25.png", content: { level: "25" } }],
          [
            "12",
            {
              uri: "webcast/ranklist_fansclub_pop_super_badge_11_xmp.png",
              content: { level: "11" },
            },
          ],
          ["27", { uri: "webcast/subscribe_new_v3.png" }],
        ],
        ["1", "6", "12", "27", "30"],
      ),
    );

    expect(out.badgeUris).toBe(
      "1=webcast/webcast_admin_badge.png|6=webcast/new_user_grade_level_v1_25.png|12=webcast/ranklist_fansclub_pop_super_badge_11_xmp.png|27=webcast/subscribe_new_v3.png|30=webcast/league_identity/tier_user_pack_badge_v3.webp",
    );
    expect(out.level).toBe("25");
    expect(out.clubLevel).toBe("11");
    expect("starGuardName" in out).toBe(false);
  });

  it("哈希键与十进制键混用时都能归并到正确键", () => {
    const out = pickBadgeAssets(
      info(
        [
          [hashKey(6), { uri: "webcast/new_user_grade_level_v1_34.png", content: { level: "34" } }],
          [
            "12",
            {
              uri: "webcast/star_guard_advanced_badge_20_xmp.png",
              content: { level: "20", name: "只嘟儿" },
            },
          ],
        ],
        [hashKey(6), "12"],
      ),
    );

    expect(out.badgeUris).toBe(
      "6=webcast/new_user_grade_level_v1_34.png|12=webcast/star_guard_advanced_badge_20_xmp.png",
    );
    expect(out.level).toBe("34");
    expect(out.starGuardName).toBe("只嘟儿");
  });

  it("badgeList 缺失时降级用 map 枚举序（数值键由 JS 引擎按升序枚举）", () => {
    const out = pickBadgeAssets({
      badgeInfoMap: {
        "27": { uri: "webcast/subscribe_new_v3.png" },
        "6": { uri: "webcast/new_user_grade_level_v1_31.png" },
      },
    });
    // 纯数字键在 JS 对象里不是插入序而是数值升序，这是降级路径的固有行为；
    // 正常路径下 badgeList 才是权威顺序（见上一条用例）。
    expect(out.badgeUris).toBe(
      "6=webcast/new_user_grade_level_v1_31.png|27=webcast/subscribe_new_v3.png",
    );
  });
});

describe("pickBadgeAssets:: 星守护与灰态", () => {
  it("键 12 有 name 时写 starGuardName", () => {
    const out = pickBadgeAssets(
      info([
        [
          "12",
          {
            uri: "webcast/star_guard_advanced_badge_20_xmp.png",
            content: { name: "花果山", level: "20" },
          },
        ],
      ]),
    );
    expect(out.starGuardName).toBe("花果山");
    expect(out.clubLevel).toBe("20");
  });

  it("粉丝团熄灭（无键 12）时不产出 clubLevel，不产生星守护字段", () => {
    const out = pickBadgeAssets(
      info([["6", { uri: "webcast/new_user_grade_level_v1_24.png", content: { level: "24" } }]]),
    );
    expect(out.level).toBe("24");
    expect("clubLevel" in out).toBe(false);
    expect("starGuardName" in out).toBe(false);
  });

  it("灰态：无键 12 但有 FansClub.level 且 userFansClubStatus=2 时补 clubLevel 并标 gray", () => {
    const out = pickBadgeAssets(
      info([["6", { uri: "webcast/new_user_grade_level_v1_14.png", content: { level: "14" } }]]),
      // 字段名是 `userFansClubStatus`（data 上没有 `status`）；值用字符串 "2"，
      // pbjs 的 int32 是数字，但 dump 回放可能给字符串
      { fansClub: { level: 3, userFansClubStatus: "2" } },
    );
    expect(out.level).toBe("14");
    expect(out.clubLevel).toBe("3");
    expect(out.clubState).toBe("gray");
    // 灰态没有键 12，故不产出粉丝团徽章与星守护名字
    expect(out.badgeUris).toBe("6=webcast/new_user_grade_level_v1_14.png");
    expect("starGuardName" in out).toBe(false);
  });

  it("原样传真实 FansClub.data 结构（level/userFansClubStatus/badge/anchorId）也能判出灰态", () => {
    // 入参形态取自 2026-12-07 14:58 场的真实 dump，防止字段名再次漂移：
    // 曾经把 `userFansClubStatus` 写成 `status`，编译与单测全绿、运行时静默失效。
    const realData = {
      level: 3,
      userFansClubStatus: 2,
      badge: { icons: { "2": { uri: "webcast/ranklist_fansclub_pop_gray_super_badge_3.png" } } },
      anchorId: "65305021017",
    };
    const out = pickBadgeAssets(
      info([["6", { uri: "webcast/new_user_grade_level_v1_7.png", content: { level: "7" } }]]),
      { fansClub: realData },
    );
    expect(out.clubLevel).toBe("3");
    expect(out.clubState).toBe("gray");
  });

  it("键 12 存在时以 content.level 为准，不写 clubState（不被 FansClub 覆盖）", () => {
    const out = pickBadgeAssets(
      info([
        [
          "12",
          { uri: "webcast/ranklist_fansclub_pop_super_badge_10.png", content: { level: "10" } },
        ],
      ]),
      { fansClub: { level: 99, userFansClubStatus: 2 } },
    );
    expect(out.clubLevel).toBe("10");
    expect("clubState" in out).toBe(false);
  });

  it("userFansClubStatus≠2 或 level=0 时不写 —— 与「无粉丝团」保持同形", () => {
    const base = info([["6", { uri: "webcast/a.png", content: { level: "1" } }]]);
    for (const fansClub of [
      { level: 3, userFansClubStatus: 1 },
      { level: 0, userFansClubStatus: 2 },
      { level: undefined, userFansClubStatus: 2 },
    ]) {
      const out = pickBadgeAssets(base, { fansClub });
      expect("clubLevel" in out, JSON.stringify(fansClub)).toBe(false);
      expect("clubState" in out, JSON.stringify(fansClub)).toBe(false);
    }
  });

  it("键 12 有 name 但 uri 为空时不写名字（避免无图孤字）", () => {
    const out = pickBadgeAssets(
      info([["12", { uri: "", content: { name: "迪士尼", level: "5" } }]]),
    );
    expect(out.badgeUris).toBeUndefined();
    expect("starGuardName" in out).toBe(false);
    // level 仍来自 content，与 uri 是否下发无关
    expect(out.clubLevel).toBe("5");
  });
});

describe("pickBadgeAssets:: 空值与异常", () => {
  it("无 PublicAreaBadgeInfo / 空 map 返回空对象，不写 0 占位", () => {
    for (const value of [undefined, null, {}, { badgeInfoMap: {} }]) {
      const out = pickBadgeAssets(value as PublicBadgeInfoLike | undefined | null);
      expect(out).toEqual({});
      expect("badgeUris" in out).toBe(false);
      expect("starGuardName" in out).toBe(false);
      expect("level" in out).toBe(false);
      expect("clubLevel" in out).toBe(false);
    }
  });

  it("空 uri 的徽章整枚跳过，其余照常输出", () => {
    const out = pickBadgeAssets(
      info([
        ["1", { uri: "" }],
        ["6", { uri: "webcast/new_user_grade_level_v1_25.png", content: { level: "25" } }],
      ]),
    );
    expect(out.badgeUris).toBe("6=webcast/new_user_grade_level_v1_25.png");
  });

  it("uri 含分隔符 | 或 = 的异常值整枚跳过", () => {
    const out = pickBadgeAssets(
      info([
        ["1", { uri: "webcast/a|b.png" }],
        ["6", { uri: "webcast/c=d.png", content: { level: "25" } }],
        ["27", { uri: "webcast/subscribe_new_v3.png" }],
      ]),
    );
    expect(out.badgeUris).toBe("27=webcast/subscribe_new_v3.png");
  });

  it("badgeList 引用了 map 中不存在的键时跳过，不产生空段", () => {
    const out = pickBadgeAssets(
      info(
        [["6", { uri: "webcast/new_user_grade_level_v1_25.png", content: { level: "25" } }]],
        ["99", "6"],
      ),
    );
    expect(out.badgeUris).toBe("6=webcast/new_user_grade_level_v1_25.png");
  });
});

describe("pickBadgeAssets:: saveBadge 开关", () => {
  const full = () =>
    info([
      ["6", { uri: "webcast/new_user_grade_level_v1_25.png", content: { level: "25" } }],
      [
        "12",
        {
          uri: "webcast/star_guard_advanced_badge_20_xmp.png",
          content: { level: "20", name: "只嘟儿" },
        },
      ],
    ]);

  it("关闭时四项全部不产出（含等级与粉丝团等级，不留 0 占位）", () => {
    const out = pickBadgeAssets(full(), { saveBadge: false });
    expect(out).toEqual({});
    expect("level" in out).toBe(false);
    expect("clubLevel" in out).toBe(false);
  });

  it("关闭时灰态标记也一并丢弃", () => {
    const out = pickBadgeAssets(
      info([["6", { uri: "webcast/new_user_grade_level_v1_25.png", content: { level: "25" } }]]),
      { saveBadge: false, fansClub: { level: 3, userFansClubStatus: 2 } },
    );
    expect(out).toEqual({});
  });

  it("缺省与显式 true 输出相同 —— 老配置无此键时行为不变", () => {
    const byDefault = pickBadgeAssets(full());
    expect(byDefault).toEqual(pickBadgeAssets(full(), { saveBadge: true }));
    expect(byDefault.level).toBe("25");
    expect(byDefault.clubLevel).toBe("20");
    expect(byDefault.badgeUris).toContain("12=");
  });
});
