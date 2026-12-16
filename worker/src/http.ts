/** Go の http.Error と同じ形のエラー。message をそのまま text/plain で返す */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
  toResponse(): Response {
    return new Response(`${this.message}\n`, {
      status: this.status,
      headers: { "content-type": "text/plain; charset=utf-8", ...this.headers },
    });
  }
}

export const methodNotAllowed = () => new HttpError(405, "Method not allowed");
export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body) + "\n", { status, headers: { "content-type": "application/json" } });
export const success = () => json({ success: true });

type FieldType = "string" | "string?" | "int";
type FieldValue<T extends FieldType> = T extends "int" ? number : T extends "string" ? string : string | null;
const MAX_BODY = 1024 * 1024; // 以前の nginx の client_max_body_size と同じ

/**
 * JSON の body を読む。Go の encoding/json に合わせ、無いキーと null はゼロ値、型違いは 400、仕様にないキーは無視する。
 * "string?" は、無い場合と空文字を区別する項目に使う。
 */
export async function readBody<S extends Record<string, FieldType>>(request: Request, spec: S): Promise<{ [K in keyof S]: FieldValue<S[K]> }> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) throw new HttpError(413, "Request Entity Too Large");
  const invalid = () => new HttpError(400, "Invalid request body");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw invalid();
  }
  if (body === null) body = {};
  if (typeof body !== "object" || Array.isArray(body)) throw invalid();
  const src = body as Record<string, unknown>;
  const out: Record<string, string | number | null> = {};
  for (const [key, type] of Object.entries(spec)) {
    const v = src[key] ?? null;
    if (v === null) out[key] = type === "int" ? 0 : type === "string" ? "" : null;
    else if (type === "int" ? Number.isSafeInteger(v) : typeof v === "string") out[key] = v as string | number;
    else throw invalid();
  }
  return out as { [K in keyof S]: FieldValue<S[K]> };
}
