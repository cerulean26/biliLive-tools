// GitHub 加速代理候选与测速。
//
// gh-proxy.org 这几个域名是**同一套后端的不同入口**（Cloudflare 边缘 + Azure Blob 回源，
// 缓存只有 60 秒），差异只在到边缘节点的网络路径。实测同一个代理连续两次能差 20 倍以上，
// 所以「哪个最快」不能写死，只能在使用时现测。
//
// 独立成文件是为了能被直接 import 验证 —— install-bin.js 末尾会执行下载，不能作为被
// import 的模块（与 safeJoin.js 同样的理由）。

/** 候选代理。顺序无意义，每次使用都会重新测速排序 */
export const PROXY_CANDIDATES = [
  "https://gh-proxy.org/",
  "https://v4.gh-proxy.org/",
  "https://v6.gh-proxy.org/",
  "https://cdn.gh-proxy.org/",
  "https://axisnow.gh-proxy.org/",
];

/**
 * 探针取每个候选的前 4 MB。
 *
 * 太小测不出带宽（几百 KB 基本只反映延迟），太大则测速本身就成了一次下载。
 * 五个候选并发各取 4 MB（合计约 20 MB），实测总耗时约 6 秒，主要花在连接与首字节。
 */
export const PROBE_BYTES = 4 * 1024 * 1024;

/** 单个探针的硬上限。6 秒拉不完 4 MB（<0.7 MB/s）的候选，本来也不值得用 */
export const PROBE_TIMEOUT_MS = 6000;

/**
 * 代理前缀 + 原始 URL。
 *
 * 容许漏写结尾斜杠：直接相加会拼成 `https://v4.gh-proxy.orghttps://github.com/...`，
 * 报错信息是「Failed to parse URL」，很难看出是少了斜杠。
 */
export function joinProxyUrl(proxy, rawUrl) {
  if (!proxy) return rawUrl;
  return (proxy.endsWith("/") ? proxy : `${proxy}/`) + rawUrl;
}

/**
 * 测一个代理的下载速率。
 *
 * 用 Range 请求只取前 `bytes` 字节 —— 已验证五个候选都支持（返回 206 且字节数精确）。
 * 超时被中止时**已经收到的字节仍然计入**：那段时间的速率是真实速率，只是样本被截短了。
 *
 * @returns {Promise<{proxy: string, bytes: number, ms: number, bytesPerSecond?: number, error?: string}>}
 */
export async function probeProxy(rawUrl, proxy, options = {}) {
  const {
    bytes = PROBE_BYTES,
    timeoutMs = PROBE_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
  } = options;

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let received = 0;

  try {
    const res = await fetchImpl(joinProxyUrl(proxy, rawUrl), {
      headers: { Range: `bytes=0-${bytes - 1}` },
      signal: controller.signal,
      redirect: "follow",
    });
    // 206 是正常的分段响应；200 说明该代理忽略了 Range，仍可读，只是会多传一些
    if (!res.ok && res.status !== 206) {
      throw new Error(`HTTP ${res.status}`);
    }
    if (!res.body) {
      throw new Error("响应没有 body");
    }
    for await (const chunk of res.body) {
      received += chunk.length;
      if (received >= bytes) break;
    }
  } catch (err) {
    if (received === 0) {
      return {
        proxy,
        bytes: 0,
        ms: Date.now() - startedAt,
        error: err?.name === "AbortError" ? "超时" : String(err?.message ?? err),
      };
    }
    // 有字节就继续按实测速率返回，见函数注释
  } finally {
    clearTimeout(timer);
  }

  const ms = Math.max(Date.now() - startedAt, 1);
  const got = Math.min(received, bytes);
  return { proxy, bytes: got, ms, bytesPerSecond: got / (ms / 1000) };
}

/**
 * 并发测速所有候选，按速率降序返回。
 *
 * 返回两个数组：`ranked`（可用，最快在前）与 `failed`（一个字节都没拿到）。
 */
export async function rankProxies(rawUrl, options = {}) {
  const { candidates = PROXY_CANDIDATES, ...probeOptions } = options;
  const results = await Promise.all(
    candidates.map((proxy) => probeProxy(rawUrl, proxy, probeOptions)),
  );

  return {
    ranked: results.filter((r) => r.bytes > 0).sort((a, b) => b.bytesPerSecond - a.bytesPerSecond),
    failed: results.filter((r) => r.bytes === 0),
  };
}
