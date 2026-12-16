// 同じ HTTP 操作を任意のサーバに流し、正規化した応答を出力する。新旧の出力を diff して互換性を確かめる。
//   ADMIN=user:password node test/scenario.mjs https://watchroom.ponyo877.com wr1234 > old.json
// 通報 1 件とチャットの発言が残るので、本番に流したあとは消すこと。
const [base, prefix] = process.argv.slice(2);
if (!base || !prefix) throw new Error("usage: scenario.mjs <base-url> <prefix>");
const admin = `Basic ${Buffer.from(process.env.ADMIN ?? "admin:admin").toString("base64")}`;

const decodeJwt = (t) => {
  const [h, p] = t.split(".").slice(0, 2).map((s) => JSON.parse(Buffer.from(s, "base64url")));
  return { header: h, payload: { ...p, jti: `<len=${p.jti.length}>`, iat: "<time>", exp: `<iat+${p.exp - p.iat}>` } };
};
const sortKeys = (v) =>
  Array.isArray(v) ? v.map(sortKeys)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sortKeys(x)]))
  : v;
const norm = (v, k) => {
  if (Array.isArray(v)) return v.map((x) => norm(x));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x, k)]));
  if (k === "token") return sortKeys(decodeJwt(v));
  if (k === "expires_at" && typeof v === "number") return "<time>";
  if (k === "timestamp") return `<ms len=${String(v).length}>`;
  if (k === "created_at" || k === "banned_at") return String(v).replace(/\d/g, "9");
  if (k === "short_id" && /^[A-Za-z0-9_-]{8}$/.test(v)) return "<short_id>";
  if (typeof v !== "string") return v;
  if (v.startsWith("https://") && v.includes("X-Amz-Signature")) {
    const u = new URL(v);
    return {
      url: norm(u.origin + u.pathname),
      params: [...u.searchParams].map(([k, x]) => `${k}=${/Signature|Date|Credential/.test(k) ? "<var>" : x}`).sort(),
    };
  }
  return v.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>").replaceAll(prefix, "<p>");
};
const out = [];
const call = async (label, method, path, { body, raw, headers = {} } = {}) => {
  const init = { method, redirect: "manual", headers: { ...headers } };
  if (body !== undefined || raw !== undefined) {
    init.body = raw ?? JSON.stringify(body);
    init.headers["content-type"] ??= "application/json";
  }
  const r = await fetch(base + path, init);
  const text = await r.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text.slice(0, 300); }
  const h = Object.fromEntries(
    ["content-type", "www-authenticate", "x-frame-options", "x-content-type-options", "access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers", "access-control-allow-credentials", "access-control-max-age"]
      .map((k) => [k, r.headers.get(k)]).filter(([, v]) => v !== null));
  out.push({ label, method, path: norm(path), status: r.status, headers: h, body: norm(parsed) });
  return parsed;
};
const room = `${prefix}-room`;
const R = `/api/rooms/${room}`;
const mine = async (label) => {
  await call(label, "GET", "/api/rooms");
  const e = out.at(-1);
  e.body = { rooms: e.body.rooms.filter((r) => r.room_id.startsWith("<p>") || r.room_id.startsWith("permanent-")).map((r) => ({ ...r })) };
};

