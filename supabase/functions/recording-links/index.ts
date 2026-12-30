// Gives invited members temporary links to upload or play one recording.
// The storage key stays here; the app only ever sees a link.
import { withSupabase } from "npm:@supabase/server@1.10.0";
import { AwsV4Signer } from "npm:aws4fetch@1.0.20";

const UPLOAD_SECONDS = 15 * 60;
// Playing a long story keeps asking for more of the file, so this must outlast it.
const LISTEN_SECONDS = 60 * 60;
const GB = 1e9;
const MAX_BYTES = 1 * GB; // about 3 hours of uncompressed audio
// Cloudflare cannot cap R2 spending, so uploads stop here, below its free 10 GB.
// The difference is left for the database backups.
const TOTAL_LIMIT = 9 * GB;
const DAILY_LIMIT = 1 * GB; // per person, over the last 24 hours
const EXTENSIONS: Record<string, string> = {
  "audio/wav": "wav",
  "audio/mp4": "m4a",
  "audio/flac": "flac",
};
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const reply = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const refuse = (status: number, error: string) => reply(status, { error });

function setting(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Missing secret ${name}`);
  return value;
}

async function signedUrl(
  method: "GET" | "HEAD" | "PUT",
  key: string,
  seconds: number,
  headers: Record<string, string> = {},
): Promise<string> {
  const url = new URL(`${setting("R2_ENDPOINT")}/${setting("R2_BUCKET")}/${key}`);
  url.searchParams.set("X-Amz-Expires", String(seconds));
  const signed = await new AwsV4Signer({
    method,
    url: url.toString(),
    headers,
    accessKeyId: setting("R2_ACCESS_KEY_ID"),
    secretAccessKey: setting("R2_SECRET_ACCESS_KEY"),
    service: "s3",
    region: "auto",
    signQuery: true,
    allHeaders: true, // otherwise type and size are left out of the signature
  }).sign();
  return signed.url.toString();
}

export default {
  fetch: withSupabase({ auth: "user" }, async (req, ctx) => {
    if (req.method !== "POST") return refuse(405, "method_not_allowed");
    const userId = ctx.userClaims?.id;
    if (!userId) return refuse(401, "not_logged_in");
    const db = ctx.supabaseAdmin;

    // Read on every request, so removing someone takes effect at once
    // even though their login stays valid for up to an hour.
    const member = await db.from("members").select("active").eq("user_id", userId).maybeSingle();
    if (member.error) throw member.error;
    if (!member.data?.active) return refuse(403, "not_a_member");

    const input = await req.json().catch(() => null);
    const id = input?.recordingId;
    if (typeof id !== "string" || !UUID.test(id)) return refuse(400, "invalid_recording_id");

    const find = () =>
      db.from("recordings")
        .select("created_by, storage_key, content_type, byte_size, saved_at")
        .eq("id", id).maybeSingle();

    if (input.action === "upload") {
      const { contentType, byteSize } = input;
      if (typeof contentType !== "string" || !Object.hasOwn(EXTENSIONS, contentType)) {
        return refuse(400, "unsupported_audio_type");
      }
      if (!Number.isSafeInteger(byteSize) || byteSize < 1 || byteSize > MAX_BYTES) {
        return refuse(400, "invalid_size");
      }
      // The app picks the id, so asking again after a lost connection renews the link
      // for the same recording instead of creating a second one.
      const reserved = await db.rpc("reserve_recording", {
        recording_id: id,
        member_id: userId,
        file_key: `recordings/${id}.${EXTENSIONS[contentType]}`,
        file_type: contentType,
        file_bytes: byteSize,
        total_limit: TOTAL_LIMIT,
        daily_limit: DAILY_LIMIT,
      });
      if (reserved.error) throw reserved.error;
      if (reserved.data === "storage_full") return refuse(507, "storage_full");
      if (reserved.data === "daily_limit_reached") return refuse(429, "daily_limit_reached");

      const { data: recording, error } = await find();
      if (error) throw error;
      if (recording?.created_by !== userId) return refuse(403, "not_your_recording");
      if (recording.saved_at) return refuse(409, "already_saved");
      if (recording.content_type !== contentType || recording.byte_size !== byteSize) {
        return refuse(409, "different_file");
      }
      // All signed: another type or size is rejected by storage, and so is
      // using the link again to replace a file that is already there.
      const headers = {
        "content-type": contentType,
        "content-length": String(byteSize),
        "if-none-match": "*",
      };
      return reply(200, {
        url: await signedUrl("PUT", recording.storage_key, UPLOAD_SECONDS, headers),
        method: "PUT",
        headers,
        expiresIn: UPLOAD_SECONDS,
      });
    }

    if (input.action === "complete") {
      const { data: recording, error } = await find();
      if (error) throw error;
      if (!recording) return refuse(404, "not_found");
      if (recording.created_by !== userId) return refuse(403, "not_your_recording");
      if (recording.saved_at) return reply(200, { saved: true });

      const file = await fetch(await signedUrl("HEAD", recording.storage_key, 60), { method: "HEAD" });
      if (file.status === 404) return refuse(409, "not_uploaded");
      if (!file.ok) throw new Error(`Storage answered ${file.status}`);
      if (
        Number(file.headers.get("content-length")) !== recording.byte_size ||
        file.headers.get("content-type") !== recording.content_type
      ) return refuse(409, "file_does_not_match");

      const saved = await db.from("recordings")
        .update({ saved_at: new Date().toISOString() }).eq("id", id);
      if (saved.error) throw saved.error;
      return reply(200, { saved: true });
    }

    if (input.action === "listen") {
      const { data: recording, error } = await find();
      if (error) throw error;
      if (!recording?.saved_at) return refuse(404, "not_found");
      return reply(200, {
        url: await signedUrl("GET", recording.storage_key, LISTEN_SECONDS),
        expiresIn: LISTEN_SECONDS,
      });
    }

    return refuse(400, "unknown_action");
  }),
};
