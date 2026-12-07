interface Common {
  method: string;
  msgId: string;
  roomId: string;
  isShowMsg: boolean;
  priorityScore?: string;
  foldType?: string;
  anchorFoldType?: string;
  anchorFoldTypeV2?: string;
  createTime?: string;
}

interface AvatarThumb {
  urlListList: string[];
  uri: string;
  avgColor: string;
}

interface BadgeImage {
  urlListList: string[];
  height: string;
  width: string;
  imageType: number;
  content: {
    level: string;
    alternativeText: string;
  };
}

interface User {
  id: string;
  nickName: string;
  AvatarThumb: AvatarThumb;
  BadgeImageList: BadgeImage[];
  Level?: string;
  /** 实测已下发 level/19；其余字段未下发，保持注释 */
  PayGrade?: {
    level?: string;
    newImIconWithLevel?: Image;
  };
  /**
   * 粉丝团私有视图。字段名以运行时实测为准（`userFansClubStatus`，不是 `status`）：
   * 键实测为 `level` / `userFansClubStatus` / `badge` / `anchorId`，公开时另有 `clubName`。
   * `level` 运行时是 number（类型曾误写 string），两种都按非空字符串归一。
   */
  FansClub?: {
    data?: {
      level?: string | number;
      /** 1 = 公开，2 = 熄灭（灰态）；其它值实测未见，按未知处理 */
      userFansClubStatus?: number | string;
      badge?: { icons?: Record<string, { uri?: string }> };
      /** 粉丝团名，只在 status=1 时下发；实测与键 12 的 `content.name` 相等 */
      clubName?: string;
      anchorId?: string;
    };
  };
  /** 头像框装扮，不是弹幕段位徽章 */
  Border?: {
    icon?: Image;
    level?: string;
    thumbIcon?: Image;
    dressId?: string;
  };
  /** 极罕见下发：607 人样本 1 次 */
  NewRealTimeIconsList?: Image[];
  BadgeImageListV2?: Image[];
  /**
   * 公域徽章。`badgeInfoMap` 在权威 proto 是 `map<int64, Image>`，本仓库**保持 map**：
   * protobufjs 7.x 会在 decode 阶段把 int64 键转成 8 字节哈希串；8.x 起 `toObject` /
   * `toJSON` 新增 `longFromKey(...).toString()`，输出的键已是十进制串。
   * 生产代码目前没有徽章消费方。不要为绕开键形态改成 `repeated` entry。
   *
   * - 对象键：未解码时是 8 字符哈希串，解码后是徽章类型 id，与 {@link badgeList} 的
   *   元素同源（实测 `badgeList` 为 `["6","30","12","1"]` 时，解出的键就是这几个数）。
   * - `value.imageType`：图片类型（实测 1=消费等级、3=房管、7=粉丝团、75=消费段位）。
   *   它与键 **不是** 同一套编号，别混用。
   * - 渲染顺序以 `badgeList` 为准，不要依赖 map 的键顺序。
   */
  PublicAreaBadgeInfo?: {
    badgeInfoMap?: Record<string, Image>;
    badgeList?: string[];
  };
}

interface AnchorDisplayText {
  key: string;
  defaultPatter: string;
  defaultFormat: {
    color: string;
    weight: number;
  };
  piecesList: {
    type: boolean;
    format: {
      color: string;
      weight: number;
    };
  }[];
}

interface DisplayControlInfo {
  showText: boolean;
  showIcons: boolean;
}

interface Image {
  urlListList: string[];
  uri: string;
  avgColor: string;
  FlexSettingList?: { settingListList?: string[] };
  TextSettingList?: { settingListList?: string[] };
  /** 图片类型，与 `badgeInfoMap` 的键不是同一套编号；公域徽章采集只读键，不依赖此字段判定 */
  imageType?: number;
  /** 徽章展示内容：`level` 是画在图里的数值，`name` 仅键 12 的星守护有值 */
  content?: {
    name?: string;
    fontColor?: string;
    level?: string;
    alternativeText?: string;
  };
  isAnimated?: boolean;
}

