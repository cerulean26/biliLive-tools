import { EventEmitter } from "node:events";

import type { VideoFormat } from "../index.js";
import type { FormatName } from "./index.js";
import type {
  XmlAppearanceOptions,
  XmlSection,
  XmlStreamController,
} from "../xml_stream_controller.js";
import type { VideoFileCompletedPayload, XmlFileCompletedPayload } from "./streamManager.js";

export type Segment = number | string | undefined;

export interface VideoFileCreatedPayload {
  filename: string;
  cover?: string;
  rawFilename?: string;
  title?: string;
}

/**
 * 录制器构造函数选项的基础接口
 */
export interface BaseRecorderOptions {
  url: string;
  getSavePath: (data: { startTime: number; title?: string; extraMs?: boolean }) => string;
  segment: Segment;
  inputOptions?: string[];
  disableDanma?: boolean;
  /**
   * 内嵌样式表要保留哪些段（缺省 = 全量）。由 `pickXmlSections` 按平台能力与录制开关算好传进来，
   * 下载器只负责透传 —— 它看不到 `savePk` / `saveRoomRank` 这些语义。
   */
  xmlSections?: readonly XmlSection[];
  /**
   * 平台 id（`provider.id`，如 `"DouYin"` / `"Bilibili"`），决定内嵌样式表用哪套列集合：
   * 只有抖音有徽章/等级/粉丝团/礼物头像/图标，其余平台按上游的 5 列渲染。
   * 与 `xmlSections` 一样由录制器算好传进来，下载器只负责透传。
   * 缺省（不传）按抖音处理 —— 漏传方向安全，不会把抖音已有列藏起来。
   */
  xmlPlatform?: string;
  /**
   * 抖音「预览数据」三个外观开关（徽章与等级 / 礼物图片 / 送礼用户头像），
   * 决定样式表是否生成对应的列模板。与 `xmlSections` / `xmlPlatform` 一样只透传。
   * 缺省 = 全开 —— 漏传方向安全，不会把已有数据藏起来。
   */
  xmlAppearance?: XmlAppearanceOptions;
  formatName: FormatName;
  debugLevel?: "none" | "basic" | "verbose";
  headers?: {
    [key: string]: string | undefined;
  };
  videoFormat?: VideoFormat;
  proxy?: string;
}

/**
 * 录制器接口定义
 */
export interface IDownloader extends EventEmitter {
  // 基础属性
  type: "ffmpeg" | "mesio" | "bililive";
  readonly hasSegment: boolean;
  readonly segment: Segment;
  readonly inputOptions: string[];
  readonly disableDanma: boolean;
  readonly url: string;
  readonly headers: { [key: string]: string | undefined } | undefined;
  readonly proxy?: string;
  readonly getSavePath: (data: { startTime: number; title?: string; extraMs?: boolean }) => string;

  // 核心方法
  run(): void;
  stop(): Promise<void>;
  cut(): void;
  getArguments(): string[];
  getExtraDataController(): XmlStreamController | null;
  createCommand(): any;
  get videoFilePath(): string;

  // 事件类型定义
  on(event: "videoFileCreated", listener: (data: VideoFileCreatedPayload) => void): this;
  on(event: "videoFileCompleted", listener: (data: VideoFileCompletedPayload) => void): this;
  on(event: "xmlFileCompleted", listener: (data: XmlFileCompletedPayload) => void): this;
  on(event: "DebugLog", listener: (data: { type: string; text: string }) => void): this;
  on(event: "progress", listener: (info: any) => void): this;
  on(event: string, listener: (...args: any[]) => void): this;

  emit(event: "videoFileCreated", data: VideoFileCreatedPayload): boolean;
  emit(event: "videoFileCompleted", data: VideoFileCompletedPayload): boolean;
  emit(event: "xmlFileCompleted", data: XmlFileCompletedPayload): boolean;
  emit(event: "DebugLog", data: { type: string; text: string }): boolean;
  emit(event: "progress", info: any): boolean;
  emit(event: string, ...args: any[]): boolean;
}

/**
 * FFMPEG录制器特定选项
 */
export interface FFMPEGRecorderOptions extends BaseRecorderOptions {
  outputOptions: string[];
}

/**
 * Mesio录制器特定选项
 */
export interface MesioRecorderOptions extends BaseRecorderOptions {
  outputOptions?: string[];
}

/**
 * Bililive录制器特定选项
 */
export interface BililiveRecorderOptions extends BaseRecorderOptions {
  outputOptions?: string[];
}
