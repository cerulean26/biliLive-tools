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
import type { Message, PkPlayerProfile } from "@bililive-tools/manager";

import { sortPkPlayers } from "./pkPlayerSort.js";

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

/** 落库的榜上人数上限：字段 2 恒 3 条，正好对应 XSL 表的 3 列。 */
export const RANK_TOP_N = 3;

/** `ranks[].user` 的真实结构（字段 2，proto `Data.Rank`）。 */
interface RankUserLike {
  id?: string;
  nickName?: string;
  /** ⚠️ 首字母大写：proto 里字段名就是 `AvatarThumb`，与 `PkScore` 的小写下划线风格不同 */
  AvatarThumb?: { uri?: string } | null;
  /** 头像框装扮（proto `Border = 25`）；只取 `icon.uri`，`thumbIcon` 与它是同一张图 */
  Border?: { icon?: { uri?: string } | null } | null;
}

/**
 * 从 `WebcastRoomRankMessage` 构造 `room_rank` 消息（纯函数，便于单测）。
 *
 * **只读字段 2（`ranks`），截前 {@link RANK_TOP_N} 名**：本仓库 9 份 rank 转储中该字段出现率
 * 9/9、恒 3 条；字段 3（`audience_ranks`）虽带贡献值但只出现 6/9，且前 3 的 user 对象与字段 2
 * 逐字相同。按需求放弃金额展示，因此不再读字段 3，改从字段 2 取人并按 `Border.icon.uri`
 * 附带头像框相对路径（实测 2026-12-04 小软日记：278/278 条中 1 个 uid 带框，CDN 200）。
 *
 * **数组顺序即名次**：index 0 = 第 1 名，不再另存一份。
 * ⚠️ 字段 3 仅有 `score` 时本函数不再产出快照：该场景在 9 份样本中未出现。
 *
 * @param options.useServerTimestamp 是否用服务端 createTime 作时间戳（与 `room_stats` 同一口径）
 * @param options.save 用户是否开启「贡献榜」开关；`false` 时返回 `null`
 * @returns room_rank 消息；开关关闭时返回 `null`；`ranks` 缺失/为空/全部缺 uid 时也返回 `null`
 */
