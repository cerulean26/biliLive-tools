/**
 * 抖音登录态「实测」：直接问服务端这个 Cookie 现在还能不能用。
 *
 * 与 `parseDouyinCookieExpiry` 的分工：
 *   - 解析：读 `sid_guard` 的**声明**，零网络，能提前预警，但发现不了提前踢下线；
 *   - 探测：一次 `profile/self` 请求，能给**当下**的结论，代价是依赖网络与端点。
 *
 * 判定口径只有两条是服务端明确表态的：`status_code = 0`（带 user 信息）与
 * `status_code = 8`（未登录）。其它状态码、HTTP 非 2xx 一律 `unknown` ——
 * 风控验证码、限流都不能当作「Cookie 失效」，否则会把用户推去重登。
 *
 * 本函数**永不抛错、不打印 Cookie**，所有异常都收敛成 `error` / `unknown`。
 */
import { readCookieValue } from "./douyinCookie.js";

/** 探测结论；`anonymous` 表示本地就没有登录票据，不发请求 */
export type DouyinCookieProbe =
  | { status: "valid"; nickname?: string }
  | { status: "invalid" }
  | { status: "anonymous" }
  | { status: "unknown"; code?: number }
  | { status: "error"; reason: "timeout" | "network" | "bad-json" };

/**
 * 只依赖最小结构，不绑定 DOM / undici 的 `fetch` 类型：
 * 主进程传 `session.defaultSession.fetch`（走 Chromium 网络栈与代理设置），
 * 测试注入桩函数。
 */
export type FetchLike = (
  input: string,
  init?: {
    headers?: Record<string, string>;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export interface DouyinCookieProbeOptions {
  fetchImpl?: FetchLike;
  /** 超时毫秒数，默认 8s */
  timeoutMs?: number;
}

/** 注意：URL 里**没有** `im/` 段，`/im/user/profile/self/` 会 404 */
const PROBE_URL =
  "https://www.douyin.com/aweme/v1/web/user/profile/self/?aid=6383&device_platform=webapp&channel=channel_pc_web";

const DEFAULT_TIMEOUT_MS = 8000;

/** 与设置页登录窗口一致的桌面 UA，端点对 UA 敏感 */
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/**
 * 登录票据家族：有任意一个就值得发请求，全无则是匿名 Cookie。
 * 不能只看 `sessionid`，存在只有冗余票据的边缘情况。
 */
const LOGIN_TICKETS = ["sessionid", "sessionid_ss", "sid_tt"];

const isTimeoutError = (error: unknown): boolean => {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
};

/** 运行时不保证有 `AbortSignal.timeout`（浏览器旧版 / 测试桩），缺了就不传 */
const createTimeoutSignal = (timeoutMs: number): AbortSignal | undefined => {
  if (typeof AbortSignal === "undefined") return undefined;
  if (typeof AbortSignal.timeout !== "function") return undefined;
  return AbortSignal.timeout(timeoutMs);
};

/**
 * 探测抖音 Cookie 当前是否处于登录态。
 *
 * @param cookie 完整 Cookie 字符串（`a=1; b=2` 形式）
 * @param options `fetchImpl` 必传于主进程（要带代理设置），缺省用全局 fetch
 */
export async function checkDouyinCookie(
  cookie: string,
  options: DouyinCookieProbeOptions = {},
): Promise<DouyinCookieProbe> {
  const raw = (cookie ?? "").trim();
  if (!raw) return { status: "anonymous" };
  if (!LOGIN_TICKETS.some((name) => readCookieValue(raw, name))) {
    return { status: "anonymous" };
  }

  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike | undefined);
  if (typeof fetchImpl !== "function") return { status: "error", reason: "network" };

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // 超时不能只依赖 signal：主进程传的是 `session.fetch`（Chromium 网络栈），
  // 不保证认 Node 这一侧的 AbortSignal，所以再用 race 兜一层。
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`douyin cookie probe timeout after ${timeoutMs}ms`);
      error.name = "TimeoutError";
      reject(error);
    }, timeoutMs);
  });

  let response: Awaited<ReturnType<FetchLike>>;
  try {
    response = await Promise.race([
      fetchImpl(PROBE_URL, {
        headers: {
          Cookie: raw,
          Referer: "https://www.douyin.com/",
          "User-Agent": USER_AGENT,
          Accept: "application/json, text/plain, */*",
        },
        signal: createTimeoutSignal(timeoutMs),
      }),
      timeout,
    ]);
  } catch (error) {
    return { status: "error", reason: isTimeoutError(error) ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }

  // 401/403/429 都可能是风控或限流，不构成「失效」的证据
  if (!response.ok) return { status: "unknown", code: response.status };

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { status: "error", reason: "bad-json" };
  }

  const payload = body as {
    status_code?: unknown;
    /** 实测真实响应：登录用户信息在 `user` 里，匿名时为 null */
    user?: { nickname?: unknown } | null;
    /** 兼容另一种命名，避免端点改版后拿不到昵称 */
    user_info?: { nickname?: unknown } | null;
  } | null;
  const code = typeof payload?.status_code === "number" ? payload.status_code : undefined;

  if (code === 0) {
    const nickname = payload?.user?.nickname ?? payload?.user_info?.nickname;
    return typeof nickname === "string" && nickname
      ? { status: "valid", nickname }
      : { status: "valid" };
  }
  if (code === 8) return { status: "invalid" };

  return { status: "unknown", code };
}
