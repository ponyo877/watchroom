const encoder = new TextEncoder();
const b64url = (data: string | ArrayBuffer) =>
  btoa(String.fromCharCode(...(typeof data === "string" ? encoder.encode(data) : new Uint8Array(data))))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

const TTL_SEC = 24 * 60 * 60;

/** SkyWay の認証トークン（HS256 の JWT）を作る */
export async function createSkyWayToken(appId: string, secret: string, roomName: string | null): Promise<{ token: string; expires_at: number }> {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + TTL_SEC;
  const write = { actions: ["write"] };
  const claims = {
    jti: crypto.randomUUID(),
    iat,
    exp,
    scope: {
      app: {
        id: appId,
        turn: true,
        actions: ["read"],
        channels: [{ id: "*", name: roomName || "*", ...write, members: [{ id: "*", name: "*", ...write, publication: write, subscription: write }] }],
      },
    },
  };
  const body = `${b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64url(JSON.stringify(claims))}`;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return { token: `${body}.${b64url(await crypto.subtle.sign("HMAC", key, encoder.encode(body)))}`, expires_at: exp };
}
