// import { fileURLToPath } from "node:url";
import fs from "fs-extra";
import path from "node:path";
import download from "download";
import { SingleBar } from "cli-progress";
import JSZip from "jszip";

import { safeJoin } from "./safeJoin.js";
import { PROXY_CANDIDATES, joinProxyUrl, rankProxies } from "./proxySpeedtest.js";

// GitHub 加速代理，默认不用。
//
// 这里下载的是**会随应用分发的可执行文件**，而且全程没有 hash / 签名校验：
// 走第三方中转等于把「最终跑在用户机器上的二进制」交给一个不相干的服务器，
// 它能读、也能改。因此默认直连（与上游一致），需要加速时显式开启：
//
//   BILILIVE_TOOLS_GITHUB_PROXY=https://v4.gh-proxy.org/ pnpm run install:bin   固定一个
//   BILILIVE_TOOLS_GITHUB_PROXY=auto pnpm run install:bin                       现测候选，选最快的
//
// `auto` 会并发探测 proxySpeedtest.js 里的全部候选（各取前 4 MB），按实测速率取前两名
// 依次尝试。测速本身只读不写，但同样会连到这些第三方服务器。
const PROXY_SETTING = process.env.BILILIVE_TOOLS_GITHUB_PROXY ?? "";
const AUTO_PROXY = PROXY_SETTING === "auto";

// 下载时按这个顺序尝试，最后一项 "" 是直连兜底
let proxyChain = PROXY_SETTING && !AUTO_PROXY ? [PROXY_SETTING] : [];

// got@8 的 socket 超时是**空闲**超时（有数据流动就重新计时），不是总时长 ——
// 正好用来识别「连上了但卡住」：实测代理会出现 376 KB/s 甚至完全停滞的情况。
const STALL_TIMEOUT_MS = 30000;
const CONNECT_TIMEOUT_MS = 15000;

async function unzip(zipFile, destination) {
  const zip = new JSZip();
  const data = await zip.loadAsync(fs.readFileSync(zipFile));
  await Promise.all(
    Object.keys(data.files).map(async (filename) => {
      const file = data.files[filename];
      if (!file.dir) {
        const content = await file.async("nodebuffer");
        // 先校验再落盘：即使包内混入越界条目，也不会写出任何东西
        const filePath = safeJoin(destination, filename);
        fs.ensureDirSync(path.dirname(filePath));
        fs.writeFileSync(filePath, content);
        if (process.platform === "linux" || process.platform === "darwin") {
          fs.chmodSync(filePath, 0o755);
        }
      }
    }),
  );
  console.log("解压成功");
}

async function downloadFile(url, desc, options = {}) {
  const downloader = download(url, desc, {
    timeout: { socket: STALL_TIMEOUT_MS, connect: CONNECT_TIMEOUT_MS },
    ...options,
  });
  const progressBar = new SingleBar({
    format: "下载进度 |{bar}| {percentage}% | ETA: {eta}s",
    barCompleteChar: "\u2588",
    barIncompleteChar: "\u2591",
    hideCursor: true,
  });
  progressBar.start(100, 0);

  downloader.on("downloadProgress", (progress) => {
    progressBar.update(progress.percent * 100);
  });
  // 只挂个空监听：真正的失败由下面的 await 抛出，这里是为了避免 stream 的
  // 'error' 事件因为没有监听器而变成未捕获异常
  downloader.on("error", () => {});

  try {
    await downloader;
    console.log("\n下载成功");
  } finally {
    progressBar.stop();
  }
}

/**
 * 按 proxyChain 依次尝试，任何一源失败（含停滞超时）就换下一个，最后直连兜底。
 *
 * 第一个参数是**未加代理的原始 URL**：加前缀这件事只在这里做，避免各处各拼一遍。
 */
async function downloadWithFallback(rawUrl, desc, options = {}) {
  const chain = [...new Set([...proxyChain, ""])];
  const name = path.basename(new URL(rawUrl).pathname);
  const showSource = chain.length > 1;
  let lastError;

  for (const [index, proxy] of chain.entries()) {
    const label = proxy || "直连";
    const where = showSource ? `（${index + 1}/${chain.length}：${label}）` : "";
    console.log(`\n[install-bin] ${name}${where}`);
    try {
      await downloadFile(joinProxyUrl(proxy, rawUrl), desc, options);
      return;
    } catch (err) {
      lastError = err;
      const hasNext = index < chain.length - 1;
      console.warn(
        `[install-bin] ${label} 下载 ${name} 失败：${err?.message ?? err}` +
          (hasNext ? "，换下一个源重试" : ""),
      );
    }
  }

  throw lastError;
}

/**
 * 并发测速全部候选，取前两名作为尝试顺序。
 *
 * 只留两个：尾部风险靠「换源重试」兜，排第三第四的候选平均要等到一次超时才轮到，
 * 不如直接回直连。
 */
async function chooseProxyBySpeed(probeUrl) {
  console.log(`[install-bin] 正在测速选择代理（${PROXY_CANDIDATES.length} 个候选，各取前 4 MB）…`);
  const { ranked, failed } = await rankProxies(probeUrl);

  for (const item of ranked) {
    console.log(
      `[install-bin]   ${(item.bytesPerSecond / 1024 / 1024).toFixed(2)} MB/s  ${item.proxy}`,
    );
  }
  for (const item of failed) {
    console.warn(`[install-bin]   不可用        ${item.proxy}（${item.error}）`);
  }

  if (ranked.length === 0) {
    console.warn("[install-bin] 没有可用代理，改为直连");
    proxyChain = [];
    return;
  }

  proxyChain = ranked.slice(0, 2).map((item) => item.proxy);
  console.log(`[install-bin] 选用：${proxyChain.join(" → ")}（失败时回退到下一个，最后直连）`);
}

