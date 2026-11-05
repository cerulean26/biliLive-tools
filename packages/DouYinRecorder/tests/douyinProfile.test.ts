import { describe, it, expect } from "vitest";
import { pickDouyinProfile, classifyProfileResponse, toPkUserProfile } from "../src/douyin_api";

const avatar = (url: string) => ({ url_list: [url] });

/**
 * 回归护栏：抖音 web 接口偶发只返回 `user.sec_uid`、缺 `nickname`/`avatar_thumb`。
 *
 * 2026-10-26 实测：owner 为空串 => FileOpening/FileClosed 被 /webhook/custom 500 拒绝
 * => 录制完成但未上传。这里锁住「user 缺字段时回退到 room.owner」的契约。
 */
describe("pickDouyinProfile", () => {
  it("user 完整时优先使用 user", () => {
    const data = {
      user: { nickname: "主播A", sec_uid: "s-user", avatar_thumb: avatar("u-user") },
      data: [{ owner: { nickname: "主播B", sec_uid: "s-owner", avatar_thumb: avatar("u-owner") } }],
    };
    expect(pickDouyinProfile(data)).toEqual({
      nickname: "主播A",
      avatar: "u-user",
      secUid: "s-user",
    });
  });

  it("user 只有 sec_uid 时，nickname/avatar 回退到 room.owner", () => {
    const data = {
      user: { sec_uid: "s-user" },
      data: [{ owner: { nickname: "主播B", avatar_thumb: avatar("u-owner") } }],
    };
    expect(pickDouyinProfile(data)).toEqual({
      nickname: "主播B",
      avatar: "u-owner",
      secUid: "s-user",
    });
  });

  it("user 缺失时整个资料都回退到 room.owner", () => {
    const data = {
      data: [{ owner: { nickname: "主播B", sec_uid: "s-owner", avatar_thumb: avatar("u-owner") } }],
    };
    expect(pickDouyinProfile(data)).toEqual({
      nickname: "主播B",
      avatar: "u-owner",
      secUid: "s-owner",
    });
  });

  it("昵称为空字符串时也走回退", () => {
    const data = {
      user: { nickname: "", sec_uid: "s-user" },
      data: [{ owner: { nickname: "主播B" } }],
    };
    expect(pickDouyinProfile(data).nickname).toBe("主播B");
  });

  it("user 与 owner 都缺字段时返回空串（不抛错）", () => {
    expect(pickDouyinProfile({ user: { sec_uid: "s-user" }, data: [{}] })).toEqual({
      nickname: "",
      avatar: "",
      secUid: "s-user",
    });
    expect(pickDouyinProfile(undefined)).toEqual({ nickname: "", avatar: "", secUid: "" });
    expect(pickDouyinProfile(null)).toEqual({ nickname: "", avatar: "", secUid: "" });
  });

  it("avatar_thumb.url_list 非数组时不报错", () => {
    const data = {
      user: { nickname: "主播A", avatar_thumb: { url_list: "not-an-array" } },
    };
    expect(pickDouyinProfile(data)).toEqual({
      nickname: "主播A",
      avatar: "",
      secUid: "",
    });
  });
});

/**
 * PK 后补档案的解析（2026-11-05 起接口也带头像）。
 *
 * 实测 profile/other 的 user 带 5 个头像字段，它们的 `uri` 逐字相同，`url_list[0]`
 * 却是 5 条互不相同的绝对地址（同图的尺寸变体）。XML 里只存相对 uri —— 既避免选尺寸，
 * 又与 `<pkb>/<pkf>/@a` 经 XSL 拼出同一个 URL。昵称仍是 found 的必要条件：
 * 缺头像不能把昵称一起丢掉。
 */
describe("classifyProfileResponse", () => {
  it("带 avatar_thumb.uri 时 found 同时返回昵称与相对路径", () => {
    expect(
      classifyProfileResponse({
        status_code: 0,
        user: {
          nickname: "主播A",
          avatar_thumb: { uri: "aweme-avatar/tos-cn-avt-0015_abc", url_list: ["https://x/y"] },
        },
      }),
    ).toEqual({
      status: "found",
      nickname: "主播A",
      avatarUri: "aweme-avatar/tos-cn-avt-0015_abc",
    });
  });

  it("缺头像字段仍算 found，且不产出 avatarUri 键", () => {
    const result = classifyProfileResponse({ status_code: 0, user: { nickname: "主播A" } });
    expect(result).toEqual({ status: "found", nickname: "主播A" });
    expect(result).not.toHaveProperty("avatarUri");
  });

  it("uri 非字符串或空串时不产出 avatarUri", () => {
    expect(
      classifyProfileResponse({ user: { nickname: "A", avatar_thumb: { uri: 123 } } }),
    ).toEqual({
      status: "found",
      nickname: "A",
    });
    expect(classifyProfileResponse({ user: { nickname: "A", avatar_thumb: { uri: "" } } })).toEqual(
      {
        status: "found",
        nickname: "A",
      },
    );
  });

  it("只取 avatar_thumb.uri，不受其它尺寸字段影响", () => {
    expect(
      classifyProfileResponse({
        user: {
          nickname: "A",
          avatar_thumb: { uri: "aweme-avatar/thumb" },
          avatar_larger: { uri: "aweme-avatar/larger" },
        },
      }),
    ).toEqual({ status: "found", nickname: "A", avatarUri: "aweme-avatar/thumb" });
  });

  it("查无此人与取不到时不带档案", () => {
    expect(classifyProfileResponse({ status_code: 3170, user: {} })).toEqual({
      status: "not_found",
    });
    expect(classifyProfileResponse({ status_code: 2 })).toEqual({ status: "not_found" });
    // ttwid 失效时是完全空响应；不能把有头像没昵称的响应当作查到
    expect(classifyProfileResponse("")).toEqual({ status: "unavailable" });
    expect(classifyProfileResponse({ user: { avatar_thumb: { uri: "aweme-avatar/x" } } })).toEqual({
      status: "unavailable",
    });
  });
});

/**
 * 录制器侧「接口结果 → 后补档案」的适配护栏。
 *
 * 这段以前内联在 query 回调里，没有任何测试能看到：一旦有人把 avatarUri 落下，
 * `<pk_users>` 就只剩昵称、预览缺头像，而前面所有测试仍然全绿。
 */
describe("toPkUserProfile", () => {
  it("found 时把昵称与头像一起交给后补；缺头像只带昵称", () => {
    expect(
      toPkUserProfile({ status: "found", nickname: "甲", avatarUri: "aweme-avatar/x" }),
    ).toEqual({ nickname: "甲", avatarUri: "aweme-avatar/x" });
    expect(toPkUserProfile({ status: "found", nickname: "甲" })).toEqual({ nickname: "甲" });
  });

  it("not_found / unavailable 返回 null（清单保留等下次）", () => {
    expect(toPkUserProfile({ status: "not_found" })).toBeNull();
    expect(toPkUserProfile({ status: "unavailable" })).toBeNull();
  });
});
