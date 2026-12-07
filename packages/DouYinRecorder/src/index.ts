import path from "node:path";
import mitt from "mitt";
import {
  defaultFromJSON,
  defaultToJSON,
  genRecorderUUID,
  genRecordUUID,
  utils,
  createDownloader,
  pickXmlSections,
  enqueuePkNicknameBackfill,
} from "@bililive-tools/manager";
import type {
  Recorder,
  RecorderCreateOpts,
  RecorderProvider,
  RecordHandle,
  Comment,
  GiveGift,
} from "@bililive-tools/manager";

import { getInfo, getStream } from "./stream.js";
import { singleton } from "./utils.js";
import {
  createChatRawLogger,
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
  buildPkBattleMessage,
  buildPkFinishMessage,
  buildPkScoreMessage,
  buildRoomRankMessage,
  buildRoomStatsMessage,
  pickGiftAssets,
  pickBadgeAssets,
} from "./messages.js";
import { resolveShortURL, parseUser, getUserNickname, toPkUserProfile } from "./douyin_api.js";
import { buildBattleKey, createPkChannelTracker } from "./pkBattleTracker.js";

import DouYinDanmaClient from "douyin-danma-listener";

import type { APIType } from "./types.js";

export * from "./rawLog.js";
export * from "./pkPlayerSort.js";
export * from "./messages.js";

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
    cookieMode: opts.cookieMode ?? "all",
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
        auth: this.cookieMode === "danma" ? undefined : this.auth,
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
        auth: this.cookieMode === "danma" ? undefined : this.auth,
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
          auth: this.cookieMode === "danma" ? undefined : this.auth,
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
      auth: this.cookieMode === "danma" ? undefined : this.auth,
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
      auth: this.cookieMode === "danma" ? undefined : this.auth,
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
      // 抖音只产出 comment / give_gift / room_stats / room_rank / pk_* 这五类，
      // 没有舰长（guard）也没有 SC —— 这两段永不写进内嵌样式表；其余按开关裁。
      xmlSections: pickXmlSections({
        guard: false,
        sc: false,
        gift: this.saveGiftDanma !== false,
        room: this.saveRoomStats !== false,
        rank: this.saveRoomRank !== false,
        pk: this.savePk !== false,
      }),
      // 抖音是唯一启用徽章/等级/粉丝团/头像/图标列的平台
      xmlPlatform: provider.id,
      // 三个外观开关决定样式表是否为这些列生成模板；undefined 视为开（排除语义）
      xmlAppearance: {
        saveBadge: this.saveBadge,
        saveGiftIcon: this.saveGiftIcon,
        saveGiftAvatar: this.saveGiftAvatar,
      },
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
        auth: this.cookieMode === "danma" ? undefined : this.auth,
      });
      return info;
    },
  );

  /**
   * XML 闭合后的查询适配：昵称与头像 URI 都来自**同一次** profile 响应，不额外打接口。
   * 返回 `null` 表示本次没拿到，后处理保留本地映射，重跑时会再次补查该 uid。
   */
  const queryPkProfileForBackfill = async (uid: string) =>
    toPkUserProfile(await getUserNickname(uid));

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
  };
  downloader.on("videoFileCreated", handleVideoCreated);
  downloader.on("videoFileCompleted", (data) => {
    this.emit("videoFileCompleted", data);
  });
  downloader.on("xmlFileCompleted", (data) => {
    this.emit("xmlFileCompleted", data);
    // flush 已先把本地昵称/头像写进 <pk_users>；XML 闭合后只扫描仍缺真实昵称的 uid，
    // 按需查接口并合并回同一张表。查询不占录制收尾关键路径，也不会丢等待窗口内的消息。
    // 分段录制每段触发一次；没有缺口的段是空操作。XML 完成不依赖 ffmpeg 是否输出过启动行，
    // 因此视频未启动时已落盘的 XML 也能后补。
    if (this.savePk !== false && typeof data?.filename === "string") {
      void enqueuePkNicknameBackfill(data.filename, {
        query: queryPkProfileForBackfill,
        // 日志进 DebugLog 通道（与上游一致：该通道无级别，落盘一律 info）
        onLog: (text) => this.emit("DebugLog", { type: "common", text }),
      });
    }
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

  // 录制期间不查昵称接口：PK 昵称与头像由 battle / battleFinish 的 `user_infos`
  // 随 `<pkb>` / `<pkf>` 就地写进 XML，并在 flush 时汇总成 `<pk_users>`。
  // 文件闭合后只对映射表里仍缺昵称的 uid 调接口补查。

  // 礼物延迟处理时间(毫秒),可根据实际情况调整
  const GIFT_DELAY = 5000;

  const client = new DouYinDanmaClient(this?.liveInfo?.liveId as string, {
    cookie: this.cookieMode === "stream" ? undefined : this.auth,
  });

  /**
   * 场次去重：`<pkb>` 与 `<pkf>` **各用一个追踪器**。
   *
   * ⛔ 绝不能共用：`createPkChannelTracker` 的 `accept` 是**跨来源**拦截的 ——
   * battle 先把 key 记进 `handled`，之后 battleFinish 查同一个 key 直接返回 false。
   * 共用会让「先收到 battle 的场次」永远写不出 `<pkf>`，而这是最常见的情形。
   *
   * 去重键只能取 `battleId`：结束消息实测成对到达（同 battleId/同 createTime、
   * 内容逐字相同、只有 msgId 差 1.2e5），按 msgId 去重会写出两份 `<pkf>`。
   * 取不到 battleId 时追踪器一律放行（`accept` 对 null key 返回 true），
   * 此时宁可重复也不误合并 —— 场次归属本来就无从判定。
   */
  const pkBattleTracker = createPkChannelTracker();
  const pkFinishTracker = createPkChannelTracker();

  // 五路转储的开关只读一次，同时用于「写入器」与「全关汇总日志」：分两处各读一次，
  // 会出现「日志说没开、实际却在写文件」这种自相矛盾的排查现场。
  const rawLogSwitches = resolveRawLogSwitches({
    pk: this.rawLogPk,
    room: this.rawLogRoom,
    rank: this.rawLogRank,
    gift: this.rawLogGift,
    chat: this.rawLogChat,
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
  // 弹幕原始消息转储：普通弹幕与两种飘屏共用一条 JSONL，靠 tag 区分。
  const appendChatRawLog = createChatRawLogger(rawLogSwitches.chat, reportRawLog);

  client.on("linkMicBattle", (msg) => {
    void appendPkRawLog(downloader.videoFilePath, "linkMicBattle", msg);
    if (this.savePk === false) return;
    // 同一场次重复的开始事件只写一次（取不到 battleId 时追踪器放行）
    if (!pkBattleTracker.acceptBattle(buildBattleKey(msg.battleSettings))) return;
    const extraDataController = downloader.getExtraDataController();
    if (!extraDataController) return;
    const pkBattle = buildPkBattleMessage(msg, this.useServerTimestamp ?? true);
    if (!pkBattle) return;
    extraDataController.addMessage(pkBattle);
  });

  /**
   * PK 结束消息 → `<pkf>`（结局、结束原因、每位选手的胜负与队伍）。
   *
   * 与 `<pkb>` 各自独立去重：结束消息实测成对到达（同 battleId、内容逐字相同、
   * 只有 msgId 不同），第二份必须丢掉，否则 XSL 里会出现「一场 PK 两个结果」。
   *
   * 中途接入（本段没收到开始事件）时这条是**唯一**的昵称来源，所以它也带昵称。
   */
  client.on("linkMicBattleFinish", (msg) => {
    void appendPkRawLog(downloader.videoFilePath, "linkMicBattleFinish", msg);
    if (this.savePk === false) return;
    if (!pkFinishTracker.acceptBattleFinish(buildBattleKey(msg.battleSettings))) return;
    const extraDataController = downloader.getExtraDataController();
    if (!extraDataController) return;
    const pkFinish = buildPkFinishMessage(msg, this.useServerTimestamp ?? true);
    if (!pkFinish) return;
    extraDataController.addMessage(pkFinish);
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
    void appendChatRawLog(downloader.videoFilePath, "chat", msg);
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
        // 等级与粉丝团等级改从公域徽章取（灰态粉丝团不下发键 12，避免泄露非公开等级）
        extra: {
          ...pickBadgeAssets(msg.user.PublicAreaBadgeInfo, {
            saveBadge: this.saveBadge,
            // 灰态粉丝团：公域徽章不下发键 12，等级只能从 `FansClub.data` 补（写法 B）
            fansClub: msg.user.FansClub?.data ?? undefined,
          }),
        },
      },
    };
    this.emit("Message", comment);
    extraDataController.addMessage(comment);
  });
  client.on("privilegeScreenChat", (msg) => {
    void appendChatRawLog(downloader.videoFilePath, "privilegeScreenChat", msg);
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
          ...pickBadgeAssets(msg.user.PublicAreaBadgeInfo, {
            saveBadge: this.saveBadge,
            // 灰态粉丝团：公域徽章不下发键 12，等级只能从 `FansClub.data` 补（写法 B）
            fansClub: msg.user.FansClub?.data ?? undefined,
          }),
        },
      },
    };
    this.emit("Message", comment);
    extraDataController.addMessage(comment);
  });
  client.on("screenChat", (msg) => {
    void appendChatRawLog(downloader.videoFilePath, "screenChat", msg);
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
          ...pickBadgeAssets(msg.user.PublicAreaBadgeInfo, {
            saveBadge: this.saveBadge,
            // 灰态粉丝团：公域徽章不下发键 12，等级只能从 `FansClub.data` 补（写法 B）
            fansClub: msg.user.FansClub?.data ?? undefined,
          }),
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
        // 与弹幕同源：灰态粉丝团不下发键 12，避免把非公开等级写进礼物表
        extra: {
          ...pickBadgeAssets(msg.user.PublicAreaBadgeInfo, {
            saveBadge: this.saveBadge,
            // 灰态粉丝团：公域徽章不下发键 12，等级只能从 `FansClub.data` 补（写法 B）
            fansClub: msg.user.FansClub?.data ?? undefined,
          }),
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
    // 昵称不进消息体、**也不在录制期查询**：`<pk>` 快照只带 uid 与分数，
    // 昵称/头像由 `<pkb>`（linkMicBattle）与 `<pkf>`（linkMicBattleFinish）就地写入，
    // XSL 按 battle_id 反查。本函数只负责分数快照与场次归属（`battleId`）。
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

      // PK 场次统计：核对「每场是否既有开局又有结局」。
      // 只数去重后的场次，不数消息条数 —— 结局消息成对到达，条数会翻倍且无意义。
      if (pkBattleTracker.size > 0 || pkFinishTracker.size > 0) {
        this.emit("DebugLog", {
          type: "common",
          text: `[PK] 场次：开局 ${pkBattleTracker.size} 场，结局 ${pkFinishTracker.size} 场`,
        });
      }
    } catch (err) {
      this.emit("DebugLog", {
        type: "common",
        text: `stop record error: ${String(err)}`,
      });
    }
    // 上面这块（礼物缓存 flush、PK 统计）任一步抛异常都会连带跳过 `downloader.stop()`。
    // 它是 XML 收尾（flush 写 `</i>`）的唯一入口：跳过 ⇒ 产物永久缺闭合标签、浏览器
    // 解析失败、整份预览打不开（实测 311 个抖音 XML 里已有 8 个缺 `</i>`）。
    // 所以关闭与停止各自独立成一块，任何一步失败都不再影响其余步骤。
    try {
      client.close();
    } catch (err) {
      this.emit("DebugLog", {
        type: "common",
        text: `close danma error: ${String(err)}`,
      });
    }
    try {
      await downloader.stop();
    } catch (err) {
      this.emit("DebugLog", {
        type: "common",
        text: `stop record error: ${String(err)}`,
      });
    }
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