interface Gift {
  image: Image;
  describe: string;
  id: string;
  forLinkmic: boolean;
  combo: boolean;
  type: number;
  diamondCount: number;
  isDisplayedOnPanel: boolean;
  name: string;
  icon: Image;
}

interface UserLabel {
  urlListList: string[];
  uri: string;
  avgColor: string;
}

interface PublicAreaCommon {
  userLabel: UserLabel;
}

interface Format {
  color: string;
  weight: number;
  useRemoteClor: boolean;
}

interface Piece {
  type: boolean;
  format: Format;
}

interface TrayDisplayText {
  key: string;
  defaultPatter: string;
  defaultFormat: Format;
  piecesList: Piece[];
}

interface Rank {
  user: User;
  rank: string;
}

export interface ChatMessage {
  common: Common & { method: "WebcastChatMessage" };
  user: User;
  content: string;
  /** 秒级时间戳 */
  eventTime: string;
  // giftImage: {
  //   urlListList: string[];
  //   width: string;
  //   content: Record<string, unknown>;
  // };
  // individualChatPriority: number;
}

export interface MemberMessage {
  common: Common & { method: "WebcastMemberMessage" };
  user: User;
  memberCount: string;
  action: string;
  anchorDisplayText: AnchorDisplayText;
  publicAreaCommon: Record<string, unknown>;
}

export interface LikeMessage {
  common: Common & { method: "WebcastLikeMessage" };
  count: string;
  total: string;
  user: User;
  displayControlInfo: DisplayControlInfo;
}

export interface SocialMessage {
  common: Common & { method: "WebcastSocialMessage" };
  user: User;
  action: string;
  shareTarget: string;
  followCount: string;
  publicAreaCommon: Record<string, unknown>;
}

export interface GiftMessage {
  common: Common & { method: "WebcastGiftMessage" };
  user: User;
  // 这个参数其实差不多是秒级时间戳，并不可靠
  groupId: string;
  giftId: number;
  gift: Gift;
  publicAreaCommon: PublicAreaCommon;
  trayDisplayText: TrayDisplayText;
  totalCount: string;
  clientGiftSource: number;
  sendTime: string;
  // repeatEnd 表示礼物连击完毕，这个为1时，sendTime值为秒级时间戳，否则为毫秒级时间戳
  repeatEnd: null | 1;
}

export interface RoomUserSeqMessage {
  common: Common & { method: "WebcastRoomUserSeqMessage" };
  ranksList: Rank[];
  total: string;
  totalUser: string;
  totalUserStr: string;
  totalStr: string;
  onlineUserForAnchor: string;
  totalPvForAnchor: string;
}

export interface RoomStatsMessage {
  common: Common & { method: "WebcastRoomStatsMessage" };
  displayShort: string;
  displayMiddle: string;
  displayLong: string;
  displayValue: string;
  displayVersion: string;
  total: string;
  displayType: string;
}

export interface RoomRankMessage {
  common: Common & { method: "WebcastRoomRankMessage" };
  /** 字段 2：实测恒为 3 条、条目内只有 `user`（无贡献值）。字段 3 缺失时的兜底来源。 */
  ranks: {
    user: User;
  }[];
  /**
   * 字段 3（权威 proto 叫 `audience_ranks` 且写成单数，实测是 9 条）。
   *
   * 这是**唯一**带贡献值的通道：wire 上每条都是 `{1:user, 2:varint, 3:varint, 5:varint}`，
   * 与 proto 里 `Rank{user=1, score=2, rank=3, delta=5}` 逐一对应；2026-11-05 孙恩盛实测
   * 12 条消息共 108 个条目，`score` 108/108 全部下发，且同一 uid 的 score 单调不减。
   *
   * 字段 4/6/7/8/9（gap_description / first_gift / is_hidden / score_description /
   * exactly_score）在 wire 上从未出现，故未声明 —— 别按它们读。
   */
  audienceRanks: {
    user: User;
    /** 贡献值（音浪）。uint64，运行时是 Long 对象 ⇒ 一律 `String()` 取十进制串，别当 number 比大小 */
    score?: string;
    /** 显式名次（1..9）。与数组下标一致，消费方仍以下标为准 */
    rank?: string;
    /** 本次增量（同一 uid 前后两条之差）。服务端不保证每条都带 */
    delta?: string;
  }[];
}

