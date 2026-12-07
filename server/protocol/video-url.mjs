// The video of a "Material" protocol step: a YouTube link, or a direct link to a video file. Anything else is refused, so the
// participant page never embeds an address nobody checked.

const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com', 'youtu.be']);
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const VIDEO_FILE = /\.(mp4|webm|ogv)$/i;

/**
 * @returns {{ kind: 'youtube', id: string } | { kind: 'file', url: string } | null} what the link is, or null when it is not a supported video.
 */
export function parseVideoUrl(raw) {
  if (typeof raw !== 'string') return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase();
  if (YOUTUBE_HOSTS.has(host)) {
    let id = null;
    if (host === 'youtu.be') id = url.pathname.slice(1).split('/')[0];
    else if (url.pathname === '/watch') id = url.searchParams.get('v');
    else {
      const m = url.pathname.match(/^\/(?:embed|shorts|live)\/([^/?]+)/);
      id = m ? m[1] : null;
    }
    return id && YOUTUBE_ID.test(id) ? { kind: 'youtube', id } : null;
  }
  return VIDEO_FILE.test(url.pathname) ? { kind: 'file', url: url.toString() } : null;
}
