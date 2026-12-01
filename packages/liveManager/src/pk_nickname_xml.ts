/**
 * PK 选手档案（昵称 + 可选头像）在 XML 里的表示形式（纯函数，无 IO）。
 *
 * 录制期把 `<pkb>` / `<pkf>` 里已掌握的档案汇总成全局 `<pk_users>`，在 `</i>` 之前落盘；
 * 文件闭合后再扫描 `<pk>` / `<pkb>` / `<pkf>` 中仍缺昵称的 uid，按需查接口并合并回同一张表。
 * 因此即使进程在接口查询前退出，本地已知档案也已经保存在 XML 里。
 *
 * ```xml
 * <i>
 *   ... 消息 ...
 *   <pk_users><user uid="..." nick="..." a="aweme-avatar/…"/></pk_users>
 * </i>
 * ```
 *
 * 1) `<pk_users>` 必须在根元素内：XSL 用全文 XPath `/i/pk_users/user[@uid=$uid]/@nick`
 *    与 `/@a` 查它（不是 `xsl:key`），位置无关但**必须**在 `<i>` 里；
 * 2) 它是**全局**表、不带 `battle_id`；`$n1/$n2` 与 `$p1/$p2/@a` 优先且逐级判空，
 *    所以不会盖掉录制期就地写的权威档案；
 * 3) 头像只写 `avatar_thumb.uri` 这个**相对路径**，不存会过期/带尺寸模板的完整 URL。
 */

import { XMLBuilder, XMLParser } from "fast-xml-parser";

/**
 * 后补查到的用户档案（来自同一次 profile 请求，不额外打接口）。
 *
 * `avatarUri` 可选：实测样本都带 `avatar_thumb.uri`，但不能假定所有账号都有；
 * 缺头像时昵称照常写入，XSL 只渲染昵称。
 */
export interface PkUserProfile {
  nickname: string;
  /** `avatar_thumb.uri`，形如 `aweme-avatar/tos-cn-avt-…`（不带 `100x100/` 前缀） */
  avatarUri?: string;
}

/** 只有真实昵称才算“昵称已补齐”；`nick === uid` 是占位，不能阻止接口补查。 */
export function hasPkNickname(uid: string, profile: PkUserProfile | undefined): boolean {
  return !!profile && !!profile.nickname && profile.nickname !== uid;
}

/**
 * 合并档案：已有真实昵称优先，后续来源只补缺失字段。
 *
 * 同一 uid 可能先收到带昵称无头像的 battle，后收到带头像无昵称的 finish；
 * 不能因为后者昵称为空就把前者的昵称覆盖掉。
 */
export function mergePkUserProfiles(
  target: Map<string, PkUserProfile>,
  profiles: Iterable<readonly [string, PkUserProfile]>,
): void {
  for (const [uid, incoming] of profiles) {
    if (!uid) continue;
    const current = target.get(uid);
    if (!current) {
      target.set(uid, { ...incoming });
      continue;
    }
    const nickname = hasPkNickname(uid, current)
      ? current.nickname
      : hasPkNickname(uid, incoming)
        ? incoming.nickname
        : current.nickname || incoming.nickname;
    const avatarUri = current.avatarUri || incoming.avatarUri;
    target.set(uid, { nickname, ...(avatarUri ? { avatarUri } : {}) });
  }
}

/**
 * 构建 `<pk_users>` 映射表片段。
 *
 * 昵称或头像至少有一项才输出；两者都没有的条目不写占位。昵称等于 uid 时只保留头像，
 * 否则 XSL 仍会退回显示 uid。走 XMLBuilder 而不是手工拼字符串 —— 昵称/uri 都来自外部，
 * 可能含 `&`、`"`、`<`，漏转义一处就是整份 XML 解析失败。
 */
export function buildPkUserMapXml(pkUserProfiles: Map<string, PkUserProfile>): string {
  const entries = [...pkUserProfiles.entries()].filter(([uid, profile]) => {
    if (!uid) return false;
    return hasPkNickname(uid, profile) || !!profile.avatarUri;
  });
  if (entries.length === 0) return "";

  const builder = new XMLBuilder({
    ignoreAttributes: false,
    attributeNamePrefix: "@@",
    format: true,
  });
  return builder.build({
    pk_users: {
      user: entries.map(([uid, profile]) => ({
        "@@uid": uid,
        ...(hasPkNickname(uid, profile) ? { "@@nick": profile.nickname } : {}),
        ...(profile.avatarUri ? { "@@a": profile.avatarUri } : {}),
      })),
    },
  });
}

/** 匹配根元素内的一个完整 `<pk_users>` 块；昵称中的 `<` 已被转义，不会提前结束匹配。 */
const PK_USERS_BLOCK_RE = /<pk_users\b[^>]*>[\s\S]*?<\/pk_users\s*>/g;

/** 合并旧实现可能留下的多个 `<pk_users>` 块，返回按 uid 合并后的全局表。 */
export function parsePkUserMapXml(xml: string): Map<string, PkUserProfile> {
  const profiles = new Map<string, PkUserProfile>();
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@@",
    parseTagValue: false,
    isArray: (name) => name === "user",
  });

  for (const match of xml.matchAll(PK_USERS_BLOCK_RE)) {
    const parsed = parser.parse(match[0]);
    const users = parsed?.pk_users?.user ?? [];
    for (const user of Array.isArray(users) ? users : [users]) {
      const uid = String(user?.["@@uid"] ?? "");
      const nickname = String(user?.["@@nick"] ?? "");
      const avatarUri = String(user?.["@@a"] ?? "");
      if (!uid || (!nickname && !avatarUri)) continue;
      mergePkUserProfiles(profiles, [[uid, { nickname, ...(avatarUri ? { avatarUri } : {}) }]]);
    }
  }
  return profiles;
}

/** 移除所有 `<pk_users>` 块；调用方随后在 `</i>` 前写入唯一的一张合并表。 */
export function removePkUserMapXml(xml: string): string {
  return xml.replace(PK_USERS_BLOCK_RE, "");
}

/**
 * 收集 `<pk>` / `<pkb>` / `<pkf>` 中出现过的选手 uid，去重且保持首次出现顺序。
 *
 * 只扫描这三种 PK 节点，避免把 `<pk_users>` 自身的 user 或其它业务的 uid 算进来。
 */
export function collectPkUids(xml: string): string[] {
  const uids: string[] = [];
  const seen = new Set<string>();
  const pkBlockRe = /<(pk|pkb|pkf)\b[^>]*>[\s\S]*?<\/\1\s*>/g;
  const uidAttrRe = /\buid\s*=\s*(["'])(.*?)\1/g;

  for (const block of xml.matchAll(pkBlockRe)) {
    for (const match of block[0].matchAll(uidAttrRe)) {
      const uid = match[2];
      if (!uid || seen.has(uid)) continue;
      seen.add(uid);
      uids.push(uid);
    }
  }
  return uids;
}