export interface PrivilegeScreenChatMessage {
  common: Common & { method: "WebcastPrivilegeScreenChatMessage" };
  user: User;
  content: string;
}

export interface ScreenChatMessage {
  common: Common & { method: "WebcastScreenChatMessage" };
  user: User;
  content: string;
  eventTime: string;
}

/**
 * PK 场次信息。
 *
 * 场次判定只看 `battleId`（单场唯一、字符串承载；`"0"` 与缺失视为无效 ⇒ 不去重）。
 * 键构造与取舍理由见 `pkBattleTracker.ts` 的 `buildBattleKey`，实测样本见
 * `docs/features/douyin-pk.md` 的「场次键」一节。
 *
 * ⚠️ `channelId` 是开播场次级标识，一次开播内的多场 PK 共用它，**不参与场次判定**。
 *
 * 另外：未收到开始消息（中途接入）时，该场档案由结束消息就地写入；两条消息都没收到
 * 时，由 XML 闭合后的接口后补 `<pk_users>` 兜底。
 */
export interface BattleSettings {
  /** 单场 PK 唯一标识（`battle_id`，字段 2）。必须是字符串，精度与 `"0"` 的处理见 `buildBattleKey` */
  battleId?: string;
  /** 开播场次级标识。同一次开播内多场 PK 共用，**不用于场次判定** */
  channelId?: string;
  /**
   * PK 开始时刻（`uint64`，toJSON 后为十进制字符串）。
   *
   * ✅ 已实测（2026-11-04，3 段录制）：是 **Unix epoch 毫秒**（如 `1793803965352`），
   * 与 `common.createTime` 同基准，可直接相减。
   * ⚠️ 它比首条分数快照早约 **1.5 s**（实测 1793803965352 vs 1793803966882），
   * 所以「PK 起止时刻」不能用首条快照推算。
   */
  startTimeMs?: string;
  /**
   * PK 时长。
   *
   * ✅ 已实测（2026-11-04）：单位是**秒**，1v1 恒为 `"300"`。满时长场次实测
   * `end - start` ≈ 301.5 s（结算消息有几百毫秒延迟），提前结束时显著小于 300。
   */
  duration?: string;
  /** 发起方 uid（`uint64`）。缺失或 `"0"` 表示非本方发起 */
  initiatorId?: string;
  /**
   * PK 类型（`int32` 枚举）。实测 1v1 一律**不下发**，只有多人赛才有值 ⇒ 必须当作可选。
   * 值域（哪个数字表示几人）未取证，只做透传，不据此判断赛制。
   */
  battleType?: number;
}

