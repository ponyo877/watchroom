import { HttpError, json, methodNotAllowed, readBody, success } from "./http";
import { createSkyWayToken } from "./skyway";
import type { Store } from "./store";
import { presignUpload } from "./upload";
import { YouTube } from "./youtube";

const REPORT_STATUSES = ["pending", "reviewed", "resolved"];
const rfc3339 = (sec: number) => new Date(sec * 1000).toISOString().replace(".000Z", "Z");

/** 以前の Go の API サーバ（cmd/api-server）と同じ経路と応答 */
export async function handleApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const store = env.STORE.getByName("main", { locationHint: "apac" });
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    throw new HttpError(400, "400 Bad Request");
  }
  const only = (method: string) => {
    if (request.method !== method) throw methodNotAllowed();
  };
  const after = (prefix: string) => (path.startsWith(prefix) ? path.slice(prefix.length) : null);

  if (path === "/api/auth/token") {
    only("POST");
    return createToken(request, env, store);
  }
  if (path === "/api/rooms") {
    if (request.method === "GET") return json({ rooms: await store.listRooms() });
    only("POST");
    const b = await readBody(request, { room_id: "string", name: "string", creator_id: "string", creator_name: "string", password: "string?" });
    const shortId = await store.createRoom(b.room_id, b.name, b.creator_id, b.creator_name, b.password);
    if (shortId === null) throw new HttpError(500, "Failed to create room");
    return json({ short_id: shortId });
  }
  const room = after("/api/rooms/");
  if (room !== null) return handleRoom(request, url, store, room.split("/"));

  const shortId = after("/api/r/");
  if (shortId !== null) {
    only("GET");
    const found = await store.resolveShortUrl(shortId);
    if (!found) throw new HttpError(404, "Short URL not found");
    return json({ has_password: found.has_password, room_id: found.room_id });
  }

  if (path === "/api/youtube/search") {
    only("GET");
    const q = url.searchParams.get("q");
    if (!q) throw new HttpError(400, "query parameter 'q' is required");
    const max = intBetween(url.searchParams.get("max_results"), 1, 50, 10);
    return json(await new YouTube(env.YOUTUBE_API_KEY, store).search(q, max, url.searchParams.get("page_token") ?? ""));
  }
  const videoId = after("/api/youtube/videos/");
  if (videoId !== null) {
    only("GET");
    try {
      return json(await new YouTube(env.YOUTUBE_API_KEY, store).video(videoId));
    } catch (e) {
      throw new HttpError(500, `Failed to get video: ${(e as Error).message}`);
    }
  }

  if (path === "/api/uploads/presign") {
    only("POST");
    const b = await readBody(request, { filename: "string", content_type: "string" });
    if (!b.filename || !b.content_type) throw new HttpError(400, "filename and content_type are required");
    return json(await presignUpload(env, b.filename));
  }
  if (path === "/api/reports") {
    only("POST");
    const reporter = request.headers.get("x-user-id");
    if (!reporter) throw new HttpError(400, "X-User-Id header is required");
    const b = await readBody(request, { room_id: "string", target_id: "string", message_text: "string", reason: "string" });
    return json({ id: await store.createReport({ ...b, reporter_id: reporter }) });
  }
  const checked = after("/api/bans/check/");
  if (checked !== null) {
    only("GET");
    const ban = await store.ban(checked);
    if (!ban) return json({ is_banned: false });
    return json({ is_banned: true, reason: ban.reason, ...(ban.expires_at !== null && { expires_at: rfc3339(ban.expires_at) }) });
  }
  if (path.startsWith("/api/admin/")) {
    await requireAdmin(request, env);
    return handleAdmin(request, store, path.slice("/api/admin/".length));
  }
  throw new HttpError(404, "404 page not found");
}

async function createToken(request: Request, env: Env, store: DurableObjectStub<Store>): Promise<Response> {
  const b = await readBody(request, { user_id: "string", room_name: "string?" });
  if (!b.user_id) throw new HttpError(400, "user_id is required");
  if (b.room_name) {
    const { member_count, max_members } = await store.memberInfo(b.room_name);
    if (member_count >= max_members) return json({ error: "room_full", message: "ルームが満員です" }, 403);
  }
  return json(await createSkyWayToken(env.SKYWAY_APP_ID, env.SKYWAY_SECRET_KEY, b.room_name));
}

