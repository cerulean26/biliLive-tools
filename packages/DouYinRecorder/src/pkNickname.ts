/**
 * PK 选手昵称缓存与查询编排。
 *
 * 为什么独立成文件（2026-11-02 拆分自 index.ts）：
 * - 只有两处外部依赖（`getUserNickname` 与其返回类型），其余全是纯状态 / 纯函数；
 * - 上游 index.ts 中逐名 grep 这些符号均为 0 次 ⇒ 搬出去不产生同步冲突；
 * - 4 个测试文件只覆盖本域（`pkNickname*`、`pkPlayerSort`）。
 *
 * ⚠️ 与 `pkNicknameCache.ts` 分工不同：本文件的 store 是**每个录制会话私有**（按
 * channelId#liveId 建键、可 LRU 淘汰），`pkNicknameCache.ts` 是**跨会话模块级**缓存。
 * 两者不可合并 —— 合并会丢掉「缓存命中后仍要补登记本会话 store」这一步。
 *
 * index.ts 仍 re-export 本文件的全部导出，包的公共 API 不变。
 */
import { getUserNickname, type GetUserNicknameResult } from "./douyin_api.js";

/**
 * PK 选手昵称缓存。
 *
 * proto 的 `UserScores` 消息里没有 nick_name 字段，昵称有两个来源：
 * - `battle`：PK 开始消息(WebcastLinkMicBattleMethod) 的 `userInfos`，PK 官方数据，权威；
 * - `api`：按 uid 调用 `getUserNickname` 反查，属于兜底补充。
 *
 * 声明在模块顶层而非函数体内：`checkLiveStatusAndRecord` 会被manager.ts 在
 * 定时检查(:300/:347) 与断线重连(:537) 时反复调用，函数级缓存每次都会重建、
 * 丢失已查到的昵称。模块级缓存随进程存活，跨录制复用（uid→昵称是稳定的映射）。
 *
 * 清理时机：仅随进程退出而释放。录制停止 / removeRecorder 都不清理，
 * 以免断线重连时丢缓存。若需限制体积，可按容量淘汰最旧的条目。
 */
type PkNicknameSource = "battle" | "api";

interface PkNicknameEntry {
  nickname: string;
  /** 该昵称的来源，用于排查与决定覆盖优先级 */
  source: PkNicknameSource;
  updatedAt: number;
}

/** 昵称来源优先级：battle 是 PK 官方数据，api 只是兜底，兜底不得覆盖权威 */
const PK_NICKNAME_PRIORITY: Record<PkNicknameSource, number> = { api: 1, battle: 2 };

/** 缓存上限，防止长期录制累积过多条目（每条约百字节）；满则按 LRU 淘汰 */
export const PK_NICKNAME_CACHE_LIMIT = 5000;

/**
 * 一场「直播场次」的 PK 昵称状态。
 *
 * 为什么按**场次**隔离、而不是进程级单例：昵称会随主播改名而过期，跨场次复用旧值会
 * 显示出错误昵称（即"缓存不可跨录制使用"）。同时也不能按"录制会话"（函数调用）隔离 ——
 * `checkLiveStatusAndRecord` 会被定时轮询反复调用，按调用隔离会让缓存几十秒就失效。
 *
 * 键取 `${channelId}#${liveId}`：既隔离不同直播场次，也隔离不同直播间（多房间同时
 * 录制互不影响）；同一场直播内的断线重连 liveId 不变、缓存得以保留。
 */
export interface PkNicknameStore {
  /** uid -> 昵称（带来源与更新时间） */
  cache: Map<string, PkNicknameEntry>;
  /**
   * **永久**不再查询的 uid，只有两种来源：
   * - 服务端确认「查无此人」（`status_code` 3170 / 2）；
   * - 同一 uid 连续 `PK_NICKNAME_TRANSIENT_MAX` 轮 `unavailable`（判为「该 uid 恒异常」）。
   *
   * ⚠️ 单轮 `unavailable` **不**进这里：它多半与 uid 无关（ttwid 未就绪 / 网络抖动 /
   * 响应体异常），按 uid 记账等于把环境故障误记成用户属性。
   */
  failed: Set<string>;
  /**
   * 连续 `unavailable` 的次数（uid -> 轮数），达到 `PK_NICKNAME_TRANSIENT_MAX` 才升级进
   * `failed`；查到昵称即清零（见 `writePkNickname`）。
   */
  transientFailures: Map<string, number>;
  /** 进行中的查询，用于同一 uid 的并发去重 */
  pending: Map<string, Promise<GetUserNicknameResult | null>>;
  /** 已就「未取到 / 查不到」提示过的 uid，避免刷屏 */
  warnedFailed: Set<string>;
}

