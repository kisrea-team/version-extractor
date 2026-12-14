// HTML 正文清洗（纯 Node.js 进程内实现：Defuddle + linkedom）
//
// 替代原先的 Python Trafilatura 子进程调用：零跨进程冷启动、零临时文件 I/O，
// 单页清洗耗时从数百毫秒降至毫秒级，保留更新日志常用的标题/列表/代码块/表格结构。
import { parseHTML } from 'linkedom';
import { Defuddle } from 'defuddle/node';

export async function cleanHtmlToMarkdown(
  html: string,
  opts: { precision?: boolean; recall?: boolean; url?: string } = {}
): Promise<string | null> {
  if (!html || !html.trim()) return null;
  try {
    const { document } = parseHTML(html);
    const res = await Defuddle(document as unknown as Document, opts.url, {
      markdown: true,
      useAsync: false, // 禁止第三方 API 回退，SPA 渲染由上层 Playwright L2 负责
      ...(opts.recall ? { removeHiddenElements: false, removeSmallImages: false } : {}),
    });
    const out = (res?.content || '').trim();
    return out || null;
  } catch {
    return null;
  }
}

// 兼容保留原导出名，供 changelog / llm 等现有调用方无缝复用
export async function cleanWithTrafilatura(
  html: string,
  opts: { precision?: boolean; recall?: boolean; url?: string } = {}
): Promise<string | null> {
  return cleanHtmlToMarkdown(html, opts);
}
