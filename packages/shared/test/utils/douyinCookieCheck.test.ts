import { describe, expect, it, vi } from "vitest";

import { checkDouyinCookie, type FetchLike } from "../../src/utils/douyinCookieCheck";

const LOGGED_IN_COOKIE = "ttwid=1%7Cabc; sessionid=deadbeef; sid_tt=deadbeef";

/** 造一个 JSON 响应桩 */
const jsonResponse = (body: unknown, status = 200): Awaited<ReturnType<FetchLike>> => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

/** 记录调用参数的 fetch 桩 */
const createFetch = (impl: FetchLike) => {
  const fn = vi.fn(impl);
  return { fn, fetchImpl: fn as unknown as FetchLike };
};

describe("checkDouyinCookie", () => {
  it("空 Cookie 不发请求，直接判定未登录", async () => {
    const { fn, fetchImpl } = createFetch(async () => jsonResponse({ status_code: 0 }));

    expect(await checkDouyinCookie("", { fetchImpl })).toEqual({ status: "anonymous" });
    expect(await checkDouyinCookie("   ", { fetchImpl })).toEqual({ status: "anonymous" });
    expect(fn).not.toHaveBeenCalled();
  });

  it("只有匿名票据时不发请求", async () => {
    const { fn, fetchImpl } = createFetch(async () => jsonResponse({ status_code: 0 }));

    expect(await checkDouyinCookie("ttwid=1%7Cabc", { fetchImpl })).toEqual({
      status: "anonymous",
    });
    expect(fn).not.toHaveBeenCalled();
  });

  it("任意一个登录票据在就算已登录（不只看 sessionid）", async () => {
    const { fetchImpl } = createFetch(async () => jsonResponse({ status_code: 0 }));

    expect(await checkDouyinCookie("ttwid=1; sid_tt=abc", { fetchImpl })).toEqual({
      status: "valid",
    });
  });

  it("status_code=0 判定有效，并带出昵称", async () => {
    const { fetchImpl } = createFetch(async () =>
      jsonResponse({ status_code: 0, user: { nickname: "小明" } }),
    );

    expect(await checkDouyinCookie(LOGGED_IN_COOKIE, { fetchImpl })).toEqual({
      status: "valid",
      nickname: "小明",
    });
  });

  it("昵称在 user_info 里时同样取得到（端点存在两种字段名）", async () => {
    const { fetchImpl } = createFetch(async () =>
      jsonResponse({ status_code: 0, user: null, user_info: { nickname: "小红" } }),
    );

    expect(await checkDouyinCookie(LOGGED_IN_COOKIE, { fetchImpl })).toEqual({
      status: "valid",
      nickname: "小红",
    });
  });

  it("status_code=0 但没有昵称时也算有效", async () => {
    const { fetchImpl } = createFetch(async () => jsonResponse({ status_code: 0 }));

    expect(await checkDouyinCookie(LOGGED_IN_COOKIE, { fetchImpl })).toEqual({ status: "valid" });
  });

  it("status_code=8 判定失效", async () => {
    const { fetchImpl } = createFetch(async () => jsonResponse({ status_code: 8 }));

    expect(await checkDouyinCookie(LOGGED_IN_COOKIE, { fetchImpl })).toEqual({
      status: "invalid",
    });
  });

  it("其它业务码一律 unknown，不当失效（风控/验证码场景）", async () => {
    const { fetchImpl } = createFetch(async () => jsonResponse({ status_code: 2154 }));

    expect(await checkDouyinCookie(LOGGED_IN_COOKIE, { fetchImpl })).toEqual({
      status: "unknown",
      code: 2154,
    });
  });

  it("HTTP 429 是限流，不是失效", async () => {
    const { fetchImpl } = createFetch(async () => jsonResponse({}, 429));

    expect(await checkDouyinCookie(LOGGED_IN_COOKIE, { fetchImpl })).toEqual({
      status: "unknown",
      code: 429,
    });
  });

  it("响应不是 JSON 时返回 bad-json", async () => {
    const { fetchImpl } = createFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("Unexpected token <");
      },
    }));

    expect(await checkDouyinCookie(LOGGED_IN_COOKIE, { fetchImpl })).toEqual({
      status: "error",
      reason: "bad-json",
    });
  });

  it("超时与网络错误分开，且都不抛错", async () => {
    const timeout = createFetch(async () => {
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      throw error;
    });
    const offline = createFetch(async () => {
      throw new TypeError("fetch failed");
    });

    expect(await checkDouyinCookie(LOGGED_IN_COOKIE, { fetchImpl: timeout.fetchImpl })).toEqual({
      status: "error",
      reason: "timeout",
    });
    expect(await checkDouyinCookie(LOGGED_IN_COOKIE, { fetchImpl: offline.fetchImpl })).toEqual({
      status: "error",
      reason: "network",
    });
  });

  it("请求一直不返回时由超时兜底（不依赖 signal）", async () => {
    const { fetchImpl } = createFetch(() => new Promise(() => {}));

    expect(await checkDouyinCookie(LOGGED_IN_COOKIE, { fetchImpl, timeoutMs: 20 })).toEqual({
      status: "error",
      reason: "timeout",
    });
  });

  it("请求带上 Cookie/Referer/UA 与超时信号，URL 不含 im 段", async () => {
    const { fn, fetchImpl } = createFetch(async () => jsonResponse({ status_code: 0 }));

    await checkDouyinCookie(LOGGED_IN_COOKIE, { fetchImpl, timeoutMs: 1234 });

    const [url, init] = fn.mock.calls[0] as unknown as [
      string,
      { headers: Record<string, string>; signal?: AbortSignal },
    ];
    expect(url).toContain("/aweme/v1/web/user/profile/self/");
    expect(url).not.toContain("/im/");
    expect(url).toContain("aid=6383");
    expect(init.headers.Cookie).toBe(LOGGED_IN_COOKIE);
    expect(init.headers.Referer).toBe("https://www.douyin.com/");
    expect(init.headers["User-Agent"]).toContain("Mozilla/5.0");
    // AbortSignal.timeout 产生的信号，超时后才 abort
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal?.aborted).toBe(false);
  });
});
