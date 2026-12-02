/**
 * 还原 protobufjs 为 `map<int64, X>` 生成的哈希键。
 *
 * 背景：protobufjs 在 decode 阶段对 64 位整型的 map key 调用 `$util.longToHash()`
 * （实现是 `LongBits.toHash()`），把 64 位值拆成**低 32 位在前、高 32 位在后**的
 * 8 个字节，按 latin1 拼成 8 字符字符串当 JS 对象键。`toObject({ longs: String })`
 * 只作用于【值】的长整型，**不影响【键】** —— 于是 JSON 里看到的是
 * `"\u001e\0\0\0\0\0\0\0"` 这种乱码，而不是 `30`。
 *
 * 逆向就是把这 8 字节按小端读回 64 位：`readBigUInt64LE()` 拿到的位模式与
 * `toHash()` 写入的完全一致（低 4 字节 = lo，高 4 字节 = hi）。
 *
 * 按**无符号**解释：map 键声明虽是 int64，但实际取值只有 uid 与徽章类型 id，
 * 都不为负；uid 是 uint64 语义，若某个 uid 高位为 1（> 2^63），有符号解释会得到
 * 负数、与 `user_id_str` 对不上，无符号才对得上服务端原值。
 *
 * ⚠️ 键在 JSON 里往返也安全：`toHash()` 输出的每个字符码都在 0~255，
 * `JSON.stringify` 会写成 `\u00XX`、`JSON.parse` 还原成同一字符，
 * 所以 `_pk_raw.jsonl` 里的乱码键照样能解。
 */

/**
 * 把单个哈希键解回十进制字符串。
 *
 * @param hashKey 解码器给出的 map 键（正常是 8 个 latin1 字符）
 * @returns 十进制字符串；不是哈希串（长度不为 8）时返回 `null`，调用方应保留原键
 *
 * 长度判别是唯一守卫：正常路径上键永远来自解码器，一定是 8 字符；而十进制 uid
 * 长度是 5~19 位，只有恰好 8 位时才会被误判 —— 真实 uid 的位数远多于 8，
 * 且本函数只在「刚解码出来的消息」边界调用，不做二次归一化，故不额外加启发式判断
 * （任何「看起来像不像乱码」的规则都会把高位字节恰好可打印的合法哈希误杀）。
 */
export function decodeInt64MapKey(hashKey: string): string | null {
  if (typeof hashKey !== "string" || hashKey.length !== 8) return null;
  return Buffer.from(hashKey, "latin1").readBigUInt64LE(0).toString();
}

/**
 * 把整个 map 的键批量解成十进制（`user_infos` / `badge_info_map` 通用）。
 *
 * 解不出来的键原样保留，绝不丢数据：宁可留一个不可读的键，也不能让整条记录消失。
 *
 * 用**无原型对象**聚合：键来自服务端（解码后的十进制串），普通对象字面量上
 * `out["__proto__"] = v` 会走原型 setter、该键不成自有属性、记录被静默丢弃。
 * `Object.create(null)` 让所有键都走普通赋值；下游只读 `Object.values`，不受影响。
 *
 * @param map 解码器给出的 map（键为哈希串）；`undefined` 原样返回
 */
export function normalizeInt64MapKeys<T>(map: Record<string, T>): Record<string, T>;
export function normalizeInt64MapKeys(map: undefined): undefined;
export function normalizeInt64MapKeys<T>(
  map: Record<string, T> | undefined,
): Record<string, T> | undefined {
  if (!map) return map;
  const out: Record<string, T> = Object.create(null);
  for (const [hashKey, value] of Object.entries(map)) {
    out[decodeInt64MapKey(hashKey) ?? hashKey] = value;
  }
  return out;
}