await mine("部屋一覧");
// 部屋
await call("作成", "POST", "/api/rooms", { body: { room_id: room, name: "部屋 <b>&", creator_id: "c1", creator_name: "作成者" } });
const short = (await call("一覧から短縮ID", "GET", "/api/rooms")).rooms.find((r) => r.room_id === room).short_id;
out.pop();
await mine("作成後の一覧");
await call("人数 +1", "POST", `${R}/member-count/increment`);
await call("人数 取得", "GET", `${R}/member-info`);
await call("短縮URL", "GET", `/api/r/${short}`); out.at(-1).path = "/api/r/<short_id>";
await call("短縮URL 常設", "GET", "/api/r/p1");
await call("短縮URL なし", "GET", "/api/r/zzzzzzzz");
await call("短縮URL 空", "GET", "/api/r/");
await call("短縮URL POST", "POST", "/api/r/p1");
await call("動画 更新", "PUT", `${R}/current-video`, { body: { video_id: "abc", title: "題名", thumbnail: "https://example.com/a.jpg" } });
await call("動画 GET", "GET", `${R}/current-video`);
await call("動画 存在しない部屋", "PUT", `/api/rooms/${prefix}-none/current-video`, { body: { video_id: "abc", title: "t", thumbnail: "x" } });
// パスワード
await call("パスワード 未設定で照合", "POST", `${R}/verify-password`, { body: { password: "x" } });
await call("パスワード 設定", "PUT", `${R}/password`, { body: { new_password: "ひみつ1" } });
await call("パスワード 照合 正", "POST", `${R}/verify-password`, { body: { password: "ひみつ1" } });
await call("パスワード 照合 誤", "POST", `${R}/verify-password`, { body: { password: "nope" } });
await call("短縮URL パスワードあり", "GET", `/api/r/${short}`); out.at(-1).path = "/api/r/<short_id>";
await call("パスワード 変更 旧が誤り", "PUT", `${R}/password`, { body: { old_password: "nope", new_password: "b" } });
await call("パスワード 変更", "PUT", `${R}/password`, { body: { old_password: "ひみつ1", new_password: "b" } });
await call("パスワード 照合 変更後", "POST", `${R}/verify-password`, { body: { password: "b" } });
await call("パスワード 削除 誤り", "DELETE", `${R}/password`, { body: { password: "nope" } });
await call("パスワード 削除", "DELETE", `${R}/password`, { body: { password: "b" } });
await call("パスワード GET", "GET", `${R}/password`);
await call("パスワード 壊れたJSON", "POST", `${R}/verify-password`, { raw: "{" });
await call("パスワード 型違い", "POST", `${R}/verify-password`, { body: { password: 1 } });
await call("作成 パスワードつき", "POST", "/api/rooms", { body: { room_id: `${room}2`, name: "n", creator_id: "c", creator_name: "cn", password: "pw" } });
await call("人数 +1 (2)", "POST", `${R}2/member-count/increment`);
await mine("パスワードつきの一覧");
// 人数
await call("人数 sync", "PUT", `${R}/member-count/sync`, { body: { actual_count: 10 } });
await call("token 満員", "POST", "/api/auth/token", { body: { user_id: "u", room_name: room } });
await call("人数 -1", "POST", `${R}/member-count/decrement`);
await call("人数 取得 2", "GET", `${R}/member-info`);
await call("人数 存在しない部屋", "GET", `/api/rooms/${prefix}-none/member-info`);
await call("人数 -1 存在しない部屋", "POST", `/api/rooms/${prefix}-none/member-count/decrement`);
await call("人数 +1 存在しない部屋", "POST", `/api/rooms/${prefix}-none/member-count/increment`);
await call("人数 sync 存在しない部屋", "PUT", `/api/rooms/${prefix}-none/member-count/sync`, { body: { actual_count: 3 } });
await call("人数 GET", "GET", `${R}/member-count/increment`);
await call("人数 不明な操作", "POST", `${R}/member-count/zzz`);
await call("部屋 不明な操作", "POST", `${R}/zzz`);
await call("部屋 深すぎるパス", "POST", `${R}/a/b/c`);
await call("部屋 GET", "GET", R);
await call("部屋 PUT 一覧", "PUT", "/api/rooms");
await call("作成 壊れたJSON", "POST", "/api/rooms", { raw: "[" });
// チャット
await call("発言", "POST", `${R}/messages`, { body: { message_id: "m1", sender_id: "s", sender_name: "名前", text: "こんにちは <b>&" } });
await new Promise((r) => setTimeout(r, 20));
await call("発言 アイコンあり", "POST", `${R}/messages`, { body: { message_id: "m2", sender_id: "s", sender_name: "n", sender_icon_url: "https://e/x.png", text: "2" } });
await new Promise((r) => setTimeout(r, 20));
await call("発言 空", "POST", `${R}/messages`, { body: { sender_icon_url: null } });
await call("履歴", "GET", `${R}/messages`);
await call("履歴 limit=1", "GET", `${R}/messages?limit=1`);
await call("履歴 limit不正", "GET", `${R}/messages?limit=999`);
await call("履歴 なし", "GET", `/api/rooms/${prefix}-none/messages`);
await call("履歴 DELETE", "DELETE", `${R}/messages`);
// トークンとアップロード
await call("token", "POST", "/api/auth/token", { body: { user_id: "u", room_name: room } });
await call("token 部屋なし", "POST", "/api/auth/token", { body: { user_id: "u" } });
await call("token user_idなし", "POST", "/api/auth/token", { body: {} });
await call("token GET", "GET", "/api/auth/token");
await call("presign", "POST", "/api/uploads/presign", { body: { filename: "a b+あ.png", content_type: "image/png" } });
await call("presign 不足", "POST", "/api/uploads/presign", { body: { filename: "a" } });
// YouTube
const yt = await call("動画検索", "GET", "/api/youtube/search?q=me%20at%20the%20zoo&max_results=3");
out.at(-1).body = { keys: [...new Set(yt.items?.flatMap((x) => Object.keys(x)))].sort(), n: yt.items?.length, top: yt.items?.[0]?.video_id, next: typeof yt.next_page_token };
await call("動画検索 qなし", "GET", "/api/youtube/search");
await call("動画", "GET", "/api/youtube/videos/jNQXAC9IVRw");
await call("動画 なし", "GET", "/api/youtube/videos/zzzzzzzzzzz");
// 通報と BAN
const rep = await call("通報", "POST", "/api/reports", { body: { room_id: room, target_id: "t", message_text: "m", reason: "r" }, headers: { "x-user-id": prefix } });
await call("通報 ヘッダなし", "POST", "/api/reports", { body: {} });
await call("管理 認証なし", "GET", "/api/admin/reports");
await call("管理 認証誤り", "GET", "/api/admin/reports", { headers: { authorization: "Basic eDp5" } });
const H = { headers: { authorization: admin } };
await call("管理 通報一覧", "GET", "/api/admin/reports", H);
await call("管理 通報 不正な状態", "PUT", `/api/admin/reports/${rep.id}`, { ...H, body: { status: "zzz" } });
await call("管理 通報 更新", "PUT", `/api/admin/reports/${rep.id}`, { ...H, body: { status: "resolved" } });
await call("管理 通報 なし", "PUT", `/api/admin/reports/none`, { ...H, body: { status: "resolved" } });
await call("管理 通報 ID空", "PUT", `/api/admin/reports/`, { ...H, body: { status: "resolved" } });
await call("管理 通報一覧 更新後", "GET", "/api/admin/reports", H);
const user = `${prefix}-user`;
await call("BAN 作成", "POST", "/api/admin/bans", { ...H, body: { user_id: user, reason: "理由" } });
await call("BAN 作成 期限つき", "POST", "/api/admin/bans", { ...H, body: { user_id: `${user}2`, reason: "r", expires_at: "2099-01-02T03:04:05+09:00" } });
await call("BAN 作成 期限切れ", "POST", "/api/admin/bans", { ...H, body: { user_id: `${user}3`, reason: "r", expires_at: "2020-01-02T03:04:05Z" } });
await call("BAN 作成 期限の書式違い", "POST", "/api/admin/bans", { ...H, body: { user_id: `${user}4`, reason: "r", expires_at: "2099-01-02" } });
await call("BAN 確認", "GET", `/api/bans/check/${user}`);
await call("BAN 確認 期限つき", "GET", `/api/bans/check/${user}2`);
await call("BAN 確認 期限切れ", "GET", `/api/bans/check/${user}3`);
await call("BAN 確認 なし", "GET", `/api/bans/check/nobody`);
await call("BAN 一覧", "GET", "/api/admin/bans", H); out.at(-1).body.bans?.sort?.((a, b) => a.user_id.localeCompare(b.user_id));
await call("BAN PUT", "PUT", "/api/admin/bans", { ...H, body: {} });
await call("BAN 削除", "DELETE", `/api/admin/bans/${user}`, H);
await call("BAN 削除 2", "DELETE", `/api/admin/bans/${user}2`, H);
await call("BAN 確認 削除後", "GET", `/api/bans/check/${user}`);
await call("管理 不明", "GET", "/api/admin/zzz", H);
// 経路
await call("OPTIONS", "OPTIONS", "/api/rooms", { headers: { origin: "https://example.com", "access-control-request-method": "PUT" } });
await call("Origin つき", "GET", "/api/r/p1", { headers: { origin: "https://example.com" } });
await call("不明な API", "GET", "/api/nothing");
// 後始末：部屋を消す（人数 0 の部屋は 1 分ごとの掃除で消える）
await call("部屋 削除", "DELETE", R);
await mine("削除直後の一覧");
for (const r of [R, `${R}2`]) await call("人数 0", "PUT", `${r}/member-count/sync`, { body: { actual_count: 0 } });
await new Promise((r) => setTimeout(r, 65_000));
await mine("掃除後の一覧");
await call("掃除後の履歴", "GET", `${R}/messages`);
// 静的ファイル
const { createHash } = await import("node:crypto");
for (const p of ["/", "/index.html", "/en/", "/en", "/en/index.html", "/learn", "/room/abc", "/manifest.json", "/sw.js", "/logo.svg", "/favicon.svg", "/thumbnails/permanent-1.svg", "/ogp.png", "/assets/index-BqIe-1MQ.js", "/assets/nope.js", "/health", "/icon-192.png"]) {
  const r = await fetch(base + p, { redirect: "manual" });
  const b = Buffer.from(await r.arrayBuffer());
  out.push({ path: p, status: r.status, type: r.headers.get("content-type"), location: r.headers.get("location")?.replace(/^https?:\/\/[^/]+/, ""), xfo: r.headers.get("x-frame-options"), nosniff: r.headers.get("x-content-type-options"), cc: r.headers.get("cache-control"), title: b.toString().match(/<title>.*?<\/title>/)?.[0], sha: /html/.test(r.headers.get("content-type") ?? "") ? undefined : createHash("sha256").update(b).digest("hex").slice(0, 12) });
}
console.log(JSON.stringify(out, null, 1));
process.exit(0);
