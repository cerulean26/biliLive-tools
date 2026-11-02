/**
 * 抖音消息构造：把监听器回调收到的原始消息转成落库/落 XML 用的结构。
 *
 * 为什么独立成文件（2026-11-02 拆分自 index.ts）：
 * - 四个函数都是**纯函数**（入参 -> 返回值），不碰 `this` / `client` / `downloader`；
 * - 抽出来的原始动机就是可测：`save` 类开关原先埋在事件回调里，无法被测试覆盖；
 * - 上游 index.ts 中逐名 grep 这些符号均为 0 次 ⇒ 搬出去不产生同步冲突。
 *
 * 约定：不可用时返回 `null`（而不是空对象），由调用方丢弃。
 *
 * index.ts 仍 re-export 本文件的全部导出，包的公共 API 不变。
 */
import type { Message } from "@bililive-tools/manager";

import { sortPkPlayers } from "./pkNickname.js";

/**
 * 从 `WebcastRoomStatsMessage` 构造 `room_stats` 消息（纯函数，便于单测）。
 *
 * **取值口径只认 `displayValue`**：实测它与 `total` 恒等，是唯一精确的在线人数。
 * 不用 `RoomUserSeqMessage` —— 其 `total` 是滞后快照（同刻差 +219~-488 且随人数上升单调变负），
 * `onlineUserForAnchor` 是主播端口径的格式化文本（「1.3万」），都无法落到数值字段。
 *
 * 抽成纯函数的原因：`save` 开关原先埋在事件回调里，无法被测试覆盖。
 * 与 `buildPkScoreMessage` 同一约定：不可用时返回 `null`，由调用方丢弃。
 *
 * @param options.save 用户是否开启「在线人数」开关；`false` 时返回 `null`
 * @returns room_stats 消息；开关关闭或取不到人数时返回 `null`
 */
export function buildRoomStatsMessage(
  msg: {
    displayValue?: string | number;
    common?: { createTime?: string | number };
  },
  options: { useServerTimestamp: boolean; save?: boolean; now?: number },
): Message | null {
  const { useServerTimestamp, save = true } = options;
  if (!save) return null;

  const online = String(msg.displayValue ?? "");
  if (!online) return null;

  // 与上游 gift 同一口径：createTime 秒/毫秒混用，> 1e10 视为毫秒；不额外加守卫
  const createTime = Number(msg.common?.createTime);
  const timestamp = useServerTimestamp
    ? createTime > 9_999_999_999
      ? createTime
      : createTime * 1000
    : (options.now ?? Date.now());

  return {
    type: "room_stats",
    timestamp,
    online,
  };
}

/**
 * 从 `WebcastRoomRankMessage` 构造 `room_rank` 消息（纯函数，便于单测）。
 *
 * **数组顺序即名次**：`ranks[0]` 就是第 1 名，消息上不再另带 rank。依据是**消息级**未声明字段 3 里的
 * 显式 `rank` 实测为 1..9 递增、且前 3 名的 uid 与 `ranks` 逐一相等 —— 服务端已按名次排好。
 *
 * 只取 `user.id` / `user.nickName` / `user.AvatarThumb.uri` 三项。**不要 `scoreStr`**：条目级
 * `RoomRank` 虽然声明了 `score_str`(2) 与 `profile_hidden`(3)，但实测 204/204 条目都没下发过，
 * wire 上也找不到 `/2/bytes/2`、`/2/bytes/3` 这两条路径 ⇒ 贡献值这条路目前是死的，别在类型上假装有。
 *
 * ⚠️ 不要拿 `profileHidden` 当名次用：它是条目级已声明的 `bool`，与消息级承载 `rank` 的未声明
 * 字段不是同一个，按它读只会得到一个布尔值。
 *
 * @param options.useServerTimestamp 是否用服务端 createTime 作时间戳（与 `room_stats` 同一口径）
 * @param options.save 用户是否开启「贡献榜」开关；`false` 时返回 `null`
 * @returns room_rank 消息；开关关闭时返回 `null`；`ranks` 缺失/为空/全部缺 uid 时也返回 `null`
 */
export function buildRoomRankMessage(
  msg: {
    ranks?: {
      user?: {
        id?: string;
        nickName?: string;
        /** ⚠️ 首字母大写：proto 里字段名就是 `AvatarThumb`，与 `PkScore` 的小写下划线风格不同 */
        AvatarThumb?: { uri?: string } | null;
      } | null;
    }[];
    common?: { createTime?: string | number };
  },
  options: { useServerTimestamp: boolean; save?: boolean; now?: number },
): Message | null {
  const { useServerTimestamp, save = true } = options;
  if (!save) return null;

  const users: { uid: string; nick: string; avatarUri?: string }[] = [];
  for (const item of msg.ranks ?? []) {
    const user = item?.user;
    const uid = String(user?.id ?? "");
    // 缺 uid 的条目整条丢弃：uid 是 `<u>` 的唯一标识，缺了就无从关联
    // （`<rank_users>` 的键是 `(uid, 昵称)`，见 liveManager 的 `avatarKey`）。
    if (!uid) continue;
    const avatarUri = user?.AvatarThumb?.uri;
    users.push({
      uid,
      nick: String(user?.nickName ?? ""),
      ...(avatarUri ? { avatarUri } : {}),
    });
  }
  // 空榜不生成消息：写了会让 XSL 多出一个空表，且与「本场没有榜」无法区分。
  if (users.length === 0) return null;

  // 与上游 gift 同一口径：createTime 秒/毫秒混用，> 1e10 视为毫秒；不额外加守卫
  const createTime = Number(msg.common?.createTime);
  const timestamp = useServerTimestamp
    ? createTime > 9_999_999_999
      ? createTime
      : createTime * 1000
    : (options.now ?? Date.now());

  return {
    type: "room_rank",
    timestamp,
    users,
  };
}

