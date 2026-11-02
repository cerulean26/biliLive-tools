/**
 * 抖音原始报文转储（jsonl）：四路开关解析、通用写入器、各路人造入口。
 *
 * 为什么独立成文件（2026-11-02 拆分自 index.ts）：
 * - 全部是纯函数 / 工厂，不依赖录制会话的闭包状态（client / downloader / this）；
 * - 上游 index.ts 中逐名 grep 这些符号均为 0 次，搬出去不产生同步冲突；
 * - 6 个测试文件只覆盖本域，独立后可单独演进。
 *
 * index.ts 仍 re-export 本文件的全部导出，包的公共 API 不变。
 */
import fs from "node:fs";

/**
 * 四路原始报文转储的开关环境变量。**只有值严格等于 `"1"` 才算开启**
 * （`0` / 空串 / 未设置都算关闭），与 `createJsonlRawLogger` 的 enabled 语义一致。
 *
 * 集中在这里的原因：开关名同时被「写入器默认值」与「全关时的汇总日志」使用，
 * 两处各写一份字符串会悄悄漂移（改名只改一处 ⇒ 汇总日志说的与实际不符）。
 */
const RAW_LOG_ENV_KEYS = {
  pk: "BILILIVE_TOOLS_PK_RAW_LOG",
  room: "BILILIVE_TOOLS_ROOM_RAW_LOG",
  rank: "BILILIVE_TOOLS_RANK_RAW_LOG",
  gift: "BILILIVE_TOOLS_GIFT_RAW_LOG",
} as const;

export type RawLogKind = keyof typeof RAW_LOG_ENV_KEYS;

/**
 * 转储回执的输出通道。
 *
 * 录制会话里注入 `this.emit("DebugLog", …)`：manager 会把它转成 `RecorderDebugLog`，
 * 由 `shared/src/recorder/index.ts` 写进 main.log。**不能只依赖 console.log** —— 打包版
 * 从桌面启动时没有控制台，console 输出不会进任何日志文件，开关是否生效将无从判断。
 */
export type RawLogReporter = (text: string) => void;

/**
 * 单路转储的单文件体积上限（默认 50 MB）。
 *
 * 产物落在视频目录、不随视频删除、也不会自动清理，所以必须有兜底：礼物一路
 * 单行约 2 KB、单场可达数 MB，长时间开着不限量会把磁盘吃满。
 */
export const RAW_LOG_MAX_BYTES = 50 * 1024 * 1024;

/**
 * 去掉 ffmpeg / mesio 分段模板里的占位符。
 *
 * 分段录制时 `downloader.videoFilePath` 是**未展开的模板**（ffmpeg `-PART%03d`、mesio `-PART%i`）：
 * 它对编码器是模板，对 `fs` 却是字面量路径。视频本体不靠它命名 —— app 从 ffmpeg/mesio 的
 * stderr 解析真实写入路径，段结束再 rename 成命名规则算出的文件名（`Segment.handleSegmentEnd`）；
 * 转储只有这一个路径来源，不剥离就会把占位符写进磁盘文件名。
 *
 * 只在「占位符紧跟扩展名」时剥离，避免误伤标题里恰好含有同样文本的情况。
 */
export function stripSegmentPlaceholder(videoPath: string): string {
  return videoPath.replace(/-PART(?:%(?:0\d+)?d|%i)(?=\.[^.]+$)/, "");
}

/** 读取单路转储开关（`env` 参数只为便于测试，默认即真实 `process.env`） */
export function isRawLogEnabled(kind: RawLogKind, env: NodeJS.ProcessEnv = process.env): boolean {
  return env[RAW_LOG_ENV_KEYS[kind]] === "1";
}

/**
 * 四路**全部关闭**时返回要打印的一行提示，否则返回 `null`。
 *
 * 只负责「文案」，**何时该打**由 `shouldReportDisabledRawLogs` 决定 —— 默认全关是常态，
 * 每场都提示只是噪音；只有「设了变量却没生效」才需要解释。
 *
 * 抽成纯函数是因为调用点在 `checkLiveStatusAndRecord` 里，直接断言不到。
 */
