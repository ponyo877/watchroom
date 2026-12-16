import { AwsClient } from "aws4fetch";

const EXPIRES_SEC = 15 * 60;

/** ブラウザから R2 へ直接 PUT するための署名つき URL を作る */
export async function presignUpload(env: Env, filename: string): Promise<{ upload_url: string; key: string; public_url: string }> {
  const key = `uploads/${crypto.randomUUID()}/${filename}`;
  const path = key.split("/").map(encodeURIComponent).join("/");
  const url = new URL(`https://${env.R2_BUCKET_NAME}.${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${path}`);
  url.searchParams.set("X-Amz-Expires", String(EXPIRES_SEC));
  url.searchParams.set("x-id", "PutObject");
  const client = new AwsClient({ accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY, service: "s3", region: "auto" });
  const signed = await client.sign(url.toString(), { method: "PUT", aws: { signQuery: true } });
  return { upload_url: signed.url, key, public_url: `${env.R2_PUBLIC_URL}/${key}` };
}
