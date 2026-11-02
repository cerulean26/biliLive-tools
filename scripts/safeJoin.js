import path from "node:path";

/**
 * 把压缩包内的相对路径解析到 `root` 之下，越界则抛错。
 *
 * 压缩包里的文件名完全由打包方决定，`../../x` 或绝对路径会让写入落到目标目录之外
 * （zip-slip）。用 `path.relative` 判断而不是字符串前缀：Windows 大小写不敏感，
 * 前缀比较会把 `DEST` / `dest` 误判为不同目录。
 *
 * 单独成文件是为了能被直接 import 验证 —— `install-bin.js` 末尾会执行下载，
 * 不能作为被 import 的模块。
 */
export function safeJoin(root, filename) {
  const base = path.resolve(root);
  const target = path.resolve(base, filename);
  const rel = path.relative(base, target);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`压缩包内路径越界，已中止解压：${filename}`);
  }
  return target;
}
