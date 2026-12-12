import { beforeEach, describe, expect, it, vi } from "vitest";

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));

// douyin_api.ts 里 `requester = axios.create(...)`，这里让 create 交出同一个 mock
vi.mock("axios", () => {
  const instance = { get: getMock };
  return { default: { create: () => instance, get: getMock } };
});

import { checkUserLiveStatus, getRoomInfo } from "../src/douyin_api";

const DIST_URL = "https://live.douyin.com/webcast/distribution/check_user_live_status/";
const ENTER_PREFIX = "https://live.douyin.com/webcast/room/web/enter/";

/** 记录本轮发出的所有请求 URL，用来断言「有没有真的回落 web」 */
let requestedUrls: string[] = [];

/** 只应答 distribution 探针，其余请求一律返回 web 在播已结束（30003），避免依赖真实网络 */
function mockApi(distBody: unknown | (() => never)) {
  getMock.mockImplementation(async (url: string) => {
    requestedUrls.push(url);
    if (url.startsWith(DIST_URL)) {
      if (typeof distBody === "function") return distBody();
      return { data: distBody };
    }
    if (url.startsWith(ENTER_PREFIX)) {
      return { data: { status_code: 30003, data: { user: { id_str: "123" } } } };
    }
    throw new Error(`未预期的请求: ${url}`);
  });
}

const liveResp = (liveStatus = 1) => ({
  status_code: 0,
  data: [
    {
      log_id: "x",
      scene_id: 2,
      user_live: [
        {
          live_status: liveStatus,
          room_id: 7703169097156480000,
          room_id_str: "7703169097156479770",
          user_id: 65305021017,
          user_id_str: "65305021017",
        },
      ],
    },
  ],
});

/** 实测形态：未开播时 data 长度仍为 1，只有 user_live 是空数组 */
const idleResp = {
  status_code: 0,
  data: [{ log_id: "x", scene_id: 2, user_live: [] }],
};

const distCalls = () => requestedUrls.filter((u) => u.startsWith(DIST_URL)).length;
const webCalls = () => requestedUrls.filter((u) => u.startsWith(ENTER_PREFIX)).length;

beforeEach(() => {
  getMock.mockReset();
  requestedUrls = [];
});

describe("checkUserLiveStatus", () => {
  it("在播时返回 live 并带出 room_id_str", async () => {
    mockApi(liveResp());

    const result = await checkUserLiveStatus("65305021017");

    expect(result).toEqual({
      status: "live",
      roomId: "7703169097156479770",
      liveStatus: 1,
    });
  });

  it("user_live 为空数组时返回 idle", async () => {
    mockApi(idleResp);

    await expect(checkUserLiveStatus("53274808852")).resolves.toEqual({ status: "idle" });
  });

  it("live_status 不在已知值域内时返回 unknown，不能当作未开播", async () => {
    // 值域边界：实测只观测到 1，出现其它值时交给 web 判断
    mockApi(liveResp(0));

    const result = await checkUserLiveStatus("65305021017");

    expect(result.status).toBe("unknown");
    expect(result).toHaveProperty("reason", "live_status=0");
  });

  it("data 为空数组时返回 unknown（实测为误传 sec_uid / uid=0 的形态）", async () => {
    mockApi({ status_code: 0, data: [] });

    const result = await checkUserLiveStatus("MS4wLjABAAAAxyz");

    expect(result.status).toBe("unknown");
  });

  it("响应缺少 status_code 时返回 unknown 而不是抛错", async () => {
    // 实测：缺 aid 时接口返回 {"msg":"ies_err_code(10011): Request params error"}
    mockApi({ msg: "ies_err_code(10011): Request params error" });

    const result = await checkUserLiveStatus("65305021017");

    expect(result).toEqual({ status: "unknown", reason: "响应缺少 status_code" });
  });

  it("status_code 非 0 时返回 unknown", async () => {
    // 实测：user_ids 传多个（逗号分隔）会返回 10011，这里用单个合法 uid 模拟该响应
    mockApi({ status_code: 10011, data: { prompts: "当前服务繁忙，请稍后重试" } });

    const result = await checkUserLiveStatus("65305021017");

    expect(result).toEqual({ status: "unknown", reason: "status_code=10011" });
  });

  it("data 里的 user_live 字段缺失时返回 unknown", async () => {
    mockApi({ status_code: 0, data: [{ log_id: "x" }] });

    const result = await checkUserLiveStatus("65305021017");

    expect(result).toEqual({ status: "unknown", reason: "user_live 缺失" });
  });

  it("uid 含分隔符时直接返回 unknown，不发请求", async () => {
    // 实测：空格/竖线分隔时接口返回 status_code=0 且只解析第一个 uid，
    // 不挡住就会静默丢弃其余 uid
    const result = await checkUserLiveStatus("65305021017 53274808852");

    expect(result).toEqual({ status: "unknown", reason: "uid 不是纯数字" });
    expect(getMock).not.toHaveBeenCalled();
  });

  it("请求参数使用单个数字 uid 与固定 aid", async () => {
    mockApi(idleResp);
    let seenParams: Record<string, unknown> = {};
    getMock.mockImplementation(async (_url: string, opts: any) => {
      seenParams = opts.params;
      return { data: idleResp };
    });

    await checkUserLiveStatus("65305021017");

    expect(seenParams).toEqual({ user_ids: "65305021017", aid: 6383, distribution_scenes: 2 });
  });
});