export function buildRoomRankMessage(
  msg: {
    /** 字段 2：权威来源，恒 3 条、无贡献值，但带头像框 */
    ranks?: { user?: RankUserLike | null }[];
    /** 字段 3：不再读取，仅为兼容调用方保留 */
    audienceRanks?: { user?: RankUserLike | null; score?: unknown }[];
    common?: { createTime?: string | number };
  },
  options: { useServerTimestamp: boolean; save?: boolean; now?: number },
): Message | null {
  const { useServerTimestamp, save = true } = options;
  if (!save) return null;

  const source = msg.ranks ?? [];

  const users: { uid: string; nick: string; avatarUri?: string; frameUri?: string }[] = [];
  for (const item of source) {
    // 判在取 uid 之前：缺 uid 被跳过的条目不该占名额，否则会少写一个真实名次
    if (users.length >= RANK_TOP_N) break;
    const user = item?.user;
    const uid = String(user?.id ?? "");
    // 缺 uid 的条目整条丢弃：uid 是 `<u>` 的必要标识，缺了就无从关联
    // （首见头像/头像框的键是 `(uid, 昵称)`，见 liveManager 的 `avatarKey`）。
    if (!uid) continue;
    const avatarUri = user?.AvatarThumb?.uri;
    const frameUri = user?.Border?.icon?.uri;
    users.push({
      uid,
      nick: String(user?.nickName ?? ""),
      ...(avatarUri ? { avatarUri } : {}),
      ...(frameUri ? { frameUri } : {}),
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
 * `linkMicBattle` / `linkMicBattleFinish` 里 `user_infos` 单条的结构（两处完全一致）。
 *
 * ⚠️ 头像字段名是 `avatarThumb`（proto 里 `avatar_thumb`），与 `PkScore` 那套
 * `multi_pk_team_score` 风格不同，别写成 `AvatarThumb`（那是 roomRank 的 `user` 字段）。
 */
type BattleUserInfoLike = {
  user?: {
    userId?: string;
    userIdStr?: string;
    nickName?: string;
    avatarThumb?: { uri?: string } | null;
  } | null;
  /** 1=胜 / 2=负 / 3=平局或作废（实测；只有结束消息带） */
  pkResult?: number;
  /** 多人 PK 的队伍编号（uint64 字符串），1v1 不下发 */
  multiPkTeamId?: string;
};

/**
 * `linkMicBattleFinish` 的 `battle_scores` 单项（`.toJSON()` 之后的口径）。
 *
 * `score` 是 int32 所以是 number，其余 uint64 已被 toJSON 转成十进制字符串。
 * 字段号见 `dy.proto` 的 `BattleScore`（取自 Data.BattleScore，**不是** UserScores）。
 */
type BattleScoreLike = {
  score?: number;
  userId?: string;
  userIdStr?: string;
  battleRank?: string;
  multiPkTeamScore?: string;
  multiPkTeamRank?: string;
};

/** 一条 battle 选手：uid/昵称/头像，可选带胜负、队伍与终局分数 */
interface BattlePlayer extends PkPlayerProfile {
  result?: number;
  teamId?: string;
  /** 终局分数（`battle_scores.score`，int32 转字符串）。缺失时属性整个省掉 */
  score?: string;
  /** 终局名次 */
  rank?: string;
  /** 团队赛阵营分数；1v1 不下发 */
  teamScore?: string;
  teamRank?: string;
}

/**
 * 把 `user_infos` 摊平成基础选手档案（uid/昵称/头像）。
 *
 * ⚠️ **必须排序**：`user_infos` 是 map，键顺序取决于 protobufjs 的 map 实现与解码顺序，
 * 同一场消息重复到达时可能不同 ⇒ 不排序会让同一条消息两次写入产出不同字节序。
 * 也不按 rank/score 排 —— 这两项在 battle 消息里根本不存在（分数在 `LinkMicMethod`）。
 *
 * uid 以 value 里的 `userIdStr` 为准：`user_id` 是 int64，19 位时被 float64 舍入丢低位。
 * 键在 protobufjs 8.x 的 `toJSON()` 已是十进制 uid 串。
 *
 * 这里**不**带胜负：`<pkb>` 只写档案，胜负属于收尾（见 {@link collectFinishPlayers}）。
 */
function collectBattlePlayers(
  userInfos: Record<string, BattleUserInfoLike> | undefined,
): PkPlayerProfile[] {
  const players: PkPlayerProfile[] = [];
  for (const info of Object.values(userInfos ?? {})) {
    const user = info?.user;
    const uid = user?.userIdStr || user?.userId;
    if (!uid) continue;
    players.push({
      uid,
      nick: String(user?.nickName ?? ""),
      ...(user?.avatarThumb?.uri ? { avatarUri: user.avatarThumb.uri } : {}),
    });
  }
  // 纯字符串比较而非 localeCompare：后者依赖运行环境的 locale，会让同一份数据
  // 在不同机器上排出不同顺序（本项目其它排序一律用显式比较，见 sortPkPlayers）。
  players.sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
  return players;
}

/**
 * 收尾选手：基础档案 + 该场胜负（`pkResult`）、队伍（`multiPkTeamId`）与
 * 终局分数（`battle_scores`）。
 *
 * 复用 {@link collectBattlePlayers} 保证两个节点的选手顺序一致 ——
 * XSL 的「结果」摘要与明细表因此永远对得上同一行。
 *
 * **分数只附加给已有档案的选手**：`battle_scores` 里出现但 `user_infos` 里没有的 uid
 * 不新建行 —— `<pkf>` 是档案表，凭空多出一行只有 uid 的选手，会让预览里出现
 * 无昵称的孤立行，也不符合「没收到档案就不写人」的既有口径。
 *
 * @param battleScores `LinkMicBattleFinish.battle_scores`；缺失或为空时结果与之前完全一致
 */
function collectFinishPlayers(
  userInfos: Record<string, BattleUserInfoLike> | undefined,
  battleScores: BattleScoreLike[] | undefined,
): BattlePlayer[] {
  const byUid = new Map<string, BattleUserInfoLike>();
  for (const info of Object.values(userInfos ?? {})) {
    const uid = info?.user?.userIdStr || info?.user?.userId;
    if (uid) byUid.set(uid, info);
  }
  const scoreByUid = new Map<string, BattleScoreLike>();
  for (const item of battleScores ?? []) {
    // 与 user_infos 同一口径：优先未舍入的 userIdStr（19 位 ID 经 float64 会丢低位）
    const uid = item?.userIdStr || item?.userId;
    if (uid) scoreByUid.set(uid, item);
  }
  return collectBattlePlayers(userInfos).map((player) => {
    const info = byUid.get(player.uid);
    const score = scoreByUid.get(player.uid);
    return {
      ...player,
      ...(typeof info?.pkResult === "number" ? { result: info.pkResult } : {}),
      ...(info?.multiPkTeamId ? { teamId: info.multiPkTeamId } : {}),
      // 缺失时整个属性省掉（不写 score=""），与 XML 侧「没值不产生空属性」一致。
      // score 用 typeof 判断而非真值判断：0 分是有效值，不能当缺失。
      ...(typeof score?.score === "number" ? { score: String(score.score) } : {}),
      ...(score?.battleRank ? { rank: score.battleRank } : {}),
      ...(score?.multiPkTeamScore ? { teamScore: score.multiPkTeamScore } : {}),
      ...(score?.multiPkTeamRank ? { teamRank: score.multiPkTeamRank } : {}),
    };
  });
}

/**
 * 从 `WebcastLinkMicBattleMethod` 构造 `pk_battle` 消息（纯函数，便于单测）。
 *
 * 这条消息唯一的落点是 XML 的 `<pkb>`：一场 PK 一条，携带开赛时刻/时长/发起方，
 * 以及**选手昵称与头像**（`<pk>` 分数快照只带 uid，昵称靠这里按 battle_id 翻译）。
 *
 * @returns 既无 battleId 也无选手时返回 `null`（写出去会是一个空节点）
 */
export function buildPkBattleMessage(
  msg: {
    battleSettings?: {
      battleId?: string;
      startTimeMs?: string;
      duration?: string;
      initiatorId?: string;
      battleType?: number;
    };
    userInfos?: Record<string, BattleUserInfoLike>;
    common?: { createTime?: string | number };
  },
  useServerTimestamp: boolean,
  now: number = Date.now(),
): Message | null {
  const settings = msg.battleSettings ?? {};
  const players = collectBattlePlayers(msg.userInfos);
  if (!settings.battleId && players.length === 0) return null;

  const createTime = Number(msg.common?.createTime);
  const timestamp = useServerTimestamp
    ? createTime > 9_999_999_999
      ? createTime
      : createTime * 1000
    : now;

  return {
    type: "pk_battle",
    timestamp,
    ...(settings.battleId ? { battleId: settings.battleId } : {}),
    // 起止时刻/时长一律原样透传字符串（uint64 与整数都不做数值换算）：
    // 换算发生在写 XML 时的展示层，这里改了会让「原值」不可恢复。
    ...(settings.startTimeMs ? { startTimeMs: settings.startTimeMs } : {}),
    ...(settings.duration ? { duration: settings.duration } : {}),
    ...(settings.initiatorId ? { initiatorId: settings.initiatorId } : {}),
    ...(typeof settings.battleType === "number" ? { battleType: settings.battleType } : {}),
    players,
  };
}

/**
 * 从 `WebcastLinkMicBattleFinishMethod` 构造 `pk_finish` 消息（纯函数，便于单测）。
 *
 * 落点是 XML 的 `<pkf>`：结束时刻、结束原因、每位选手的胜负、队伍编号与
 * **终局分数**（`battle_scores`，2026-11-05 起）。
 *
 * ⚠️ 结束消息**成对到达**（同 battle_id、同 createTime、内容逐字相同，只有 msgId 不同；
 * 实测 4 场收到 8 条）⇒ 去重必须由调用方按 `battleId` 做，不能靠 msgId。
 *
 * @returns 无 battleId 且无选手时返回 `null`（只有 `battle_scores` 不算有选手：
 * 没有档案的分数无法在 `<pkf>` 里成行，见 {@link collectFinishPlayers}）
 */
export function buildPkFinishMessage(
  msg: {
    battleSettings?: { battleId?: string };
    endReason?: number;
    cutShortWin?: boolean;
    userInfos?: Record<string, BattleUserInfoLike>;
    battleScores?: BattleScoreLike[];
    common?: { createTime?: string | number };
  },
  useServerTimestamp: boolean,
  now: number = Date.now(),
): Message | null {
  const battleId = msg.battleSettings?.battleId;
  const players = collectFinishPlayers(msg.userInfos, msg.battleScores);
  if (!battleId && players.length === 0) return null;

  const createTime = Number(msg.common?.createTime);
  const timestamp = useServerTimestamp
    ? createTime > 9_999_999_999
      ? createTime
      : createTime * 1000
    : now;

  return {
    type: "pk_finish",
    timestamp,
    ...(battleId ? { battleId } : {}),
    ...(typeof msg.endReason === "number" ? { endReason: msg.endReason } : {}),
    // 只认 `true`：false 与缺失同义，留着会让下游写出 `cut="0"` 或三态判断
    ...(msg.cutShortWin === true ? { cutShortWin: true } : {}),
    players,
  };
}

/**
 * 按「保存礼物图片 / 保存送礼用户头像」两个开关，决定礼物消息上是否带这两项资源路径。
 *
 * 关掉时**不采集**（而不是写进 XML 再过滤）：两者只被 XML 生成端消费，不采集即
 * `gift` 上没有 `icon` / `a`，预览表格对应列留空（XSL 两列都有 `z:if` 守卫，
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

/** 公域徽章条目的最小结构（生产侧来自 `Image`，测试可直接构造） */
export interface BadgeImageLike {
  uri?: string;
  imageType?: number;
  content?: {
    name?: string;
    fontColor?: string;
    level?: string;
    alternativeText?: string;
  };
  isAnimated?: boolean;
}

/** `PublicAreaBadgeInfo` 的最小结构：两种 map 键形态与 badgeList 顺序都要兼容 */
export interface PublicBadgeInfoLike {
  badgeInfoMap?: Record<string, BadgeImageLike>;
  badgeList?: Array<string | number>;
}

/** 单枚徽章在 `@badges` 里的编码：`键=相对uri`；键为解码后的十进制串 */
export interface BadgeAssets {
  /** `1=webcast/...|6=webcast/...|...`，按 `badgeList` 顺序，含分隔符的异常 uri 已跳过 */
  badgeUris?: string;
  /** 键 12 的 `content.name`（星守护名字）；无名字或 uri 为空时不写 */
  starGuardName?: string;
  /** 键 6 的 `content.level`；平台没下发该键时**不存在**（不再写 "0" 占位） */
  level?: string;
  /**
   * 键 12 的 `content.level`。
   *
   * 灰态粉丝团（平台不下发键 12）改取 `FansClub.data.level`，同时置 `clubState`；
   * 无粉丝团时仍然不存在。
   */
  clubLevel?: string;
  /**
   * 粉丝团灰态标记：只有「公域徽章无键 12 + `FansClub.data.level > 0` +
   * `userFansClubStatus === 2`（proto 字段 `user_fans_club_status`，运行时驼峰；实测 2=熄灭）」
   * 三者同时成立才写 `"gray"`。
   *
   * 目的是让产物能区分「灰态」与「没有粉丝团」—— 两者在 `PublicAreaBadgeInfo`
   * 层面同形（都无键 12），唯一差别在 `FansClub.data`。此时 `clubLevel` 取
   * `FansClub.data.level`，预览以灰色数字展示（写法 B）。
   */
  clubState?: "gray";
}

const BADGE_KEY_LEVEL = "6";
const BADGE_KEY_FANS_CLUB = "12";

const nonEmptyString = (value: unknown): string | undefined => {
  if (value === undefined || value === null) return undefined;
  const text = String(value);
  return text === "" ? undefined : text;
};

/**
 * 把 `badgeInfoMap` 的键还原成十进制串。
 *
 * 两种形态并存：8.x `toJSON()` 已还原成十进制串；旧 dump（protobufjs 7.x 的
 * `$util.longToHash()`）是 8 字节小端哈希串。后者按小端逐字节解出，
 * ⛔ 不能只看首字节 —— 那只是当前样本键都 < 256 的巧合。
 */
export function decodeBadgeMapKey(raw: string): string {
  if (/^\d+$/.test(raw)) return raw;
  let value = 0n;
  for (let i = raw.length - 1; i >= 0; i--) {
    value = (value << 8n) | BigInt(raw.charCodeAt(i) & 0xff);
  }
  return value.toString();
}

/**
 * 从 `PublicAreaBadgeInfo` 采集徽章资源与公开等级。
 *
 * - `@badges` 只取非空 `uri`，按 `badgeList` 的**解码后键序列**排列（map 插入序在
 *   645/10,392 条里与之不同，不能按 map 顺序）；`badgeList` 缺失时降级用 map 枚举序
 *   （纯数字键由 JS 引擎按数值升序枚举，不等于写入序 —— 这是降级路径的固有行为）。
 * - `uri` 含 `|` 或 `=` 会破坏 `@badges` 编码，整枚跳过（实测 104 个 uri 均未命中）。
 * - `level` / `clubLevel` 分别取键 6 / 12 的 `content.level`，**没有就留空**；
 *   不写 "0" 占位 —— 那会让「无数据」和「等级为 0」在产物里不可区分。
 * - 灰态粉丝团（写法 B）：平台熄灭粉丝团时不下发键 12，但 `FansClub.data` 仍带等级。
 *   此时从 `options.fansClub` 补 `clubLevel` 并置 `clubState = "gray"`，让预览能用灰色
 *   数字区分「灰态」与「没有粉丝团」（两者在 `PublicAreaBadgeInfo` 层面同形）。
 *   只认实测枚举 `userFansClubStatus === 2`（字段名以运行时为准，⛔ 不是 `status`）；
 *   其它值宁可留空，不误标灰态。
 *   键 12 存在时不走这条 —— 公开等级以 `content.level` 为准，不被 `FansClub` 覆盖。
 * - `starGuardName` 只取键 12 的 `content.name`，且该枚 uri 必须有效，避免无图的孤字。
 *   名字单独放一个属性，不塞进 `@badges`，以免与分隔符冲突。
 * - `options.saveBadge === false` 时五项**全部不产出**（出口过滤，不是入口短路）：
 *   解析逻辑与开关无关，只有「写不写」受它控制；将来若只想关徽章图、保留等级，改这里即可。
 *
 * 抽成纯函数便于单测 —— 三条 comment 路径都在事件回调里，无法直接覆盖。
 */
export function pickBadgeAssets(
  info: PublicBadgeInfoLike | undefined | null,
  options?: {
    saveBadge?: boolean;
    /**
     * `FansClub.data` 原样传入。字段名必须是运行时的 `userFansClubStatus`
     * （⛔ 不是 `status`：`status` 在 data 上不存在，读它恒为 undefined，
     * 灰态分支会静默失效 —— 2026-12-07 14:58 产物实测踩过）。
     */
    fansClub?: {
      level?: number | string | null;
      userFansClubStatus?: number | string | null;
    };
  },
): BadgeAssets {
  const result: BadgeAssets = {};
  const map = info?.badgeInfoMap;
  if (!map) return result;

  // 先把两种键形态统一成十进制串；Map 保留插入序，作为 badgeList 缺失时的降级顺序。
  const decoded = new Map<string, BadgeImageLike>();
  for (const [rawKey, image] of Object.entries(map)) {
    if (!image) continue;
    decoded.set(decodeBadgeMapKey(rawKey), image);
  }

  const keys: string[] = [];
  const seen = new Set<string>();
  const list = info?.badgeList;
  if (Array.isArray(list) && list.length > 0) {
    for (const rawKey of list) {
      const key = decodeBadgeMapKey(String(rawKey));
      if (decoded.has(key) && !seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
  }
  for (const key of decoded.keys()) {
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }

  const parts: string[] = [];
  let starGuardName: string | undefined;
  for (const key of keys) {
    const image = decoded.get(key)!;
    const levelText = nonEmptyString(image.content?.level);
    if (key === BADGE_KEY_LEVEL && levelText) result.level = levelText;
    if (key === BADGE_KEY_FANS_CLUB && levelText) result.clubLevel = levelText;

    const uri = nonEmptyString(image.uri);
    if (key === BADGE_KEY_FANS_CLUB) {
      const name = nonEmptyString(image.content?.name);
      // 无 uri 的徽章不写：既没有图可显示，也不能让名字变成孤字。
      if (uri && name) starGuardName = name;
    }
    if (!uri || uri.includes("|") || uri.includes("=")) continue;
    parts.push(`${key}=${uri}`);
  }

  // 灰态粉丝团（写法 B）：公域徽章没有键 12，但 `FansClub.data` 仍有等级。
  // 判定顺序与产物语义一一对应：键 12 在 → 公开，用 `content.level`；
  // 键 12 不在 + level>0 + userFansClubStatus=2 → 灰态，补等级并打标；其余 → 无粉丝团，两者都不写。
  if (!decoded.has(BADGE_KEY_FANS_CLUB)) {
    const grayLevel = nonEmptyString(options?.fansClub?.level);
    // ⛔ 字段名是 `userFansClubStatus`：data 上没有 `status`，读错恒为 undefined，
    // 灰态分支会静默失效（2026-12-07 14:58 产物实测踩过）。
    const grayStatus = Number(options?.fansClub?.userFansClubStatus);
    if (grayLevel && Number(grayLevel) > 0 && grayStatus === 2) {
      result.clubLevel = grayLevel;
      result.clubState = "gray";
    }
  }

  if (parts.length > 0) result.badgeUris = parts.join("|");
  if (starGuardName) result.starGuardName = starGuardName;
  // 出口过滤：五项一起丢弃。入口短路也能达到同样效果，但一旦将来要「只关徽章图、
  // 保留等级」，出口过滤只需把下面这一行换成只删两个键，入口短路要重构整个函数。
  if (options?.saveBadge === false) return {};
  return result;
}