export function describeDisabledRawLogs(switches: Record<RawLogKind, boolean>): string | null {
  if ((Object.keys(switches) as RawLogKind[]).some((kind) => switches[kind])) return null;
  const names = Object.values(RAW_LOG_ENV_KEYS)
    .map((key) => key.replace("BILILIVE_TOOLS_", "").replace("_RAW_LOG", ""))
    .join(",");
  return `[rawLog] 四路原始报文转储均未启用（设置页「调试」四项均关，BILILIVE_TOOLS_{${names}}_RAW_LOG 亦非 "1"）`;
}

/**
 * 是否需要打出上面那条提示。
 *
 * 四路全关是**默认状态**：每场录制都提示的话，对 99% 的用户只是噪音（实测本机 42 天
 * 212 次录制启动 ≈ 5 条/天）。真正需要解释的是「设了环境变量却没生效」——那时用户会
 * 困惑为什么没有产物。因此只有「全关 **且** 至少一个转储变量出现在环境里」才提示。
 *
 * @param env 便于测试注入，默认真实 `process.env`
 */
export function shouldReportDisabledRawLogs(
  switches: Record<RawLogKind, boolean>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if ((Object.keys(switches) as RawLogKind[]).some((kind) => switches[kind])) return false;
  // 只看「变量是否存在」：值为 "0" / 空串 都说明用户尝试过设置，值得告诉他为什么没生效
  return Object.values(RAW_LOG_ENV_KEYS).some((key) => env[key] !== undefined);
}

/**
 * 合成四路转储的最终开关：**设置页开关与环境变量取或**。
 *
 * - 设置页（`config.recorder.rawLog*`，全局、不按房间）是可发现、可达的主入口 ——
 *   打包版从图形界面启动时拿不到 shell 环境变量，只靠 env 等于没有入口；
 * - 环境变量只增不减：`"1"` 能强制打开（临时取证时不必进设置页），但**不能**关掉已打开的开关。
 *   需求上不存在「export 一个变量就是为了关掉它」，取或也避免了 `"0"` / 未设 / 其它值的歧义。
 *
 * @param config 录制器上携带的四个开关值；老配置或非抖音平台可能全为 `undefined`
 * @param env 便于测试注入，默认真实 `process.env`
 */
export function resolveRawLogSwitches(
  config: Partial<Record<RawLogKind, boolean>>,
  env: NodeJS.ProcessEnv = process.env,
): Record<RawLogKind, boolean> {
  return {
    pk: config.pk === true || isRawLogEnabled("pk", env),
    room: config.room === true || isRawLogEnabled("room", env),
    rank: config.rank === true || isRawLogEnabled("rank", env),
    gift: config.gift === true || isRawLogEnabled("gift", env),
  };
}

/**
 * 通用「原始报文 jsonl 转储」写入器（内部工厂）。
 *
 * 四个转储入口（pk / room / rank / gift）**共用这一份实现**；各自的包装函数只负责固定
 * 环境变量名、文件名后缀与日志标签 —— 避免「改一处漏一处」：
 * - 按输出文件隔离：目标路径变化才重新覆盖建文件
 * - 首条消息才创建文件、覆盖写（同一场录制重跑不保留旧数据）
 * - 创建失败：复位内部状态，下次可重建
 * - 追加失败：保留状态，避免下次覆盖写丢掉已落盘内容
 * - 任何失败都只告警，绝不影响录制主流程
 *
 * @param suffix 文件名后缀：`${videoPath}_${suffix}_raw.jsonl`
 * @param label 告警前缀（如 `roomRawLog`），用于从日志区分是哪一路转储
 * @param enabled 关闭时返回空操作（连文件都不创建）
 * @param report 回执输出通道。录制会话注入 `DebugLog` 转成 `RecorderDebugLog` 写进
 *   main.log；打包版没有控制台，只用 `console.log` 时这些回执谁也看不到。
 * @param maxBytes 单文件体积上限（`<=0` 视为不限制）。产物落视频目录且不自动清理，
 *   礼物一路单场可达数 MB，没有上限时长时间开着的磁盘代价无法预估。
 */
