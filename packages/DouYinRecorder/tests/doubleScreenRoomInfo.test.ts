import { beforeEach, describe, expect, it, vi } from "vitest";

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));

vi.mock("axios", () => {
  const instance = { get: getMock };
  return { default: { create: () => instance, get: getMock } };
});

import { getRoomInfo } from "../src/douyin_api";

const quality = { name: "原画", sdk_key: "origin", v_bit_rate: 1 };
const makeStreamData = (flv: string) =>
  JSON.stringify({
    data: {
      origin: { main: { flv, hls: `${flv}.m3u8` } },
    },
  });

const makeWebResp = (pullDatas: Record<string, unknown>) => ({
  data: {
    status_code: 0,
    data: {
      room_status: 0,
      user: {
        id_str: "65305021017",
        nickname: "owner",
        sec_uid: "sec-uid-1",
        avatar_thumb: { url_list: ["https://avatar"] },
      },
      data: [
        {
          id_str: "live-1",
          title: "title",
          cover: { url_list: ["https://cover"] },
          owner: {
            nickname: "owner",
            sec_uid: "sec-uid-1",
            avatar_thumb: { url_list: ["https://avatar"] },
          },
          stream_url: {
            pull_datas: pullDatas,
            live_core_sdk_data: {
              pull_data: {
                options: { qualities: [quality] },
                stream_data: makeStreamData("https://regular/live.flv"),
              },
            },
          },
        },
      ],
    },
  },
});

const pullDatas = {
  "1": {
    options: { qualities: [quality] },
    stream_data: makeStreamData("https://double/live.flv"),
  },
};

beforeEach(() => {
  getMock.mockReset();
});

describe("getRoomInfo 双屏标记", () => {
  const opts = { api: "web" as const, auth: "ttwid=fake" };

  it("pull_datas 非空且开启双屏时标记 usedDoubleScreen 并取拼接流", async () => {
    getMock.mockResolvedValue(makeWebResp(pullDatas));

    const info = await getRoomInfo("812195156626", { ...opts, doubleScreen: true });

    expect(info.usedDoubleScreen).toBe(true);
    expect(info.sources[0].streams[0].flv).toBe("https://double/live.flv");
  });

  it("关闭双屏时不标记 usedDoubleScreen 并取常规流", async () => {
    getMock.mockResolvedValue(makeWebResp(pullDatas));

    const info = await getRoomInfo("812195156626", { ...opts, doubleScreen: false });

    expect(info.usedDoubleScreen).toBe(false);
    expect(info.sources[0].streams[0].flv).toBe("https://regular/live.flv");
  });

  it("pull_datas 为空对象时不标记 usedDoubleScreen 并回落常规流", async () => {
    getMock.mockResolvedValue(makeWebResp({}));

    const info = await getRoomInfo("812195156626", { ...opts, doubleScreen: true });

    expect(info.usedDoubleScreen).toBe(false);
    expect(info.sources[0].streams[0].flv).toBe("https://regular/live.flv");
  });
});
