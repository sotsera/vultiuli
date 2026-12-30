// Runs against the local Supabase stack and an S3-compatible test store. Uses a generated tone only.
import test, { before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import http from "node:http";
import { AwsV4Signer } from "aws4fetch";

const { API_URL, PUBLISHABLE_KEY, DB_URL, R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = process.env;
const sql = (q) => execFileSync("psql", [DB_URL, "-qAtc", q], { encoding: "utf8" }).trim();
const TYPE = "audio/wav";

function tone(seconds = 1) {
  const n = 48000 * seconds, b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(48000, 24); b.writeUInt32LE(96000, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(9000 * Math.sin(i * 2 * Math.PI * 440 / 48000)), 44 + i * 2);
  return b;
}
const audio = tone();

async function api(path, token, body, method = "POST") {
  const r = await fetch(API_URL + path, {
    method,
    headers: { apikey: PUBLISHABLE_KEY, "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const ask = (token, body) => api("/functions/v1/recording-links", token, body);
const rpc = (name, token, body) => api(`/rest/v1/rpc/${name}`, token, body);
async function person() {
  const r = await api("/auth/v1/signup", null, { email: `${randomUUID()}@example.com`, password: randomUUID() });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { token: r.body.access_token, id: r.body.user.id };
}
// node:http, because fetch would not let a test send a wrong Content-Length.
const send = (url, method, headers = {}, data) => new Promise((ok, bad) => {
  const r = http.request(url, { method, headers }, (res) => {
    const parts = [];
    res.on("data", (d) => parts.push(d)).on("end", () => ok({ status: res.statusCode, body: Buffer.concat(parts) }));
  }).on("error", bad);
  r.end(data);
});
const newUpload = (over = {}) => ({ action: "upload", recordingId: randomUUID(), contentType: TYPE, byteSize: audio.length, ...over });
async function savedRecording(who) {
  const u = newUpload(), link = await ask(who.token, u);
  assert.equal(link.status, 200, JSON.stringify(link.body));
  assert.equal((await send(link.body.url, "PUT", link.body.headers, audio)).status, 200);
  assert.equal((await ask(who.token, { action: "complete", recordingId: u.recordingId })).status, 200);
  return { id: u.recordingId, link: link.body };
}

let admin, anna, bruno, stranger;
before(async () => {
  [admin, anna, bruno, stranger] = await Promise.all([person(), person(), person(), person()]);
  sql(`insert into members (user_id, role) values ('${admin.id}', 'admin')`);
  for (const p of [anna, bruno]) {
    const code = await rpc("create_invitation", admin.token, { invited_role: "collector" });
    assert.equal(code.status, 200, JSON.stringify(code.body));
    p.code = code.body;
    const r = await rpc("redeem_invitation", p.token, { code: p.code.toLowerCase().replaceAll("-", " ") });
    assert.equal(r.body, "collector");
  }
});

test("a member uploads, saves and another member listens back to the identical file", async () => {
  const { id } = await savedRecording(anna);
  const link = await ask(bruno.token, { action: "listen", recordingId: id });
  assert.equal(link.status, 200);
  const got = await send(link.body.url, "GET");
  assert.equal(got.status, 200);
  assert.ok(got.body.equals(audio));
  const part = await send(link.body.url, "GET", { range: "bytes=0-99" });
  assert.equal(part.status, 206);
  assert.ok(!JSON.stringify(link.body).includes(R2_SECRET_ACCESS_KEY));
});

test("no login, a forged login and a login without invitation are refused", async () => {
  assert.equal((await ask(null, newUpload())).status, 401);
  assert.equal((await ask(PUBLISHABLE_KEY, newUpload())).status, 401);
  const [h, p, s] = anna.token.split(".");
  const claims = { ...JSON.parse(Buffer.from(p, "base64url")), sub: admin.id };
  const forged = Buffer.from(JSON.stringify(claims)).toString("base64url");
  assert.equal((await ask(`${h}.${forged}.${s}`, newUpload())).status, 401);
  const none = Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url");
  assert.equal((await ask(`${none}.${p}.`, newUpload())).status, 401);
  const { id } = await savedRecording(anna);
  for (const body of [newUpload(), { action: "listen", recordingId: id }, { action: "complete", recordingId: id }]) {
    const r = await ask(stranger.token, body);
    assert.deepEqual([r.status, r.body.error], [403, "not_a_member"]);
  }
});

test("a removed member is refused at once, and a new code does not bring them back", async () => {
  const p = await person();
  sql(`insert into members (user_id, role) values ('${p.id}', 'collector')`);
  assert.equal((await ask(p.token, newUpload())).status, 200);
  sql(`update members set active = false where user_id = '${p.id}'`);
  assert.equal((await ask(p.token, newUpload())).status, 403);
  const code = (await rpc("create_invitation", admin.token, { invited_role: "collector" })).body;
  assert.equal((await rpc("redeem_invitation", p.token, { code })).body.message, "already_a_member");
});

test("invitation codes: admins only, single use even at the same moment, and they expire", async () => {
  for (const p of [anna, stranger]) {
    assert.equal((await rpc("create_invitation", p.token, { invited_role: "admin" })).status, 403);
  }
  assert.ok((await rpc("create_invitation", null, { invited_role: "admin" })).status >= 400);
  assert.equal((await rpc("redeem_invitation", stranger.token, { code: anna.code })).body.message, "invalid_code");
  assert.equal((await rpc("redeem_invitation", stranger.token, { code: "" })).body.message, "invalid_code");

  const code = (await rpc("create_invitation", admin.token, { invited_role: "collector" })).body;
  const crowd = await Promise.all(Array.from({ length: 6 }, person));
  const tries = await Promise.all(crowd.map((p) => rpc("redeem_invitation", p.token, { code })));
  assert.equal(tries.filter((r) => r.status === 200).length, 1);

  const old = (await rpc("create_invitation", admin.token, { invited_role: "collector" })).body;
  sql(`update invitations set expires_at = now() - interval '1 second' where code_hash = hash_invitation_code('${old}')`);
  assert.equal((await rpc("redeem_invitation", stranger.token, { code: old })).body.message, "invalid_code");
});

test("nobody can change the tables directly from the app", async () => {
  const self = { user_id: stranger.id, role: "admin" };
  assert.equal((await api("/rest/v1/members", stranger.token, self)).status, 403);
  assert.equal((await api(`/rest/v1/members?user_id=eq.${anna.id}`, anna.token, { role: "admin" }, "PATCH")).status, 403);
  for (const t of ["invitations", "recordings"]) {
    assert.equal((await api(`/rest/v1/${t}`, anna.token, undefined, "GET")).status, 403);
  }
  const mine = await api("/rest/v1/members", anna.token, undefined, "GET");
  assert.deepEqual(mine.body.map((m) => m.user_id), [anna.id]);
});

test("an upload link accepts only the announced file, once", async () => {
  const link = (await ask(anna.token, newUpload())).body;
  const put = (headers, data = audio, url = link.url, method = "PUT") => send(url, method, headers, data);
  const H = link.headers;
  assert.equal((await put({ ...H, "content-type": "text/html" })).status, 403);
  const bigger = Buffer.concat([audio, audio]);
  assert.equal((await put({ ...H, "content-length": bigger.length }, bigger)).status, 403);
  const { "if-none-match": _, ...unguarded } = H;
  assert.ok((await put(unguarded)).status >= 400);
  assert.equal((await put(H, audio, link.url.replace("recordings/", "recordings/x"))).status, 403);
  assert.equal((await put({}, undefined, link.url, "GET")).status, 403);
  assert.equal((await put({}, undefined, link.url, "DELETE")).status, 403);
  assert.equal((await put(H)).status, 200);
  assert.equal((await put(H)).status, 412);
});

test("a listen link cannot upload or delete, and the store has no public access", async () => {
  const { id } = await savedRecording(anna);
  const { url } = (await ask(anna.token, { action: "listen", recordingId: id })).body;
  assert.equal((await send(url, "PUT", {}, audio)).status, 403);
  assert.equal((await send(url, "DELETE")).status, 403);
  assert.equal((await send(url.split("?")[0], "GET")).status, 403);
  assert.equal((await send(`${R2_ENDPOINT}/${R2_BUCKET}?list-type=2`, "GET")).status, 403);
});

test("an expired link is refused", async () => {
  const key = new URL((await savedRecording(anna)).link.url).pathname;
  const at = (ms) => new Date(Date.now() - ms).toISOString().replace(/[:-]|\.\d{3}/g, "");
  const link = async (ms) => (await new AwsV4Signer({
    method: "GET", url: `${R2_ENDPOINT}${key}?X-Amz-Expires=60`, accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY, service: "s3", region: "auto", signQuery: true, datetime: at(ms),
  }).sign()).url;
  assert.equal((await send(await link(0), "GET")).status, 200);
  assert.equal((await send(await link(120_000), "GET")).status, 403);
});

test("asking again renews a link, but never for someone else's or a finished recording", async () => {
  const u = newUpload();
  assert.equal((await ask(anna.token, u)).status, 200);
  assert.equal((await ask(anna.token, u)).status, 200);
  assert.equal((await ask(anna.token, { ...u, byteSize: 5 })).body.error, "different_file");
  assert.equal((await ask(bruno.token, u)).body.error, "not_your_recording");
  assert.equal((await ask(bruno.token, { action: "complete", recordingId: u.recordingId })).body.error, "not_your_recording");
  assert.equal((await ask(anna.token, { action: "complete", recordingId: u.recordingId })).body.error, "not_uploaded");
  assert.equal((await ask(anna.token, { action: "listen", recordingId: u.recordingId })).status, 404);
  const { id } = await savedRecording(anna);
  assert.equal((await ask(anna.token, { ...u, recordingId: id })).body.error, "already_saved");
});

test("malformed requests are refused", async () => {
  const bad = [
    [{ recordingId: "../../secret" }, "invalid_recording_id"], [{ recordingId: 7 }, "invalid_recording_id"],
    [{ contentType: "text/html" }, "unsupported_audio_type"], [{ contentType: "constructor" }, "unsupported_audio_type"],
    [{ byteSize: 0 }, "invalid_size"], [{ byteSize: 2 ** 31 }, "invalid_size"], [{ byteSize: "10" }, "invalid_size"],
    [{ action: "delete" }, "unknown_action"],
  ];
  for (const [over, error] of bad) {
    const r = await ask(anna.token, newUpload(over));
    assert.deepEqual([r.status, r.body.error], [400, error]);
  }
  assert.equal((await ask(anna.token, null)).status, 400);
});

const GB = 1e9;
async function collector() {
  const p = await person();
  sql(`insert into members (user_id, role) values ('${p.id}', 'collector')`);
  return p;
}

test("uploads stop at 9 GB in total, even when everyone asks at the same moment", async () => {
  const crowd = await Promise.all(Array.from({ length: 8 }, collector));
  const filler = randomUUID();
  // Leaves room for exactly three more files of 1 MB.
  sql(`insert into recordings (id, storage_key, content_type, byte_size)
       select '${filler}', '${filler}', '${TYPE}', ${9 * GB - 3e6} - coalesce(sum(byte_size), 0) from recordings`);
  const asked = crowd.map(() => newUpload({ byteSize: 1e6 }));
  try {
    const got = await Promise.all(crowd.map((p, i) => ask(p.token, asked[i])));
    assert.equal(got.filter((r) => r.status === 200).length, 3);
    const no = got.filter((r) => r.status !== 200);
    assert.ok(no.every((r) => r.status === 507 && r.body.error === "storage_full" && !r.body.url));
    assert.equal(sql("select sum(byte_size) from recordings"), String(9 * GB));
    const i = got.findIndex((r) => r.status === 200);
    assert.equal((await ask(crowd[i].token, asked[i])).status, 200); // renewing takes no extra space
  } finally {
    sql(`delete from recordings where id in ('${[filler, ...asked.map((a) => a.recordingId)].join("','")}')`);
  }
});

test("one person can upload 1 GB a day, without affecting others", async () => {
  const [p, other] = await Promise.all([collector(), collector()]);
  const half = () => newUpload({ byteSize: GB / 2 });
  try {
    const got = await Promise.all(Array.from({ length: 5 }, () => ask(p.token, half())));
    assert.equal(got.filter((r) => r.status === 200).length, 2);
    assert.ok(got.filter((r) => r.status !== 200).every((r) => r.status === 429 && r.body.error === "daily_limit_reached"));
    assert.equal((await ask(other.token, half())).status, 200);
    sql(`update recordings set created_at = now() - interval '25 hours' where created_by = '${p.id}'`);
    assert.equal((await ask(p.token, half())).status, 200);
  } finally {
    sql(`delete from recordings where created_by in ('${p.id}', '${other.id}')`);
  }
});

test("the app cannot call the reservation itself with its own limits", async () => {
  const r = await rpc("reserve_recording", anna.token, {
    recording_id: randomUUID(), member_id: anna.id, file_key: "x", file_type: TYPE, file_bytes: 1, total_limit: 1e15, daily_limit: 1e15,
  });
  assert.equal(r.status, 403);
});
