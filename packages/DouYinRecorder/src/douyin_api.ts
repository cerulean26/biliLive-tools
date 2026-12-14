import { URL, URLSearchParams } from "url";
import axios from "axios";
import { isEmpty } from "lodash-es";
import { assert, get__ac_signature } from "./utils.js";
import { ABogus } from "./sign.js";
import type { APIType, RoomInfo, RealAPIType } from "./types.js";

const requester = axios.create({
  timeout: 10e3,
  // axios 会自动读取环境变量中的 http_proxy 和 https_proxy 并应用，这会让请求发往代理的 host。
  // 所以这里需要主动禁用代理功能。
  proxy: false,
  headers: {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36",
  },
});

/**
 * 从抖音短链接解析得到直播间ID
 * @param shortURL 短链接，如 https://v.douyin.com/DpfoBLAXoHM/
 * @returns webRoomId 直播间ID
 */
export async function resolveShortURL(shortURL: string): Promise<string> {
  // 获取跳转后的页面内容
  const response = await requester.get(shortURL);
  const redirectedURL = response.request.res.responseUrl;
  if (redirectedURL.includes("/user/")) {
    const secUid = new URL(redirectedURL).searchParams.get("sec_uid");
    if (!secUid) {
      throw new Error("无法从短链接解析出直播间ID");
    }
    return parseUser(`https://www.douyin.com/user/${secUid}`);
  }

  // 尝试从页面内容中提取webRid
  const webRidMatch = response.data.match(/"webRid\\":\\"(\d+)\\"/);
  if (webRidMatch) {
    return webRidMatch[1];
  }

  throw new Error("无法从短链接解析出直播间ID");
}

const qualityList = [
  {
    key: "origin",
    desc: "原画",
  },
  {
    key: "uhd",
    desc: "蓝光",
  },
  {
    key: "hd",
    desc: "超清",
  },
  {
    key: "sd",
    desc: "高清",
  },
  {
    key: "ld",
    desc: "标清",
  },
  {
    key: "ao",
    desc: "音频流",
  },
  {
    key: "real_origin",
    desc: "真原画",
  },
];

let cookieCache: {
  startTimestamp: number;
  cookies: string;
};

export const getCookie = async () => {
  const now = new Date().getTime();
  // 缓存6小时
  if (cookieCache?.startTimestamp && now - cookieCache.startTimestamp < 6 * 60 * 60 * 1000) {
    return cookieCache.cookies;
  }
  const res = await requester.get("https://live.douyin.com/");
  if (!res.headers["set-cookie"]) {
    throw new Error("No cookie in response");
  }
  const cookies = (res.headers["set-cookie"] ?? [])
    .map((cookie) => {
      return cookie.split(";")[0];
    })
    .join("; ");

  if (!cookies.includes("ttwid")) {
    // 如果不含ttwid，且已经存在含ttwid的cookie，将缓存时间直接增加1小时，复用之前的参数
    if (cookieCache?.cookies) {
      cookieCache.startTimestamp += 60 * 60 * 1000; // 增加1小时
      return cookieCache.cookies;
    }
  }

  cookieCache = {
    startTimestamp: now,
    cookies,
  };
  return cookies;
};

