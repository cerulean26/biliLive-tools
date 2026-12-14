import { defineConfig } from "vitest/config";

// `packages/*` 下每个目录是一个独立测试项目，各自读取本目录的 vitest.config.ts
// （app 需要 jsdom + vue 插件 + @renderer alias，shared 需要 setupFiles/globalSetup，
// liveManager 需要 globals），因此必须在 projects 层声明，无法合并成一份根配置。
//
// 迁移自根目录的 `vitest.workspace.js`（`export default ["packages/*"]`）：那是 vitest 3.x
// 及更早的入口，vitest 4 起不再读取该文件。留着不会报错，只会静默退化成「以仓库根为 root
// 的单项目模式」—— 各包配置不加载，且会扫到 `.workbuddy` 下的一次性用例（实测 33 个）。
//
// 副作用：仓库根的 `scripts/install-models.test.js` 不再被收集（它不属于任何 project）。
// 这与原 workspace 语义一致，不是新增的排除。
export default defineConfig({
  test: {
    projects: ["packages/*"],
  },
});