/** 保留最近 N 个「直播场次」的昵称状态；超出淘汰最久未使用（LRU） */
const PK_NICKNAME_STORE_LIMIT = 8;

const pkNicknameStores = new Map<string, PkNicknameStore>();

/** 场次键：`${channelId}#${liveId}`；liveId 缺失时退化为按直播间隔离 */
export function buildPkNicknameStoreKey(channelId: string, liveId?: string): string {
  return `${channelId}#${liveId ?? "unknown"}`;
}

/** 新建一个空的场次昵称状态（供 `getPkNicknameStore` 与测试使用） */
export function createPkNicknameStore(): PkNicknameStore {
  return {
    cache: new Map(),
    failed: new Set(),
    transientFailures: new Map(),
    pending: new Map(),
    warnedFailed: new Set(),
  };
}

/** 取（或懒创建）某场次的昵称状态；命中做 LRU touch，避免活跃场次被新场次挤掉 */
export function getPkNicknameStore(key: string): PkNicknameStore {
  const existing = pkNicknameStores.get(key);
  if (existing) {
    pkNicknameStores.delete(key);
    pkNicknameStores.set(key, existing);
    return existing;
  }
  const store = createPkNicknameStore();
  pkNicknameStores.set(key, store);
  while (pkNicknameStores.size > PK_NICKNAME_STORE_LIMIT) {
    const oldest = pkNicknameStores.keys().next();
    if (oldest.done) break;
    pkNicknameStores.delete(oldest.value);
  }
  return store;
}

/** 本会话不再查询的 uid 上限（D3：原无上限，长跑进程单调增长） */
const PK_NICKNAME_FAILED_LIMIT = 2000;
/** `transientFailures` 的上限（与 `failed` 同量级，防长跑进程单调增长） */
const PK_NICKNAME_TRANSIENT_LIMIT = 2000;
/**
 * 同一 uid 连续多少轮 `unavailable` 才判「恒异常」并永久跳过。
 *
 * 单轮失败不拉黑：ttwid 未就绪、一次网络抖动都会让整批 `unavailable`，按 uid 记账
 * 会把环境故障变成整场的永久降级（N-7）。真正的防护是**本轮级别**的熔断，
 * 见 `resolvePendingPkNicknames`。
 */
const PK_NICKNAME_TRANSIENT_MAX = 3;
/** 熔断最小样本量：uid 太少时占比无意义（4 个里挂 3 个不该直接中止） */
const PK_NICKNAME_BREAKER_MIN_SAMPLES = 5;
/** 熔断阈值：一轮里 `unavailable` 占比超过它 ⇒ 判接口整体不可用 */
const PK_NICKNAME_BREAKER_RATIO = 0.5;
/** 已提示过「查不到昵称」的 uid 上限（D3） */
const PK_NICKNAME_WARNED_LIMIT = 2000;
/**
 * `flush` 前等待「在途昵称查询」的最长时间（ms）。
 *
 * 批量补齐昵称时会等待在途查询收尾；若某个查询卡住，不能被它拖住录制收尾。
 * 取值依据（实测：单次 profile 250–470ms，ttwid 注册再 +~100ms）：
 * 并发 4 ⇒ 一块约 500ms；实测每份产物约 5.6 人 ⇒ 2 块约 1s。
 * 故 1.5s 让常见场次完整跑完，同时把 flush 丢条窗口（M-1）从 3s 砍半。
 * ⚠️ 被截断的 uid **不记失败**：请求仍在后台跑完并写入缓存，只是本次映射表拿不到
 * （见下方 race 语义）。但一个文件只有一段映射表（一 controller 一次 flush）
 * ⇒ 本次截断即该文件永久缺这个 uid 的昵称。
 */
export const PK_NICKNAME_FLUSH_WAIT_TIMEOUT = 1_500;
/** flush 时批量补查的并发上限：兼顾速度与「不触发风控」 */
const PK_NICKNAME_FLUSH_CONCURRENCY = 4;