export interface BattleUserEntry {
  user: {
    userId: string;
    nickName: string;
    /**
     * 头像。✅ 已实测（2026-11-04）：uri 形如 `100x100/aweme-avatar/tos-cn-avt-0015_…`
     * ——**自带尺寸段**，拼 URL 时直接接在域名的 `/aweme/` 后（`/aweme/{uri}.jpeg`），
     * 不能再补一次 `100x100/`（会 403）。仍是三分支兜底的老规矩：前缀不止一种。
     */
    avatarThumb?: Image;
    /**
     * user_id 的字符串形式（未舍入的真实标识）。
     * user_id 会被 float64 舍入，19 位时低位被抹零导致查不到昵称；
     * 用此字段查询即可命中。`userInfos` 的 map 键解出的 uid 与它同值。
     */
    userIdStr?: string;
  };
  /**
   * 该选手本场结果（`int32`）。
   *
   * ✅ 已实测（2026-11-04，4 场 1v1）：`1`=胜 / `2`=负 / `3`=平局或作废。
   * 作废场次（`endReason=4`）双方都是 `3`，所以 `3` 单独出现时无法区分「真平局」
   * 与「作废」—— 需要配合 {@link LinkMicBattleFinishMessage.endReason} 才有语义。
   * ⚠️ 语义按**选手**而非团队；团队赛的胜负要看 `multiPkTeamId` 分组。
   */
  pkResult?: number;
  /** 多人 PK 队伍编号（`uint64`）。非多人局缺失，不能当作必有值的外键 */
  multiPkTeamId?: string;
}

/**
 * `user_infos` 是 `map<int64, BattleUserInfo>`：protobufjs 8.x 的 `toJSON()` 已把键
 * 还原成十进制 uid 串（7.x 是 8 字节 latin1 哈希串，需消费侧自行解码）。
 * 不要为了绕开键形态改成 `repeated` entry。
 */
export interface LinkMicBattleMessage {
  common: Common & { method: "WebcastLinkMicBattleMethod" };
  battleSettings?: BattleSettings;
  /**
   * 选手档案，键是哈希串（见上）。空 map 不产生该属性 ⇒ 必须当作可选。
   * 键顺序不可当作渲染顺序（下游按 uid 显式排序）。
   */
  userInfos?: Record<string, BattleUserEntry>;
}

/**
 * PK 终局分数（`LinkMicBattleFinish.battle_scores` 的单项）。
 *
 * ✅ 字段号取自权威 proto 的 `Webcast.Data.BattleScore`（17057 行）：
 *   score(1) / user_id(2) / user_id_str(8) / battle_rank(16) /
 *   multi_pk_team_score(19) / multi_pk_team_rank(20)
 * ⛔ 不要照抄 `UserScore`（`LinkMicMethod.UserScores`）的编号 —— 那个是
 *   8=rank / 11=teamScore / 12=teamRank，混用会读到错误的属性且不报错。
 *
 * ⚠️ `score` 是 **int32**（其余 uint64）；uint64 运行时是 Long 对象，
 * 落 XML 前一律 `String()`，否则 19 位 ID 会丢低位。
 */
export interface BattleScore {
  score?: number;
  userId?: string;
  userIdStr?: string;
  battleRank?: string;
  multiPkTeamScore?: string;
  multiPkTeamRank?: string;
}

/**
 * PK 结束消息。
 * user_infos 的结构与 LinkMicBattle 完全一致，仅 method 与字段号（12vs 6）不同。
 *
 * ✅ 含 battleScores（2026-11-05 恢复声明）：finish 的 4 号字段就是终局分数。
 * 用它而不是「该场最后一条 linkMic 快照」：实测 6 场里 4 场的最后快照早于结束
 * 0.6~1.4 s，那 1 秒内的礼物不会被算进快照。
 * 旧结论「与实时 userScores 完全一致」来自 2026-10-14 的样本，恢复后须重录一场复核。
 */
export interface LinkMicBattleFinishMessage {
  common: Common & { method: "WebcastLinkMicBattleFinishMethod" };
  battleSettings?: BattleSettings;
  /**
   * 结束原因。权威 proto 为裸 `int32`、无配套枚举，**值域不全**。
   *
   * 实测（2026-11-05，22 个转储 / 44 条 finish / 21 场）只见过 `1` / `4` / `13`；
   * 缺省是 proto3 把 0 省略，不等于「正常打满」（有一场计划 600 s 实际 508 s 仍缺省）。
   * `13` 是同场正常结算后 46~67 s 的补发，`userInfos` 为空。
   * 其它值原样透传，不得据此翻译文案；下游只用「是否缺省」区分正常/非正常结束。
   */
  endReason?: number;
  /** 提前结束时的胜负标记（`bool`）。实测 44 条 finish 从未下发，胜负判定不依赖它 */
  cutShortWin?: boolean;
  /**
   * 终局分数（`battle_scores`，proto 字段 4），每人一条。
   *
   * ⚠️ 可能整体缺失：空 repeated 不产生对象属性；`endReason=13` 的补发消息连
   * `userInfos` 都是空的。消费方必须当作可选。
   */
  battleScores?: BattleScore[];
  /** 同 {@link LinkMicBattleMessage.userInfos}：键是哈希串，需归一化后使用 */
  userInfos?: Record<string, BattleUserEntry>;
}