async function handleRoom(request: Request, url: URL, store: DurableObjectStub<Store>, parts: string[]): Promise<Response> {
  const { method } = request;
  const only = (m: string) => {
    if (method !== m) throw methodNotAllowed();
  };
  const [id] = parts;
  const action = parts.slice(1).join("/");
  if (parts.length === 1) {
    only("DELETE");
    await store.deleteRoom(id);
    return success();
  }
  switch (action) {
    case "verify-password": {
      only("POST");
      const b = await readBody(request, { password: "string" });
      return json({ valid: await store.verifyPassword(id, b.password) });
    }
    case "password": {
      if (method === "PUT") {
        const b = await readBody(request, { old_password: "string?", new_password: "string" });
        if (!(await store.changePassword(id, b.old_password, b.new_password))) throw new HttpError(500, "Failed to change password");
        return success();
      }
      if (method === "DELETE") {
        const b = await readBody(request, { password: "string" });
        if (!(await store.deletePassword(id, b.password))) throw new HttpError(500, "Failed to delete password");
        return success();
      }
      return new Response(null);
    }
    case "current-video": {
      only("PUT");
      const b = await readBody(request, { video_id: "string", title: "string", thumbnail: "string" });
      await store.updateVideo(id, b.video_id, b.title, b.thumbnail);
      return success();
    }
    case "member-info":
      only("GET");
      return json(await store.memberInfo(id));
    case "messages": {
      if (method === "GET") {
        const rows = await store.messages(id, intBetween(url.searchParams.get("limit"), 1, 100, 50));
        return json({
          messages: rows.map((m) => ({
            id: "",
            message_id: m.message_id,
            sender_id: m.sender_id,
            sender_name: m.sender_name,
            ...(m.sender_icon_url !== null && { sender_icon_url: m.sender_icon_url }),
            text: m.text,
            timestamp: m.created_at,
          })),
        });
      }
      only("POST");
      const b = await readBody(request, { message_id: "string", sender_id: "string", sender_name: "string", sender_icon_url: "string?", text: "string" });
      await store.addMessage(id, b);
      return success();
    }
    case "member-count/increment":
      only("POST");
      await store.incrementMembers(id);
      return success();
    case "member-count/decrement":
      only("POST");
      if (!(await store.decrementMembers(id))) throw new HttpError(500, "Failed to decrement member count");
      return success();
    case "member-count/sync": {
      only("PUT");
      const b = await readBody(request, { actual_count: "int" });
      await store.syncMembers(id, b.actual_count);
      return success();
    }
    default:
      throw new HttpError(404, "Not found");
  }
}

async function handleAdmin(request: Request, store: DurableObjectStub<Store>, path: string): Promise<Response> {
  const { method } = request;
  if (path === "reports") {
    if (method !== "GET") throw methodNotAllowed();
    const reports = await store.pendingReports();
    return json({
      reports: reports.map((r) => ({
        id: r.id,
        room_id: r.room_id,
        reporter_id: r.reporter_id,
        target_id: r.target_id,
        message_text: r.message_text,
        reason: r.reason,
        status: r.status,
        created_at: rfc3339(r.created_at),
      })),
    });
  }
  if (path.startsWith("reports/")) {
    if (method !== "PUT") throw methodNotAllowed();
    const id = path.slice("reports/".length);
    if (!id) throw new HttpError(400, "Invalid report ID");
    const b = await readBody(request, { status: "string" });
    if (!REPORT_STATUSES.includes(b.status)) throw new HttpError(400, "Invalid status");
    if (!(await store.updateReport(id, b.status))) throw new HttpError(500, "Failed to update report");
    return success();
  }
  if (path === "bans") {
    if (method === "GET") {
      const bans = await store.bans();
      return json({
        bans: bans.map((b) => ({
          id: 0,
          user_id: b.user_id,
          reason: b.reason,
          banned_at: rfc3339(b.banned_at),
          ...(b.expires_at !== null && { expires_at: rfc3339(b.expires_at) }),
        })),
      });
    }
    if (method !== "POST") return new Response(null);
    const b = await readBody(request, { user_id: "string", reason: "string", expires_at: "string?" });
    let expires: number | null = null;
    if (b.expires_at !== null) {
      const valid = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(b.expires_at);
      expires = valid ? Math.floor(Date.parse(b.expires_at) / 1000) : NaN;
      if (Number.isNaN(expires)) throw new HttpError(400, "Invalid expires_at format");
    }
    await store.createBan(b.user_id, b.reason, expires);
    return success();
  }
  if (path.startsWith("bans/")) {
    if (method !== "DELETE") throw methodNotAllowed();
    await store.deleteBan(path.slice("bans/".length));
    return success();
  }
  throw new HttpError(404, "404 page not found");
}

async function requireAdmin(request: Request, env: Env): Promise<void> {
  const encoded = request.headers.get("authorization")?.match(/^basic (.*)$/i)?.[1];
  let given: Uint8Array | null = null;
  try {
    if (encoded) given = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  } catch {
    // base64 として読めなければ認証失敗
  }
  const digest = (data: Uint8Array) => crypto.subtle.digest("SHA-256", data);
  const expected = new TextEncoder().encode(`${env.ADMIN_USERNAME}:${env.ADMIN_PASSWORD}`);
  if (given && crypto.subtle.timingSafeEqual(await digest(given), await digest(expected))) return;
  throw new HttpError(401, "Unauthorized", { "www-authenticate": 'Basic realm="WatchRoom Admin"' });
}

function intBetween(value: string | null, min: number, max: number, fallback: number): number {
  const n = value !== null && /^[+-]?\d{1,15}$/.test(value) ? Number(value) : NaN;
  return n >= min && n <= max ? n : fallback;
}