/**
 * 下载 mesio 工具
 */
async function downloadMesio() {
  // https://github.com/hua0512/rust-srec
  const version = "mesio-v0.5.0";
  const mesioAssets = {
    "win32-x64": "mesio-x86_64-pc-windows-msvc.exe",
    "darwin-arm64": "mesio-aarch64-apple-darwin",
    "darwin-x64": "mesio-x86_64-apple-darwin",
    "linux-arm64": "mesio-aarch64-unknown-linux-musl",
    "linux-x64": "mesio-x86_64-unknown-linux-musl",
  };
  const target = `${process.platform}-${process.arch}`;
  const assetName = mesioAssets[target];

  if (!assetName) {
    throw new Error(`mesio ${version} 暂不支持平台: ${target}`);
  }

  const mesioUrl = `https://github.com/hua0512/rust-srec/releases/download/${version}/${assetName}`;
  await downloadWithFallback(mesioUrl, "packages/app/resources/bin", {
    filename: process.platform === "win32" ? "mesio.exe" : "mesio",
  });
  // 添加执行权限
  if (process.platform === "linux" || process.platform === "darwin") {
    fs.chmodSync("packages/app/resources/bin/mesio", 0o755);
  }
}

/**
 * 下载 BililiveRecorder 工具
 */
async function downloadBililiveRecorder() {
  // https://github.com/renmu123/BililiveRecorder/releases
  const platforms = {
    win32: "win",
    darwin: "osx",
  };
  const platform = platforms[process.platform] ?? process.platform;
  const arch = process.arch;
  const filename = `BililiveRecorder-CLI-${platform}-${arch}.zip`;
  const url = `https://github.com/renmu123/BililiveRecorder/releases/download/v3.4.0/${filename}`;

  await downloadWithFallback(url, ".");
  await unzip(filename, "packages/app/resources/bin");

  // 添加执行权限
  if (process.platform === "linux" || process.platform === "darwin") {
    fs.chmodSync("packages/app/resources/bin/BililiveRecorder.Cli", 0o755);
  }
}

/**
 * 下载 audiowaveform 工具
 */
async function downloadAudioWaveform() {
  const version = "1.10.2";
  // https://github.com/bbc/audiowaveform
  const platforms = {
    win32: "win64",
    darwin: "macos",
    linux: "linux",
  };
  const archs = {
    x64: "amd64",
    arm64: "arm64",
  };
  const platform = platforms[process.platform] ?? process.platform;
  const arch = archs[process.arch] ?? process.arch;
  const baseUrl = `https://github.com/bbc/audiowaveform/releases/download/${version}`;

  if (platform === "win64") {
    const filename = `audiowaveform-${version}-${platform}.zip`;
    await downloadWithFallback(`${baseUrl}/${filename}`, ".");
    await unzip(filename, "packages/app/resources/bin");
  } else if (platform === "macos") {
    console.error("macOS 平台暂不支持 audiowaveform 下载，请手动安装");
    return;
  } else if (platform === "linux") {
    console.warn("下载的是debian12版本");
    const filename = `audiowaveform_${version}-1-12_${arch}`;
    await downloadWithFallback(`${baseUrl}/${filename}.deb`, "packages/app/resources/bin", {
      filename: "audiowaveform.deb",
    });
    fs.chmodSync("packages/app/resources/bin/audiowaveform.deb", 0o755);
  }
}

/**
 * 下载 DanmakuFactory 工具
 */
async function downloadDanmakuFactory() {
  // https://github.com/renmu123/DanmakuFactory

  let arch = process.arch;
  if (process.platform === "linux" || process.platform === "darwin") {
    if (arch === "x64") {
      arch = "x86_64";
    }
  }

  const platforms = {
    win32: "windows",
    darwin: "macosx",
  };
  const platform = platforms[process.platform] ?? process.platform;
  const filename = `DanmakuFactory-${platform}-${arch}-CLI.zip`;
  const url = `https://github.com/renmu123/DanmakuFactory/releases/download/v2.1.2/${filename}`;

  await downloadWithFallback(url, ".");
  await unzip(filename, "packages/app/resources/bin");

  // 添加执行权限
  if (process.platform === "linux") {
    fs.chmodSync("packages/app/resources/bin/DanmakuFactory", 0o755);
  }
}

/**
 * 基础二进制包的地址：体积最大（约 91 MB，占总量六成），测速也拿它当探针
 */
function baseBinaryUrl() {
  const filename = `${process.platform}-${process.arch}-2.5.0.zip`;
  return `https://github.com/renmu123/biliLive-tools/releases/download/0.2.1/${filename}`;
}

/**
 * 下载基础二进制文件
 */
async function downloadBaseBinary() {
  const downloadUrl = baseBinaryUrl();
  await downloadWithFallback(downloadUrl, ".");
  await unzip(path.basename(new URL(downloadUrl).pathname), "packages/app/resources");
}

async function downloadBin() {
  // 用了代理就要说出来：这是安全相关行为，不该静默发生
  if (AUTO_PROXY) {
    await chooseProxyBySpeed(baseBinaryUrl());
  }

  if (proxyChain.length > 0) {
    console.warn(`[install-bin] 正在经第三方代理下载：${proxyChain[0]}`);
    console.warn(
      "[install-bin] 代理可读取并篡改下载内容，本脚本不做 hash 校验；仅在信任该代理时使用",
    );
  }

  await downloadBaseBinary();
  await downloadMesio();
  await downloadBililiveRecorder();
  await downloadAudioWaveform();
  await downloadDanmakuFactory();
}

downloadBin();
