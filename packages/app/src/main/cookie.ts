import { BrowserWindow, session } from "electron";

import { checkDouyinCookie } from "@biliLive-tools/shared/utils/douyinCookieCheck.js";

import type { IpcMainInvokeEvent } from "electron";
import type { FetchLike } from "@biliLive-tools/shared/utils/douyinCookieCheck.js";

export const cookieHandlers = {
  "cookie:baidu": async (_event: IpcMainInvokeEvent) => {
    return new Promise((resolve, reject) => {
      const win = new BrowserWindow({
        width: 1200,
        height: 800,
        resizable: true,
        webPreferences: {
          webSecurity: false,
        },
      });
      win.loadURL("https://pan.baidu.com/disk/main", {
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36 Edg/115.0.1901.188",
      });

      win.on("closed", async () => {
        const cookies = await session.defaultSession.cookies.get({ domain: "pan.baidu.com" });
        if (cookies.length) {
          resolve(
            cookies
              .map((cookie) => {
                return `${cookie.name}=${cookie.value}`;
              })
              .join("; "),
          );
        } else {
          reject(new Error("cookie not found"));
        }
      });
    });
  },
  "cookie:xhs": async (_event: IpcMainInvokeEvent) => {
    return new Promise((resolve, reject) => {
      const win = new BrowserWindow({
        width: 1200,
        height: 800,
        resizable: true,
        webPreferences: {
          webSecurity: false,
        },
      });
      win.loadURL("https://www.xiaohongshu.com/", {
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36 Edg/115.0.1901.188",
      });

      win.on("closed", async () => {
        const cookies = await session.defaultSession.cookies.get({ domain: "www.xiaohongshu.com" });
        if (cookies.length) {
          resolve(
            cookies
              .map((cookie) => {
                return `${cookie.name}=${cookie.value}`;
              })
              .join("; "),
          );
        } else {
          reject(new Error("cookie not found"));
        }
      });
    });
  },
  "cookie:douyin": async (_event: IpcMainInvokeEvent) => {
    return new Promise((resolve, reject) => {
      const win = new BrowserWindow({
        width: 1200,
        height: 800,
        resizable: true,
        webPreferences: {
          webSecurity: false,
        },
      });
      win.loadURL("https://www.douyin.com/", {
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36 Edg/115.0.1901.188",
      });

      win.on("closed", async () => {
        const cookies = await session.defaultSession.cookies.get({ domain: ".douyin.com" });
        if (cookies.length) {
          resolve(
            cookies
              .map((cookie) => {
                return `${cookie.name}=${cookie.value}`;
              })
              .join("; "),
          );
        } else {
          reject(new Error("cookie not found"));
        }
      });
    });
  },
  /**
   * 实测 Cookie 当前是否仍处于登录态。
   * 用 `session.fetch` 而不是全局 fetch：它走 Chromium 网络栈，会遵循应用内的代理设置；
   * Node 的 undici fetch 默认不读 HTTPS_PROXY，走代理的用户会一律「探测失败」。
   */
  "cookie:douyinCheck": async (_event: IpcMainInvokeEvent, cookie: string) => {
    return checkDouyinCookie(cookie, {
      fetchImpl: session.defaultSession.fetch as unknown as FetchLike,
    });
  },
};
