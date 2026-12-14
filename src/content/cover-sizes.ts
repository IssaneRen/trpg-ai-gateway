import { imageSizeFromFile } from "image-size/fromFile";
import { join } from "node:path";
import type { CoverSize } from "./content-types.js";

export function validSize(value: unknown): CoverSize | null {
  const size = value as CoverSize | undefined;
  return size && [size.width, size.height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 100000)
    ? { width: size.width, height: size.height } : null;
}

// 只读本站图片目录。外部 URL 使用编辑器测量的尺寸或裁剪参数，网关不请求外站。
export async function measureCover(src: string, previous: unknown, blogRoot: string, uploadRoot: string, uploadBase: string) {
  const path = src.split(/[?#]/, 1)[0];
  const base = uploadBase.replace(/\/+$/, "") + "/";
  const local = path.startsWith("/blog/images/") ? [join(blogRoot, "images"), path.slice(13)]
    : path.startsWith(base) ? [uploadRoot, path.slice(base.length)] : null;
  if (local) {
    if (!/\.(png|jpe?g|gif|webp|avif)$/i.test(local[1]) ||
        local[1].split("/").some(part => !/^[\w.-]+$/.test(part) || part === ".." || part === ".")) return null;
    try {
      const { width, height, orientation } = await imageSizeFromFile(join(...local));
      return validSize(orientation && orientation >= 5 ? { width: height, height: width } : { width, height });
    } catch { return null; }
  }
  const url = URL.canParse(src) ? new URL(src) : null;
  if (url?.searchParams.get("fit") === "crop") {
    const size = validSize({ width: Number(url.searchParams.get("w")), height: Number(url.searchParams.get("h")) });
    if (size) return size;
  }
  return validSize(previous);
}