/**
 * 写入昵称缓存。source 优先级更高的一方才允许覆盖，避免:
 * 1) battle 已写入权威昵称，却被稍后返回的 api 结果覆盖；
 * 2) api 结果先写入，随后 battle 覆盖时丢失 api 已查到的值（battle 昵称为空时）。
 *
 * 注意：**同来源**重复写入视为更新（后者覆盖前者），并非"首次为准"。
 *
 * 淘汰策略：`store.cache` 按 **LRU（最近使用）** 淘汰 —— 写入或命中都会把条目挪到
 * Map 末尾（`Map.set` 不改变已有键顺序，故「先删再插」，见下与 `touchPkCacheEntry`），
 * 满 `PK_NICKNAME_CACHE_LIMIT` 时淘汰最前（最久未用）的一条。
 * `updatedAt` 仅作诊断，不参与淘汰决策。
 *
 * @returns 是否**实际写入**。被更高优先级挡下时为 `false`。
 *   这个返回值是承重的 —— 缓存与映射表是两份独立状态，调用方必须据此决定
 *   要不要 `registerPkNickname`，否则会出现「缓存里是 battle 权威昵称、
 *   映射表却被迟到的 api 结果覆盖」的不一致。
 */
export function writePkNickname(
  store: PkNicknameStore,
  uid: string,
  nickname: string,
  source: PkNicknameSource,
): boolean {
  if (!uid || !nickname) return false;
  const existing = store.cache.get(uid);
  if (existing && PK_NICKNAME_PRIORITY[existing.source] > PK_NICKNAME_PRIORITY[source]) {
    return false;
  }
  // 容量保护：仅当**新键**且已满时，淘汰「最久未使用」的一条（Map 首项 = 最久未用）
  if (!store.cache.has(uid) && store.cache.size >= PK_NICKNAME_CACHE_LIMIT) {
    const oldest = store.cache.keys().next();
    if (!oldest.done) store.cache.delete(oldest.value);
  }
  // 写入 = 最近使用：先删再插，把该键挪到 Map 末尾（否则覆盖不改变原有顺序）
  if (store.cache.has(uid)) store.cache.delete(uid);
  store.cache.set(uid, { nickname, source, updatedAt: Date.now() });
  store.failed.delete(uid);
  store.transientFailures.delete(uid);
  return true;
}

/**
 * 把缓存条目标记为「最近使用」（挪到 Map 末尾），供**只读命中**的路径调用 ——
 * 使 `store.cache` 的淘汰顺序真正反映"最近使用"而不是"最早插入"。
 */
function touchPkCacheEntry(store: PkNicknameStore, uid: string): void {
  const entry = store.cache.get(uid);
  if (!entry) return;
  store.cache.delete(uid);
  store.cache.set(uid, entry);
}

/** Map 版上限保护（`transientFailures` 用）：超出后淘汰最早插入的键 */
function capMap<K, V>(map: Map<K, V>, limit: number): void {
  while (map.size > limit) {
    const it = map.keys().next();
    if (it.done) break;
    map.delete(it.value);
  }
}

/** 上限保护：超出后淘汰最旧的一条，防止长期进程无界增长（与 store.cache 的上限对称，D3） */
function capSet(set: Set<string>, limit: number): void {
  if (set.size > limit) {
    const it = set.values().next();
    if (!it.done) set.delete(it.value);
  }
}

/** 同一 uid 只告警一次（避免逐轮刷屏） */
function warnAboutPkNickname(store: PkNicknameStore, uid: string, reason: string): void {
  if (store.warnedFailed.has(uid)) return;
  store.warnedFailed.add(uid);
  capSet(store.warnedFailed, PK_NICKNAME_WARNED_LIMIT);
  console.warn(`[PK] uid ${uid} ${reason}`);
}

/**
 * 把 uid 标记为**永久**不再查询（服务端确认查无此人）。
 *
 * 只有 `not_found` 走这里：它是结论（重启也没用），与「本次没拿到」不是一回事。
 */
function markPkNicknameSkipped(store: PkNicknameStore, uid: string, reason: string): void {
  store.failed.add(uid);
  store.transientFailures.delete(uid);
  capSet(store.failed, PK_NICKNAME_FAILED_LIMIT);
  warnAboutPkNickname(store, uid, reason);
}

/**
 * 记录一次「本次未取到」（ttwid / 网络 / HTTP / 响应体异常）。
 *
 * **不立即拉黑**：这类失败与 uid 无关，单轮拉黑会把「ttwid 还没就绪」或一次网络抖动
 * 变成整场的永久降级（N-7）。连续 `PK_NICKNAME_TRANSIENT_MAX` 轮仍失败才升级为永久
 * 跳过（应对「该 uid 恒异常」）；持续故障由本轮熔断挡在更外层。
 */
