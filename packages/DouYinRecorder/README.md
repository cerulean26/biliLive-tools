# Intro

原项目：https://github.com/WhiteMinds/DouYinRecorder

这是 [biliLive-tools](https://github.com/renmu123/biliLive-tools) 的一个平台插件，为其支持了抖音平台录制

# 安装

`npm i @bililive-tools/douyin-recorder @bililive-tools/manager`

# 使用

```ts
import { createRecorderManager } from "@bililive-tools/manager";
import { provider } from "@bililive-tools/douyin-recorder";

const manager = createRecorderManager({ providers: [provider] });
manager.addRecorder({
  providerId: provider.id,
  channelId: "203641303310",
  quality: "origin",
  streamPriorities: [],
  sourcePriorities: [],
});

// 录制前请设置好ffmepg的环境变量，或手动指定，具体见`@bililive-tools/manager`文档
manager.startCheckLoop();
```

## 独立订阅弹幕

可以在未录制时订阅正在直播的抖音房间。每次订阅使用独立连接，不受录制弹幕设置影响；结束订阅时调用返回的函数。

```ts
import { createRecorderManager } from "@bililive-tools/manager";
import { provider } from "@bililive-tools/douyin-recorder";

const manager = createRecorderManager({ providers: [provider] });
const recorder = manager.addRecorder({
  providerId: provider.id,
  channelId: "203641303310",
  quality: "origin",
  streamPriorities: [],
  sourcePriorities: [],
  disableAutoCheck: true,
});

if (!recorder.subscribeComments) throw new Error("此录制器不支持独立订阅弹幕");
const unsubscribe = await recorder.subscribeComments((message) => {
  console.log(message.type, message);
});

unsubscribe();
```

## 参数

```ts
interface Options {
  channelId: string; // 直播间ID，具体解析见文档，也可自行解析
  quality: string; // 见画质参数
  qualityRetry?: number; // 画质匹配重试次数, -1为强制匹配画质，0为自动配置，正整数为最大匹配次数
  streamPriorities: []; // 废弃
  sourcePriorities: []; // 废弃
  formatPriorities?: string[]; // 支持，`flv`和`hls` 参数，默认为['flv','hls']
  disableAutoCheck?: boolean; // 为 true 时 manager 将跳过自动检查
  segment?: number | string; // 分段参数，单位分钟，如果以"B","KB","MB","GB"结尾，会尝试使用文件大小分段，仅推荐在使用mesio录制引擎时使用
  disableProvideCommentsWhenRecording?: boolean; // 禁用弹幕录制
  saveGiftDanma?: boolean; // 保存礼物弹幕
  saveGiftIcon?: boolean; // 保存礼物图标地址（写入 XML 的 gi 表，供预览显示图标），默认 true
  saveGiftAvatar?: boolean; // 保存送礼用户头像地址（写入 gift 的 a 属性），默认 true
  saveCover?: boolean; // 保存封面
  videoFormat?: "auto"; // 视频格式： "auto", "ts", "mkv" ，auto模式下, 分段使用 "ts"，不分段使用 "mp4"
  useServerTimestamp?: boolean; // 控制弹幕是否使用服务端时间戳，默认为true
  doubleScreen?: boolean; // 是否使用双屏直播流，开启后如果是双屏直播，那么就使用拼接的流，默认为true
  recorderType?: "auto" | "ffmpeg" | "mesio" | "bililive"; // 底层录制器，使用mesio和bililive时videoFormat参数无效
  auth?: string; // 传递cookie
  uid?: string; // 参数为 sec_user_uid 参数
  api?: "web" | "webHTML" | "mobile" | "userHTML" | "balance" | "random"; // 取流接口，默认使用web，具体区别见文档
  useDistributionProbe?: boolean; // 取流前用 distribution 轻量探测在播状态，默认开启；与取流接口正交
  titleKeywords?: string; // 禁止录制的标题关键字，英文逗号分开多个
  debugLevel?: `verbose` | "basic"; // verbose参数时，录制器会输出更加详细的log
}
```

## 画质

遗漏了部分画质，有了解的可以提PR

| 画质                   | 值          |
| ---------------------- | ----------- |
| 原画                   | origin      |
| 蓝光                   | uhd         |
| 超清                   | hd          |
| 高清                   | sd          |
| 标清                   | ld          |
| 音频流                 | ao          |
| 真原画(音频流中获取的) | real_origin |

## 直播间ID解析

解析出真实直播间ID

```ts
import { provider } from "@bililive-tools/douyin-recorder";

const url = "https://live.douyin.com/203641303310";
// 同样支持解析 https://v.douyin.com/DpfoBLAXoHM/, https://www.douyin.com/user/MS4wLjABAAAAE2ebAEBniL_0rF0vIDV4vCpdcH5RxpYBovopAURblNs
const { id } = await provider.resolveChannelInfoFromURL(url);
```

## 不同请求接口的区别

`mobile` 及 `userHTML` 必须传入 `uid` 参数

| 描述             | 备注                                                                             |
| ---------------- | -------------------------------------------------------------------------------- |
| web直播间接口    | 效果不错                                                                         |
| mobile直播间接口 | 不易风控，无验证码，海外IP可能无法使用，不会应用Cookie                           |
| 直播间web解析    | 易风控，有验证码，单个接口1M流量                                                 |
| 用户web解析      | 不易风控，海外IP无法使用，单个接口1M流量                                         |
| 分发接口(轻量)   | 只做在播探测，需数字uid（添加直播间时自动获取并保存）；探测到在播后仍走 web 取流 |
| 负载均衡         | 使用负载均衡算法来分摊防止风控                                                   |
| 随机             | 从几个接口里挑一个                                                               |

## 调试

### PK 原始消息落盘

抖音的 PK 消息**不含昵称**（昵称要靠 `linkMicBattle` / `linkMicBattleFinish` 的 `userInfos` 补齐，
或按 uid 反查接口），排查「某 uid 全程显示为 uid」这类问题时需要原始报文。

开启后，每条 PK 原始消息会按行写入 JSONL，与视频同目录：

```
<视频文件名>_pk_raw.jsonl
```

每行形如 `{"tag":"linkMic","at":<毫秒时间戳>,"payload":{…}}`；`tag` 为
`linkMic` / `linkMicBattle` / `linkMicBattleFinish`，便于用 `grep` / `jq` 过滤。

**默认关闭** —— 该文件是排查用的临时产物（单场约 160 KB，与 XML 同量级），
关闭时不会创建任何文件。需要时设环境变量后启动：

| shell      | 命令                                   |
| ---------- | -------------------------------------- |
| PowerShell | `$env:BILILIVE_TOOLS_PK_RAW_LOG = "1"` |
| cmd        | `set BILILIVE_TOOLS_PK_RAW_LOG=1`      |
| bash       | `export BILILIVE_TOOLS_PK_RAW_LOG=1`   |

环境变量在**每次创建写入器时读取**，因此同一进程内改动对后续录制会话生效。

# 协议

与原项目保存一致为 LGPL