function createJsonlRawLogger(
  suffix: string,
  label: string,
  enabled: boolean,
  report?: RawLogReporter,
  maxBytes: number = RAW_LOG_MAX_BYTES,
): (videoPath: string | undefined, tag: string, payload: unknown) => Promise<void> {
  if (!enabled) return async () => {};

  const log = (text: string) => (report ? report(text) : console.log(text));
  const warn = (text: string) => (report ? report(text) : console.warn(text));

  // 开关在读**环境变量**时是静默的：没这行日志，「环境变量没传到该进程」与
  // 「传到了但这段时间一条消息都没有」两种情况在日志里都是空白，无法区分。
  log(`[${label}] 转储已启用（首条消息到来时才创建文件）`);

  let path: string | null = null;
  let ready: Promise<void> | null = null;
  let writtenBytes = 0;
  let limitReached = false;

  return async (videoPath, tag, payload) => {
    if (!videoPath) return;
    // 分段模式下 videoPath 是 `-PART%03d` 这类未展开模板，必须先剥掉占位符
    const target = `${stripSegmentPlaceholder(videoPath)}_${suffix}_raw.jsonl`;
    const isNewTarget = path !== target;
    try {
      if (isNewTarget) {
        path = target;
        // 覆盖写：同一场录制若重跑，不保留上次的旧数据
        ready = fs.promises.writeFile(target, "", "utf-8");
        writtenBytes = 0;
        limitReached = false;
      }
      await ready;
      // 只在**创建成功**后才报「已启用」：光看开关状态没意义，用户要的是
      // 「到底写没写、写到哪」——没有这行时，未启用与「启用了但一条消息都没来」
      // 在日志里完全无法区分（排查时只能靠猜环境变量）。
      if (isNewTarget) log(`[${label}] 转储已启用 → ${target}`);
    } catch (err) {
      // 创建失败：复位状态，允许下次重建
      path = null;
      ready = null;
      warn(`[${label}] 创建失败: ${(err as Error)?.message ?? err}`);
      return;
    }
    // 到达上限后不再序列化（礼物单条 payload 约 2 KB，连击时这些 CPU 全是白费）。
    // 必须放在上面的 isNewTarget 分支之后：复位逻辑在那里，提前到函数开头会导致
    // 换到新文件后标志永不复位、后续会话全部静默丢弃。
    if (limitReached) return;
    try {
      const line = JSON.stringify({ tag, at: Date.now(), payload }, longSafeReplacer) + "\n";
      const lineBytes = Buffer.byteLength(line, "utf-8");
      if (maxBytes > 0 && writtenBytes + lineBytes > maxBytes) {
        // 只告警一次：到上限后每来一条都报警会把日志刷满，反而淹没其它信息
        limitReached = true;
        warn(
          `[${label}] 已达到体积上限 ${(maxBytes / 1024 / 1024).toFixed(1)} MB，停止写入 → ${target}`,
        );
        return;
      }
      await fs.promises.appendFile(target, line, "utf-8");
      writtenBytes += lineBytes;
    } catch (err) {
      warn(`[${label}] 写入失败: ${(err as Error)?.message ?? err}`);
    }
  };
}

/**
 * 创建「PK 原始消息落盘」写入器（调试用）。
 *
 * 抖音的 PK 消息里 userScores 不含昵称，昵称要靠 linkMicBattle /
 * linkMicBattleFinish 的 userInfos 补齐，而这两者的到达时机并不保证。
 * 出问题时（例如某 uid 全程显示为 uid）需要原始报文才能定位，故按行写出 JSONL：
 * 一行一条消息，便于 grep / jq 处理。
 *
 * 命名沿用 XML 的规则（`streamManager.ts:295` 用 `${recordSavePath}`）：
 *   `${视频文件名}_pk_raw.jsonl`
 *
 * ⚠️ 由**每个录制会话**调用一次（见 `checkLiveStatusAndRecord`），状态随实例创建。
 * 早期实现把「文件路径 / 就绪 Promise」放在模块顶层，导致同进程内**第 2 次录制**、
 * 或**另一个房间**的录制器，都会把日志写进**第 1 次录制**的文件（跨会话串台）。
 * 现按「输出文件」而非「进程」隔离 —— 每个会话一个写入器，各自的文件互不影响。
 *
 * - 首条消息才创建文件（没有 PK 不产生空文件），创建时**覆盖写**（重跑不留旧数据）
 * - 目标文件变化（同一写入器被复用于新路径）时同样重新覆盖写
 * - 创建失败：复位内部状态，下次可重建（否则本会话原始日志永久失效）
 * - 追加失败：保留状态，避免下次覆盖写丢掉已落盘内容
 * - 任何失败都只告警，绝不影响录制主流程
 *
 * @param enabled 是否启用。默认读环境变量 `BILILIVE_TOOLS_PK_RAW_LOG`（值为 `"1"` 时开启）——
 *   **默认关闭**：每次录制都会在视频目录留下一个约 160 KB 的 `_pk_raw.jsonl`，属排查用的
 *   临时产物，不该默认产生。关闭时返回空操作（连文件都不创建）。
 */
