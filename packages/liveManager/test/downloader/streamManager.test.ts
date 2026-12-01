import fs from "fs/promises";

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { StreamManager, Segment } from "../../src/downloader/streamManager.js";
import * as xmlStreamController from "../../src/xml_stream_controller.js";

const createMockExtraDataController = () => ({
  data: {
    meta: {
      recordStartTimestamp: Date.now(),
    },
    pendingMessages: [],
  },
  addMessage: vi.fn(),
  setMeta: vi.fn(),
  flush: vi.fn().mockResolvedValue(undefined),
  getStats: vi.fn().mockReturnValue({
    danmaNum: 3,
    uniqMember: 2,
    scNum: 1,
    guardNum: 0,
    danmaStats: {
      danmaTimeline: {
        interval: 5,
        data: [2, 1],
      },
    },
  }),
});

describe("StreamManager", () => {
  let getSavePathMock: any;
  let streamManager: StreamManager;
  let dateNowSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.spyOn(xmlStreamController, "createRecordExtraDataController").mockImplementation(
      createMockExtraDataController as any,
    );
    getSavePathMock = vi.fn().mockReturnValue("mocked/path");
    streamManager = new StreamManager(getSavePathMock, true, false, "ffmpeg", "ts");
    vi.spyOn(streamManager, "emit");
    dateNowSpy = vi.spyOn(Date, "now");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should initialize StreamManager with Segment", () => {
    expect(streamManager).toBeInstanceOf(StreamManager);
    // @ts-ignore
    expect(streamManager.segment).toBeDefined();
  });

  it("should handle video started with segment", async () => {
    const stderrLine = "Opening 'mockedFilename.ts' for writing";

    await streamManager.handleVideoStarted(stderrLine);
    expect(streamManager.emit).toHaveBeenCalledWith("videoFileCreated", {
      filename: "mocked/path.ts",
      cover: "",
      title: "",
      rawFilename: "mockedFilename.ts",
    });
  });

  it("should keep the initial timestamp for the first segment", async () => {
    dateNowSpy.mockReturnValueOnce(1000).mockReturnValueOnce(2000);
    getSavePathMock = vi.fn(({ startTime, extraMs }) =>
      extraMs ? `mocked/path-${startTime}-extra` : `mocked/path-${startTime}`,
    );
    streamManager = new StreamManager(getSavePathMock, true, false, "ffmpeg", "ts");
    vi.spyOn(streamManager, "emit");

    await streamManager.handleVideoStarted("Opening 'mockedFilename.ts' for writing");

    expect(getSavePathMock).toHaveBeenNthCalledWith(1, { startTime: 1000 });
    expect(getSavePathMock).toHaveBeenNthCalledWith(2, {
      startTime: 1000,
      title: undefined,
    });
    expect(streamManager.emit).toHaveBeenCalledWith("videoFileCreated", {
      filename: "mocked/path-1000.ts",
      cover: "",
      title: "",
      rawFilename: "mockedFilename.ts",
    });
  });

  it("should handle video completed with segment", async () => {
    vi.spyOn(fs, "rename").mockResolvedValue();
    const stderrLine = "Opening 'mockedFilename.ts' for writing";

    await streamManager.handleVideoStarted(stderrLine);
    await streamManager.handleVideoCompleted();
    expect(streamManager.emit).toHaveBeenCalledWith("videoFileCompleted", {
      filename: "mocked/path.ts",
      stats: {
        danmaNum: 3,
        uniqMember: 2,
        scNum: 1,
        guardNum: 0,
        danmaStats: {
          danmaTimeline: {
            interval: 5,
            data: [2, 1],
          },
        },
      },
    });
    expect(streamManager.emit).toHaveBeenCalledWith("xmlFileCompleted", {
      filename: "mocked/path.xml",
      stats: expect.objectContaining({ danmaNum: 3 }),
    });
  });

  // 收尾不能挂在 recordStartTime 上：弹幕可能先于 ffmpeg 启动到达（controller 在构造函数
  // 就建好、header 已落盘）；若 ffmpeg 一直没输出启动行，跳过 flush 会留下一份没有
  // `</i>` 的 XML —— 浏览器解析失败、预览完全打不开。
  it("ffmpeg 从未启动（recordStartTime 为空）时仍 flush 收尾", async () => {
    streamManager = new StreamManager(getSavePathMock, false, false, "ffmpeg", "ts");
    vi.spyOn(streamManager, "emit");
    const controller = streamManager.getExtraDataController()!;

    expect(controller).toBeTruthy();
    await streamManager.handleVideoCompleted();

    expect(controller.flush).toHaveBeenCalledTimes(1);
    expect(streamManager.emit).toHaveBeenCalledWith("xmlFileCompleted", {
      filename: "mocked/path.xml",
      stats: expect.objectContaining({ danmaNum: 3 }),
    });
    // 视频没真正开始录，就不该对外声称「文件已完成」，但 XML 已独立闭合
    expect(streamManager.emit).not.toHaveBeenCalledWith("videoFileCompleted", expect.anything());
  });

  it("ffmpeg 正常启动结束时同时发送 XML 与视频完成事件", async () => {
    streamManager = new StreamManager(getSavePathMock, false, false, "ffmpeg", "ts");
    vi.spyOn(streamManager, "emit");

    await streamManager.handleVideoStarted("frame=200  fps=100");
    await streamManager.handleVideoCompleted();

    expect(streamManager.emit).toHaveBeenCalledWith("xmlFileCompleted", {
      filename: "mocked/path.xml",
      stats: expect.objectContaining({ danmaNum: 3 }),
    });
    expect(streamManager.emit).toHaveBeenCalledWith("videoFileCompleted", {
      filename: "mocked/path.ts",
      stats: expect.objectContaining({ danmaNum: 3 }),
    });
  });

  it("关闭弹幕录制时不发送 XML 完成事件", async () => {
    streamManager = new StreamManager(getSavePathMock, false, true, "ffmpeg", "ts");
    vi.spyOn(streamManager, "emit");

    await streamManager.handleVideoCompleted();

    expect(streamManager.getExtraDataController()).toBeNull();
    expect(streamManager.emit).not.toHaveBeenCalledWith("xmlFileCompleted", expect.anything());
  });

  it("XML flush 失败时不发送完成事件", async () => {
    streamManager = new StreamManager(getSavePathMock, false, false, "ffmpeg", "ts");
    vi.spyOn(streamManager, "emit");
    vi.mocked(streamManager.getExtraDataController()!.flush).mockRejectedValueOnce(
      new Error("flush failed"),
    );

    await expect(streamManager.handleVideoCompleted()).rejects.toThrow("flush failed");
    expect(streamManager.emit).not.toHaveBeenCalledWith("xmlFileCompleted", expect.anything());
  });

  it("should handle video started without segment", async () => {
    streamManager = new StreamManager(getSavePathMock, false, false, "ffmpeg", "ts");
    vi.spyOn(streamManager, "emit");

    await streamManager.handleVideoStarted("frame=200  fps=100");
    expect(streamManager.emit).toHaveBeenCalledWith("videoFileCreated", {
      filename: "mocked/path.ts",
    });
  });

  it("should handle video completed without segment", async () => {
    streamManager = new StreamManager(getSavePathMock, false, false, "ffmpeg", "ts");
    vi.spyOn(streamManager, "emit");

    await streamManager.handleVideoCompleted();
    expect(streamManager.emit).not.toHaveBeenCalledWith("videoFileCompleted", {
      filename: "mocked/path.ts",
    });
  });
});

