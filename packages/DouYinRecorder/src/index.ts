import path from "node:path";
import fs from "node:fs";
import mitt from "mitt";
import {
  defaultFromJSON,
  defaultToJSON,
  genRecorderUUID,
  genRecordUUID,
  utils,
  createDownloader,
} from "@bililive-tools/manager";
import type {
  Recorder,
  RecorderCreateOpts,
  RecorderProvider,
  RecordHandle,
  Comment,
  GiveGift,
  Message,
} from "@bililive-tools/manager";

import { getInfo, getStream } from "./stream.js";
import { singleton } from "./utils.js";
import { resolveTimestamp } from "./messageTimestamp.js";
import {
  createGiftRawLogger,
  createPkRawLogger,
  createRankRawLogger,
  createRoomRawLogger,
  describeDisabledRawLogs,
  resolveRawLogSwitches,
  shouldReportDisabledRawLogs,
  type RawLogReporter,
} from "./rawLog.js";
import {
  buildPkNicknameStoreKey,
  getPkNicknameStore,
  resolvePendingPkNicknames,
  sortPkPlayers,
  writePkNickname,
} from "./pkNickname.js";
import { resolveShortURL, parseUser } from "./douyin_api.js";
import {
  buildBattleKey,
  collectPkNicknames,
  createPkChannelTracker,
  normalizeUserInfosKeys,
} from "./pkNicknameCache.js";

import DouYinDanmaClient from "douyin-danma-listener";

import type { APIType } from "./types.js";

export * from "./rawLog.js";
export * from "./pkNickname.js";

/**
 * 数字用户 ID（`user_id`）：优先取上次检测回填的，其次取创建录制器时解析并持久化的。
 * `distribution` 探针接口需要它，取不到时会回落到 web 接口。
 */
function getNumericUid(recorder: Recorder): string | undefined {
  return (
    recorder.liveInfo?.numericUid ??
    (recorder.extra as { numericUid?: string } | undefined)?.numericUid
  );
}

/**
 * 学到数字 uid 后写回 `extra`。赋值会触发录制器的 `Updated` 事件，
 * 由 shared 层落到配置里，重启后第一次检测也能直接走轻量接口。
 */
function rememberNumericUid(recorder: Recorder, numericUid?: string) {
  if (!numericUid) return;
  const current = (recorder.extra as { numericUid?: string } | undefined)?.numericUid;
  if (current === numericUid) return;
  recorder.extra = { ...(recorder.extra ?? {}), numericUid };
}

/**
 * distribution 探针的调试日志。仅在开启调试模式（`debugLevel !== "none"`）时输出，
 * 避免默认配置下每轮轮询都往应用日志里写字。
 */
function createProbeLogger(recorder: Recorder) {
  return (text: string) => {
    if (!recorder.debugLevel || recorder.debugLevel === "none") return;
    recorder.emit("DebugLog", { type: "common", text });
  };
}

function createRecorder(opts: RecorderCreateOpts): Recorder {
  // 内部实现时，应该只有 proxy 包裹的那一层会使用这个 recorder 标识符，不应该有直接通过
  // 此标志来操作这个对象的地方，不然会跳过 proxy 的拦截。
  const recorder: Recorder = {
    id: opts.id ?? genRecorderUUID(),
    extra: opts.extra ?? {},
    // @ts-ignore
    ...mitt(),
    ...opts,

    availableStreams: [],
    availableSources: [],
    qualityRetry: opts.qualityRetry ?? 0,
    useServerTimestamp: opts.useServerTimestamp ?? true,
    state: "idle",
    cache: null as any,
    appendTimeline: null as any,

    getChannelURL() {
      return `https://live.douyin.com/${this.channelId}`;
    },
    checkLiveStatusAndRecord: singleton(checkLiveStatusAndRecord),

    toJSON() {
      return defaultToJSON(provider, this);
    },

    async getLiveInfo() {
      const channelId = this.channelId;
      const info = await getInfo(channelId, {
        auth: this.auth,
        uid: this.uid,
        numericUid: getNumericUid(this),
        onDebug: createProbeLogger(this),
      });
      rememberNumericUid(this, info.numericUid);
      return {
        channelId,
        ...info,
      };
    },
    async getStream() {
      const res = await getStream({
        channelId: this.channelId,
        quality: this.quality,
        streamPriorities: this.streamPriorities,
        sourcePriorities: this.sourcePriorities,
        strictQuality: false,
        auth: this.auth,
        formatPriorities: this.formatPriorities,
        doubleScreen: this.doubleScreen,
        api: this.api as APIType,
        uid: this.uid,
      });
      return res.currentStream;
    },
  };

  const recorderWithSupportUpdatedEvent = new Proxy(recorder, {
    set(obj, prop, value) {
      Reflect.set(obj, prop, value);

      if (typeof prop === "string") {
        obj.emit("Updated", [prop]);
      }

      return true;
    },
  });

  return recorderWithSupportUpdatedEvent;
}

