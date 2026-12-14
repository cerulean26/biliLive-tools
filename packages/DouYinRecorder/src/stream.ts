import { getRoomInfo, selectRandomAPI } from "./douyin_api.js";
import { globalLoadBalancer } from "./loadBalancer/loadBalancer.js";

import type { Recorder } from "@bililive-tools/manager";
import type { APIType, RealAPIType } from "./types.js";

export async function getInfo(
  channelId: string,
  opts?: {
    auth?: string;
    api?: APIType;
    uid?: string | number;
    /** 数字用户 ID，用于 distribution 探针 */
    numericUid?: string;
    /** 是否启用 distribution 轻量在播探测；只用于 getInfo，取流阶段强制关闭 */
    useDistributionProbe?: boolean;
    /** 调试日志回调，仅在录制器开启调试模式时由调用方传入 */
    onDebug?: (text: string) => void;
  },
): Promise<{
  living: boolean;
  // 是否为直播电台
  isLiveRadio: boolean;
  owner: string;
  title: string;
  roomId: string;
  avatar: string;
  cover: string;
  liveId: string;
  uid: string;
  /** 数字用户 ID（`user_id`），可能由 web 接口回填 */
  numericUid?: string;
  api: RealAPIType;
  liveStartTime: Date;
  recordStartTime: Date;
  area: string;
}> {
  let info;

  // 如果使用 balance 模式，使用负载均衡器
  if (opts?.api === "balance") {
    info = await globalLoadBalancer.callWithLoadBalance(channelId, {
      auth: opts.auth,
      uid: opts.uid,
    });
  } else {
    info = await getRoomInfo(channelId, opts ?? {});
  }
  const startTime = new Date();
  return {
    living: info.living,
    isLiveRadio: info.isLiveRadio,
    owner: info.owner,
    title: info.title,
    roomId: info.roomId,
    avatar: info.avatar,
    cover: info.cover,
    liveId: info.liveId,
    uid: info.uid,
    numericUid: info.numericUid,
    api: info.api,
    liveStartTime: startTime,
    recordStartTime: startTime,
    area: info.area ?? "",
  };
}

export async function getStream(
  opts: Pick<Recorder, "channelId" | "quality" | "streamPriorities" | "sourcePriorities"> & {
    rejectCache?: boolean;
    strictQuality?: boolean;
    auth?: string;
    formatPriorities?: Array<"flv" | "hls">;
    doubleScreen?: boolean;
    api?: APIType;
    uid?: string | number;
    // 是否为电台直播
    isLiveRadio?: boolean;
    /** 优先尝试用户格式优先级中的备用格式 */
    preferAlternativeStream?: boolean;
    /** 调试日志回调，仅在录制器开启调试模式时由调用方传入 */
    onDebug?: (text: string) => void;
  },
) {
  let api = opts.api ?? "web";
  if (api === "userHTML" || api === "webHTML") {
    // 这两个接口只能用于状态检测，取流回落到 web
    api = "web";
  } else if (api === "random") {
    api = selectRandomAPI(["userHTML", "webHTML"]);
  }
  if (opts.isLiveRadio) {
    // 直播电台可能需要特殊处理，优先使用 mobile 接口，某些直播间userHTML不会有数据,mobile可能更加合适
    api = "mobile";
    // 如果用户指定了userHTML接口，那么优先使用userHTML接口获取流信息
    if (opts.api === "userHTML") {
      api = "userHTML";
    }
  }
  const useDoubleScreen = opts.doubleScreen ?? true;
  const fetchMobileInfo = getRoomInfo(opts.channelId, {
    doubleScreen: useDoubleScreen,
    auth: opts.auth,
    api: api,
    uid: opts.uid,
    // 取流阶段房间已在播，探针只会白花一次请求；探测只在 getInfo 阶段做
    useDistributionProbe: false,
    onDebug: opts.onDebug,
  });

  // mobile 响应里的 `stream_url.pull_datas` 为空对象；开启双屏直播时，并行补一次
  // web 查询，仅用于取得拼接流（`pull_datas`）。web 失败/超时/无拼接流都回落 mobile 常规流。
  const needWebDoubleScreen =
    api === "mobile" && useDoubleScreen && typeof opts.uid === "string" && opts.uid.length > 0;
  const fetchWebDoubleScreen = needWebDoubleScreen
    ? withTimeout(
        getRoomInfo(opts.channelId, {
          doubleScreen: true,
          auth: opts.auth,
          api: "web",
          uid: opts.uid,
          useDistributionProbe: false,
        }),
        DOUBLE_SCREEN_WEB_TIMEOUT_MS,
      ).catch((error) => {
        opts.onDebug?.(
          `双屏直播：web 辅助取流失败（${error instanceof Error ? error.message : String(error)}），回落 mobile 常规流`,
        );
        return null;
      })
    : Promise.resolve(null);

  const [mobileInfo, webDoubleScreenInfo] = await Promise.all([
    fetchMobileInfo,
    fetchWebDoubleScreen,
  ]);
  let streamInfo = mobileInfo;
  if (needWebDoubleScreen) {
    if (webDoubleScreenInfo?.usedDoubleScreen) {
      opts.onDebug?.("双屏直播：改用 web 响应的 pull_datas 拼接流");
      streamInfo = {
        ...mobileInfo,
        streams: webDoubleScreenInfo.streams,
        sources: webDoubleScreenInfo.sources,
        usedDoubleScreen: true,
      };
    } else if (webDoubleScreenInfo) {
      opts.onDebug?.("双屏直播：web 响应无 pull_datas，回落 mobile 常规流");
    }
  }
  if (!streamInfo.living) {
    throw new Error("It must be called getStream when living");
  }

  // 抖音为自动cdn，所以指定选择第一个
  const sources = streamInfo.sources[0];
  const formatPriorities = getFormatPriorities(
    opts.formatPriorities || ["flv", "hls"],
    opts.preferAlternativeStream,
  );

  // 查找指定质量的流
  let targetStream = sources.streams.find((s) => s.quality === opts.quality);
  let qualityName = targetStream?.name ?? "未知";

  if (!targetStream && opts.strictQuality) {
    throw new Error("Can not get expect quality because of strictQuality");
  }

  // 如果找不到指定质量的流，按照流顺序选择第一个可用的流
  if (!targetStream) {
    targetStream = sources.streams.find((stream) => stream.flv || stream.hls);
    if (targetStream) {
      qualityName = targetStream.name;
    }
  }
  if (!targetStream) {
    throw new Error("未找到对应的流");
  }

  // 根据格式优先级选择 URL
  let url: string | undefined;
  for (const format of formatPriorities) {
    url = targetStream[format];
    if (url) break;
  }

  if (!url) {
    throw new Error("未找到对应的流");
  }

  let onlyAudio = false;
  try {
    const urlObj = new URL(url);
    if (urlObj.searchParams.get("only_audio") == "1") {
      onlyAudio = true;
    }
  } catch (error) {
    console.warn("解析流 URL 失败", error);
  }

  return {
    ...streamInfo,
    currentStream: {
      name: qualityName,
      source: "自动",
      url: url,
      onlyAudio,
    },
  };
}

const DOUBLE_SCREEN_WEB_TIMEOUT_MS = 5000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`web 双屏查询超时（${timeoutMs}ms）`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function getFormatPriorities(
  formatPriorities: Array<"flv" | "hls">,
  preferAlternativeStream = false,
): Array<"flv" | "hls"> {
  if (!preferAlternativeStream || formatPriorities.length < 2) {
    return [...formatPriorities];
  }

  return [formatPriorities[1], formatPriorities[0]];
}
