// import { fileURLToPath } from "node:url";
import fs from "fs-extra";
import path from "node:path";
import download from "download";
import { SingleBar } from "cli-progress";
import JSZip from "jszip";

import { safeJoin } from "./safeJoin.js";

// GitHub 加速代理，默认不用。
//
// 这里下载的是**会随应用分发的可执行文件**，而且全程没有 hash / 签名校验：
// 走第三方中转等于把「最终跑在用户机器上的二进制」交给一个不相干的服务器，
// 它能读、也能改。因此默认直连（与上游一致），需要加速时显式开启：
//
//   BILILIVE_TOOLS_GITHUB_PROXY=https://v6.gh-proxy.org/ pnpm run install:bin
const GITHUB_PROXY = process.env.BILILIVE_TOOLS_GITHUB_PROXY ?? "";

function proxyUrl(url) {
  if (!GITHUB_PROXY) return url;
  return GITHUB_PROXY + url;
}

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
  const downloader = download(url, desc, options);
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
  downloader.on("error", (err) => {
    console.error(err);
  });
  downloader.on("end", () => {
    console.log("\n下载成功");
  });
  await downloader;
  progressBar.stop();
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

  const mesioUrl = proxyUrl(
    `https://github.com/hua0512/rust-srec/releases/download/${version}/${assetName}`,
  );
  await downloadFile(mesioUrl, "packages/app/resources/bin", {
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
  let url = proxyUrl(
    `https://github.com/renmu123/BililiveRecorder/releases/download/v3.4.0/${filename}`,
  );

  await downloadFile(url, ".");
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
  let audioWaveformUrl = "";

  if (platform === "win64") {
    const filename = `audiowaveform-${version}-${platform}.zip`;
    audioWaveformUrl = proxyUrl(`${baseUrl}/${filename}`);
    await downloadFile(audioWaveformUrl, ".");
    await unzip(filename, "packages/app/resources/bin");
  } else if (platform === "macos") {
    console.error("macOS 平台暂不支持 audiowaveform 下载，请手动安装");
    return;
  } else if (platform === "linux") {
    console.warn("下载的是debian12版本");
    const filename = `audiowaveform_${version}-1-12_${arch}`;
    audioWaveformUrl = proxyUrl(`${baseUrl}/${filename}.deb`);
    await downloadFile(audioWaveformUrl, "packages/app/resources/bin", {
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
  let url = proxyUrl(
    `https://github.com/renmu123/DanmakuFactory/releases/download/v2.1.2/${filename}`,
  );

  await downloadFile(url, ".");
  await unzip(filename, "packages/app/resources/bin");

  // 添加执行权限
  if (process.platform === "linux") {
    fs.chmodSync("packages/app/resources/bin/DanmakuFactory", 0o755);
  }
}

/**
 * 下载基础二进制文件
 */
async function downloadBaseBinary() {
  const filename = `${process.platform}-${process.arch}-2.5.0.zip`;
  const downloadUrl = proxyUrl(
    `https://github.com/renmu123/biliLive-tools/releases/download/0.2.1/${filename}`,
  );
  console.log(`下载 ${downloadUrl}`);

  await downloadFile(downloadUrl, ".");
  await unzip(filename, "packages/app/resources");
}

async function downloadBin() {
  // 用了代理就要说出来：这是安全相关行为，不该静默发生
  if (GITHUB_PROXY) {
    console.warn(`[install-bin] 正在经第三方代理下载：${GITHUB_PROXY}`);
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