const ffmpegOutputOptions: string[] = [];
const ffmpegInputOptions: string[] = ["-rw_timeout", "10000000", "-timeout", "10000000"];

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

  return {
    type: "room_stats",
    // createTime 有秒/毫秒两种口径（实测两种都出现过），单位交给 resolveTimestamp 统一判别；
    // 缺失 / "0" 时回落到 now，不再产出 timestamp=0（会静默排到时间线最前）
    timestamp: resolveTimestamp(msg.common?.createTime, {
      useServerTimestamp,
      unit: "ms",
      now: options.now,
    }),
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

  return {
    type: "room_rank",
    // createTime 实测有秒/毫秒两种口径，单位交给 resolveTimestamp 统一判别；
    // 缺失 / "0" 时回落到 now，不再产出 timestamp=0（会静默排到时间线最前）
    timestamp: resolveTimestamp(msg.common?.createTime, {
      useServerTimestamp,
      unit: "ms",
      now: options.now,
    }),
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

  // createTime 实测有秒/毫秒两种口径，单位交给 resolveTimestamp 统一判别；
  // 缺失 / "0" 时回落到 now，不再产出 timestamp=0（会静默排到时间线最前）
  const timestamp = resolveTimestamp(msg.common?.createTime, {
    useServerTimestamp,
    unit: "ms",
    now,
  });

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

const checkLiveStatusAndRecord: Recorder["checkLiveStatusAndRecord"] = async function ({
  getSavePath,
  banLiveId,
  isManualStart,
  streamRetryHint,
}) {
  // 如果已经在录制中,只在需要检查标题关键词时才获取最新信息
  if (this.recordHandle != null) {
    const shouldStop = await utils.checkTitleKeywordsWhileRecording(
      this,
      isManualStart,
      (channelId) =>
        getInfo(channelId, {
          auth: this.auth,
          // 录制中房间必然在播，distribution 探针只会得出「在播」再回落 web，
          // 白花一次请求，这里直接用 web
          api: (this.api === "distribution" ? "web" : this.api) as APIType,
          uid: this.uid,
          numericUid: getNumericUid(this),
          onDebug: createProbeLogger(this),
        }),
    );
    if (shouldStop) {
      return null;
    }

    // 已经在录制中，直接返回
    return this.recordHandle;
  }

  // 获取直播间信息
  let isLiveRadio = false;
  try {
    const liveInfo = await getInfo(this.channelId, {
      auth: this.auth,
      api: this.api as APIType,
      uid: this.uid,
      numericUid: getNumericUid(this),
      onDebug: createProbeLogger(this),
    });
    this.liveInfo = liveInfo;
    rememberNumericUid(this, liveInfo.numericUid);
    isLiveRadio = liveInfo.isLiveRadio;
    this.emit("stateChange", { state: "idle" });
  } catch (error) {
    this.emit("stateChange", {
      state: "check-error",
      msg: `检查失败，` + (error instanceof Error ? error.message : String(error)),
    });
    throw error;
  }

  if (this.liveInfo.liveId && this.liveInfo.liveId === banLiveId) {
    this.tempStopIntervalCheck = true;
  } else {
    this.tempStopIntervalCheck = false;
  }
  if (this.tempStopIntervalCheck) return null;
  if (!this.liveInfo.living) return null;

  // 检查标题是否包含关键词
  if (utils.checkTitleKeywordsBeforeRecord(this.liveInfo.title, this, isManualStart)) return null;

  const qualityRetryLeft = (await this.cache.get("qualityRetryLeft")) ?? this.qualityRetry;
  const strictQuality = utils.shouldUseStrictQuality(
    qualityRetryLeft,
    this.qualityRetry,
    isManualStart,
  );

  let res: Awaited<ReturnType<typeof getStream>>;
  try {
    res = await getStream({
      channelId: this.channelId,
      quality: this.quality,
      streamPriorities: this.streamPriorities,
      sourcePriorities: this.sourcePriorities,
      strictQuality: strictQuality,
      auth: this.auth,
      formatPriorities: this.formatPriorities,
      doubleScreen: this.doubleScreen,
      api: this.api as APIType,
      uid: this.uid,
      isLiveRadio: isLiveRadio,
      preferAlternativeStream:
        streamRetryHint?.preferAlternativeStream === true &&
        streamRetryHint.liveId === this.liveInfo.liveId,
    });
    // 取流阶段的响应可能是残缺的（只给 sec_uid、不给 nickname/avatar）：
    // 空值不覆盖检查阶段已拿到的有效资料，避免 owner 变空导致 webhook 被拒。
    this.liveInfo.owner = res.owner || this.liveInfo.owner;
    this.liveInfo.title = res.title || this.liveInfo.title;
    this.liveInfo.cover = res.cover || this.liveInfo.cover;
    this.liveInfo.liveId = res.liveId;
    this.liveInfo.avatar = res.avatar || this.liveInfo.avatar;

    // 再检查一次，上一个接口可能不存在标题参数
    if (utils.checkTitleKeywordsBeforeRecord(this.liveInfo.title, this, isManualStart)) return null;
  } catch (err) {
    if (qualityRetryLeft > 0) await this.cache.set("qualityRetryLeft", qualityRetryLeft - 1);

    this.emit("stateChange", {
      state: "check-error",
      msg: `检查失败，` + (err instanceof Error ? err.message : String(err)),
    });
    throw err;
  }
  const { owner, title, liveStartTime, recordStartTime } = this.liveInfo;

  this.emit("stateChange", { state: "recording" });
  const { currentStream: stream, sources: availableSources, streams: availableStreams } = res;
  this.availableStreams = availableStreams.map((s) => s.desc);
  this.availableSources = availableSources.map((s) => s.name);
  this.usedStream = stream.name;
  this.usedSource = stream.source;

  let isEnded = false;
  const onEnd = (...args: unknown[]) => {
    if (isEnded) return;
    isEnded = true;
    this.emit("DebugLog", {
      type: "common",
      text: `record end, reason: ${JSON.stringify(args, (_, v) => (v instanceof Error ? v.stack : v))}`,
    });
    const reason = args[0] instanceof Error ? args[0].message : String(args[0]);
    this.recordHandle?.stop(reason);
  };

  const downloader = createDownloader(
    this.recorderType,
    {
      url: stream.url,
      outputOptions: ffmpegOutputOptions,
      inputOptions: ffmpegInputOptions,
      segment: this.segment ?? 0,
      getSavePath: (opts) =>
        getSavePath({
          owner,
          title: opts.title ?? title,
          startTime: opts.startTime,
          liveStartTime: liveStartTime,
          recordStartTime,
          extraMs: opts.extraMs,
        }),
      disableDanma: this.disableProvideCommentsWhenRecording,
      videoFormat: this.videoFormat ?? "auto",
      debugLevel: this.debugLevel ?? "none",
      onlyAudio: stream.onlyAudio,
      headers: {
        Origin: "https://live.douyin.com",
        Referer: "https://live.douyin.com/",
        // Cookie: this.auth,
      },
      proxy: this.proxy,
    },
    onEnd,
    async () => {
      const info = await getInfo(this.channelId, {
        auth: this.auth,
      });
      return info;
    },
  );

  /**
   * 本「直播场次」的 PK 昵称状态。
   *
   * 按 `${channelId}#${liveId}` 隔离：跨场次不复用（昵称会随改名过期），同场次断线
   * 重连复用（liveId 不变），多房间同时录制互不影响。详见 `PkNicknameStore`。
   */
  const pkStore = getPkNicknameStore(
    buildPkNicknameStoreKey(this.channelId, this.liveInfo?.liveId),
  );

  const handleVideoCreated = async ({ filename, title, cover, rawFilename }) => {
    this.emit("videoFileCreated", { filename, cover, rawFilename });

    if (title && this?.liveInfo) {
      this.liveInfo.title = title;
    }
    if (cover && this?.liveInfo) {
      this.liveInfo.cover = cover;
    }
    const extraDataController = downloader.getExtraDataController();
    extraDataController?.setMeta({
      room_id: this.channelId,
      platform: provider?.id,
      // liveStartTimestamp: liveInfo.startTime?.getTime(),
      // recordStopTimestamp: Date.now(),
      title: title,
      user_name: owner,
    });
    // flush 前补齐昵称：把「批量查询（含等在途 + 回读缓存）」的能力交给 controller，
    // 让它在落盘映射表之前调用 —— 既消除录制期的白查，也保证查询早于快照（修竞态）。
    // 每次 videoFileCreated（含分段录制的每一段）都会走到这里，因此每个 controller 实例都会被注入。
    extraDataController?.setNicknameProvider((uids) => resolvePendingPkNicknames(pkStore, uids));
  };
  downloader.on("videoFileCreated", handleVideoCreated);
  downloader.on("videoFileCompleted", (data) => {
    this.emit("videoFileCompleted", data);
  });
  downloader.on("DebugLog", (data) => {
    this.emit("DebugLog", data);
  });
  downloader.on("progress", (progress) => {
    if (this.recordHandle) {
      this.recordHandle.progress = progress;
    }
    this.emit("progress", progress);
  });

  // 礼物消息缓存管理
  const giftMessageCache = new Map<
    string,
    {
      gift: GiveGift;
      timer: NodeJS.Timeout;
    }
  >();

  // 录制期间**不再即时查询昵称**（批式改造）：分数消息只把 uid 交给 controller 登记，
  // 查询统一推迟到 `flush` 前由 `resolvePendingPkNicknames` 批量完成 ——
  // 这样「battle 覆盖全场」的场次完全不发请求，且查询结果必定早于映射表快照。

  // 礼物延迟处理时间(毫秒),可根据实际情况调整
  const GIFT_DELAY = 5000;

  const client = new DouYinDanmaClient(this?.liveInfo?.liveId as string, {
    cookie: this.auth,
  });

  /**
   * 昵称缓存的建立策略（同一场 PK 只建立一次，避免重复/无意义覆盖）：
   *
   *   场景 1「全程观看」：battleId 相同，开始与结束属同一场 PK
   *       => 仅用「PK 开始」写缓存；结束事件不再重复写。
   *   场景 2「中途加入且等到结束」：未收到本场开始事件，收到了结束事件
   *       => 用「PK 结束」写缓存（battle 来源，权威），不必依赖接口。
   *   场景 3「中途加入未等到结束」：两条battle 事件都没收到
   *       => 由分数消息登记 uid，flush 前批量反查接口兜底（见 `resolvePendingPkNicknames`）。
   *
   * 场次判定：`battleId` 相同即视为同一场（单场 PK 的唯一标识）。
   * 取不到 `battleId` 时**不做去重**（返回 null 直接放行）—— 重复写缓存无害，错误合并会丢昵称。
   * ⚠️ 既不用 `channelId`（只表示同一次开播，多场 PK 共用同一个值），
   * 也不用 uid 集合（连打同一批对手时集合也相同）—— 两者都有实测样本证明会误合并。
   *
   * 幂等性：
   * - 同一场次重复的 battle / battleFinish 事件只生效第一次
   *   （见 pkNicknameCache.ts 的 createPkChannelTracker）；
   * - 跨来源允许 battle 覆盖 api（api 是兜底，昵称可能已过期）；
   *   反向（api 覆盖 battle）被 `writePkNickname` 的优先级拒绝；
   * - 同来源重复写入视为更新（last-write-wins，非"首次为准"）；
   * - 只有 `writePkNickname` 实际写入成功时才登记映射表，保证缓存与映射表一致。
   */
  const warmPkNicknamesFromUserInfos = (
    userInfos: Record<string, { user?: { userId?: string; nickName?: string } }> | undefined,
  ) => {
    const ctrl = downloader.getExtraDataController();
    for (const { uid, nickname } of collectPkNicknames(userInfos)) {
      // battle 是最高优先级，正常情况下必然写入成功；仍判断返回值，
      // 是为了让「缓存与映射表必须一致」这条不变量在所有来源上都成立。
      if (!writePkNickname(pkStore, uid, nickname, "battle")) continue;
      // 登记到 XML 末尾的映射表（昵称的唯一权威来源）
      ctrl?.registerPkNickname(uid, nickname);
    }
  };

  /** 场次去重：同一场 PK 只让首个事件生效（实现见 pkNicknameCache.ts） */
  const pkChannelTracker = createPkChannelTracker();

  // 四路转储的开关只读一次，同时用于「写入器」与「全关汇总日志」：分两处各读一次，
  // 会出现「日志说没开、实际却在写文件」这种自相矛盾的排查现场。
  const rawLogSwitches = resolveRawLogSwitches({
    pk: this.rawLogPk,
    room: this.rawLogRoom,
    rank: this.rawLogRank,
    gift: this.rawLogGift,
  });
  // 转储回执统一走 DebugLog → RecorderDebugLog → main.log：打包版没有控制台，
  // 只写 console 的话「开关开没开、写到哪」在用户机器上完全不可见。
  const reportRawLog: RawLogReporter = (text) => this.emit("DebugLog", { type: "rawLog", text });

  // 全关提示只在「设了环境变量却没生效」时输出，默认状态下保持静默（见 shouldReportDisabledRawLogs）
  const disabledRawLogHint = shouldReportDisabledRawLogs(rawLogSwitches)
    ? describeDisabledRawLogs(rawLogSwitches)
    : null;
  if (disabledRawLogHint) reportRawLog(disabledRawLogHint);

  // PK 原始日志写入器：**每个录制会话一个实例**，状态随会话创建、不跨会话复用。
  // 早期实现是模块级单例，导致第 2 次录制/另一房间写进第 1 次录制的文件（跨会话串台）。
  const appendPkRawLog = createPkRawLogger(rawLogSwitches.pk, reportRawLog);
  // 人数消息转储：默认关闭，设 BILILIVE_TOOLS_ROOM_RAW_LOG=1 才写 _room_raw.jsonl
  const appendRoomRawLog = createRoomRawLogger(rawLogSwitches.room, reportRawLog);
  // 贡献榜消息转储：默认关闭，设 BILILIVE_TOOLS_RANK_RAW_LOG=1 才写 _rank_raw.jsonl
  const appendRankRawLog = createRankRawLogger(rawLogSwitches.rank, reportRawLog);
  // 礼物原始消息转储（临时调试，与 PK 转储独立）：确认 gift.image 下发了哪些字段。
  const appendGiftRawLog = createGiftRawLogger(rawLogSwitches.gift, reportRawLog);

  client.on("linkMicBattle", (msg) => {
    // user_infos 是 map<int64,...>，protobufjs 把 int64 键转成不可读哈希串；
    // 重排成真实 uid 键，消除 _pk_raw.jsonl 调试转储里的乱码（下游只读 values，不受影响）。
    msg.userInfos = normalizeUserInfosKeys(msg.userInfos);
    void appendPkRawLog(downloader.videoFilePath, "linkMicBattle", msg);
    // 场景 1：同一场次若已由「结束事件」处理过，则不再用开始事件覆盖
    // （中途接入时结束事件先到的情况极少见，但需保证幂等）
    const key = buildBattleKey(msg.battleSettings);
    if (pkChannelTracker.acceptBattle(key)) {
      // 关闭 PK 时不能登记昵称：registerPkNickname 会直接写 XML 末尾的 <pk_users> 映射表
      if (this.savePk !== false) warmPkNicknamesFromUserInfos(msg.userInfos);
    }
  });

  /**
   * PK 结束消息。
   *
   * - 场景 1（本场已由开始事件建过缓存）=> 直接跳过，不重复写入；
   * - 场景 2（中途接入，未收到本场开始事件）=> 用结束事件建立缓存，不调用接口；
   * - 重复的结束事件做幂等处理：同一场次只生效一次。
   */
  client.on("linkMicBattleFinish", (msg) => {
    // 同上：user_infos 键归一化为真实 uid，消除调试转储里的乱码。
    msg.userInfos = normalizeUserInfosKeys(msg.userInfos);
    void appendPkRawLog(downloader.videoFilePath, "linkMicBattleFinish", msg);
    // 场景 1（本场已由开始事件建过缓存）或重复的结束事件 => 跳过，不重复写入
    const key = buildBattleKey(msg.battleSettings);
    if (pkChannelTracker.acceptBattleFinish(key)) {
      // 同 linkMicBattle：关闭 PK 时不写昵称映射表
      if (this.savePk !== false) warmPkNicknamesFromUserInfos(msg.userInfos);
    }
  });

  // 人数相关消息（转储开关见 createRoomRawLogger）。两者原样落盘，便于比对字段口径。
  client.on("roomUserSeq", (msg) => {
    void appendRoomRawLog(downloader.videoFilePath, "roomUserSeq", msg);
  });
  client.on("roomStats", (msg) => {
    void appendRoomRawLog(downloader.videoFilePath, "roomStats", msg);
    const extraDataController = downloader.getExtraDataController();
    if (!extraDataController) return;
    const roomStatsMessage = buildRoomStatsMessage(msg, {
      // `useServerTimestamp` 在 Recorder 类型里可选，但 `createRecorder` 已把它兜底成 boolean
      // （`opts.useServerTimestamp ?? true`），所以这里的默认值**实际不可达**。
      // 仍写 `true` 是为了与上游 `createRecorder`、以及 PK 那处保持一致 —— 万一将来兜底被去掉，
      // 也不会让 room/rank 静默退回本地时间。
      useServerTimestamp: this.useServerTimestamp ?? true,
      save: this.saveRoomStats !== false,
    });
    if (!roomStatsMessage) return;
    extraDataController.addMessage(roomStatsMessage);
  });

  // 贡献榜消息（转储开关见 createRankRawLogger）。
  client.on("roomRank", (msg) => {
    void appendRankRawLog(downloader.videoFilePath, "roomRank", msg);
    const extraDataController = downloader.getExtraDataController();
    if (!extraDataController) return;
    const roomRankMessage = buildRoomRankMessage(msg, {
      // 同上：默认值统一为 `true`（与 roomStats / PK / 上游一致），实际不可达
      useServerTimestamp: this.useServerTimestamp ?? true,
      save: this.saveRoomRank !== false,
    });
    if (!roomRankMessage) return;
    extraDataController.addMessage(roomRankMessage);
  });

  client.on("chat", (msg) => {
    const extraDataController = downloader.getExtraDataController();
    if (!extraDataController) return;
    let timestamp: number = Date.now();
    if (this.useServerTimestamp && msg.eventTime) {
      // 某些消息可能没有 eventTime 字段
      timestamp = Number(msg.eventTime) * 1000;
    }
    const comment: Comment = {
      type: "comment",
      timestamp: timestamp,
      text: msg.content,
      color: "#ffffff",
      sender: {
        uid: msg.user.id,
        name: msg.user.nickName,
        extra: {
          level: msg.user.PayGrade?.level ?? "0",
          clubLevel: msg.user.FansClub?.data?.level ?? "0",
        },
      },
    };
    this.emit("Message", comment);
    extraDataController.addMessage(comment);
  });
  client.on("privilegeScreenChat", (msg) => {
    const extraDataController = downloader.getExtraDataController();
    if (!extraDataController) return;
    const comment: Comment = {
      type: "comment",
      // 抖音飘屏没有时间戳数据，默认使用当前时间
      timestamp: Date.now(),
      text: msg.content,
      color: "#e0c39c",
      sender: {
        uid: msg.user.id,
        name: msg.user.nickName,
        extra: {
          level: msg.user.PayGrade?.level ?? "0",
          clubLevel: msg.user.FansClub?.data?.level ?? "0",
        },
      },
    };
    this.emit("Message", comment);
    extraDataController.addMessage(comment);
  });
  client.on("screenChat", (msg) => {
    const extraDataController = downloader.getExtraDataController();
    if (!extraDataController) return;
    const comment: Comment = {
      type: "comment",
      timestamp: this.useServerTimestamp ? Number(msg.eventTime) / 1000000 : Date.now(),
      text: msg.content,
      color: "#d7f6fc",
      sender: {
        uid: msg.user.id,
        name: msg.user.nickName,
        extra: {
          level: msg.user.PayGrade?.level ?? "0",
          clubLevel: msg.user.FansClub?.data?.level ?? "0",
        },
      },
    };
    this.emit("Message", comment);
    extraDataController.addMessage(comment);
  });
  client.on("gift", (msg) => {
    // 先落盘原始消息：刻意放在礼物开关判断**之前**，这样关闭「保存礼物」时
    // 仍能拿到原始报文排查图片字段（转储默认关闭，见 `createGiftRawLogger`）
    void appendGiftRawLog(downloader.videoFilePath, "gift", msg);
    const extraDataController = downloader.getExtraDataController();
    if (!extraDataController) return;
    if (this.saveGiftDanma === false) return;

    const serverTimestamp =
      Number(msg.common.createTime) > 9999999999
        ? Number(msg.common.createTime)
        : Number(msg.common.createTime) * 1000;

    // 图片与头像各受一个开关控制，关掉的那项直接不采集（见 pickGiftAssets）
    const { imageUri, avatar } = pickGiftAssets(msg.gift.image?.uri, msg.user.AvatarThumb?.uri, {
      saveIcon: this.saveGiftIcon,
      saveAvatar: this.saveGiftAvatar,
    });

    const gift: GiveGift = {
      type: "give_gift",
      timestamp: this.useServerTimestamp ? serverTimestamp : Date.now(),
      name: msg.gift.name,
      price: msg.gift.diamondCount / 10 || 0,
      count: Number(msg.totalCount ?? 1),
      color: "#ffffff",
      // 只存相对路径（webcast/xxx.png）：CDN 域名与模板参数由消费方拼接，避免域名轮换后数据失效
      ...(imageUri ? { imageUri } : {}),
      // 用 String()：proto 里 giftId 是 uint64，运行时是 Long 对象，不能直接当 number 用
      giftId: String(msg.giftId ?? ""),
      sender: {
        uid: msg.user.id,
        name: msg?.user?.nickName || "unknown",
        // 头像相对路径（100x100/aweme-avatar/xxx，无扩展名），抖音只下发 AvatarThumb
        ...(avatar ? { avatar } : {}),
        extra: {
          level: msg.user.PayGrade?.level ?? "0",
          clubLevel: msg.user.FansClub?.data?.level ?? "0",
        },
      },
    };

    // 单独使用groupId并不可靠
    const groupId = `${msg.groupId}_${msg.user.id}_${msg.giftId}`;

    // 如果已存在相同 groupId 的礼物,清除旧的定时器
    const existing = giftMessageCache.get(groupId);
    if (existing) {
      clearTimeout(existing.timer);
    }

    // 创建新的定时器
    const timer = setTimeout(() => {
      const cachedGift = giftMessageCache.get(groupId);
      if (cachedGift) {
        // 延迟时间到,添加最终的礼物消息
        this.emit("Message", cachedGift.gift);
        extraDataController.addMessage(cachedGift.gift);
        giftMessageCache.delete(groupId);
      }
    }, GIFT_DELAY);

    // 更新缓存
    giftMessageCache.set(groupId, { gift, timer });
  });
  client.on("linkMic", (msg) => {
    void appendPkRawLog(downloader.videoFilePath, "linkMic", msg);
    const extraDataController = downloader.getExtraDataController();
    if (!extraDataController) return;
    if (this.savePk === false) return;
    // 昵称不进消息体、**也不在录制期查询**：`addMessage` 会把本场选手 uid 交给
    // controller 登记（`pkUidsSeen`），查询统一推迟到 `flush` 前批量完成
    // （见 `resolvePendingPkNicknames`）—— 有 battle 的场次因此零请求。
    //
    // 注意：`userScores` 可能缺失（普通连麦消息不含 user_scores），
    // 由 `buildPkScoreMessage` 内部兜底，无选手时返回 null。
    const pkScore = buildPkScoreMessage(msg, this.useServerTimestamp ?? true);
    if (!pkScore) return;
    extraDataController.addMessage(pkScore);
  });
  client.on("reconnect", (attempts: number) => {
    this.appendTimeline({ text: `弹幕连接断开，正在重试: ${attempts}` });
    this.emit("DebugLog", {
      type: "common",
      text: `douyin ${this.channelId} danma has reconnect ${attempts}`,
    });
  });
  client.on("error", (err) => {
    this.emit("DebugLog", {
      type: "common",
      text: `douyin ${this.channelId} danma error: ${String(err)}`,
    });
  });
  client.on("init", (url) => {
    this.emit("DebugLog", {
      type: "common",
      text: `douyin ${this.channelId} danma init ${url}`,
    });
  });
  client.on("open", () => {
    this.appendTimeline({ text: `弹幕连接已建立` });
    this.emit("DebugLog", {
      type: "common",
      text: `douyin ${this.channelId} danma open`,
    });
  });
  client.on("close", () => {
    this.emit("DebugLog", {
      type: "common",
      text: `douyin danma close`,
    });
  });

  // client.on("open", () => {
  //   console.log("open");
  // });
  // client.on("close", () => {
  //   console.log("close");
  // });
  // client.on("error", (err) => {
  //   console.log("error", err);
  // });
  // client.on("heartbeat", () => {
  //   // console.log("heartbeat");
  // });

  if (!this.disableProvideCommentsWhenRecording) {
    client.connect();
  }

  const downloaderArgs = downloader.getArguments();
  downloader.run();

  const cut = utils.singleton<RecordHandle["cut"]>(async () => {
    if (!this.recordHandle) return;
    downloader.cut();
  });

  const stop = singleton<RecordHandle["stop"]>(async (reason?: string) => {
    if (!this.recordHandle) return;
    this.emit("stateChange", { state: "stopping-record" });

    try {
      // 清理所有礼物缓存定时器
      for (const [_groupId, cached] of giftMessageCache.entries()) {
        clearTimeout(cached.timer);
        // 立即添加剩余的礼物消息
        const extraDataController = downloader.getExtraDataController();
        if (extraDataController) {
          this.emit("Message", cached.gift);
          extraDataController.addMessage(cached.gift);
        }
      }
      giftMessageCache.clear();

      // 输出昵称缓存统计：便于评估 PK 昵称的实际覆盖率
      if (pkStore.cache.size > 0 || pkStore.failed.size > 0) {
        let byBattle = 0;
        let byApi = 0;
        pkStore.cache.forEach((entry) => {
          if (entry.source === "battle") byBattle += 1;
          else byApi += 1;
        });
        const pkStats = pkChannelTracker.stats();
        this.emit("DebugLog", {
          type: "common",
          text:
            `[PK] 昵称缓存：共 ${pkStore.cache.size} 条` +
            `（battle ${byBattle} / api ${byApi}），查询失败 ${pkStore.failed.size} 条` +
            (pkStore.failed.size > 0
              ? `；无法获取昵称的 uid: ${[...pkStore.failed].join(", ")}`
              : "") +
            `；场次 ${pkStats.total} 场（开始建缓存 ${pkStats.byBattle} / 结束建缓存 ${pkStats.byBattleFinish}）`,
        });
      }

      client.close();
      await downloader.stop();
    } catch (err) {
      this.emit("DebugLog", {
        type: "common",
        text: `stop record error: ${String(err)}`,
      });
    }
    // 与上游保持一致：此处不设 finally 兜底。代价是本块任一步抛异常都会跳过 close 与
    // downloader.stop()（上游同构，残余风险见审计报告 M-4）。
    this.usedStream = undefined;
    this.usedSource = undefined;
    this.emit("RecordStop", { recordHandle: this.recordHandle, reason });
    this.recordHandle = undefined;
    this.liveInfo = undefined;
    this.emit("stateChange", { state: "idle" });
    this.cache.set("qualityRetryLeft", this.qualityRetry);
  });

  this.recordHandle = {
    id: genRecordUUID(),
    stream: stream.name,
    source: stream.source,
    recorderType: downloader.type,
    url: stream.url,
    downloaderArgs,
    savePath: downloader.videoFilePath,
    stop,
    cut,
  };
  this.emit("RecordStart", this.recordHandle);

  return this.recordHandle;
};

export const provider: RecorderProvider<{}> = {
  id: "DouYin",
  name: "抖音",
  siteURL: "https://live.douyin.com/",

  matchURL(channelURL) {
    // 支持 v.douyin.com 和 live.douyin.com
    return /https?:\/\/(live|v|www)\.douyin\.com\//.test(channelURL);
  },

  async resolveChannelInfoFromURL(channelURL) {
    if (!this.matchURL(channelURL)) return null;

    let id: string;
    if (channelURL.includes("v.douyin.com")) {
      // 处理短链接
      try {
        id = await resolveShortURL(channelURL);
      } catch (err: any) {
        throw new Error(`解析抖音短链接失败: ${err?.message}`);
      }
    } else if (channelURL.includes("/user/")) {
      // 解析用户主页
      id = await parseUser(channelURL);
      if (!id) {
        throw new Error(`解析抖音用户主页失败`);
      }
    } else {
      // 处理常规直播链接
      id = path.basename(new URL(channelURL).pathname);
    }
    const info = await getInfo(id);

    return {
      id: info.roomId,
      title: info.title,
      owner: info.owner,
      avatar: info.avatar,
      uid: info.uid,
      numericUid: info.numericUid,
    };
  },

  createRecorder(opts) {
    return createRecorder({ providerId: provider.id, ...opts });
  },

  fromJSON(recorder) {
    return defaultFromJSON(this, recorder);
  },

  setFFMPEGOutputArgs(args) {
    ffmpegOutputOptions.splice(0, ffmpegOutputOptions.length, ...args);
  },
};