describe("getRoomInfo(useDistributionProbe: true)", () => {
  const base = { auth: "ttwid=fake", api: "web" as const, useDistributionProbe: true };

  it("判定未开播时走捷径，不再请求 web 接口", async () => {
    mockApi(idleResp);

    const info = await getRoomInfo("812195156626", { ...base, numericUid: "65305021017" });

    expect(info.living).toBe(false);
    expect(info.api).toBe("web");
    expect(info.liveId).toBe("");
    // 核心价值：未开播时只花一次轻量请求
    expect(distCalls()).toBe(1);
    expect(webCalls()).toBe(0);
  });

  it("探针结果未知时回落 web，不能当成未开播", async () => {
    mockApi({ status_code: 0, data: [] });

    const info = await getRoomInfo("812195156626", { ...base, numericUid: "65305021017" });

    expect(distCalls()).toBe(1);
    expect(webCalls()).toBe(1);
    expect(info.api).toBe("web");
  });

  it("探针抛错时回落 web，不把异常抛给调用方", async () => {
    mockApi(() => {
      throw new Error("ETIMEDOUT");
    });

    const info = await getRoomInfo("812195156626", { ...base, numericUid: "65305021017" });

    expect(distCalls()).toBe(1);
    expect(webCalls()).toBe(1);
    expect(info.api).toBe("web");
  });

  it("判定在播时回落 web 取流信息", async () => {
    mockApi(liveResp());

    const info = await getRoomInfo("812195156626", { ...base, numericUid: "65305021017" });

    expect(distCalls()).toBe(1);
    expect(webCalls()).toBe(1);
    expect(info.api).toBe("web");
  });

  it("numericUid 是脏值（含分隔符）时跳过探针，回落 web", async () => {
    mockApi(idleResp);

    const info = await getRoomInfo("812195156626", {
      ...base,
      numericUid: "65305021017 53274808852",
    });

    // 脏值若被直接发出去，接口只会解析第一个 uid，其余房间的影响不可见
    expect(distCalls()).toBe(0);
    expect(webCalls()).toBe(1);
    expect(info.api).toBe("web");
  });

  it("没有数字 uid 时跳过探针直接走 web", async () => {
    mockApi(idleResp);

    const info = await getRoomInfo("812195156626", {
      ...base,
      uid: "MS4wLjABAAAAxyz",
    });

    expect(distCalls()).toBe(0);
    expect(webCalls()).toBe(1);
    expect(info.api).toBe("web");
  });

  it("关闭开关时完全不发探针请求", async () => {
    mockApi(idleResp);

    const info = await getRoomInfo("812195156626", {
      ...base,
      useDistributionProbe: false,
      numericUid: "65305021017",
    });

    expect(distCalls()).toBe(0);
    expect(webCalls()).toBe(1);
    expect(info.living).toBe(false);
  });

  it("探针与取流接口解耦：mobile 取流时仍在播则回落 mobile", async () => {
    mockApi(liveResp());
    getMock.mockImplementation(async (url: string) => {
      requestedUrls.push(url);
      if (url.startsWith(DIST_URL)) return { data: liveResp() };
      if (url.startsWith("https://webcast.amemv.com/webcast/room/reflow/info/")) {
        return { data: { data: { room: { status: 2, owner: { id_str: "65305021017" } } } } };
      }
      throw new Error(`未预期的请求: ${url}`);
    });

    const info = await getRoomInfo("812195156626", {
      auth: "ttwid=fake",
      api: "mobile",
      useDistributionProbe: true,
      numericUid: "65305021017",
      uid: "MS4wLjABAAAAxyz",
    });

    expect(distCalls()).toBe(1);
    expect(info.api).toBe("mobile");
    expect(requestedUrls.some((u) => u.includes("reflow/info"))).toBe(true);
  });
});
