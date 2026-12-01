import { AnyObject, UnknownObject } from "./utils.js";

export type ChannelId = string;

export const Qualities = ["lowest", "low", "medium", "high", "highest"] as const;
export const DouyuQualities = [0, 2, 3, 4, 8] as const;
// 14100: 2K HDR；14000：2K；4200：HDR(10M)；0：原画；8000：蓝光8M；4000：蓝光4M；2000：超清；500：流畅
export const HuYaQualities = [
  0, 20000, 14100, 14000, 10000, 8000, 4200, 4000, 2000, 500, -1,
] as const;
export const DouYinQualities = ["origin", "uhd", "hd", "sd", "ld", "ao", "real_origin"] as const;
export type Quality = string | number;

export interface MessageSender<E extends AnyObject = UnknownObject> {
  uid?: string;
  name: string;
  avatar?: string;
  extra?: E;
}

export interface Comment<E extends AnyObject = UnknownObject> {
  type: "comment";
  timestamp: number;
  text: string;
  mode?: number;
  color?: string;
  sender?: MessageSender;
  extra?: E;
}

export interface GiveGift<E extends AnyObject = UnknownObject> {
  type: "give_gift";
  timestamp: number;
  name: string;
  count: number;
  price: number;
  text?: string;
  cost?: number;
  color?: string;
  /** 礼物图标的相对路径（抖音形如 webcast/xxx.png，由消费方自行拼 CDN 前缀） */
  imageUri?: string;
  /**
   * 礼物 ID。礼物名**不是**唯一标识（实测「点亮粉丝团」同时对应 giftId 6937/6938 且两图不同），
   * 只能靠 ID 区分，故消息上必须带它才能查图标表。
   * 用字符串承载：上游 proto 里是 uint64，运行时是 Long 对象。
   */
  giftId?: string;
  sender?: MessageSender;
  extra?: E;
}

export interface Guard<E extends AnyObject = UnknownObject> {
  type: "guard";
  timestamp: number;
  name: string;
  count: number;
  price: number;
  level: number;
  text?: string;
  cost?: number;
  color?: string;
  sender?: MessageSender;
  extra?: E;
}

export interface SuperChat<E extends AnyObject = UnknownObject> {
  type: "super_chat";
  timestamp: number;
  text: string;
  price: number;
  sender?: MessageSender;
  extra?: E;
}

export interface PkScore {
  type: "pk_score";
  timestamp: number;
  /**
   * 单场 PK 标识。一场直播可打多场 PK，快照只凭时间戳无法归属；
   * 由 `LinkMicMethod.battle_id` 带出。XSL 按它分组渲染，避免多场 PK 串成一张表。
   */
  battleId?: string;
  players: {
    uid: string;
    score: string;
    rank?: string;
    teamScore?: string;
    teamRank?: string;
  }[];
}

/**
 * 直播间在线人数采样。
 *
 * 值取自 `RoomStatsMessage.displayValue`（与 `total` 恒等）—— 这是唯一精确反映在线人数的字段：
 * `RoomUserSeqMessage` 的 `total` 是滞后快照（与 roomStats 同刻差 +219~-488，且随人数上升单调变负），
 * `onlineUserForAnchor` 是主播端口径的格式化文本（「1.3万」）。
 * 用字符串承载：proto 里是 int64，`toJSON()` 输出字符串。
 */
export interface RoomStats {
  type: "room_stats";
  timestamp: number;
  online: string;
}

/**
 * 直播间贡献榜（前三名）快照。
 *
 * 取值来自 `WebcastRoomRankMessage` 的**字段 3**（proto 名 `audience_ranks`，实测 9 条），
 * 由 `buildRoomRankMessage` **截前 3 名**后交付：字段 3 是唯一带贡献值（`score`）的通道，
 * 字段 2 的 `ranks` 只有 3 条 user、没有任何金额，仅作兜底。
 * 名次仍靠**数组顺序**（index 0 = 第 1 名）：字段 3 虽然带显式 `rank`，实测与下标恒等，不额外落一份。
 * ⚠️ 条目级 `RoomRank.scoreStr(2)` / `profileHidden(3)` 实测 204/204 从未下发，别按它们读。
 * ⚠️ 服务端把它当**状态广播**：同一份快照按 ~1.4 s 节拍重推，甚至换新 msgId 而内容逐字不变
 * （实测 30 s 收到 21 条，只有 3 个 msgId 且三者内容相同）。去重见控制器的 `lastRank`。
 */
export interface RoomRank {
  type: "room_rank";
  timestamp: number;
  /** 顺序即名次（index 0 = 第 1 名），最多 3 条。 */
  users: {
    uid: string;
    nick: string;
    /** 头像相对路径（实测全是 `100x100/aweme-avatar/…`，无扩展名，由消费方拼 CDN 前缀） */
    avatarUri?: string;
    /** 贡献值原样十进制串（音浪），**不做万/亿格式化**；来源缺失时该属性缺席，显示层须能留空 */
    score?: string;
  }[];
}