export function createPkRawLogger(
  enabled: boolean = isRawLogEnabled("pk"),
  report?: RawLogReporter,
  maxBytes?: number,
): (videoPath: string | undefined, tag: string, payload: unknown) => Promise<void> {
  return createJsonlRawLogger("pk", "pkRawLog", enabled, report, maxBytes);
}

/**
 * 直播间人数消息原始报文转储（调试用）。
 *
 * 目的：确认 `RoomUserSeqMessage` / `RoomStatsMessage` 里哪个字段反映真实在线人数 ——
 * `seq` 的 `total` 是滞后快照、`onlineUserForAnchor` 是主播端口径的格式化文本，
 * 只有 `stats` 的 `displayValue` 是精确值（与 `total` 恒等）。排查时要看原始报文。
 *
 * 命名与 PK 转储一致：`${视频文件名}_room_raw.jsonl`，一行一条，便于 grep / jq。
 * 其余行为同 `createPkRawLogger`：按输出文件隔离、首条消息才创建、覆盖写、失败只告警。
 *
 * @param enabled 是否启用。默认读环境变量 `BILILIVE_TOOLS_ROOM_RAW_LOG`（值为 `"1"` 时开启）——
 *   **默认关闭**：`roomStats` 约 0.6 秒一条（折算约 5700 条/小时），属排查用的临时产物，
 *   不该默认产生。关闭时返回空操作（连文件都不创建）。
 */
export function createRoomRawLogger(
  enabled: boolean = isRawLogEnabled("room"),
  report?: RawLogReporter,
  maxBytes?: number,
): (videoPath: string | undefined, tag: string, payload: unknown) => Promise<void> {
  return createJsonlRawLogger("room", "roomRawLog", enabled, report, maxBytes);
}

/**
 * 贡献榜消息原始报文转储（调试用）。
 *
 * 目的：`WebcastRoomRankMessage` 是贡献榜的唯一推送通道（实测约 2 秒一条）。
 * 2026-10-25 wire 级实测（68 + 32 条快照，两个在播房间）结论：
 * - `ranks`（`RoomRankMessage.ranks`，字段 2）**恒为 3 条**，每条只有 `user`；
 *   条目级 `RoomRank` 声明了 `score_str(2)` / `profile_hidden(3)`，服务端**一个字节都没下发**
 *   （wire 里条目内只有字段 1 ⇒ 不是 wiretype 声明错，是字段缺失）
 * - 名次只能靠**数组顺序**推断（下标 +1）：消息级还有一组**未声明的字段 3**（前 9 名的 `user`
 *   + 显式 `rank` 1..9），decode 时被 pbjs 丢弃，但它证明服务端已按名次排好
 * ⚠️ **两个「字段 3」不在同一层**：条目级 `RoomRank.profile_hidden=3` 是 `bool`（已声明、不下发，
 *   一旦下发就能在 `toJSON` 里看到）；消息级那个**未声明**字段才承载 `rank`。`bool` 槽装不下
 *   用户列表 ⇒ 结构上不可能是同一个字段。
 * ⇒ 这条消息给不出贡献值，只能给「名次 + 用户」。
 *
 * ⚠️ 本转储写的是 `toJSON()` 结果，**看不到未声明字段**；要做 wire 级取证需 hook `decode`。
 *
 * 命名：`${视频文件名}_rank_raw.jsonl`，一行一条，便于 grep / jq。
 * 其余行为见 `createJsonlRawLogger`。
 *
 * @param enabled 是否启用。默认读环境变量 `BILILIVE_TOOLS_RANK_RAW_LOG`（值为 `"1"` 时开启）——
 *   **默认关闭**：约 2 秒一条（折算约 1800 条/小时），属排查用的临时产物，
 *   不该默认产生。关闭时返回空操作（连文件都不创建）。
 */