/**
 * PK 选手实时分数。字段与 `dy.proto` 的 `LinkMicMethod.UserScores` 一致
 * （按实际消费方裁剪，2026-10-14）：
 *   score(1) / userId(2) / battleRank(8) / multiPkTeamScore(11) / multiPkTeamRank(12)
 *
 * 注意：`UserScores` **没有昵称字段**，故此处不声明 `nickName`。
 * PK 昵称有三处来源：battle / battleFinish 的 `userInfos`、本消息的 `linkedUsers`
 * （待取证，见 {@link LinkedUser}）、以及 API 查询。
 * 若在此声明，调用方写 `score.nickName` 会编译通过、运行时恒为 undefined —— 静默 bug。
 */
export interface UserScore {
  score: string;
  userId: string;
  battleRank?: string;
  multiPkTeamScore?: string;
  multiPkTeamRank?: string;
}

/**
 * 连线用户档案（`LinkMicMethod.linked_users`，proto 字段 45）。
 *
 * ✅ 字段号取自权威 proto 的 `Data.User`：id(1) / nickname(3) / id_str(1028)。
 * ⛔ 不是 `BattleUserInfo.BaseUserInfo`（那里叫 `nick_name`，编号也不同）——
 *    照错了解码不报错、只读到 undefined（`BattleSettings` 上踩过一次）。
 *
 * ⚠️ **抖音是否真的下发该字段尚未取证**。本仓库此前从未声明过它，所以历史转储里看不到，
 * 也无法反推（未声明字段解码时被整段丢弃）。声明后下一次真实录制看 `_pk_raw.jsonl` 的
 * linkMic 行有没有 `linkedUsers` 即可得出答案。
 *
 * 若确认下发，它是「中途进入 + 没等到 PK 结束」场景唯一的本地昵称来源
 * （`<pk>` 快照自身没有任何昵称字段）。消费方必须当作可选。
 */
export interface LinkedUser {
  /** 19 位用户标识；uint64 经 toJSON 输出字符串，无精度损失 */
  id?: string;
  nickname?: string;
  /** 未舍入的真实标识，作键优先用它 */
  idStr?: string;
}

/** PK 实时分数消息。字段按实际消费方裁剪：common.createTime + userScores。 */
export interface LinkMicMethodMessage {
  common: Common & { method: "WebcastLinkMicMethod" };
  userScores: UserScore[];
  /** 单场 PK 的唯一标识（proto 字段 104）。实测 84/84 下发，值恒等于 BattleSettings.battleId。 */
  battleId?: string;
  /**
   * 连线用户档案（proto 字段 45）。**是否下发尚未取证**，见 {@link LinkedUser}。
   * 若下发，它就是「中途进入且没等到 PK 结束」时唯一的本地昵称来源。
   */
  linkedUsers?: LinkedUser[];
}

export type Message =
  | ChatMessage
  | MemberMessage
  | LikeMessage
  | SocialMessage
  | GiftMessage
  | RoomUserSeqMessage
  | RoomStatsMessage
  | RoomRankMessage
  | PrivilegeScreenChatMessage
  | ScreenChatMessage
  | LinkMicBattleMessage
  | LinkMicBattleFinishMessage
  | LinkMicMethodMessage;
