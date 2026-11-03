/**
 * PK 昵称在 XML 里的两种表示形式（纯函数，无 IO）。
 *
 * 为什么单独成文件：`xml_stream_controller`（写）与 `pk_nickname_backfill`（事后补）
 * 都要产出**逐字一致**的格式，任一方向改动都必须同步另一方向；放在 controler 里会让
 * backfill 反向依赖 controller，形成环，且 controller 体积已经很大。
 *
 * 两块内容的时序与位置约束（改动前务必读完）：
 *
 * ```xml
 * <i>
 *   ... 消息 ...
 *   <pk_users><user uid="..." nick="..."/></pk_users>   ← flush 写：已拿到的昵称
 * </i>
 * <!--pk_pending 123,456-->                             ← flush 写：仍缺昵称的 uid
 * ```
 *
 * 1) `<pk_users>` 必须在根元素内（XSL 用全文 XPath `pk_users/user[@uid=$pkUid]/@nick` 查它，
 *    不是 `xsl:key`，所以位置无关、但**必须**在 `<i>` 里）；
 * 2) 待补清单必须是**注释**且放在 `</i>` **之后**：注释节点不会被 XSLT 内建模板输出，
 *    而元素节点（如 `<pk_pending><uid>1</uid></pk_pending>`）会被内建模板把文本节点
 *    原样输出到渲染结果里，导致页面出现一串 uid；
 * 3) 根元素之后允许出现注释（XML 规范的 Misc），所以 `</i>` 后再写注释是合法 XML；
 * 4) 注释内容不能含 `--`，故 uid 里出现连字符时直接丢弃该条（真实 uid 是纯数字）。
 */

import { XMLBuilder } from "fast-xml-parser";

/** 待补清单的注释标记，backfill 靠它判断「这份 XML 还有没有活要干」 */
export const PK_PENDING_MARK = "pk_pending";

/** 待补清单的完整正则（`[\w,]+` 覆盖数字 uid 与测试用的短 id；不含 `-` 保证注释合法） */
const PK_PENDING_RE = /<!--\s*pk_pending\s+([\w,]+)\s*-->/;

/**
 * 构建 `<pk_users>` 映射表片段。
 *
 * 只输出真正拿到昵称的条目（`nick` 非空且 `nick !== uid`），没有昵称的选手（接口查不到、
 * battle 未送达）不写入，XSL 渲染时会退回显示 uid 本身。
 *
 * 走 XMLBuilder 而非手工拼字符串：昵称是用户输入，可能包含 `&`、`"`、`<` 等字符，
 * 手工拼接必须自己转义（漏一处就是整份 XML 解析失败）。条目数很少（一场 PK 通常 2-9 人），
 * 构建开销可忽略。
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
 * 构建待补清单注释。
 *
 * @param uids 仍缺昵称的 uid（去重、保序）。空数组时返回 `""`（调用方直接 append 无副作用）。
 */
export function buildPkPendingComment(uids: string[]): string {
  const clean = [...new Set(uids)].filter((uid) => uid && !uid.includes("-"));
  if (clean.length === 0) return "";
  return `<!--${PK_PENDING_MARK} ${clean.join(",")}-->`;
}

/**
 * 从一段文件尾部文本里解析待补 uid。找不到标记时返回 `null`（区别于「找到但为空」）。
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
