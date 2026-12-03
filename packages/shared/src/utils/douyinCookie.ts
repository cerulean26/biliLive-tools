/**
 * 抖音登录态 Cookie 里的 `sid_guard` 自带会话有效期，无需按固定 60 天猜测。
 *
 * 原始值经过 URL 编码，解码后为四段：
 *   <sessionid>|<登录秒时间戳>|<有效秒数>|<GMT 过期时间>
 * 例如：e3f1a2b4c6d8%7C1796296000%7C5184000%7CThu%2C+04+Dec+2026+03%3A46%3A40+GMT
 *
 * 这是抖音的私有实现，没有对外契约。任何形态变化都返回 `unknown`，由调用方
 * 选择「不展示」，不抛错、也不猜测。
 */

/** `sid_guard` 解析结果；只有 `ok` 表示拿到了可信的有效期。 */
export type DouyinCookieExpiry =
  | { status: "empty" }
  | { status: "no-session" }
  | { status: "unknown" }
  | {
      status: "ok";
      /** 登录时刻，毫秒时间戳 */
      loginAt: number;
      /** 会话过期时刻，毫秒时间戳 */
      expiresAt: number;
      /** 服务端声明的有效期秒数，仅用于展示 */
      validSeconds: number;
    };

const SID_GUARD = "sid_guard";

/** 秒级时间戳的合理区间（2000-01-01 起），用来挡住误传的毫秒值 */
const MIN_LOGIN_SECONDS = 946684800;
const MAX_LOGIN_SECONDS = 1e11;
/** 有效期上限 10 年，避免异常值把「剩余天数」撑爆 */
const MAX_VALID_SECONDS = 3650 * 86400;

/**
 * 按名字取 Cookie 值。只按 `;` 切分、按首个 `=` 切分，
 * 值里允许出现 `=`（例如 base64 的尾部填充）。
 */
export const readCookieValue = (cookie: string, name: string): string | undefined => {
  for (const part of cookie.split(";")) {
    const item = part.trim();
    if (!item) continue;
    const eq = item.indexOf("=");
    if (eq <= 0) continue;
    if (item.slice(0, eq).trim() === name) return item.slice(eq + 1).trim();
  }
  return undefined;
};

/**
 * 解析抖音 Cookie 的会话有效期。
 *
 * @param cookie 完整 Cookie 字符串（`a=1; b=2` 形式），空值返回 `empty`
 */
export function parseDouyinCookieExpiry(cookie: string): DouyinCookieExpiry {
  const raw = (cookie ?? "").trim();
  if (!raw) return { status: "empty" };

  const value = readCookieValue(raw, SID_GUARD);
  if (!value) return { status: "no-session" };

  let parts: string[];
  try {
    parts = decodeURIComponent(value).split("|");
  } catch {
    // 非法百分号编码
    return { status: "unknown" };
  }

  if (parts.length !== 4) return { status: "unknown" };

  const loginSeconds = Number(parts[1]);
  const validSeconds = Number(parts[2]);
  if (!Number.isInteger(loginSeconds) || !Number.isInteger(validSeconds)) {
    return { status: "unknown" };
  }
  if (loginSeconds < MIN_LOGIN_SECONDS || loginSeconds > MAX_LOGIN_SECONDS) {
    return { status: "unknown" };
  }
  if (validSeconds <= 0 || validSeconds > MAX_VALID_SECONDS) return { status: "unknown" };

  const loginAt = loginSeconds * 1000;
  // 第 4 段是服务端给出的绝对时间，优先采用；解析不出来再用登录时间推算
  const declared = new Date(parts[3].replace(/\+/g, " ")).getTime();
  const expiresAt =
    Number.isFinite(declared) && declared > loginAt ? declared : loginAt + validSeconds * 1000;

  if (!Number.isFinite(expiresAt) || expiresAt <= loginAt) return { status: "unknown" };

  return { status: "ok", loginAt, expiresAt, validSeconds };
}