function markPkNicknameUnavailable(store: PkNicknameStore, uid: string, reason: string): void {
  const attempts = (store.transientFailures.get(uid) ?? 0) + 1;
  store.transientFailures.set(uid, attempts);
  capMap(store.transientFailures, PK_NICKNAME_TRANSIENT_LIMIT);
  if (attempts < PK_NICKNAME_TRANSIENT_MAX) {
    warnAboutPkNickname(
      store,
      uid,
      `${reason}（第 ${attempts}/${PK_NICKNAME_TRANSIENT_MAX} 次，下一轮重试）`,
    );
    return;
  }
  store.failed.add(uid);
  store.transientFailures.delete(uid);
  capSet(store.failed, PK_NICKNAME_FAILED_LIMIT);
  // 升级为永久跳过时必告警一次：此时该 uid 已进 failed，不会再被查询，因此不会重复
  console.warn(`[PK] uid ${uid} ${reason}（已连续 ${attempts} 次未取到，本会话不再查）`);
}

/**
 * 把昵称查询结果路由到对应缓存：
 * - found        → onFound（写成功缓存 + 登记映射表）
 * - not_found    → onNotFound（服务端确认该 uid 不存在）
 * - unavailable  → onUnavailable（本次未取到：ttwid / 网络 / HTTP / 响应体异常）
 *
 * ⚠️ 两者**含义与后果都不同**：`not_found` 是结论 ⇒ 永久跳过；`unavailable` 只是这一次
 * 没拿到 ⇒ 只累计轮数（连续多轮才放弃），并受本轮熔断统一兜住。
 *
 * 抽成纯函数以便单测 + 变异验证。
 */
export function routePkNicknameResult(
  result: GetUserNicknameResult,
  handlers: {
    onFound: (nickname: string) => void;
    onNotFound: () => void;
    onUnavailable: () => void;
  },
): void {
  if (result.status === "found") {
    handlers.onFound(result.nickname);
  } else if (result.status === "not_found") {
    handlers.onNotFound();
  } else {
    handlers.onUnavailable();
  }
}

/**
 * `flush` 前批量补齐昵称：对「尚无昵称」的 uid 先复用已有结果，再按并发补查。
 *
 * 为什么需要：
 * 1) 录制期间**不再即时查询**（分数消息只登记 uid），查询集中到这里 —— 有 battle 的
 *    场次因此完全不发请求；
 * 2) 查询发生在 `flush()` 取映射表快照**之前**，根除「结果在落盘后才回来、
 *    被 `hasCompleted` 丢弃」的竞态（已用一次性脚本实测复现）。
 *
 * @param store 该场次的昵称状态（见 `PkNicknameStore`）
 * @param uids controller 侧「本场出现过、且尚无昵称」的 uid
 * @param opts.timeoutMs 整批的总超时（默认 `PK_NICKNAME_FLUSH_WAIT_TIMEOUT`）
 * @param opts.concurrency 并发上限（默认 `PK_NICKNAME_FLUSH_CONCURRENCY`）
 * @param opts.query 查询函数（默认 `getUserNickname`；仅为可测试而可注入）
 * @param opts.inflight 需先等待收尾的在途查询（默认取 `store.pending`；仅为可测试而可注入）
 * @returns uid -> 昵称（仅包含确实拿到的）
 */