export function createRankRawLogger(
  enabled: boolean = isRawLogEnabled("rank"),
  report?: RawLogReporter,
  maxBytes?: number,
): (videoPath: string | undefined, tag: string, payload: unknown) => Promise<void> {
  return createJsonlRawLogger("rank", "rankRawLog", enabled, report, maxBytes);
}

/**
 * 礼物原始消息转储（调试用）。
 *
 * 目的：确认 `GiftStruct.image` / `icon` 是否下发、里面有哪些字段有值。
 * 注意 `dy.proto` 的 `Image.urlListList = 1` 目前是注释状态，运行时**拿不到 URL 列表**，
 * 只能看 `uri` / `openWebUrl` / `height` / `width` 这些字段。
 *
 * 与 PK 转储相互独立：独立实例、独立文件名（`_gift_raw.jsonl`），互不影响。
 * 其余行为（按输出文件隔离、覆盖写、失败只告警）与 `createPkRawLogger` 一致，详见其文档。
 *
 * @param enabled 是否启用。默认读环境变量 `BILILIVE_TOOLS_GIFT_RAW_LOG`（值为 `"1"` 时开启）——
 *   **默认关闭**：礼物通常是全场条数最多的消息，且单行约 2 KB（实测 71 条 = 150 KB、
 *   1017 条 = 2.0 MB），远大于 PK 转储（约 160 KB），属排查用的临时产物，不该默认产生。
 *   关闭时返回空操作（连文件都不创建）。
 */
export function createGiftRawLogger(
  enabled: boolean = isRawLogEnabled("gift"),
  report?: RawLogReporter,
  maxBytes?: number,
): (videoPath: string | undefined, tag: string, payload: unknown) => Promise<void> {
  return createJsonlRawLogger("gift", "giftRawLog", enabled, report, maxBytes);
}

/**
 * JSON.stringify 的兜底 replacer：把 protobuf.js 的 Long 对象转成十进制字符串。
 *
 * 背景：抖音的19 位 ID（roomId / channelId / msgId / userId）超过
 * Number.MAX_SAFE_INTEGER，一旦在序列化前退化成 number，低位就被抹零
 * （实测roomId 7694659564742265636 -> 7694659564742266000）。
 *
 * 解码侧已用 `toObject(decode(...), { longs: String })`，正常路径不该出现 Long；
 * 但 protobuf.js 在未显式指定 longs 时会退化为 Long 对象或 number，
 * 且各调用点的 options 可能不一致。这里做一层与语言无关的兜底，
 * 语义对齐 Go 版 protojson 的规范（uint64 输出为字符串）。
 */
export function longSafeReplacer(_key: string, value: unknown): unknown {
  if (value !== null && typeof value === "object") {
    const v = value as { low?: unknown; high?: unknown; unsigned?: unknown };
    // protobuf.js 的 Long 实例形如 { low, high, unsigned }，
    // 额外要求带 unsigned 标记，避免误伤恰好含 low/high 的普通业务对象。
    if (typeof v.low === "number" && typeof v.high === "number" && "unsigned" in v) {
      const high = BigInt(v.high >>> 0);
      const low = BigInt(v.low >>> 0);
      const mod = 0x10000000000000000n; // 2^64
      const magnitude = high * 0x100000000n + low;
      // int64 的补码高位为 1 时表示负数，还原成有符号十进制
      if (v.unsigned === false && magnitude >= 0x8000000000000000n) {
        return (magnitude - mod).toString();
      }
      return magnitude.toString();
    }
  }
  return value;
}