/**
 * 从 `WebcastLinkMicMethod` 消息构造 `pk_score` 消息（纯函数，便于单测）。
 *
 * **为什么需要抽出来**：`msg.userScores` 在 proto 里是 `repeated`，抖音的
 * `WebcastLinkMicMethod` 也承载**非 PK 的普通连麦**（邀请/挂断等），这类消息
 * **不含 `user_scores`**。此时 protobufjs 的 `toObject` 会给出 `undefined`
 * （实测：空 repeated 字段不进对象），而 `for...of undefined` 会抛
 * `TypeError: msg.userScores is not iterable`。
 *
 * 该异常会被 `DouYinDanma.decode` 的 try/catch 吞掉（只打一行 console.error），
 * 后果是**整条 PK 分数消息被丢弃**，且不会有任何显式报错。
 *
 * 因此这里对 `userScores` 做空值归一：缺失/空数组时返回 `null`，由调用方跳过。
 *
 * @returns pk_score 消息；无有效选手时返回 `null`
 */
export function buildPkScoreMessage(
  msg: {
    userScores?: {
      userId?: string;
      score?: string;
      battleRank?: string;
      multiPkTeamScore?: string;
      multiPkTeamRank?: string;
    }[];
    common?: { createTime?: string | number };
    /** 单场 PK 标识（LinkMicMethod.battle_id = 104）。一条直播可打多场 PK，靠它把快照归属到场次。 */
    battleId?: string;
  },
  useServerTimestamp: boolean,
  now: number = Date.now(),
): {
  type: "pk_score";
  timestamp: number;
  battleId?: string;
  players: { uid: string; score: string; rank: string; teamScore: string; teamRank: string }[];
} | null {
  const userScores = msg.userScores ?? [];
  if (userScores.length === 0) return null;

  // 与上游 gift 同一口径：createTime 秒/毫秒混用，> 1e10 视为毫秒；不额外加守卫
  const createTime = Number(msg.common?.createTime);
  const timestamp = useServerTimestamp
    ? createTime > 9_999_999_999
      ? createTime
      : createTime * 1000
    : now;

  // 按名次确定性排序，消除抖音推送顺序逐帧轮转导致的表格行序乱跳
  const players = sortPkPlayers(
    userScores
      // 缺 userId 的项无法定位选手，直接跳过（避免写出 uid="undefined" 的脏行）
      .filter((s) => Boolean(s.userId))
      .map((s) => ({
        uid: s.userId as string,
        score: s.score ?? "0",
        rank: s.battleRank ?? "",
        teamScore: s.multiPkTeamScore ?? "",
        teamRank: s.multiPkTeamRank ?? "",
      })),
  );
  // 过滤后可能仍无有效选手（脏数据），此时不应产出空 players 的消息 ——
  // 空 players 的 <pk> 段既无意义、又会在 XSL 里渲染出空表。
  if (players.length === 0) return null;

  return {
    type: "pk_score",
    timestamp,
    // 缺省时整个键不出现（与 XML 里 team_* 的处理一致，避免写出 battle_id=""）
    ...(msg.battleId ? { battleId: msg.battleId } : {}),
    players,
  };
}

/**
 * 按「保存礼物图片 / 保存送礼用户头像」两个开关，决定礼物消息上是否带这两项资源路径。
 *
 * 关掉时**不采集**（而不是写进 XML 再过滤）：两者只被 XML 生成端消费，不采集即
 * `<gi>` 表不出现、`gift` 上没有 `a`，预览表格对应列留空（XSL 两列都有 `z:if` 守卫，
 * 不会输出空 src）。
 *
 * 判据用 `!== false` 而不是 `=== true`：老配置里没有这两个键，undefined 必须保持原有行为。
 * 抽成纯函数是为了可单测 —— 调用点在 `client.on("gift")` 回调里，无法直接覆盖。
 *
 * @param imageUri 礼物图标相对路径（`msg.gift.image?.uri`）
 * @param avatarUri 送礼者头像相对路径（`msg.user.AvatarThumb?.uri`）
 */
export function pickGiftAssets(
  imageUri: string | undefined,
  avatarUri: string | undefined,
  options: { saveIcon?: boolean; saveAvatar?: boolean },
): { imageUri?: string; avatar?: string } {
  return {
    ...(options.saveIcon !== false && imageUri ? { imageUri } : {}),
    ...(options.saveAvatar !== false && avatarUri ? { avatar: avatarUri } : {}),
  };
}
