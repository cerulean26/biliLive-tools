/**
 * PK 场次判定、`user_infos` 键归一化与场次去重追踪器。
 *
 * 这些逻辑原先散在 `index.ts` 的闭包里，无法被测试直接引用；抽成模块后由
 * `tests/pkBattleTracker.test.ts` 直接 import 生产代码做护栏（不手抄实现）。
 *
 * ⚠️ 本模块**不缓存选手档案**：昵称与头像在录制期由 battle / battleFinish 的
 * `user_infos` 就地写进 `<pkb>` / `<pkf>`；整场只有分数快照、拿不到就地档案的 uid，
 * 由 XML 闭合后的 `pk_nickname_backfill` 按场次差集查接口补进 `<pk_users>`。
 * 这里只回答「这条消息属于哪一场、这一场是否已处理过」。
 */

/**
 * 场次键：`b:${battleId}` —— 单场 PK 的唯一标识。
 *
 * **唯一性来自服务端**：`battleId` 是抖音为**单场 PK** 分配的 19 位 uint64
 * （`BattleSettings.battle_id`，字段 2）。它与 `channelId` 的层级不同——后者标识
 * 「开播场次」，一次开播内连打几场 PK 都是同一个 `channelId`，而 `battleId` 每场一个。
 *
 * **两侧能取到同一个值**（去重成立的前提）：开始与结束消息各带一份
 * `battle_settings`（`LinkMicBattle` / `LinkMicBattleFinish` 均为字段 2），调用方
 * 都走 `buildBattleKey(msg.battleSettings)`；`LinkMicMethod.battle_id`(104) 实测
 * 84/84 下发，取值与 `BattleSettings.battleId` 相等 —— 同一场的 ID 会在多条不同
 * 类型的消息里重复出现，这才是按它去重有意义的原因。
 *
 * ⚠️ **必须以字符串承载**：19 位 uint64 超出 `Number.MAX_SAFE_INTEGER`，
 * `Number("7704696342085850131")` 与 `Number("7704696342085850132")` 相等 ——
 * 一旦改成 number，相邻场次会被截断成同一个键、静默合并，且不报错。
 *
 * **`"0"` 与空值都不算有效键**：`battle_id` 是 uint64，字段缺省时 pbjs 解出 `"0"`
 * （truthy）。直接当键会生成 `b:0`，把所有「未带 ID」的消息并成一场；故与缺失同样
 * 返回 `null`。
 *
 * **判不了就不去重**：重复写一条 `<pkb>` / `<pkf>` 无害，而错误去重会**静默丢掉整场
 * 档案**。故返回 `null` 时由调用方直接放行。
 *
 * 已排除的替代方案（实测样本见 `docs/features/douyin-pk.md` 的「场次键」一节）：
 * `channelId` 是开播场次级的（同一次开播多场恒定）、选手 uid 集合也不行（连打同一
 * 对手是常态，几场的选手可以完全相同）——两者都会把不同场次误判成同一场。
 *
 * @returns 场次键；无有效 `battleId` 时为 `null`
 */
export function buildBattleKey(battleSettings: { battleId?: string } | undefined): string | null {
  const battleId = battleSettings?.battleId;
  return battleId && battleId !== "0" ? `b:${battleId}` : null;
}

/**
 * 把 `userInfos` 的键从 protobufjs 的 int64 哈希串（乱码）归一化为真实 uid 字符串。
 *
 * 背景：`user_infos` 在 proto 里是 `map<int64, BattleUserInfo>`。protobufjs 解码 int64 类型的
 * map key 时，在 decode 阶段用 `$util.longToHash(key)` 把 Long 键转成 8 字节哈希串当对象键，
 * 该串 JSON 序列化后表现为乱码。`toObject({ longs: String })` 只作用于【值】的长整型字段、
 * 不影响【键】，所以键永远是那串不可读的哈希（实测 `LinkMicBattleFinish.userInfos` 的键为
 * `èP&£\\x0e...` 之类的乱码，而值里的 `user.nickName` 完全正常）。
 *
 * 每个 value 内部本来就带 `user.user_id_str`（未舍入的字符串 uid，19 位也能保真），
 * 用它对键重排即可让数据可读、消除乱码。下游一律只读 `Object.values`，重排键不影响任何逻辑；
 * 反过来若不重排，未来若有人用 `userInfos[uid]` 按 uid 反查会静默失败（键是哈希）。
 *
 * 无 uid（罕见）或 uid 碰撞时保留原哈希键，避免丢数据。
 */
export function normalizeUserInfosKeys<
  T extends { user?: { userId?: string; userIdStr?: string; nickName?: string } },
>(userInfos: Record<string, T>): Record<string, T>;
export function normalizeUserInfosKeys(userInfos: undefined): undefined;
export function normalizeUserInfosKeys<
  T extends { user?: { userId?: string; userIdStr?: string; nickName?: string } },
>(userInfos: Record<string, T> | undefined): Record<string, T> | undefined {
  if (!userInfos) return userInfos;
  // 用**无原型对象**聚合：新键来自 `user.userIdStr`（服务端可控的字符串）。
  // 若它是 `__proto__`，在普通对象字面量上 `out["__proto__"] = info` 会触发原型 setter
  // —— 不会污染 `Object.prototype`，但该键**不会成为自有属性**，导致这条记录被静默丢弃。
  // `Object.create(null)` 让所有键都走普通属性赋值；下游只读 `Object.values`，不受影响。
  const out: Record<string, T> = Object.create(null);
  for (const [hashKey, info] of Object.entries(userInfos)) {
    const uid = info?.user?.userIdStr || info?.user?.userId;
    const key = uid && !Object.prototype.hasOwnProperty.call(out, uid) ? uid : hashKey;
    out[key] = info;
  }
  return out;
}

/**
 * 场次去重追踪器：同一场次键只放行第一次，与消息来源无关。
 *
 * ⚠️ `acceptBattle` 与 `acceptBattleFinish` 共用同一个判定集合，所以调用方必须
 * **各建一个实例**；若共用一个，先到的开始事件会把同场的结束事件一起拦掉，
 * 「先收到 battle 的场次」就永远写不出 `<pkf>`。
 *
 * 场次键为 `null`（无法判定场次）时一律放行且不记录 —— 宁可重复也不误合并。
 *
 * **已处理场次不设容量上限**：调用方在每次录制会话各建两个实例（`index.ts`），
 * 随会话销毁、不跨录制累积，一段录制的 PK 场次数远小于千级。刻意不淘汰最旧记录：
 * 否则满额后旧场次的重复消息（结束消息实测成对到达）会被当成新场次再写一份 `<pkf>`。
 * 若将来把追踪器提成模块级/跨会话单例，必须重新加有界保护。
 */
export function createPkChannelTracker() {
  const handled = new Set<string>();

  const accept = (key: string | null): boolean => {
    if (!key) return true; // 无法判定场次 => 不去重，不阻断
    if (handled.has(key)) return false; // 同一场只放行第一次
    handled.add(key);
    return true;
  };

  return {
    /** @returns true = 应处理该场的开始事件；false = 应跳过 */
    acceptBattle(key: string | null): boolean {
      return accept(key);
    },
    /** @returns true = 应处理该场的结束事件；false = 应跳过 */
    acceptBattleFinish(key: string | null): boolean {
      return accept(key);
    },
    /** 已记录的场次数（录制收尾的场次日志与测试用，见 index.ts） */
    get size(): number {
      return handled.size;
    },
  };
}
