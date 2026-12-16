import { DurableObject } from "cloudflare:workers";
import bcrypt from "bcryptjs";

const DEFAULT_MAX_MEMBERS = 10;
const CLEANUP_INTERVAL_MS = 60_000;
/** この秒数だけ更新がない部屋は、人数の減算が届かなかったとみなして 0 人に戻す */
const STALE_COUNT_SEC = 10 * 60;
/** この秒数だけ更新がない非常設の部屋は、人数にかかわらず消す */
const STALE_ROOM_SEC = 60 * 60;
const PERMANENT_ROOMS = 8;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rooms (
  room_id TEXT PRIMARY KEY, name TEXT NOT NULL, creator_id TEXT NOT NULL, creator_name TEXT NOT NULL,
  is_permanent INTEGER NOT NULL DEFAULT 0,
  video_id TEXT NOT NULL DEFAULT '', video_title TEXT NOT NULL DEFAULT '', video_thumbnail TEXT NOT NULL DEFAULT '',
  member_count INTEGER NOT NULL DEFAULT 0, max_members INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_MEMBERS},
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS short_urls (short_id TEXT PRIMARY KEY, room_id TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS passwords (room_id TEXT PRIMARY KEY, hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL, message_id TEXT NOT NULL,
  sender_id TEXT NOT NULL, sender_name TEXT NOT NULL, sender_icon_url TEXT, text TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_by_room ON messages (room_id, created_at, id);
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY, room_id TEXT NOT NULL, reporter_id TEXT NOT NULL, target_id TEXT NOT NULL,
  message_text TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bans (user_id TEXT PRIMARY KEY, reason TEXT NOT NULL, banned_at INTEGER NOT NULL, expires_at INTEGER);
CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NOT NULL);
`;

// 時刻は messages だけミリ秒、ほかは秒（以前の Redis のデータと同じ）
const nowSec = () => Math.floor(Date.now() / 1000);

export type Room = {
  room_id: string;
  name: string;
  creator_id: string;
  creator_name: string;
  has_password: boolean;
  short_id: string;
  current_video?: { video_id: string; title: string; thumbnail: string };
  member_count: number;
  max_members: number;
};
export type Message = { message_id: string; sender_id: string; sender_name: string; sender_icon_url: string | null; text: string };
export type Report = { id: string; room_id: string; reporter_id: string; target_id: string; message_text: string; reason: string; status: string; created_at: number };
export type Ban = { user_id: string; reason: string; banned_at: number; expires_at: number | null };

/** 部屋、発言、通報、BAN を持つ。部屋の一覧と掃除が全体にまたがるので、インスタンスは 1 つ（"main"）だけ使う */
export class Store extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(SCHEMA);
    for (let i = 1; i <= PERMANENT_ROOMS; i++) this.seedPermanentRoom(i);
  }

  private seedPermanentRoom(i: number) {
    const id = `permanent-${i}`;
    if (this.sql.exec("SELECT 1 FROM rooms WHERE room_id = ?", id).toArray().length) return;
    this.sql.exec(
      `INSERT INTO rooms (room_id, name, creator_id, creator_name, is_permanent, video_id, video_title, video_thumbnail, created_at, updated_at)
       VALUES (?, ?, 'system', 'System', 1, 'permanent', ?, ?, ?, ?)`,
      id, `常設${i}`, `常設${i}`, `/thumbnails/${id}.svg`, nowSec(), nowSec(),
    );
    this.sql.exec("INSERT OR REPLACE INTO short_urls VALUES (?, ?)", `p${i}`, id);
  }

  // ---------------------------------------------------------------- 部屋

  listRooms(): Room[] {
    return this.sql
      .exec<Record<string, string | number>>(
        `SELECT r.*, p.hash IS NOT NULL AS has_password, coalesce(s.short_id, '') AS short_id
         FROM rooms r LEFT JOIN passwords p USING (room_id) LEFT JOIN short_urls s USING (room_id)
         ORDER BY r.created_at DESC, r.room_id DESC LIMIT 50`,
      )
      .toArray()
      .map((r) => ({
        room_id: r.room_id as string,
        name: r.name as string,
        creator_id: r.creator_id as string,
        creator_name: r.creator_name as string,
        has_password: r.has_password === 1,
        short_id: r.short_id as string,
        ...(r.video_id !== "" && {
          current_video: { video_id: r.video_id as string, title: r.video_title as string, thumbnail: r.video_thumbnail as string },
        }),
        member_count: r.member_count as number,
        max_members: r.max_members as number,
      }));
  }

  /** 短縮 ID を返す。常設の部屋と同じ ID では作れない（null を返す） */
  async createRoom(roomId: string, name: string, creatorId: string, creatorName: string, password: string | null): Promise<string | null> {
    const hash = password ? await hashPassword(password) : null;
    if (hash === undefined) return null;
    const now = nowSec();
    const { rowsWritten } = this.sql.exec(
      `INSERT INTO rooms (room_id, name, creator_id, creator_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (room_id) DO UPDATE SET name = excluded.name, creator_id = excluded.creator_id, creator_name = excluded.creator_name,
         member_count = 0, created_at = excluded.created_at, updated_at = excluded.updated_at
       WHERE is_permanent = 0`,
      roomId, name, creatorId, creatorName, now, now,
    );
    if (rowsWritten === 0) return null;
    if (hash) this.sql.exec("INSERT OR REPLACE INTO passwords VALUES (?, ?)", roomId, hash);
    const shortId = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(6)))).replaceAll("+", "-").replaceAll("/", "_");
    this.sql.exec("INSERT OR REPLACE INTO short_urls VALUES (?, ?)", shortId, roomId);
    await this.scheduleCleanup();
    return shortId;
  }

  /** パスワードと短縮 URL だけを消す。部屋そのものは人数が 0 になったあとの掃除で消える */
  deleteRoom(roomId: string): void {
    this.sql.exec("DELETE FROM passwords WHERE room_id = ?", roomId);
    this.sql.exec("DELETE FROM short_urls WHERE room_id = ?", roomId);
  }

  resolveShortUrl(shortId: string): { room_id: string; has_password: boolean } | null {
    const row = this.sql
      .exec<{ room_id: string; pw: number }>(
        "SELECT s.room_id, p.hash IS NOT NULL AS pw FROM short_urls s LEFT JOIN passwords p USING (room_id) WHERE s.short_id = ?",
        shortId,
      )
      .toArray()[0];
    return row ? { room_id: row.room_id, has_password: row.pw === 1 } : null;
  }

  updateVideo(roomId: string, videoId: string, title: string, thumbnail: string): void {
    this.sql.exec("UPDATE rooms SET video_id = ?, video_title = ?, video_thumbnail = ?, updated_at = ? WHERE room_id = ?", videoId, title, thumbnail, nowSec(), roomId);
  }

  // ---------------------------------------------------------------- 人数

  memberInfo(roomId: string): { member_count: number; max_members: number } {
    return (
      this.sql.exec<{ member_count: number; max_members: number }>("SELECT member_count, max_members FROM rooms WHERE room_id = ?", roomId).toArray()[0] ?? {
        member_count: 0,
        max_members: DEFAULT_MAX_MEMBERS,
      }
    );
  }

  async incrementMembers(roomId: string): Promise<void> {
    this.sql.exec("UPDATE rooms SET member_count = member_count + 1, updated_at = ? WHERE room_id = ?", nowSec(), roomId);
    await this.scheduleCleanup();
  }

  /** 部屋がなければ false */
  decrementMembers(roomId: string): boolean {
    this.sql.exec("UPDATE rooms SET member_count = member_count - 1, updated_at = ? WHERE room_id = ? AND member_count > 0", nowSec(), roomId);
    return this.sql.exec("SELECT 1 FROM rooms WHERE room_id = ?", roomId).toArray().length > 0;
  }

  async syncMembers(roomId: string, count: number): Promise<void> {
    this.sql.exec("UPDATE rooms SET member_count = ?, updated_at = ? WHERE room_id = ?", count, nowSec(), roomId);
    await this.scheduleCleanup();
  }

  // ---------------------------------------------------------------- パスワード

  private passwordHash(roomId: string): string | undefined {
    return this.sql.exec<{ hash: string }>("SELECT hash FROM passwords WHERE room_id = ?", roomId).toArray()[0]?.hash;
  }

  /** パスワードのない部屋では常に true */
  async verifyPassword(roomId: string, password: string): Promise<boolean> {
    const hash = this.passwordHash(roomId);
    return hash === undefined || (await bcrypt.compare(password, hash));
  }

  /** oldPassword が null のときは照合しない（以前の API と同じ） */
  async changePassword(roomId: string, oldPassword: string | null, newPassword: string): Promise<boolean> {
    if (oldPassword !== null && !(await this.verifyPassword(roomId, oldPassword))) return false;
    const hash = await hashPassword(newPassword);
    if (hash === undefined) return false;
    this.sql.exec("INSERT OR REPLACE INTO passwords VALUES (?, ?)", roomId, hash);
    return true;
  }

  async deletePassword(roomId: string, password: string): Promise<boolean> {
    if (!(await this.verifyPassword(roomId, password))) return false;
    this.sql.exec("DELETE FROM passwords WHERE room_id = ?", roomId);
    return true;
  }

  // ---------------------------------------------------------------- 発言

  addMessage(roomId: string, m: Message): void {
    this.sql.exec(
      "INSERT INTO messages (room_id, message_id, sender_id, sender_name, sender_icon_url, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      roomId, m.message_id, m.sender_id, m.sender_name, m.sender_icon_url, m.text, Date.now(),
    );
  }

  /** 新しいほうから limit 件を、古い順で返す */
  messages(roomId: string, limit: number): (Message & { created_at: number })[] {
    return this.sql
      .exec<Message & { created_at: number }>(
        `SELECT message_id, sender_id, sender_name, sender_icon_url, text, created_at FROM messages
         WHERE room_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
        roomId, limit,
      )
      .toArray()
      .reverse();
  }

  // ---------------------------------------------------------------- 通報と BAN

  createReport(r: Omit<Report, "id" | "status" | "created_at">): string {
    const id = crypto.randomUUID();
    const now = nowSec();
    this.sql.exec("INSERT INTO reports VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)", id, r.room_id, r.reporter_id, r.target_id, r.message_text, r.reason, now, now);
    return id;
  }

  pendingReports(): Report[] {
    return this.sql.exec<Report>("SELECT * FROM reports WHERE status = 'pending' ORDER BY created_at DESC, id DESC").toArray();
  }

  /** 通報がなければ false */
  updateReport(id: string, status: string): boolean {
    return this.sql.exec("UPDATE reports SET status = ?, updated_at = ? WHERE id = ?", status, nowSec(), id).rowsWritten > 0;
  }

  bans(): Ban[] {
    this.sql.exec("DELETE FROM bans WHERE expires_at <= ?", nowSec());
    return this.sql.exec<Ban>("SELECT * FROM bans ORDER BY banned_at DESC, user_id").toArray();
  }

  ban(userId: string): Ban | null {
    return this.sql.exec<Ban>("SELECT * FROM bans WHERE user_id = ? AND (expires_at IS NULL OR expires_at > ?)", userId, nowSec()).toArray()[0] ?? null;
  }

  createBan(userId: string, reason: string, expiresAt: number | null): void {
    if (expiresAt !== null && expiresAt <= nowSec()) return;
    this.sql.exec("INSERT OR REPLACE INTO bans VALUES (?, ?, ?, ?)", userId, reason, nowSec(), expiresAt);
  }

  deleteBan(userId: string): void {
    this.sql.exec("DELETE FROM bans WHERE user_id = ?", userId);
  }

  // ---------------------------------------------------------------- YouTube API のキャッシュ

  getCache(key: string): string | null {
    return this.sql.exec<{ value: string }>("SELECT value FROM cache WHERE key = ? AND expires_at > ?", key, nowSec()).toArray()[0]?.value ?? null;
  }

  setCache(key: string, value: string, ttlSec: number): void {
    this.sql.exec("DELETE FROM cache WHERE expires_at <= ?", nowSec());
    this.sql.exec("INSERT OR REPLACE INTO cache VALUES (?, ?, ?)", key, value, nowSec() + ttlSec);
  }

  // ---------------------------------------------------------------- 掃除

  /** 掃除の対象になりうる部屋があるあいだだけ、1 分ごとに alarm を動かす */
  private async scheduleCleanup(): Promise<void> {
    const pending = this.sql.exec("SELECT 1 FROM rooms WHERE is_permanent = 0 OR member_count > 0 LIMIT 1").toArray().length > 0;
    if (pending && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + CLEANUP_INTERVAL_MS);
  }

  async alarm(): Promise<void> {
    const now = nowSec();
    this.sql.exec("UPDATE rooms SET member_count = 0, updated_at = ? WHERE member_count > 0 AND updated_at < ?", now, now - STALE_COUNT_SEC);
    const gone = this.sql
      .exec<{ room_id: string }>("DELETE FROM rooms WHERE is_permanent = 0 AND (member_count <= 0 OR updated_at < ?) RETURNING room_id", now - STALE_ROOM_SEC)
      .toArray();
    for (const { room_id } of gone) {
      for (const table of ["passwords", "short_urls", "messages"]) this.sql.exec(`DELETE FROM ${table} WHERE room_id = ?`, room_id);
    }
    await this.scheduleCleanup();
  }
}

/** bcrypt が扱えるのは 72 バイトまで。超えたら undefined（以前の Go の実装も失敗していた） */
async function hashPassword(password: string): Promise<string | undefined> {
  return bcrypt.truncates(password) ? undefined : bcrypt.hash(password, 10);
}
