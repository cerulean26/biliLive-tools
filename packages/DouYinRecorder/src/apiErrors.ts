import { createHash } from "node:crypto";

/**
 * 把 cookie 转成「可诊断、不可复用」的指纹。
 *
 * 目的：保留排障最需要的信息（有没有 cookie、长度、是否带 ttwid、是不是同一份），
 * 但**不把凭据本身写进错误消息** —— 错误消息会进 `main.log` 与录制时间线。
 *
 * ⚠️ 不要在这里返回 cookie 的任何前缀/后缀：`ttwid`、`sessionid` 都可被直接重放。
 */
export function describeCookie(cookies?: string): string {
  if (!cookies) return "cookie=none";
  const fingerprint = createHash("sha256").update(cookies).digest("hex").slice(0, 8);
  const hasTtwid = /(?:^|;\s*)ttwid=/.test(cookies);
  return `cookieLen=${cookies.length} hasTtwid=${hasTtwid} fp=${fingerprint}`;
}
