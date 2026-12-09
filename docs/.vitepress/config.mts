import { defineConfig } from "vitepress";
import type { DefaultTheme } from "vitepress/theme";
import llmstxt from "vitepress-plugin-llms";

const flattenSidebarForLlm = (
  sidebar: DefaultTheme.Sidebar | undefined,
): DefaultTheme.Sidebar | undefined => {
  if (!sidebar) return sidebar;

  const flattenItems = (items: DefaultTheme.SidebarItem[]): DefaultTheme.SidebarItem[] =>
    items.flatMap((item) => [
      ...(item.link ? [{ text: item.text, link: item.link }] : []),
      ...(item.items ? flattenItems(item.items) : []),
    ]);

  const flattenSections = (sections: DefaultTheme.SidebarItem[]): DefaultTheme.SidebarItem[] =>
    sections.map((section) => ({
      ...section,
      items: flattenItems(section.items ?? []),
    }));

  if (Array.isArray(sidebar)) return flattenSections(sidebar);

  return Object.fromEntries(
    Object.entries(sidebar).map(([path, items]) => [
      path,
      Array.isArray(items) ? flattenSections(items) : items,
    ]),
  );
};

// https://vitepress.dev/reference/site-config
export default defineConfig({
  base: "/biliLive-tools/",
  vite: {
    plugins: [
      llmstxt({
        domain: "https://cerulean26.github.io",
        sidebar: flattenSidebarForLlm,
      }),
    ],
  },
  title: "biliLive-tools",
  description: "biliLive-tools,一站式直播录制与处理工具,xml弹幕处理,斗鱼,虎牙,B站,抖音,录播姬",
  lastUpdated: true,
  ignoreDeadLinks: true,
  lang: "zh-CN",
  head: [["link", { rel: "icon", href: "/biliLive-tools/logo.png" }]],
  themeConfig: {
    logo: "/logo.png",
    // https://vitepress.dev/reference/default-theme-config
    nav: [
      { text: "首页", link: "/" },
      { text: "指南", link: "/guide/introduction" },
      { text: "功能", link: "/features/live-record" },
      { text: "API", link: "/api/base" },
    ],

    sidebar: {
      "/api/": [
        {
          text: "API",
          items: [
            { text: "基础", link: "/api/base" },
            { text: "直播录制", link: "/api/recorder" },
            { text: "录制历史", link: "/api/record-history" },
            { text: "文件同步", link: "/api/sync" },
            { text: "用户管理", link: "/api/user" },
            { text: "视频解析", link: "/api/video" },
            // { text: "任务", link: "/api/task" },
            // { text: "预设", link: "/api/preset" },
            { text: "配置", link: "/api/config" },
          ],
        },
      ],
      "/": [
        {
          text: "指南",
          items: [
            { text: "介绍", link: "/guide/introduction" },
            { text: "安装", link: "/guide/installation" },
          ],
        },
        {
          text: "功能",
          items: [
            {
              text: "直播录制",
              link: "/features/live-record",

              items: [
                { text: "B站", link: "/features/recorder/bilibili" },
                { text: "斗鱼", link: "/features/recorder/douyu" },
                { text: "虎牙", link: "/features/recorder/huya" },
                { text: "抖音", link: "/features/recorder/douyin" },
                { text: "小红书", link: "/features/recorder/xhs" },
                { text: "TikTok", link: "/features/recorder/tiktok" },
              ],
            },
            { text: "Webhook", link: "/features/webhook" },
            { text: "FFmpeg配置", link: "/features/ffmpeg" },
            { text: "B站上传", link: "/features/bilibili-upload" },
            { text: "XML弹幕转换", link: "/features/danmaku-convert" },
            { text: "排障与调试", link: "/features/debug" },
            { text: "视频切片", link: "/features/video-clip" },
            { text: "文件同步", link: "/features/file-sync" },
            { text: "虚拟录制", link: "/features/virtual-record" },
            { text: "通知", link: "/features/notification" },
            { text: "视频解析与下载", link: "/api/download" },
            { text: "AI功能", link: "/features/ai" },
            { text: "事件订阅", link: "/features/external-event" },
          ],
        },
        {
          text: "抖音专题",
          items: [
            { text: "用户徽章与等级", link: "/features/douyin/badges" },
            { text: "PK 分数", link: "/features/douyin/pk" },
            { text: "礼物图片", link: "/features/douyin/gift-images" },
            { text: "在线人数", link: "/features/douyin/room-info" },
            { text: "贡献榜", link: "/features/douyin/rank" },
            { text: "原始报文转储", link: "/features/douyin/debug" },
          ],
        },
        {
          text: "常见问题",
          items: [{ text: "FAQ", link: "/faq" }],
        },
        {
          text: "开发",
          items: [
            { text: "开发指南", link: "/development/guide" },
            { text: "贡献指南", link: "/development/contributing" },
          ],
        },
      ],
    },
    outline: 2,

    socialLinks: [{ icon: "github", link: "https://github.com/renmu123/biliLive-tools" }],

    footer: {
      message: "Released under the GPLv3 License.",
      copyright: "Copyright © 2024-present renmu123",
    },

    search: {
      provider: "local",
    },
  },
});