function generateNonce() {
  // 21味随机字母数字组合
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let nonce = "";
  for (let i = 0; i < 21; i++) {
    nonce += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return nonce;
}

/**
 * 随机选择一个可用的 API 接口
 * @returns 随机选择的 API 类型
 */
export function selectRandomAPI(exclude?: RealAPIType[]): RealAPIType {
  const availableAPIs: Array<RealAPIType> = ["web", "webHTML", "mobile", "userHTML"];
  if (exclude && exclude.length > 0) {
    for (const api of exclude) {
      const index = availableAPIs.indexOf(api);
      if (index !== -1) {
        availableAPIs.splice(index, 1);
      }
    }
  }
  const randomIndex = Math.floor(Math.random() * availableAPIs.length);
  return availableAPIs[randomIndex];
}

/**
 * 归一化数字用户 ID（`user_id`）。抖音各接口字段名不一致（`user_id` / `id_str` / `uid`），
 * 且 `distribution` 探针只接受纯数字，所以统一在这里做一次校验。
 */
function normalizeNumericUid(value: unknown): string | undefined {
  if (value == null || value === "") return undefined;
  const str = String(value);
  return /^\d+$/.test(str) ? str : undefined;
}

/**
 * 通过解析用户html页面来获取房间数据
 * @param secUserId
 * @param opts
 */
async function getRoomInfoByUserWeb(
  secUserId: string,
  opts: {
    auth?: string;
  } = {},
): Promise<RoomInfo> {
  const url = `https://www.douyin.com/user/${secUserId}`;
  const ua =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36 Edg/133.0.0.0";
  let nonce = "068ea1c0100bb2c06590f";

  try {
    nonce = await getNonce(url);
  } catch (error) {
    console.warn("获取nonce失败，使用默认值", error);
  }

  let cookies: string | undefined = undefined;
  if (opts.auth) {
    cookies = opts.auth;
  } else {
    const timestamp = Math.floor(Date.now() / 1000);
    const signed = get__ac_signature(timestamp, url, nonce, ua);
    cookies = `__ac_nonce=${nonce}; __ac_signature=${signed}; __ac_referer=__ac_blank`;
  }

  const res = await requester.get(url, {
    headers: {
      "User-Agent": ua,
      cookie: cookies,
    },
  });

  if (res.data.includes("验证码")) {
    throw new Error("需要验证码，请在浏览器中打开链接获取" + url);
  }
  if (!res.data.includes("抖音号")) {
    throw new Error("userHTML页面没有正常加载" + String(res.data));
  }
  if (!res.data.includes("直播中")) {
    return {
      living: false,
      isLiveRadio: false,
      nickname: "",
      sec_uid: "",
      avatar: "",
      api: "userHTML",
      room: null,
    };
  }

  const userRegex = /(\{\\"user\\":.*?)\]\\n"\]\)/;
  // fs.writeFileSync("douyin.html", res.data);
  const userMatch = res.data.match(userRegex);

  if (!userMatch) {
    throw new Error("No match found in HTML");
  }
  let userJsonStr = userMatch[1];
  userJsonStr = userJsonStr
    .replace(/\\"/g, '"')
    .replace(/\\"/g, '"')
    .replace(/"\$\w+"/g, "null");

  try {
    const userData = JSON.parse(userJsonStr);
    const roomData = userData?.user?.user?.roomData;
    const streamUrl = roomData?.stream_url;

    let liveCoreSdkData: any | string = null;
    if (streamUrl) {
      liveCoreSdkData = { live_core_sdk_data: streamUrl.live_core_sdk_data };
      if (liveCoreSdkData?.live_core_sdk_data?.pull_data) {
        const flvPullUrl = streamUrl.flv_pull_url;
        let streamData: StreamData["data"] = {};
        for (const quality of [{ key: "or4", desc: "原画" }, ...qualityList]) {
          const flvUrls = Object.values(flvPullUrl) as string[];
          if (flvUrls.some((url) => url.includes(`${quality.key}`))) {
            const url = flvUrls.find((url) => url.includes(`${quality.key}`));
            const convertedQuality = quality.key === "or4" ? "origin" : quality.key;
            streamData[convertedQuality] = {
              // @ts-ignore
              main: {
                flv: url!,
                hls: "",
              },
            };
          }
        }

        liveCoreSdkData.live_core_sdk_data.pull_data.stream_data = streamData;
      } else {
        liveCoreSdkData = null;
      }
    }

    // console.log("pppp", JSON.stringify(liveCoreSdkData, null, 2));
    // console.log(JSON.stringify(streamUrl, null, 2));
    // console.log(JSON.stringify(userData, null, 2));

    // const roomData = JSON.parse(roomJsonStr);
    // console.log(roomData);
    // const roomInfo = data.state.roomStore.roomInfo;
    // const streamData = data.state.streamStore.streamData;
    return {
      living: userData?.user?.user?.roomData?.status === 2,
      isLiveRadio: roomData?.live_type_audio ?? false,
      nickname: userData?.user?.user?.nickname ?? "",
      sec_uid: userData?.user?.user?.secUid ?? "",
      numericUid: normalizeNumericUid(userData?.user?.user?.uid ?? userData?.user?.user?.id_str),
      avatar: userData?.user?.user?.avatar ?? "",
      api: "userHTML",
      room: {
        title: "",
        cover: "",
        id_str: userData?.user?.user?.roomIdStr,
        stream_url: liveCoreSdkData,
      },
    };
  } catch (e) {
    console.error("Failed to parse JSON:", e);
    throw e;
  }
}

/**
 * 通过解析直播html页面来获取房间数据
 * @param webRoomId
 * @param opts
 */
async function getRoomInfoByHtml(
  webRoomId: string,
  opts: {
    auth?: string;
  } = {},
): Promise<RoomInfo> {
  const url = `https://live.douyin.com/${webRoomId}`;
  const ua =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36 Edg/133.0.0.0";
  const nonce = generateNonce();

  let cookies: string | undefined = undefined;
  if (opts.auth) {
    cookies = opts.auth;
  } else {
    const timestamp = Math.floor(Date.now() / 1000);
    const signed = get__ac_signature(timestamp, url, nonce, ua);
    cookies = `__ac_nonce=${nonce}; __ac_signature=${signed}; __ac_referer=__ac_blank`;
  }

  const res = await requester.get(url, {
    headers: {
      "User-Agent": ua,
      cookie: cookies,
    },
  });
  const regex = /(\{\\"state\\":.*?)\]\\n"\]\)/;
  const match = res.data.match(regex);

  if (!match) {
    throw new Error("No match found in HTML");
  }
  let jsonStr = match[1];
  jsonStr = jsonStr.replace(/\\"/g, '"');
  jsonStr = jsonStr.replace(/\\"/g, '"');
  try {
    const data = JSON.parse(jsonStr);
    const roomInfo = data.state.roomStore.roomInfo;
    const streamData = data.state.streamStore.streamData;
    const isLiveRadio = roomInfo.enter_mode == 1;
    return {
      living: roomInfo?.room?.status === 2 || isLiveRadio,
      isLiveRadio: isLiveRadio,
      nickname: roomInfo?.anchor?.nickname ?? "",
      sec_uid: roomInfo?.anchor?.sec_uid ?? "",
      numericUid: normalizeNumericUid(roomInfo?.anchor?.id_str ?? roomInfo?.anchor?.uid),
      avatar: roomInfo?.anchor?.avatar_thumb?.url_list?.[0] ?? "",
      api: "webHTML",
      room: {
        title: roomInfo?.room?.title ?? "",
        cover: roomInfo?.room?.cover?.url_list?.[0] ?? "",
        id_str: roomInfo?.room?.id_str ?? "",
        stream_url: roomInfo?.room?.stream_url?.pull_datas
          ? {
              pull_datas: roomInfo?.room?.stream_url?.pull_datas,
              live_core_sdk_data: {
                pull_data: {
                  options: { qualities: streamData.H264_streamData?.options?.qualities ?? [] },
                  stream_data: streamData.H264_streamData?.stream ?? {},
                },
              },
            }
          : null,
      },
    };
  } catch (e) {
    console.error("Failed to parse JSON:", e);
    throw e;
  }
}

type DouyinUserProfile = {
  nickname?: unknown;
  sec_uid?: unknown;
  avatar_thumb?: { url_list?: unknown[] };
};

/**
 * 从 web 接口响应里取主播资料：`data.user` 优先，缺失字段回退到 `data.data[0].owner`。
 *
 * 依据（2026-10-26，房间 95126170078 的日志）：`data` / `data[0]` / `data.user` 三个对象都在，
 * 但 `user.nickname` 与 `user.avatar_thumb` 缺失，`owner` 落成空串；
 * 空 username 会被 `/webhook/custom` 拒绝，FileOpening/FileClosed 全丢，录制完成后无法触发上传。
 *
 * ⚠️ `data[0].owner` 是否出现**因房间而异**，不是每次都有（2026-11-02 实测：
 * 95126170078 有且带完整 `nickname`/`sec_uid`/`avatar_thumb`；812195156626 整个字段不存在）。
 * 所以这是「有就补上」，取不到仍返回空串，真正的保底由 `resolveWebhookUsername` 负责。
 */
export function pickDouyinProfile(
  data:
    | {
        user?: DouyinUserProfile | null;
        data?: Array<{ owner?: DouyinUserProfile | null } | null | undefined>;
      }
    | null
    | undefined,
): { nickname: string; avatar: string; secUid: string } {
  const user = data?.user;
  const owner = data?.data?.[0]?.owner;
  const str = (value: unknown): string => (typeof value === "string" ? value : "");
  const avatar = (profile?: DouyinUserProfile | null): string => {
    const urlList = profile?.avatar_thumb?.url_list;
    return Array.isArray(urlList) ? str(urlList[0]) : "";
  };

  return {
    nickname: str(user?.nickname) || str(owner?.nickname),
    avatar: avatar(user) || avatar(owner),
    secUid: str(user?.sec_uid) || str(owner?.sec_uid),
  };
}

async function getRoomInfoByWeb(
  webRoomId: string,
  opts: {
    auth?: string;
  } = {},
): Promise<RoomInfo> {
  let cookies: string | undefined = undefined;
  if (opts.auth) {
    cookies = opts.auth;
  } else {
    // 抖音的 'webcast/room/web/enter' api 会需要 ttwid 的 cookie，这个 cookie 是由这个请求的响应头设置的，
    // 所以在这里请求一次自动设置。
    cookies = await getCookie();
  }

  const params: Record<any, any> = {
    aid: 6383,
    live_id: 1,
    device_platform: "web",
    language: "zh-CN",
    enter_from: "web_live",
    cookie_enabled: "true",
    screen_width: 1920,
    screen_height: 1080,
    browser_language: "zh-CN",
    browser_platform: "MacIntel",
    browser_name: "Chrome",
    browser_version: "108.0.0.0",
    web_rid: webRoomId,
    "Room-Enter-User-Login-Ab": 0,
    is_need_double_stream: "false",
  };

  const abogus = new ABogus();
  const [query, _, ua] = abogus.generateAbogus(new URLSearchParams(params).toString(), "");

  const res = await requester.get<EnterRoomApiResp>(
    `https://live.douyin.com/webcast/room/web/enter/?${query}`,
    {
      headers: {
        cookie: cookies,
        "User-Agent": ua,
      },
    },
  );
  if (res.data.status_code === 30003) {
    // 直播已结束
    return {
      living: false,
      isLiveRadio: false,
      nickname: "",
      sec_uid: "",
      // 部分 30003 响应仍带用户信息，能拿到就回填数字 uid，供 distribution 探针使用
      numericUid: normalizeNumericUid(res.data.data?.user?.id_str),
      avatar: "",
      api: "web",
      room: {
        title: "",
        cover: "",
        id_str: "",
        stream_url: null,
      },
    };
  }
  // 失败消息会进 `main.log` 与录制时间线，只保留 cookie 前 30 字符，避免整串凭证落日志。
  assert(
    res.data.status_code === 0,
    `Unexpected resp, code ${res.data.status_code}, msg ${JSON.stringify(res.data.data)}, id ${webRoomId}, cookies: ${cookies.slice(0, 30)}`,
  );

  const data = res.data.data;
  const room = data?.data?.[0];
  const profile = pickDouyinProfile(data);

  return {
    living: data?.room_status === 0 || data?.room_status === 1,
    isLiveRadio: data?.room_status === 1,
    nickname: profile.nickname,
    avatar: profile.avatar,
    sec_uid: profile.secUid,
    numericUid: normalizeNumericUid(data?.user?.id_str),
    api: "web",
    room: {
      title: room?.title ?? "",
      cover: room?.cover?.url_list?.[0] ?? "",
      id_str: room?.id_str ?? "",
      stream_url: room?.stream_url,
    },
  };
}

async function getRoomInfoByMobile(
  secUserId: string | number,
  opts: {
    auth?: string;
  } = {},
): Promise<RoomInfo> {
  if (!secUserId) {
    console.error(opts);
    throw new Error("Mobile API need secUserId, please set uid field");
  }
  if (typeof secUserId === "number") {
    throw new Error("Mobile API need secUserId string, please set uid field");
  }
  const params: Record<any, any> = {
    app_id: 1128,
    live_id: 1,
    verifyFp: "",
    room_id: 2,
    type_id: 0,
    sec_user_id: secUserId,
  };

  const res = await requester.get<EnterRoomApiResp>(
    `https://webcast.amemv.com/webcast/room/reflow/info/`,
    {
      params,
      headers: {
        // cookie: opts.auth,
      },
    },
  );

  // @ts-ignore
  const room = res?.data?.data?.room;
  return {
    living: room?.status === 2,
    isLiveRadio: room?.live_type_audio ?? false,
    nickname: room?.owner?.nickname,
    sec_uid: room?.owner?.sec_uid,
    numericUid: normalizeNumericUid(room?.owner?.id_str),
    avatar: room?.owner?.avatar_thumb?.url_list?.[0],
    api: "mobile",
    room: {
      title: room?.title,
      cover: room?.cover?.url_list?.[0],
      id_str: room?.id_str,
      stream_url: room?.stream_url,
    },
  };
}

const DISTRIBUTION_LIVE_STATUS_URL =
  "https://live.douyin.com/webcast/distribution/check_user_live_status/";

interface DistributionLiveStatusResp {
  status_code?: number;
  data?: Array<{
    user_live?: Array<{
      live_status?: number;
      room_id_str?: string;
      user_id_str?: string;
    }>;
  }>;
}

/**
 * `checkUserLiveStatus` 的三态结果。
 *
 * 必须是三态而不是布尔：接口对非法输入**不返回错误码**，`sec_uid` 与「真未开播」的响应
 * 无法区分，若把这类响应当成「未开播」，会造成永久漏录且没有任何提示。
 */
export type DistributionLiveStatus =
  | { status: "live"; roomId?: string; liveStatus?: number }
  | { status: "idle" }
  | { status: "unknown"; reason: string };

/**
 * 通过 `webcast/distribution/check_user_live_status` 探测用户是否在播。
 *
 * 实测（2026-11-02，11 个房间）：不携带 cookie、不带 `a_bogus` 签名、甚至不带 Referer
 * 都能正常返回，`status_code` 恒为 0；同一 uid 重复 20 次形态稳定，11 个并发无异常。
 *
 * 响应形态（正常 uid）：`data` 长度恒为 `1`；在播时 `user_live[0].live_status = 1`，
 * 未开播时 `user_live` 为空数组。`room_id_str` 与 web 接口的 `room.id_str` 完全一致。
 *
 * ⚠️ 两处实测边界：
 * 1. `live_status` 只观测到 `1`（与 webHTML 的 `room.status === 2` 一一对应），`2` 未观测到。
 *    这里把 `2` 也算在播是保守选择：猜错最坏只是多一次 web 回落，不会漏录。
 * 2. 非法输入不报错 —— 传 `sec_uid` 返回 `data: []`，传 `web_rid` 返回 `user_live: []`
 *    （与真未开播形态相同）。所以 `data` 长度不是 `1` 时一律返回 `unknown`，交给调用方回落 web。
 * 3. 不支持批量。逗号/重复参数/数组语法都是 `status_code=10011`；**空格与竖线分隔会返回成功**
 *    （`status_code=0`、`data` 长度 1），但只解析第一个 uid，其余静默丢弃 —— 所以在入口挡掉非纯数字。
 *
 * @param userId 数字用户 ID（`user_id`），不是直播间号 `web_rid`，也不是 `sec_uid`
 */
export async function checkUserLiveStatus(userId: string): Promise<DistributionLiveStatus> {
  // 入口挡住含分隔符的脏值：接口对此不报错，只会静默取第一个数字
  if (!/^\d+$/.test(userId)) {
    return { status: "unknown", reason: "uid 不是纯数字" };
  }

  const res = await requester.get<DistributionLiveStatusResp>(DISTRIBUTION_LIVE_STATUS_URL, {
    params: {
      user_ids: userId,
      aid: 6383,
      distribution_scenes: 2,
    },
    headers: {
      Referer: "https://live.douyin.com/",
    },
  });

  const body = res.data;

  // 缺参数时接口返回 `{"msg":"ies_err_code(10011): Request params error"}`，没有 status_code 字段
  if (typeof body?.status_code !== "number") {
    return { status: "unknown", reason: "响应缺少 status_code" };
  }
  if (body.status_code !== 0) {
    return { status: "unknown", reason: `status_code=${body.status_code}` };
  }
  // 正常 uid（无论是否在播）data 长度恒为 1；为空说明该 uid 未被识别（如误传 sec_uid）
  if (!Array.isArray(body.data) || body.data.length !== 1) {
    return { status: "unknown", reason: `data 长度异常(${body.data?.length ?? "nil"})` };
  }

  const userLive = body.data[0]?.user_live;
  if (!Array.isArray(userLive)) {
    return { status: "unknown", reason: "user_live 缺失" };
  }
  const item = userLive[0];
  if (!item) return { status: "idle" };

  const liveStatus = item.live_status;
  if (liveStatus === 1 || liveStatus === 2) {
    return { status: "live", roomId: item.room_id_str, liveStatus };
  }
  // user_live 非空但状态不在已知值域内：结构与预期不符，交给 web 判断
  return { status: "unknown", reason: `live_status=${liveStatus}` };
}

export async function getRoomInfo(
  webRoomId: string,
  opts: {
    auth?: string;
    doubleScreen?: boolean;
    api?: APIType;
    uid?: string | number;
    /** 数字用户 ID，用于 distribution 探针；缺省时若 `uid` 是纯数字也会尝试使用 */
    numericUid?: string;
    /** 是否启用 distribution 轻量在播探测；缺省为 false（取流阶段应传 false） */
    useDistributionProbe?: boolean;
    /** 调试日志回调，仅在录制器开启调试模式时由调用方传入 */
    onDebug?: (text: string) => void;
  } = {},
): Promise<{
  living: boolean;
  // 是否为直播电台
  isLiveRadio?: boolean;
  roomId: string;
  owner: string;
  title: string;
  streams: StreamProfile[];
  sources: SourceProfile[];
  avatar: string;
  cover: string;
  liveId: string;
  uid: string;
  /** 数字用户 ID（`user_id`），可能由 web 接口回填 */
  numericUid?: string;
  api: RealAPIType;
  /** 本次流是否来自 `web` 响应的 `stream_url.pull_datas` 拼接流 */
  usedDoubleScreen?: boolean;
}> {
  let data: RoomInfo;
  let api = opts.api ?? "web";

  // 如果选择了 random，则随机选择一个可用的接口
  if (api === "random") {
    api = selectRandomAPI();
  }

  // distribution 只做「是否在播」的轻量探测，拿不到流地址，与取流接口无关：
  // 明确探到未开播才走捷径；在播、结果未知、探针失败都按选定接口取完整信息。
  if (opts.useDistributionProbe) {
    // 两处都要过校验：接口对含分隔符的 uid 不会报错，只会静默取第一个数字，
    // 脏值会被当成「某个合法房间未开播」，比解析失败更难发现
    const numericUid = normalizeNumericUid(opts.numericUid) ?? normalizeNumericUid(opts.uid);
    if (numericUid) {
      opts.onDebug?.(`distribution 探针：uid=${numericUid}`);
      let probe: DistributionLiveStatus;
      try {
        probe = await checkUserLiveStatus(numericUid);
      } catch (error) {
        // 探针只是省请求的优化，失败绝不能中断检测：照常按选定接口取完整信息
        probe = {
          status: "unknown",
          reason: error instanceof Error ? error.message : String(error),
        };
      }
      if (probe.status === "unknown") {
        opts.onDebug?.(`distribution 判定未知（${probe.reason}），继续取流`);
      } else if (probe.status === "live") {
        opts.onDebug?.(
          `distribution 判定在播：liveStatus=${probe.liveStatus} roomId=${probe.roomId}，继续取流`,
        );
      } else {
        opts.onDebug?.("distribution 判定未开播，跳过取流请求");
      }
      if (probe.status === "idle") {
        return {
          living: false,
          isLiveRadio: false,
          roomId: webRoomId,
          owner: "",
          title: "",
          streams: [],
          sources: [],
          avatar: "",
          cover: "",
          liveId: "",
          uid: opts.uid != null ? String(opts.uid) : "",
          numericUid,
          api: api as RealAPIType,
        };
      }
    } else {
      opts.onDebug?.("distribution 探针跳过：缺少数字 uid，按选定接口取流");
    }
  }

  if (api === "mobile" || api === "userHTML") {
    // mobile 接口需要 sec_uid 参数，老数据可能没有，实现兼容
    if (!opts.uid || typeof opts.uid !== "string") {
      api = "web";
    }
  }
  if (api === "webHTML") {
    data = await getRoomInfoByHtml(webRoomId, opts);
  } else if (api === "mobile") {
    data = await getRoomInfoByMobile(opts.uid as string, opts);
  } else if (api === "userHTML") {
    data = await getRoomInfoByUserWeb(opts.uid as string, opts);
  } else {
    data = await getRoomInfoByWeb(webRoomId, opts);
  }

  const room = data.room;

  assert(room, `No room data, id ${webRoomId}`);

  if (!room?.stream_url) {
    return {
      living: data.living,
      isLiveRadio: data.isLiveRadio,
      roomId: webRoomId,
      owner: data.nickname,
      title: room?.title ?? data.nickname,
      streams: [],
      sources: [],
      avatar: data.avatar,
      cover: room?.cover ?? "",
      liveId: room?.id_str ?? "",
      uid: data.sec_uid,
      numericUid: data.numericUid || undefined,
      api: data.api,
    };
  }

  let qualities: QualityInfo[] = [];
  let stream_data: string = "";
  let usedDoubleScreen = false;
  if (opts.doubleScreen && !isEmpty(room.stream_url.pull_datas)) {
    usedDoubleScreen = true;
    const pull_data = Object.values(room.stream_url.pull_datas)[0] ?? {
      options: {
        qualities: [],
      },
      stream_data: "",
    };
    // @ts-ignore
    qualities = pull_data.options.qualities;
    // @ts-ignore
    stream_data = pull_data.stream_data;
  }
  if (!stream_data) {
    qualities = room.stream_url.live_core_sdk_data.pull_data.options.qualities;
    stream_data = room.stream_url.live_core_sdk_data.pull_data.stream_data;
  }
  const streamData =
    typeof stream_data === "string" ? (JSON.parse(stream_data) as StreamData).data : stream_data;

  const streams: StreamProfile[] = qualities.map((info) => ({
    desc: info.name,
    key: info.sdk_key,
    bitRate: info.v_bit_rate,
  }));

  // 转换流数据结构
  const streamList: StreamInfo[] = Object.entries(streamData)
    .map(([quality, info]) => {
      const stream = info?.main;
      const name = qualityList.find((item) => item.key === quality)?.desc;
      return {
        quality: quality,
        name: name ?? "未知",
        flv: stream?.flv,
        hls: stream?.hls,
      };
    })
    .filter((stream) => stream.flv || stream.hls);

  const aoStream = streamList.find((stream) => stream.quality === "ao");
  if (!!aoStream) {
    // 真原画流是在ao流中拿到的
    streamList.push({
      quality: "real_origin",
      name: "真原画",
      flv: (aoStream?.flv ?? "").replace("&only_audio=1", ""),
      hls: (aoStream?.hls ?? "").replace("&only_audio=1", ""),
    });
  }
  streamList.sort((a, b) => {
    const aIndex = qualityList.findIndex((item) => item.key === a.quality);
    const bIndex = qualityList.findIndex((item) => item.key === b.quality);
    // 如果找不到对应的质量等级，将其排在最后
    if (aIndex === -1) return 1;
    if (bIndex === -1) return -1;
    return aIndex - bIndex;
  });

  // 看起来抖音是自动切换 cdn 的，所以这里固定返回一个默认的 source。
  const sources: SourceProfile[] = [
    {
      name: "自动",
      streamMap: streamData,
      streams: streamList,
    },
  ];

  // console.log(JSON.stringify(sources, null, 2), qualities);

  return {
    living: data.living,
    isLiveRadio: data.isLiveRadio,
    roomId: webRoomId,
    owner: data.nickname,
    title: room.title,
    streams,
    sources,
    avatar: data.avatar,
    cover: room.cover,
    liveId: room.id_str,
    uid: data.sec_uid,
    numericUid: data.numericUid || undefined,
    api: data.api,
    usedDoubleScreen,
  };
}

let nonceCache: {
  startTimestamp: number;
  nonce: string;
};

/**
 * 获取nonce
 */
async function getNonce(url: string) {
  const now = new Date().getTime();
  // 缓存6小时
  if (nonceCache?.startTimestamp && now - nonceCache.startTimestamp < 6 * 60 * 60 * 1000) {
    return nonceCache.nonce;
  }
  const res = await requester.get(url);
  if (!res.headers["set-cookie"]) {
    throw new Error("No cookie in response");
  }
  const cookies = {};
  (res.headers["set-cookie"] ?? []).forEach((cookie) => {
    const [key, _] = cookie.split(";");
    const [keyPart, valuePart] = key.split("=");
    if (!keyPart || !valuePart) return;
    cookies[keyPart.trim()] = valuePart.trim();
  });
  const nonce = cookies["__ac_nonce"];
  if (nonce) {
    nonceCache = {
      startTimestamp: now,
      nonce: nonce,
    };
  }
  return nonce;
}

/**
 * 解析抖音号
 * @param url
 */
export async function parseUser(url: string) {
  const timestamp = Math.floor(Date.now() / 1000);
  const ua =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36 Edg/133.0.0.0";
  const nonce = (await getNonce(url)) ?? generateNonce();
  const signed = get__ac_signature(timestamp, url, nonce, ua);

  const res = await requester.get(url, {
    headers: {
      "User-Agent": ua,
      cookie: `__ac_nonce=${nonce}; __ac_signature=${signed}`,
    },
  });
  const text = res.data;
  const regex = /\\"uniqueId\\":\\"(.*?)\\"/;
  const match = text.match(regex);
  if (match && match[1]) {
    return match[1];
  }

  return null;
}

export interface StreamProfile {
  desc: string;
  key: string;
  bitRate: number;
}

export interface StreamInfo {
  quality: string;
  name: string;
  flv?: string;
  hls?: string;
}

export interface SourceProfile {
  name: string;
  streamMap: StreamData["data"];
  streams: StreamInfo[];
}

interface EnterRoomApiResp {
  data: {
    data: [
      | undefined
      | {
          id_str: string;
          status: number;
          status_str: string;
          title: string;
          user_count_str: string;
          cover: {
            url_list: string[];
          };
          stream_url?: {
            flv_pull_url: PullURLMap;
            default_resolution: string;
            hls_pull_url_map: PullURLMap;
            hls_pull_url: string;
            stream_orientation: number;
            live_core_sdk_data: {
              pull_data: {
                options: {
                  default_quality: QualityInfo;
                  qualities: QualityInfo[];
                };
                stream_data: string;
              };
            };
            extra: {
              height: number;
              width: number;
              fps: number;
              max_bitrate: number;
              min_bitrate: number;
              default_bitrate: number;
              bitrate_adapt_strategy: number;
              anchor_interact_profile: number;
              audience_interact_profile: number;
              hardware_encode: boolean;
              video_profile: number;
              h265_enable: boolean;
              gop_sec: number;
              bframe_enable: boolean;
              roi: boolean;
              sw_roi: boolean;
              bytevc1_enable: boolean;
            };
            pull_datas: Record<
              string,
              {
                options: {
                  qualities: QualityInfo[];
                };
                stream_data: string;
              }
            >;
          };
          mosaic_status: number;
          mosaic_status_str: string;
          admin_user_ids: number[];
          admin_user_ids_str: string[];
          owner: UserInfo;
          room_auth: unknown;
          live_room_mode: number;
          stats: {
            total_user_desp: string;
            like_count: number;
            total_user_str: string;
            user_count_str: string;
          };
          has_commerce_goods: boolean;
          linker_map: {};
          linker_detail: unknown;
          room_view_stats: {
            is_hidden: boolean;
            display_short: string;
            display_middle: string;
            display_long: string;
            display_value: number;
            display_version: number;
            incremental: boolean;
            display_type: number;
            display_short_anchor: string;
            display_middle_anchor: string;
            display_long_anchor: string;
          };
          scene_type_info: unknown;
          toolbar_data: unknown;
          room_cart: unknown;
        },
    ];
    enter_room_id: string;
    extra?: {
      digg_color: string;
      pay_scores: string;
      is_official_channel: boolean;
      signature: string;
    };
    user: UserInfo;
    qrcode_url: string;
    enter_mode: number;
    room_status: number;
    partition_road_map?: unknown;
    similar_rooms: unknown[];
    shark_decision_conf: string;
    web_stream_url?: unknown;
  };
  extra: { now: number };
  status_code: number;
}

type PullURLMap = Record<string, string>;

interface QualityInfo {
  name: string;
  sdk_key: string;
  v_codec: string;
  resolution: string;
  level: number;
  v_bit_rate: number;
  additional_content: string;
  fps: number;
  disable: number;
}

interface UserInfo {
  id_str: string;
  sec_uid: string;
  nickname: string;
  avatar_thumb: {
    url_list: string[];
  };
  follow_info: { follow_status: number; follow_status_str: string };
}

interface StreamData {
  common: unknown;
  data: Record<
    string,
    {
      main: {
        flv: string;
        hls: string;
        cmaf: string;
        dash: string;
        lls: string;
        tsl: string;
        tile: string;
        sdk_params: string;
      };
    }
  >;
}

/**
 * 获取 ttwid（字节匿名设备标识）。进程内缓存 —— 注册值每次不同但可长期复用，不必每条消息重取。
 * 实测：仅携带 ttwid 即可查询昵称，无需登录 Cookie。
 */
let ttwidCache: Promise<string> | null = null;

async function getTtwid(): Promise<string> {
  if (!ttwidCache) {
    ttwidCache = (async () => {
      try {
        // 用 requester 而非裸 axios：统一禁用代理（裸 axios 会读环境变量代理）
        const res = await requester.post(
          "https://ttwid.bytedance.com/ttwid/union/register/",
          JSON.stringify({
            region: "cn",
            aid: 1128,
            needFid: false,
            service: "www.douyin.com",
            migrate_info: { ticket: "", source: "node" },
            cbUrlProtocol: "https",
            union: true,
          }),
          {
            headers: {
              "Content-Type": "application/json",
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.212 Safari/537.36",
            },
            // 注册实测 ~100ms；压到 2s 避免卡住的注册拖住整批查询
            timeout: 2000,
          },
        );
        // 从响应头提取 ttwid Cookie
        const setCookie = res.headers["set-cookie"];
        if (!setCookie) return "";
        const ttwidCookie = (Array.isArray(setCookie) ? setCookie : [setCookie]).find((c: string) =>
          c.startsWith("ttwid="),
        );
        if (!ttwidCookie) return "";
        return "ttwid=" + (ttwidCookie.match(/ttwid=([^;]+)/)?.[1] || "");
      } catch (e) {
        // 只打 message：axios 异常对象带 config/headers，整对象打日志有泄漏面
        console.warn("[getTtwid] ttwid 注册失败:", (e as Error)?.message ?? e);
        return "";
      }
    })();
  }
  const current = ttwidCache;
  const v = await current;
  // 注册失败不缓存（否则一次失败会毒化之后全部查询）；但只清「我用的那个」——
  // 期间若已被别的调用者清空并重建，无此比较会**用旧结果清掉新缓存**（并发 CAS）
  if (!v && ttwidCache === current) ttwidCache = null;
  return v;
}

const BASE_PARAMS: Record<string, string> = {
  device_platform: "webapp",
  aid: "6383",
  channel: "channel_pc_web",
  publish_video_strategy_type: "2",
  update_version_code: "170400",
  pc_client_version: "2.4.0",
  personal_center_strategy: "1",
  version_code: "170400",
  version_name: "17.4.0",
  cookie_enabled: "true",
  screen_width: "1536",
  screen_height: "864",
  browser_language: "zh-CN",
  browser_platform: "Win32",
  browser_name: "Chrome",
  browser_version: "90.0.4430.212",
  browser_online: "true",
  engine_name: "Blink",
  engine_version: "90.0.4430.212",
  os_name: "Windows",
  os_version: "10",
  cpu_core_num: "12",
  device_memory: "8",
  platform: "PC",
};

/**
 * 昵称查询结果（判别联合）。
 *
 * 判别字段用 `status` 字面量而非布尔：布尔字段在 `else if` 里无法收窄类型。
 * - `found`：查到昵称，可能同时带回 `avatarUri`
 * - `not_found`：服务端明确回复「查无此人」（`status_code` 3170 / 2，均有实测）
 * - `unavailable`：本次未取到（ttwid 拿不到 / 超时 / HTTP 错误 / 响应体无法识别）
 *
 * ⚠️ `not_found` 与 `unavailable` **语义不同、当前后果一致**：调用方对两者都记作
 * 「本次未取到」，已有本地映射保持不变，下次触发仍会再查该 uid。只有 `not_found` 是
 * "该 uid 不存在"的强结论，故只认实测过的白名单码，避免把 uid 误判成永久缺失。
 */
export type GetUserNicknameResult =
  | { status: "found"; nickname: string; avatarUri?: string }
  | { status: "not_found" }
  | { status: "unavailable" };

/** 判 `not_found` 的 status_code 白名单 —— 只认实测确认过的信号（3170 查无此人 / 2 uid 不合法） */
const CONFIRMED_MISSING = new Set([3170, 2]);

/**
 * 依据 profile 接口的**响应体**判定结果（纯函数，便于单测 / 变异验证）。
 *
 * 实测形态：成功 `{status_code:0, user:{…,nickname}}`；查无此人 `{status_code:3170, user:{…}}`；
 * uid 不合法 `{status_code:2, user:{}}`；ttwid 失效则**完全空响应**（axios 解析为 `""`）。
 *
 * ⚠️ 只有白名单码判 `not_found`（"该 uid 不存在"的强结论）；其余一律 `unavailable`
 * —— 宁可漏判，也不把 uid 判成永久缺失。
 */
export function classifyProfileResponse(data: unknown): GetUserNicknameResult {
  const body = (data ?? {}) as {
    status_code?: number;
    user?: { nickname?: unknown; avatar_thumb?: { uri?: unknown } | null } | null;
  };
  const nickname = body.user?.nickname;
  if (typeof nickname === "string" && nickname.length > 0) {
    // 只取 avatar_thumb.uri：实测 5 个头像字段（thumb/medium/larger/168/300）的 uri 逐字
    // 相同，url_list[0] 则是 5 条互不相同的绝对地址（同一张图的尺寸变体）。存相对 uri
    // 既避免选尺寸，又与 <pkb>/<pkf> 的 @a 经 XSL 拼出同一个 URL。缺头像仍算 found。
    const uri = body.user?.avatar_thumb?.uri;
    return {
      status: "found",
      nickname,
      ...(typeof uri === "string" && uri.length > 0 ? { avatarUri: uri } : {}),
    };
  }
  if (typeof body.status_code === "number" && CONFIRMED_MISSING.has(body.status_code)) {
    return { status: "not_found" };
  }
  return { status: "unavailable" };
}

/**
 * 把昵称查询结果转成 PK 后补档案（纯函数，便于护栏）。
 *
 * 录制器侧的 query 回调必须把**头像一起**带过去，否则 `<pk_users>` 只写昵称、预览缺头像；
 * 内联在回调里没有单测能覆盖到，故单独导出。返回 `null` 表示本次没拿到，重跑时会再次补查。
 */
export function toPkUserProfile(
  result: GetUserNicknameResult,
): { nickname: string; avatarUri?: string } | null {
  if (result.status !== "found") return null;
  return {
    nickname: result.nickname,
    ...(result.avatarUri ? { avatarUri: result.avatarUri } : {}),
  };
}

/**
 * 通过数字 UID 查询抖音用户档案（昵称 + 头像相对路径）。
 *
 * 函数名沿用 `getUserNickname`：昵称仍是主要产物，头像只是**同一次响应**里的附带字段，
 * 改名会波及调用方且没有收益。
 *
 * 实测：只带 ttwid 即可查询，**无需登录 Cookie**，故不发送登录凭据 ——
 * 既减小凭据使用面，也避免 `auth` 中可能存在的 `ttwid=` 造成重复。
 *
 * **单次请求，本函数内不重试**：调用方把失败记作「本次未取到」，重试策略由调用方决定。
 * 上层刻意不复用「反复打接口」的策略：持续故障下高频重试会触发风控，
 * 而封 IP 是不可逆的。
 *
 * 常规 PK 场次的昵称由 `<pkb>` / `<pkf>` 就地写入（来源是 battle 消息的 `user_infos`），
 * 不发请求。控制器在 flush 时先把这些本地档案汇总成 `<pk_users>`；`pk_nickname_backfill`
 * 在**文件闭合之后**扫描仍缺真实昵称的 uid，按需调用本函数，结果合并回同一张 `<pk_users>`。
 * 录制流程里仍然没有等待接口的路径。结果同时带 `nickname` 与可选的 `avatarUri`
 * （`user.avatar_thumb.uri`），写进 `<pk_users>` 的 `nick` / `a` 供 XSL 第三级兜底渲染。
 *
 * @param uid 用户数字 ID
 */
export async function getUserNickname(uid: string): Promise<GetUserNicknameResult> {
  const ua =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.212 Safari/537.36";

  try {
    const ttwid = await getTtwid();
    if (!ttwid) return { status: "unavailable" };

    const params = new URLSearchParams({ ...BASE_PARAMS, user_id: uid });
    const url = `https://www.douyin.com/aweme/v1/web/user/profile/other/?${params}`;

    const res = await requester.get(url, {
      headers: {
        "User-Agent": ua,
        Referer: "https://www.douyin.com/",
        Cookie: ttwid,
      },
      // 后处理场景（文件闭合后再补昵称）没有「整批预算」，单请求超时只需覆盖正常耗时：
      // 实测单次 250–470ms，3s 留 6× 余量。故意放宽 —— 这次没拿到要等下次补，
      // 多等 1 秒比丢一次机会便宜；且后处理是串行队列，不会堆积。
      timeout: 3000,
    });

    return classifyProfileResponse(res.data);
  } catch (err: any) {
    // HTTP 错误码从未实测出现过（实测六次请求全是 200 + 业务码），故只如实记录、不做分类
    console.warn(
      `[getUserNickname] 查询 UID ${uid} 昵称失败 (status=${err?.response?.status}): ${err?.message || err}`,
    );
    return { status: "unavailable" };
  }
}
