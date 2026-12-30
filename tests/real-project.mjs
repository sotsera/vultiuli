// Checks the installed function against the real Supabase project and R2, with a generated tone.
// Usage: node real-project.mjs <project ref>   (or "local")
// Needs a logged-in Supabase CLI. Prints no keys, tokens, passwords or links.
import { execSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ref = process.argv[2];
if (!/^([a-z]{20}|local)$/.test(ref ?? "")) throw new Error("Give the project ref");
const local = ref === "local";
const CLI = "npx --yes supabase@3.8.0";
const env = { ...process.env, SUPABASE_YES: "1", DO_NOT_TRACK: "1" };
const dir = mkdtempSync(join(tmpdir(), "vultiuli-"));
const cli = (args) => execSync(`${CLI} ${args}`, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
function sql(text) {
  const file = join(dir, "q.sql");
  writeFileSync(file, text);
  return cli(`db query ${local ? "" : `--remote=${ref}`} --file "${file}"`);
}
function publishableKey() {
  if (local) return process.env.PUBLISHABLE_KEY;
  const out = cli(`projects api-keys --project-ref ${ref} -o json`);
  const key = out.match(/sb_publishable_[\w-]+/)?.[0];
  if (!key) throw new Error("No publishable key found");
  return key;
}
const url = local ? "http://127.0.0.1:54321" : `https://${ref}.supabase.co`;
const key = publishableKey();

async function api(path, token, body) {
  const r = await fetch(url + path, {
    method: "POST",
    headers: { apikey: key, "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const ask = (who, body) => api("/functions/v1/recording-links", who?.token, body);
const send = (to, method, headers = {}, data, wait = false) => new Promise((ok, bad) => {
  const r = (to.startsWith("https:") ? https : http).request(to, { method, headers, agent: false }, (res) => {
    const parts = [];
    res.on("data", (d) => parts.push(d)).on("end", () => ok({ status: res.statusCode, body: Buffer.concat(parts) }));
    res.on("error", bad);
  }).on("error", (e) => ok({ status: `connection error ${e.code}`, body: Buffer.alloc(0) }));
  if (!wait) return r.end(data);
  // Storage may refuse and hang up while the file is still being sent, which hides its answer.
  // So send the headers first, and the file only if no answer comes within 5 seconds.
  r.flushHeaders();
  const timer = setTimeout(() => r.end(data), 5000);
  r.on("response", (res) => { clearTimeout(timer); res.on("end", () => r.destroy()); });
});

const n = 48000, audio = Buffer.alloc(44 + n * 2);
audio.write("RIFF", 0); audio.writeUInt32LE(36 + n * 2, 4); audio.write("WAVEfmt ", 8); audio.writeUInt32LE(16, 16);
audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22); audio.writeUInt32LE(n, 24); audio.writeUInt32LE(n * 2, 28);
audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34); audio.write("data", 36); audio.writeUInt32LE(n * 2, 40);
for (let i = 0; i < n; i++) audio.writeInt16LE(Math.round(9000 * Math.sin(i * 2 * Math.PI * 440 / n)), 44 + i * 2);

let failed = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? "ok    " : "FAILED"} ${name}${ok ? "" : ` (got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)})`}`);
}

const people = ["admin", "collector", "stranger"].map((name) => ({
  id: randomUUID(), email: `vultiuli-trial-${name}-${randomUUID()}@example.com`, password: randomBytes(18).toString("hex"),
}));
const [admin, collector, stranger] = people;
const ids = people.map((p) => `'${p.id}'`).join(",");
let storedKey;
checks: try {
  sql(`do $do$ begin
${people.map((p) => `insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at,
    raw_app_meta_data, raw_user_meta_data, confirmation_token, recovery_token, email_change, email_change_token_new)
  values ('00000000-0000-0000-0000-000000000000', '${p.id}', 'authenticated', 'authenticated', '${p.email}',
    extensions.crypt('${p.password}', extensions.gen_salt('bf')), now(), now(), now(),
    '{"provider":"email","providers":["email"]}', '{}', '', '', '', '');
  insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
  values ('${p.id}', '${p.id}', '{"sub":"${p.id}","email":"${p.email}"}', 'email', now(), now());`).join("\n")}
insert into public.members (user_id, role) values ('${admin.id}', 'admin');
end $do$;`);
  for (const p of people) {
    const r = await api("/auth/v1/token?grant_type=password", null, { email: p.email, password: p.password });
    if (r.status !== 200) throw new Error(`Test login failed: ${r.status} ${r.body?.error_code ?? r.body?.msg}`);
    p.token = r.body.access_token;
  }

  const id = randomUUID();
  const upload = { action: "upload", recordingId: id, contentType: "audio/wav", byteSize: audio.length };
  check("no login is refused", (await ask(null, upload)).status, 401);
  check("a login without invitation is refused", (await ask(collector, upload)).body?.error, "not_a_member");
  check("only an admin can create a code", (await api("/rest/v1/rpc/create_invitation", collector.token, { invited_role: "admin" })).status, 403);
  const code = await api("/rest/v1/rpc/create_invitation", admin.token, { invited_role: "collector" });
  check("an admin creates a code", code.status, 200);
  check("the code makes the person a collector", (await api("/rest/v1/rpc/redeem_invitation", collector.token, { code: code.body })).body, "collector");
  check("the code works only once", (await api("/rest/v1/rpc/redeem_invitation", stranger.token, { code: code.body })).body?.message, "invalid_code");

  const link = await ask(collector, upload);
  check("an invited person gets an upload link", link.status, 200);
  if (link.status !== 200) throw new Error(`Function answered ${JSON.stringify(link.body)}`);
  const { url: put, headers: H } = link.body;
  storedKey = new URL(put).pathname.slice(1);
  if (!local) check("the link points to the EU storage", new URL(put).host.endsWith(".eu.r2.cloudflarestorage.com"), true);
  check("another file type is refused by storage", (await send(put, "PUT", { ...H, "content-type": "text/html" }, audio)).status, 403);
  const bigger = Buffer.concat([audio, audio]);
  check("a bigger file is refused by storage", (await send(put, "PUT", { ...H, "content-length": bigger.length }, bigger, true)).status, 403);
  const { "if-none-match": _, ...unguarded } = H;
  const bare = (await send(put, "PUT", unguarded, audio)).status;
  check("leaving out the replace protection is refused", bare >= 400, true);
  check("a stretched link is refused", (await send(put.replace("X-Amz-Expires=900", "X-Amz-Expires=9000"), "PUT", H, audio, true)).status, 403);
  check("nothing was stored so far", (await ask(collector, { action: "complete", recordingId: id })).body?.error, "not_uploaded");
  if (process.argv[3] === "refusals") break checks; // stops before anything is stored
  check("the right file uploads", (await send(put, "PUT", H, audio)).status, 200);
  check("the same link cannot replace it", (await send(put, "PUT", H, audio)).status, 412);
  check("the upload link cannot delete", (await send(put, "DELETE")).status, 403);
  check("the recording is saved", (await ask(collector, { action: "complete", recordingId: id })).body, { saved: true });

  const listen = await ask(admin, { action: "listen", recordingId: id });
  check("another member gets a listening link", listen.status, 200);
  const heard = await send(listen.body.url, "GET");
  check("the audio comes back identical", heard.status === 200 && heard.body.equals(audio), true);
  check("part of the audio can be played", (await send(listen.body.url, "GET", { range: "bytes=0-99" })).status, 206);
  check("the listening link cannot delete", (await send(listen.body.url, "DELETE")).status, 403);
  const open = (await send(listen.body.url.split("?")[0], "GET")).status;
  check("without a link the file is private", open >= 400 && open < 500, true);
  check("a stranger cannot listen", (await ask(stranger, { action: "listen", recordingId: id })).body?.error, "not_a_member");

  const half = () => ask(collector, { ...upload, recordingId: randomUUID(), byteSize: 5e8 });
  const daily = await Promise.all([half(), half(), half()]);
  check("the daily limit holds for simultaneous requests", daily.map((r) => r.status).sort(), [200, 429, 429]);
  sql(`update public.members set active = false where user_id = '${collector.id}';`);
  check("a removed person is refused at once", (await ask(collector, { action: "listen", recordingId: id })).body?.error, "not_a_member");
} catch (e) {
  failed++;
  console.log("STOPPED", [e.stdout, e.stderr, e.stdout ? '' : e.message].filter(Boolean).join(' '));
} finally {
  try {
    sql(`do $do$ begin delete from public.recordings where created_by in (${ids}); delete from public.invitations where created_by in (${ids}); delete from auth.users where id in (${ids}); end $do$;`);
    console.log("Test logins and database rows removed.");
  } catch (e) {
    failed++;
    console.log("CLEANUP FAILED", [e.stdout, e.stderr, e.stdout ? '' : e.message].filter(Boolean).join(' '));
  }
  rmSync(dir, { recursive: true, force: true });
}
if (storedKey && process.argv[3] !== "refusals") console.log(`Test file possibly still in storage: ${storedKey}`);
console.log(failed ? `${failed} problem(s)` : "All checks passed");
process.exitCode = failed ? 1 : 0;
