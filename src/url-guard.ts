// URL 安全校验与 SSRF 防护（无副作用，供 server 与测试共用）
export function isBlockedHostname(hostname: string): boolean {
  let host = hostname.toLowerCase().replace(/[\[\]]/g, '').trim();
  if (!host) return true;
  if (host.startsWith('::ffff:')) host = host.slice(7);
  if (
    host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
    host === '0.0.0.0' || host === '::' || host === '::1' ||
    host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')
  ) return true;
  // Block pure integer / hex / octal IP representations (e.g. 2130706433, 0x7f000001, 0177.0.0.1)
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  const parts = host.split('.');
  if (parts.length === 4 && parts.every((p) => /^(?:0x[0-9a-f]+|\d+)$/i.test(p))) {
    if (parts.some((p) => p.length > 1 && p.startsWith('0'))) return true;
    const octets = parts.map(Number);
    if (octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      const [a, b] = octets;
      return a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
    }
  }
  return false;
}

export function validateTargetUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || isBlockedHostname(parsed.hostname)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}
