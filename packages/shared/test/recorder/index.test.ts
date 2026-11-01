import { EventEmitter } from "node:events";
import fs from "fs-extra";
import axios from "axios";

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { danmaReport } from "../../src/danmu/index.js";
import logger from "../../src/utils/log.js";

const fakeManager = Object.assign(new EventEmitter(), {
  autoCheckInterval: 0,
  maxThreadCount: 0,
  waitTime: 0,
  savePathRule: "",
  biliBatchQuery: false,
  recordRetryImmediately: false,
  providerCheckConfig: {},
  isCheckLoopRunning: false,
  recorders: [],
  startCheckLoop: vi.fn(),
  stopCheckLoop: vi.fn(),
  getRecorder: vi.fn(),
  addRecorder: vi.fn(),
});

const updateLiveMock = vi.fn();
const getRecorderConfigMock = vi.fn();
const recordHistoryMock = {
  addWithStreamer: vi.fn(),
  upadteLive: updateLiveMock,
  getRecord: vi.fn(),
  getLastRecordTimesByChannels: vi.fn(() => []),
};

class MockRecorderConfig {
  constructor(_appConfig: unknown) {}

  get = getRecorderConfigMock;

  list = vi.fn(() => []);
}

vi.mock("@bililive-tools/douyu-recorder", () => ({ provider: { id: "douyu" } }));
vi.mock("@bililive-tools/huya-recorder", () => ({ provider: { id: "huya" } }));
vi.mock("@bililive-tools/bilibili-recorder", () => ({ provider: { id: "bilibili" } }));
vi.mock("@bililive-tools/douyin-recorder", () => ({ provider: { id: "douyin" } }));
vi.mock("@bililive-tools/xhs-recorder", () => ({ provider: { id: "xhs" } }));
vi.mock("@bililive-tools/manager", () => ({
  createRecorderManager: vi.fn(() => fakeManager),
  setFFMPEGPath: vi.fn(),
  setMesioPath: vi.fn(),
  setBililivePath: vi.fn(),
  utils: {
    replaceExtName: (file: string, ext: string) => file.replace(/\.[^.]+$/, ext),
  },
}));
vi.mock("../../src/recorder/recordHistory.js", () => ({
  default: recordHistoryMock,
}));
vi.mock("../../src/db/index.js", () => ({
  danmuService: {
    addMany: vi.fn(),
  },
}));
vi.mock("../../src/task/video.js", () => ({
  getBinPath: vi.fn(() => ({
    ffmpegPath: "ffmpeg",
    mesioPath: "mesio",
    bililiveRecorderPath: "bililive",
  })),
  readVideoMeta: vi.fn(async () => ({ format: { duration: 62.5 } })),
}));
vi.mock("../../src/utils/index.js", () => ({
  replaceExtName: vi.fn((file: string, ext: string) => file.replace(/\.[^.]+$/, ext)),
  calculateFileQuickHash: vi.fn(async () => "quick-hash"),
  sendExternalEventRequest: vi.fn(async () => undefined),
}));
vi.mock("../../src/notify.js", () => ({
  sendBySystem: vi.fn(),
  send: vi.fn(),
}));
vi.mock("../../src/danmu/index.js", () => ({
  danmaReport: vi.fn(),
  parseDanmu: vi.fn(),
}));
vi.mock("../../src/recorder/config.js", () => ({
  default: MockRecorderConfig,
}));
vi.mock("../../src/utils/log.js", () => ({
  default: {
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));
vi.mock("axios", () => ({
  default: {
    post: vi.fn(),
    isAxiosError: vi.fn(() => false),
  },
  isAxiosError: vi.fn(() => false),
}));
vi.mock("fs-extra", () => ({
  default: {
    pathExists: vi.fn(async () => false),
    appendFileSync: vi.fn(),
  },
  pathExists: vi.fn(async () => false),
  appendFileSync: vi.fn(),
}));

let createRecorderManager: typeof import("../../src/recorder/index.js").createRecorderManager;

describe("shared recorder videoFileCompleted", () => {
  beforeAll(async () => {
    ({ createRecorderManager } = await import("../../src/recorder/index.js"));
  });

  beforeEach(() => {
    fakeManager.removeAllListeners();
    updateLiveMock.mockReset();
    vi.mocked(fs.pathExists).mockResolvedValue(true as never);
    vi.mocked(danmaReport).mockReset();
    vi.mocked(danmaReport).mockResolvedValue({ danmaNum: 4, uniqMember: 3 } as any);
  });

  it.each([
    { saveDanmaStats2DB: true, hasStats: true },
    { saveDanmaStats2DB: false, hasStats: true },
    { saveDanmaStats2DB: undefined, hasStats: true },
    { saveDanmaStats2DB: true, hasStats: false },
    { saveDanmaStats2DB: false, hasStats: false },
    { saveDanmaStats2DB: undefined, hasStats: false },
  ])(
    "saveDanmaStats2DB=$saveDanmaStats2DB, hasStats=$hasStats",
    async ({ saveDanmaStats2DB, hasStats }) => {
      getRecorderConfigMock.mockReturnValue({ saveDanmaStats2DB });
      const appConfig = {
        getAll: () => ({
          port: 18010,
          recorder: {
            savePath: "records",
            nameRule: "{title}",
            autoRecord: false,
            saveDanma2DB: false,
            saveDanmaStats2DB: !saveDanmaStats2DB,
            recordRetryImmediately: false,
            bilibili: {},
            douyu: {},
            huya: {},
            douyin: {},
            xhs: {},
          },
          notification: {
            setting: {},
            taskNotificationType: {},
          },
        }),
        on: vi.fn(),
      } as any;

      await createRecorderManager(appConfig);

      fakeManager.emit("videoFileCompleted", {
        recorder: {
          id: "recorder-1",
          providerId: "Bilibili",
          channelId: "1000",
          liveInfo: {
            title: "live title",
            owner: "主播",
            liveId: "live-1",
          },
        },
        filename: "C:/records/test.ts",
        stats: hasStats
          ? {
              danmaNum: 4,
              uniqMember: 3,
              scNum: 0,
              guardNum: 0,
              danmaStats: {
                danmaTimeline: {
                  interval: 5,
                  data: [2, 1, 1],
                },
              },
            }
          : undefined,
      });

      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(updateLiveMock).toHaveBeenCalledWith(
        {
          video_file: "C:/records/test.ts",
          live_id: "live-1",
        },
        expect.objectContaining({
          video_duration: 62,
          quick_hash: "quick-hash",
        }),
      );

      expect(updateLiveMock).toHaveBeenCalledTimes(2);
      expect(updateLiveMock).toHaveBeenCalledWith(
        {
          video_file: "C:/records/test.ts",
          live_id: "live-1",
        },
        expect.objectContaining({
          danma_num: 4,
          interact_num: 3,
          ...(saveDanmaStats2DB && hasStats
            ? {
                danma_stats_json: JSON.stringify({
                  danmaTimeline: {
                    interval: 5,
                    data: [2, 1, 1],
                  },
                }),
              }
            : {}),
        }),
      );
      if (!saveDanmaStats2DB || !hasStats) {
        expect(danmaReport).toHaveBeenCalledWith("C:/records/test.xml");
      } else {
        expect(danmaReport).not.toHaveBeenCalled();
      }
    },
  );
});

/**
 * 自动录制总开关（`config.recorder.autoRecord`）对检查循环的启停。
 *
 * 原实现把 stop 分支写在 `if (autoCheckLiveStatusAndRecord)` 之内，
 * 而其条件是 `!autoCheckLiveStatusAndRecord`，两者互斥 ⇒ `stopCheckLoop()` 永不可达，
 * 关闭总开关后循环继续按 checkInterval 轮询并开录。
 */
describe("shared recorder 自动录制总开关", () => {
  type UpdateHandler = (newVal: unknown, oldVal: unknown, key: string | null) => void;

  let updateHandler: UpdateHandler | null = null;
  let cfgAutoRecord = false;

  const buildAppConfig = () =>
    ({
      getAll: () => ({
        port: 18010,
        recorder: {
          savePath: "records",
          nameRule: "{title}",
          autoRecord: cfgAutoRecord,
          saveDanma2DB: false,
          saveDanmaStats2DB: false,
          recordRetryImmediately: false,
          bilibili: {},
          douyu: {},
          huya: {},
          douyin: {},
          xhs: {},
          tiktok: {},
        },
        notification: {
          setting: {},
          taskNotificationType: {},
        },
      }),
      on: vi.fn((event: string, cb: UpdateHandler) => {
        if (event === "update") updateHandler = cb;
      }),
    }) as any;

  // updateRecorderManager 是未被 await 的 async 调用（见 recorder/index.ts 的 appConfig.on 回调），
  // 需要用宏任务让它在断言前排空。
  const flushAsync = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };

  beforeEach(() => {
    updateHandler = null;
    fakeManager.isCheckLoopRunning = false;
    vi.mocked(fakeManager.startCheckLoop).mockClear();
    vi.mocked(fakeManager.stopCheckLoop).mockClear();
  });

  it("运行中把 autoRecord 由 true 改为 false 时应停止检查循环", async () => {
    cfgAutoRecord = true;
    await createRecorderManager(buildAppConfig());
    // 启动时总开关为开 ⇒ 已启动一次
    expect(fakeManager.startCheckLoop).toHaveBeenCalledTimes(1);

    // 模拟循环正在运行
    fakeManager.isCheckLoopRunning = true;
    cfgAutoRecord = false;

    expect(updateHandler).not.toBeNull();
    updateHandler!({}, {}, "recorder");
    await flushAsync();

    expect(fakeManager.stopCheckLoop).toHaveBeenCalledTimes(1);
  });

  it("运行中把 autoRecord 由 false 改为 true 时应启动检查循环", async () => {
    cfgAutoRecord = false;
    await createRecorderManager(buildAppConfig());
    expect(fakeManager.startCheckLoop).not.toHaveBeenCalled();

    fakeManager.isCheckLoopRunning = false;
    cfgAutoRecord = true;

    expect(updateHandler).not.toBeNull();
    updateHandler!({}, {}, "recorder");
    await flushAsync();

    expect(fakeManager.startCheckLoop).toHaveBeenCalledTimes(1);
  });

  it("循环已在运行且总开关保持开启时不应重复启停", async () => {
    cfgAutoRecord = true;
    await createRecorderManager(buildAppConfig());
    vi.mocked(fakeManager.startCheckLoop).mockClear();

    fakeManager.isCheckLoopRunning = true;

    expect(updateHandler).not.toBeNull();
    updateHandler!({}, {}, "recorder");
    await flushAsync();

    expect(fakeManager.startCheckLoop).not.toHaveBeenCalled();
    expect(fakeManager.stopCheckLoop).not.toHaveBeenCalled();
  });
});

describe("shared recorder videoFileCreated webhook", () => {
  const buildAppConfig = () =>
    ({
      getAll: () => ({
        port: 18010,
        recorder: {
          savePath: "records",
          nameRule: "{title}",
          autoRecord: false,
          saveDanma2DB: false,
          saveDanmaStats2DB: false,
          recordRetryImmediately: false,
          bilibili: {},
          douyu: {},
          huya: {},
          douyin: {},
          xhs: {},
        },
        notification: {
          setting: {},
          taskNotificationType: {},
        },
      }),
      on: vi.fn(),
    }) as any;

  const emitVideoFileCreated = () => {
    fakeManager.emit("videoFileCreated", {
      recorder: {
        id: "recorder-1",
        providerId: "DouYin",
        channelId: "95126170078",
        liveInfo: {
          title: "她又开始直播了",
          // 主播昵称为空：抖音接口偶发只返回 sec_uid，这就是 2026-10-26 丢文件的那个状态
          owner: "",
          liveId: "live-1",
          liveStartTime: new Date(),
        },
      },
      filename: "C:/records/a.flv",
      rawFilename: "C:/records/a_PART000.flv",
    });
  };

  beforeAll(async () => {
    ({ createRecorderManager } = await import("../../src/recorder/index.js"));
  });

  beforeEach(() => {
    fakeManager.removeAllListeners();
    getRecorderConfigMock.mockReset();
    vi.mocked(axios.post).mockReset();
    vi.mocked(logger.error).mockReset();
  });

  it("owner 为空时 FileOpening 的 username 回退到备注名", async () => {
    getRecorderConfigMock.mockReturnValue({ sendToWebhook: true, remarks: "小果冻（京城大师赛）" });
    vi.mocked(axios.post).mockResolvedValue({} as never);

    await createRecorderManager(buildAppConfig());
    emitVideoFileCreated();
    await new Promise((resolve) => setImmediate(resolve));

    expect(axios.post).toHaveBeenCalledWith(
      "http://127.0.0.1:18010/webhook/custom",
      expect.objectContaining({
        event: "FileOpening",
        username: "小果冻（京城大师赛）",
      }),
      expect.anything(),
    );
  });

  it("webhook 请求失败时记录 error 日志，不能静默丢弃", async () => {
    getRecorderConfigMock.mockReturnValue({ sendToWebhook: true, remarks: "小果冻（京城大师赛）" });
    vi.mocked(axios.post).mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:18010"));

    await createRecorderManager(buildAppConfig());
    emitVideoFileCreated();
    // 失败在 .catch 里处理，需要多让出几个 tick
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(logger.error).toHaveBeenCalledWith(
      "Manager videoFileCreated webhook error",
      expect.objectContaining({ filePath: "C:/records/a.flv" }),
    );
  });
});
