/**
 * PK 昵称在 XML 里的表示形式（纯函数，无 IO）。
 *
 * A1：常规场次的昵称由 `<pkb>` / `<pkf>` 就地写入；控制器**按场次**算「该场缺就地昵称」
 * 的 uid 写成 `<!--pk_pending-->` 清单，由 `pk_nickname_backfill` 在文件闭合后统一查接口，
 * 结果集中写成 `<pk_users>`。同一 uid 在 A 场有昵称、B 场只有快照时仍会进清单 ——
 * XSL 的就地兜底按 `battle_id` 查，B 场借不到 A 场的昵称，缺口刻意不复用别场数据。
 * 单独成文件是为了让 controller（写待补清单）与 backfill（写映射表）共用同一套格式，
 * 也避免 backfill 反向依赖体积很大的 controller。
 *
 * ```xml
 * <i>
 *   ... 消息 ...
 *   <pk> ... 只有 uid / score 的快照 ... </pk>
 *   <pk_users><user uid="..." nick="..."/></pk_users>   ← backfill 写：反查到的昵称
 * </i>
 * <!--pk_pending 123,456-->                             ← flush 写：仍缺昵称的 uid
 * ```
 *
 * 1) `<pk_users>` 必须在根元素内：XSL 用全文 XPath `/i/pk_users/user[@uid=$uid]/@nick`
 *    查它（不是 `xsl:key`），位置无关但**必须**在 `<i>` 里；
 * 2) 待补清单必须是**注释**且放在 `</i>` **之后**：注释节点不会被 XSLT 内建模板输出，
 *    元素节点（如 `<pk_pending><uid>1</uid></pk_pending>`）会把 uid 原样渲染到页面上；
 * 3) 根元素之后允许出现注释（XML 规范的 Misc），所以文件仍是合法 XML；
 * 4) 注释内容不能含 `--`，故 uid 含连字符时丢弃该条（真实 uid 是纯数字）。
 *
 * ⚠️ XSL 零改动：`XML_PK_PLAYER` 的第三级兜底 `$n3` 本来就指向 `/i/pk_users`，
 *    排在 `$p1`(pkb) / `$p2`(pkf) 之后 ⇒ 后补值不会覆盖录制期就地写的权威昵称。
 *    只写 `uid` / `nick`：产品口径是只展示昵称，不补头像。
 */

import { XMLBuilder } from "fast-xml-parser";

/** 待补清单的注释标记，backfill 靠它判断「这份 XML 还有没有活要干」 */
export const PK_PENDING_MARK = "pk_pending";

/** 待补清单的完整正则（`[\w,]+` 覆盖数字 uid 与测试用短 id；不含 `-` 保证注释合法） */
const PK_PENDING_RE = /<!--\s*pk_pending\s+([\w,]+)\s*-->/;

/**
 * 构建 `<pk_users>` 映射表片段。
 *
 * 只输出真正拿到昵称的条目（`nick` 非空且 `nick !== uid`）：查不到的选手不写占位，
 * XSL 会退回显示 uid 本身。走 XMLBuilder 而不是手工拼字符串 —— 昵称是用户输入，
 * 可能含 `&`、`"`、`<`，漏转义一处就是整份 XML 解析失败。条目数很少（一场 2~9 人）。
 */
export function buildPkUserMapXml(pkUserNicknames: Map<string, string>): string {
  const entries = [...pkUserNicknames.entries()].filter(([uid, nick]) => nick && nick !== uid);
  if (entries.length === 0) return "";

  const builder = new XMLBuilder({
    ignoreAttributes: false,
    attributeNamePrefix: "@@",
    format: true,
  });
  return builder.build({
    pk_users: {
      user: entries.map(([uid, nick]) => ({ "@@uid": uid, "@@nick": nick })),
    },
  });
}

/**
 * 构建待补清单注释。空输入返回 `""`（调用方直接 append 无副作用）。
 *
 * @param uids 仍缺昵称的 uid（去重、保序）
 */
export function buildPkPendingComment(uids: string[]): string {
  const clean = [...new Set(uids)].filter((uid) => uid && !uid.includes("-"));
  if (clean.length === 0) return "";
  return `<!--${PK_PENDING_MARK} ${clean.join(",")}-->`;
}

/**
 * 从文件尾部文本里解析待补 uid。找不到标记时返回 `null`（区别于「找到但为空」）。
 *
 * 只应在文件尾部调用（清单永远在最后），解析失败返回 `null` 而不是抛错 ——
 * backfill 的主路径是「没有活就退出」，异常形态不该让录制收尾报错。
 */
export function parsePkPendingComment(tail: string): string[] | null {
  const match = PK_PENDING_RE.exec(tail);
  if (!match) return null;
  const uids = match[1]
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return uids.length > 0 ? uids : null;
}
