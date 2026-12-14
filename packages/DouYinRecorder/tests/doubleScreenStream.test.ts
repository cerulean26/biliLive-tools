import { beforeEach, describe, expect, it, vi } from "vitest";

const { getRoomInfoMock } = vi.hoisted(() => ({
  getRoomInfoMock: vi.fn(),
}));

vi.mock("../src/douyin_api", () => ({
  getRoomInfo: getRoomInfoMock,
  selectRandomAPI: vi.fn(() => "web"),
}));

import { getStream } from "../src/stream";

const options = {
  channelId: "123",
  quality: "origin" as const,
  streamPriorities: [],
  sourcePriorities: [],
  formatPriorities: ["flv", "hls"] as Array<"flv" | "hls">,
};

function roomInfo(
  flv: string,
  extra: { api: "web" | "mobile"; usedDoubleScreen?: boolean; owner?: string },
) {
  return {
    living: true,
    roomId: "123",
    owner: extra.owner ?? "owner",
    title: "title",
    streams: [],
    sources: [
      {
        name: "自动",
        streamMap: {},
        streams: [{ quality: "origin", name: "原画", flv }],
      },
    ],
    avatar: "",
    cover: "",
    liveId: "live-1",
    uid: "uid-1",
    api: extra.api,
    ...(extra.usedDoubleScreen !== undefined ? { usedDoubleScreen: extra.usedDoubleScreen } : {}),
  };
}

beforeEach(() => {
  getRoomInfoMock.mockReset();
});

describe("双屏直播：mobile 混合取流", () => {
  const mobileOptions = { ...options, api: "mobile" as const, uid: "sec-uid-1" };

  it("mobile + 双屏开启：并行查 web，pull_datas 有拼接流时改用拼接流", async () => {
    getRoomInfoMock.mockImplementation(async (_id: string, opts: any) =>
      opts.api === "mobile"
        ? roomInfo("https://mobile/live.flv", { api: "mobile", owner: "mobile-owner" })
        : roomInfo("https://web/double.flv", {
            api: "web",
            owner: "web-owner",
            usedDoubleScreen: true,
          }),
    );

    const result = await getStream({ ...mobileOptions, doubleScreen: true });

    expect(result.currentStream.url).toBe("https://web/double.flv");
    expect(result.owner).toBe("mobile-owner");
    expect(result.api).toBe("mobile");
    expect(result.usedDoubleScreen).toBe(true);
    expect(getRoomInfoMock).toHaveBeenCalledTimes(2);
    const webCall = getRoomInfoMock.mock.calls.find(([, opts]) => opts.api === "web");
    expect(webCall?.[1]).toMatchObject({ doubleScreen: true, useDistributionProbe: false });
  });

  it("web 响应无 pull_datas 时回落 mobile 常规流", async () => {
    getRoomInfoMock.mockImplementation(async (_id: string, opts: any) =>
      opts.api === "mobile"
        ? roomInfo("https://mobile/live.flv", { api: "mobile" })
        : roomInfo("https://web/regular.flv", { api: "web", usedDoubleScreen: false }),
    );

    const result = await getStream({ ...mobileOptions, doubleScreen: true });

    expect(result.currentStream.url).toBe("https://mobile/live.flv");
    expect(getRoomInfoMock).toHaveBeenCalledTimes(2);
  });

  it("web 辅助请求失败时回落 mobile 常规流并记录调试日志", async () => {
    const onDebug = vi.fn();
    getRoomInfoMock.mockImplementation(async (_id: string, opts: any) => {
      if (opts.api === "mobile") {
        return roomInfo("https://mobile/live.flv", { api: "mobile" });
      }
      throw new Error("web blocked");
    });

    const result = await getStream({ ...mobileOptions, doubleScreen: true, onDebug });

    expect(result.currentStream.url).toBe("https://mobile/live.flv");
    expect(onDebug).toHaveBeenCalledWith(expect.stringContaining("回落 mobile 常规流"));
  });

  it("关闭双屏开关时不发 web 辅助请求", async () => {
    getRoomInfoMock.mockResolvedValue(roomInfo("https://mobile/live.flv", { api: "mobile" }));

    const result = await getStream({ ...mobileOptions, doubleScreen: false });

    expect(result.currentStream.url).toBe("https://mobile/live.flv");
    expect(getRoomInfoMock).toHaveBeenCalledTimes(1);
    expect(getRoomInfoMock.mock.calls[0][1]).toMatchObject({
      api: "mobile",
      doubleScreen: false,
    });
  });

  it("api 为 web 时本来就有 pull_datas，不再发额外请求", async () => {
    getRoomInfoMock.mockResolvedValue(
      roomInfo("https://web/double.flv", { api: "web", usedDoubleScreen: true }),
    );

    const result = await getStream({ ...options, api: "web", uid: "sec-uid-1" });

    expect(result.currentStream.url).toBe("https://web/double.flv");
    expect(getRoomInfoMock).toHaveBeenCalledTimes(1);
  });
});