export async function resolvePendingPkNicknames(
  store: PkNicknameStore,
  uids: string[],
  opts: {
    timeoutMs?: number;
    concurrency?: number;
    query?: (uid: string) => Promise<GetUserNicknameResult>;
    inflight?: Promise<unknown>[];
  } = {},
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (uids.length === 0) return out;

  const timeoutMs = opts.timeoutMs ?? PK_NICKNAME_FLUSH_WAIT_TIMEOUT;
  const concurrency = opts.concurrency ?? PK_NICKNAME_FLUSH_CONCURRENCY;
  const query = opts.query ?? getUserNickname;

  // 1) 已有结果的直接用：缓存命中取之；本会话不再查询的 uid 跳过
  const todo: string[] = [];
  for (const uid of uids) {
    const hit = store.cache.get(uid);
    if (hit?.nickname) {
      out.set(uid, hit.nickname);
      touchPkCacheEntry(store, uid); // 命中即「最近使用」，避免热点条目被先淘汰
      continue;
    }
    if (store.failed.has(uid)) continue;
    todo.push(uid);
  }
  if (todo.length === 0) return out;

  // 2) 在「总超时」内完成：先等在途查询收尾，再按并发补查
  //    deadline 持有定时器句柄，race 结束后**必须清掉** —— 否则正常的快速路径
  //    仍会留下一个最长 timeoutMs 的定时器（虽已 unref、不阻塞事件循环，但白占资源）。
  let deadlineTimer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => {
    deadlineTimer = setTimeout(resolve, timeoutMs);
    deadlineTimer.unref?.();
  });
  const work = (async () => {
    const inflight = opts.inflight ?? [...store.pending.values()];
    if (inflight.length > 0) await Promise.allSettled(inflight);

    // 本轮熔断计数：`unavailable` 占比过高说明是环境整体不可用（ttwid / 网络），
    // 继续逐个 uid 硬撞只会扩大请求、并把同一场环境故障记成每个 uid 的账。
    let settled = 0;
    let unavailable = 0;

    for (let i = 0; i < todo.length; i += concurrency) {
      const chunk = todo.slice(i, i + concurrency);
      await Promise.all(
        chunk.map(async (uid) => {
          if (store.cache.has(uid) || store.failed.has(uid)) return;
          let pending = store.pending.get(uid);
          if (!pending) {
            pending = query(uid)
              .catch(() => null)
              .finally(() => store.pending.delete(uid));
            store.pending.set(uid, pending);
          }
          const result = await pending;
          routePkNicknameResult(result ?? { status: "unavailable" }, {
            onFound: (nickname) => {
              writePkNickname(store, uid, nickname, "api");
            },
            onNotFound: () => {
              markPkNicknameSkipped(
                store,
                uid,
                "查不到昵称（服务端确认不存在，本会话不再查）。" +
                  "该 uid 可能是抖音内部 ID 而非抖音号，无法通过昵称接口查询。",
              );
            },
            onUnavailable: () => {
              unavailable += 1;
              markPkNicknameUnavailable(store, uid, "本次未取到昵称（ttwid / 网络 / 响应体异常）");
            },
          });
          settled += 1;
        }),
      );

      // 熔断判定放在整块结束后：块内并发已发出去，掐断也省不下请求，
      // 真正的收益是「不再为剩余 uid 各撞一次」。
      if (
        unavailable >= PK_NICKNAME_BREAKER_MIN_SAMPLES &&
        unavailable / Math.max(settled, 1) > PK_NICKNAME_BREAKER_RATIO
      ) {
        const remaining = todo.length - (i + chunk.length);
        console.warn(
          `[PK] 本轮昵称查询 ${unavailable}/${settled} 失败，判定接口整体不可用，` +
            `中止本轮剩余 ${remaining} 个 uid（不记为永久失败，下次 flush 重试）`,
        );
        break;
      }
    }
  })();
  try {
    await Promise.race([work, deadline]);
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }

  // 3) 回读（即使超时，也把已拿到的带回）
  for (const uid of todo) {
    const hit = store.cache.get(uid);
    if (hit?.nickname) out.set(uid, hit.nickname);
  }
  return out;
}

/**
 * 对 PK 选手做确定性排序，供产出 pk_score 消息时使用。
 *
 * 背景：抖音推送的 `userScores` 顺序在同一场 PK 内是**逐帧轮转**的（像环形缓冲的
 * 读偏移在变，实测 497/497 段都满足"同一循环序列的旋转"）。若原样平铺，XSL 表格的
 * 选手行序会每秒乱跳、作为时间序列基本不可读。这里在产出消息时一次性归一化。
 *
 * 排序键（已用真实样本核实），优先级从高到低：
 * 1) `teamRank` 升序（团队排名）—— 团队 PK 时把同一团队的选手聚在一起；
 *    非团队 PK 时 teamRank 全为空，所有选手落入同一组，自然回落到第 2 键。
 * 2) `battleRank` 升序（个人名次，`rank` 与个人分数单调对应：rank 相同 ⇒ 分数并列；
 *    分数相同时服务端按团队表现做 tiebreak，rank 仍唯一确定）。
 * 3) 兜底 `uid` 升序：rank 重复（如多人并列垫底）时保证稳定、可复现的次序。
 *
 * 仅做展示层归一化，不改任何语义；缺字段（理论不会发生）视为垫底。
 */
export function sortPkPlayers<T extends { uid: string; rank?: string; teamRank?: string }>(
  players: T[],
): T[] {
  return [...players].sort((a, b) => {
    // 1) 团队排名升序；无团队（teamRank 为空）视为同一组，跳到第 2 键
    const tra = a.teamRank === undefined || a.teamRank === "" ? Infinity : Number(a.teamRank);
    const trb = b.teamRank === undefined || b.teamRank === "" ? Infinity : Number(b.teamRank);
    if (tra !== trb) return tra - trb;
    // 2) 个人名次升序
    const ra = a.rank === undefined || a.rank === "" ? Infinity : Number(a.rank);
    const rb = b.rank === undefined || b.rank === "" ? Infinity : Number(b.rank);
    if (ra !== rb) return ra - rb;
    // 3) uid 兜底
    return a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0;
  });
}
