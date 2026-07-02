// Shared handle-extraction/validation logic used by both the website-scrape
// path (discoverInstagramHandle in discover/route.ts) and the SerpAPI
// fallback (findInstagramHandleViaSerpApi in serpapi.ts) — kept in one place
// so the two paths can't silently drift apart.

// Generic Instagram paths that show up in nav/share widgets, post links, or
// reel links — not actual account handles.
const NON_HANDLE_PATHS = new Set(['explore', 'accounts', 'p', 'reel', 'reels', 'stories', 'direct'])

export function parseInstagramHandleFromUrl(url: string | undefined): string | null {
  if (!url) return null

  const match = url.match(/https?:\/\/(?:www\.)?instagram\.com\/([a-zA-Z0-9._]+)/i)
  if (!match) return null

  const handle = match[1].replace(/\/$/, '')
  if (handle.length === 0 || NON_HANDLE_PATHS.has(handle.toLowerCase())) return null

  return handle
}
