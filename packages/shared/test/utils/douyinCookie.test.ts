import { describe, expect, it } from "vitest";

import { parseDouyinCookieExpiry } from "../../src/utils/douyinCookie";

// 2026-12-03T11:06:40Z，有效期 60 天
const LOGIN = 1796296000;
const VALID = 5184000;
const EXPIRES = (LOGIN + VALID) * 1000;

/** 构造 sid_guard 的值；默认第 4 段与第 2、3 段推算结果一致 */
const sidGuard = (gmt = "Mon, 01 Feb 2027 11:06:40 GMT", login = LOGIN, valid = VALID) =>
  encodeURIComponent(`sid_tt_value|${login}|${valid}|${gmt}`);

const cookieWith = (value: string, prefix = "ttwid=1%7Cabc; ") =>
  `${prefix}sid_guard=${value}; sessionid=deadbeef`;

describe("parseDouyinCookieExpiry", () => {
  it("正常 Cookie 解析出登录时间与过期时间", () => {
    expect(parseDouyinCookieExpiry(cookieWith(sidGuard()))).toEqual({
      status: "ok",
      loginAt: LOGIN * 1000,
      expiresAt: EXPIRES,
      validSeconds: VALID,
    });
  });

  it("第 4 段不可解析时按登录时间推算过期时间", () => {
    const result = parseDouyinCookieExpiry(cookieWith(sidGuard("garbage")));
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.expiresAt).toBe(EXPIRES);
  });

  it("第 4 段与推算不一致时以服务端给出的绝对时间为准", () => {
    const declared = new Date("Wed, 03 Feb 2027 11:06:40 GMT").getTime();
    const result = parseDouyinCookieExpiry(cookieWith(sidGuard("Wed, 03 Feb 2027 11:06:40 GMT")));
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.expiresAt).toBe(declared);
  });

  it("没有 sid_guard 时判定为无登录会话（仅匿名 Cookie）", () => {
    expect(parseDouyinCookieExpiry("ttwid=1%7Cabc; sessionid=deadbeef")).toEqual({
      status: "no-session",
    });
  });

  it("键名只是包含 sid_guard 子串时不算命中", () => {
    expect(parseDouyinCookieExpiry(`x_sid_guard=${sidGuard()}`)).toEqual({ status: "no-session" });
  });

  it("空 Cookie 返回 empty", () => {
    expect(parseDouyinCookieExpiry("")).toEqual({ status: "empty" });
    expect(parseDouyinCookieExpiry("   ")).toEqual({ status: "empty" });
  });

  it("段数不是四段时视为无法判断（缺段与多段都不猜）", () => {
    const twoParts = encodeURIComponent(`abc|${LOGIN}`);
    const threeParts = encodeURIComponent(`abc|${LOGIN}|${VALID}`);
    const fiveParts = encodeURIComponent(`abc|${LOGIN}|${VALID}|gmt|extra`);

    expect(parseDouyinCookieExpiry(cookieWith(twoParts))).toEqual({ status: "unknown" });
    expect(parseDouyinCookieExpiry(cookieWith(threeParts))).toEqual({ status: "unknown" });
    expect(parseDouyinCookieExpiry(cookieWith(fiveParts))).toEqual({ status: "unknown" });
  });

  it("毫秒级时间戳视为异常，不做猜测", () => {
    const value = sidGuard(undefined, LOGIN * 1000);
    expect(parseDouyinCookieExpiry(cookieWith(value))).toEqual({ status: "unknown" });
  });

  it("有效期非正数视为异常", () => {
    expect(parseDouyinCookieExpiry(cookieWith(sidGuard(undefined, LOGIN, 0)))).toEqual({
      status: "unknown",
    });
  });

  it("其它键的值含等号时仍能取到 sid_guard", () => {
    const cookie = `ttwid=abc==; sid_guard=${sidGuard()}; sessionid==`;
    expect(parseDouyinCookieExpiry(cookie).status).toBe("ok");
  });
});
