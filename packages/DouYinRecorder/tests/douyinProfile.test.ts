import { describe, it, expect } from "vitest";
import { pickDouyinProfile } from "../src/douyin_api";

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