/** PK 选手的静态信息（昵称/头像）。两处 battle 消息的 `user_infos` 结构完全一致。 */
export interface PkPlayerProfile {
  uid: string;
  /** 昵称。⚠️ 可能为空串（battle 未下发 nickName），此时 XML 不写 `@nick`，XSL 退回显示 uid */
  nick: string;
  /**
   * 头像相对路径（实测 `100x100/aweme-avatar/…`，无扩展名，由 XSL 拼 CDN 前缀）。
   *
   * ⚠️ 存整段 uri 而不是去掉 `100x100/` 段：那一段是 CDN 的尺寸前缀，
   * XSL 的 `otherwise` 分支直接把它接在域名后面（`/aweme/{uri}.jpeg`），
   * 若在别处再补一次 `100x100/` 会 403。
   */
  avatarUri?: string;
}

/**
 * 单场 PK 的开局（每场一条，`linkMicBattle` 到达时就地写入 XML）。
 *
 * 为什么单独成节点而不是挂到每条 `<pk>` 快照上：一场 PK 有 150+ 条分数快照，
 * 元数据逐条重复会把 PK 段撑大数倍（实测 `<pk>` 段已占文件 17.6%）。
 * 就地写（不学 `<pk_users>` 集中到末尾）是因为 XML 单向追加 —— 崩溃时已写部分不会丢。
 *
 * **PK 昵称的唯一权威来源就是这里与 {@link PkFinish}**：`<pk>` 快照只带 uid，
 * XSL 按 `battle_id` 查本节点翻译。因此两者都写昵称（缺 battle 时 finish 仍能兜住，
 * 实测 3/3 录制里所有场次至少收到其中一个）。
 */
export interface PkBattle {
  type: "pk_battle";
  timestamp: number;
  /** 场次键（`LinkMicBattleMethod.battle_settings.battle_id`）。缺失时 `<pkb>` 不写该属性 */
  battleId?: string;
  /** 开赛时刻，服务端毫秒（`battleSettings.startTimeMs`）。**不由首条快照推算**：实测晚 1.5 s */
  startTimeMs?: string;
  /** 计划时长（秒，实测 300）。用于算剩余时间与判「提前结束」 */
  duration?: string;
  /** 发起方 uid */
  initiatorId?: string;
  /** 赛制枚举（`battleType`）。实测 1v1 一律不下发，只有多人赛才有值 ⇒ 可选 */
  battleType?: number;
  players: PkPlayerProfile[];
}

/**
 * 单场 PK 的收尾（每场一条，`linkMicBattleFinish` 到达时就地写入 XML）。
 *
 * ⚠️ 同一条结束消息会**成对到达**（同 battle_id、同 createTime、内容逐字相同，
 * 只有 msgId 不同，实测 4 场收到 8 条）⇒ 去重键必须是 `battle_id`。
 */
export interface PkFinish {
  type: "pk_finish";
  timestamp: number;
  battleId?: string;
  /**
   * 结束原因。权威 proto 为裸 `int32`、无枚举，实测只见过 1 / 4 / 13；缺省是 proto3 省略 0，
   * **不等于「正常打满」**（计划 600 s 实际 508 s 的一场仍缺省）。值域不全 ⇒ 不得据此翻译文案；
   * 下游只用「是否缺省」区分正常/非正常结束，非正常结束不展示胜负摘要。
   */
  endReason?: number;
  /** 提前结束时的胜负标记；实测 44 条 finish 从未下发，仅保留字段定义 */
  cutShortWin?: boolean;
  players: (PkPlayerProfile & {
    /** 该选手本场结果。实测：1=胜 / 2=负 / 3=平局或作废（`endReason=4` 时双方都是 3）；非正常结束时不展示 */
    result?: number;
    /** 多人 PK 的队伍编号；1v1 不下发 */
    teamId?: string;
    /**
     * 终局分数（`battle_scores.score`）。
     *
     * 与该场最后一条 `<pk>` 快照**不保证相等** —— 实测 6 场里 4 场的最后快照早于
     * 结束 0.6~1.4 s。要以「结算值」为准时读这三个属性，不要取快照末行。
     * 缺失时不写属性（不写 `score=""`）；XSL 侧按团队总分严格推导，无法确定时显示 `—`。
     */
    score?: string;
    rank?: string;
    /** 团队赛阵营分数/名次；1v1 不下发 */
    teamScore?: string;
    teamRank?: string;
  })[];
}

export type Message =
  | Comment
  | GiveGift
  | SuperChat
  | Guard
  | PkScore
  | PkBattle
  | PkFinish
  | RoomStats
  | RoomRank;
