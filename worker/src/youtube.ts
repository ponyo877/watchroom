import type { Store } from "./store";

const API = "https://www.googleapis.com/youtube/v3";
const SEARCH_TTL_SEC = 60 * 60;
const VIDEO_TTL_SEC = 24 * 60 * 60;
const TIMEOUT_MS = 30_000;

export type Video = {
  video_id: string;
  title: string;
  description?: string;
  thumbnail: string;
  channel_title: string;
  published_at: string;
  duration?: string;
};
export type SearchResult = { items: Video[]; next_page_token?: string };

type Snippet = {
  title: string;
  description: string;
  channelTitle: string;
  publishedAt: string;
  thumbnails?: { medium?: { url: string }; default?: { url: string } };
};
type SearchResponse = { items?: { id: { videoId: string }; snippet: Snippet }[]; nextPageToken?: string };
type VideosResponse = { items?: { id: string; snippet: Snippet; contentDetails: { duration: string } }[] };

const toVideo = (id: string, s: Snippet, duration?: string): Video => ({
  video_id: id,
  title: s.title,
  ...(s.description && { description: s.description }),
  thumbnail: s.thumbnails?.medium?.url ?? s.thumbnails?.default?.url ?? "",
  channel_title: s.channelTitle,
  published_at: s.publishedAt,
  ...(duration && { duration }),
});

export class YouTube {
  constructor(
    private readonly apiKey: string,
    private readonly store: DurableObjectStub<Store>,
  ) {}

  private async get<T>(path: string, params: Record<string, string>): Promise<T> {
    const url = `${API}/${path}?${new URLSearchParams({ ...params, key: this.apiKey })}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) {
      const reason = (await res.text()).match(/"reason":\s*"([^"]+)"/)?.[1] ?? "";
      throw new Error(`googleapi: Error ${res.status}: ${reason}`);
    }
    return res.json<T>();
  }

  /** クオータ切れなどで失敗したときは、空の結果を返す（キャッシュはしない） */
  async search(query: string, maxResults: number, pageToken: string): Promise<SearchResult> {
    const key = `search:${query}:${maxResults}:${pageToken}`;
    const cached = await this.store.getCache(key);
    if (cached) return JSON.parse(cached) as SearchResult;
    let result: SearchResult;
    try {
      const found = await this.get<SearchResponse>("search", {
        part: "id,snippet",
        q: query,
        type: "video",
        maxResults: String(maxResults),
        order: "relevance",
        ...(pageToken && { pageToken }),
      });
      const items = found.items ?? [];
      const durations = new Map<string, string>();
      if (items.length) {
        try {
          const videos = await this.get<VideosResponse>("videos", { part: "contentDetails", id: items.map((x) => x.id.videoId).join(",") });
          for (const v of videos.items ?? []) durations.set(v.id, v.contentDetails.duration);
        } catch (e) {
          console.warn(JSON.stringify({ event: "youtube_durations_failed", error: String(e) }));
        }
      }
      result = {
        items: items.map((x) => toVideo(x.id.videoId, x.snippet, durations.get(x.id.videoId))),
        ...(found.nextPageToken && { next_page_token: found.nextPageToken }),
      };
    } catch (e) {
      console.error(JSON.stringify({ event: "youtube_search_failed", error: String(e) }));
      return { items: [] };
    }
    await this.store.setCache(key, JSON.stringify(result), SEARCH_TTL_SEC);
    return result;
  }

  async video(id: string): Promise<Video> {
    const key = `video:${id}`;
    const cached = await this.store.getCache(key);
    if (cached) return JSON.parse(cached) as Video;
    const res = await this.get<VideosResponse>("videos", { part: "snippet,contentDetails", id }).catch((e: Error) => {
      throw new Error(`failed to get video: ${e.message}`);
    });
    const item = res.items?.[0];
    if (!item) throw new Error(`video not found: ${id}`);
    const video = toVideo(item.id, item.snippet, item.contentDetails.duration);
    await this.store.setCache(key, JSON.stringify(video), VIDEO_TTL_SEC);
    return video;
  }
}