describe("Segment", () => {
  let segmentManager: Segment;
  let getSavePathMock: any;
  let dateNowSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.spyOn(xmlStreamController, "createRecordExtraDataController").mockImplementation(
      createMockExtraDataController as any,
    );
    getSavePathMock = vi.fn().mockReturnValue("mocked/path");

    segmentManager = new Segment(getSavePathMock, false, "ts");
    vi.spyOn(segmentManager, "emit");
    vi.spyOn(fs, "rename").mockResolvedValue();
    dateNowSpy = vi.spyOn(Date, "now");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should initialize Segment", () => {
    expect(segmentManager).toBeInstanceOf(Segment);
    // expect(segmentManager.getSegmentData()).toBeDefined();
  });

  it("should handle segment end", async () => {
    const stderrLine = "'mockedFilename.ts'";
    await segmentManager.onSegmentStart(stderrLine);
    await segmentManager.handleSegmentEnd();
    expect(segmentManager.emit).toHaveBeenCalledWith("videoFileCompleted", {
      filename: "mocked/path.ts",
      stats: {
        danmaNum: 3,
        uniqMember: 2,
        scNum: 1,
        guardNum: 0,
        danmaStats: {
          danmaTimeline: {
            interval: 5,
            data: [2, 1],
          },
        },
      },
    });
  });
  it("should handle segment manual end", async () => {
    const stderrLine = "'mockedFilename.ts'";
    await segmentManager.onSegmentStart(stderrLine);
    await segmentManager.onSegmentStart("'mockedFilename.ts'");
    expect(segmentManager.emit).toHaveBeenCalledWith("videoFileCompleted", {
      filename: "mocked/path.ts",
      stats: {
        danmaNum: 3,
        uniqMember: 2,
        scNum: 1,
        guardNum: 0,
        danmaStats: {
          danmaTimeline: {
            interval: 5,
            data: [2, 1],
          },
        },
      },
    });
  });

  it("should handle segment start", async () => {
    const stderrLine = "'mockedFilename.ts'";
    await segmentManager.onSegmentStart(stderrLine);
    expect(segmentManager.emit).toHaveBeenCalledWith("videoFileCreated", {
      filename: "mocked/path.ts",
      cover: "",
      title: "",
      rawFilename: "mockedFilename.ts",
    });
    expect(segmentManager.init).toBe(false);
  });

  it("should use provided firstStartTime for the first segment only", async () => {
    dateNowSpy.mockReturnValueOnce(3000).mockReturnValueOnce(4000);
    getSavePathMock = vi.fn(({ startTime }) => `mocked/path-${startTime}`);
    segmentManager = new Segment(getSavePathMock, false, "ts", { firstStartTime: 1000 });
    vi.spyOn(segmentManager, "emit");

    await segmentManager.onSegmentStart("'first.ts'");
    await segmentManager.onSegmentStart("'second.ts'");

    expect(getSavePathMock).toHaveBeenNthCalledWith(1, {
      startTime: 1000,
      title: undefined,
    });
    expect(getSavePathMock).toHaveBeenNthCalledWith(2, {
      startTime: 4000,
      title: undefined,
    });
  });
});
