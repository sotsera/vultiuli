# Vultiuli

Vultiuli preserves the dialect of Volta Mantovana by collecting recordings from the people who still speak it.

This repository will hold the native iOS app and its online part. For now it contains the online part: Supabase for login and data, Cloudflare R2 for the audio. No recordings, names or keys belong here.

## How the audio is protected

An invited member asks a Supabase function for a link, then uploads to or plays from Cloudflare R2 directly. The R2 key never leaves Supabase.

- `supabase/migrations/`: members, invitation codes, recordings, and who may touch them
- `supabase/functions/recording-links/`: checks the person and creates the link
- `tests/`: 13 tests with a generated tone; no real recordings

## What the app sends

`POST /functions/v1/recording-links` with the person's login token. The app creates the recording id (a lowercase UUID).

| Action | Other fields | Answer |
| --- | --- | --- |
| `upload` | `recordingId`, `contentType`, `byteSize` | A link valid for 15 minutes, plus headers to send with the file |
| `complete` | `recordingId` | `saved: true`, once the file in storage has the announced type and size |
| `listen` | `recordingId` | A link valid for 1 hour |

If an upload answers 412, the file is already there: call `complete`. If a link expired, ask for `upload` again with the same id. Swift writes UUIDs in capitals, so convert them to lowercase.

Limits: WAV, M4A or FLAC, up to 1 GB per file. Any active member can listen to every saved recording.

## Staying within the free storage

- New uploads stop once recordings would pass 9 GB in total (error `storage_full`, 507). That leaves 1 GB of the free 10 GB for backups.
- Each person can upload 1 GB in 24 hours, about 3 hours of uncompressed audio (`daily_limit_reached`, 429).
- A recording counts as soon as its link is given out. If its upload is abandoned, it keeps counting until its row is removed. Delete the file from R2 first, if there is one.
- The limits are at the top of `index.ts`.
- They cover recordings only. Backups, files added outside this function and the number of requests are not limited, though the free 1 million writes and 10 million reads a month are far above normal use.

## Running the tests

Start `supabase start`, an S3-compatible test store, and `supabase functions serve`, with the values below in `supabase/functions/.env` (ignored by git). Then run `npm install` and `tests/run.sh`. The tests used versitygw as the store, not R2.

## Settings on the real project

Edge Function secrets, entered in the Supabase dashboard:

- `R2_ENDPOINT`: `https://<ACCOUNT_ID>.eu.r2.cloudflarestorage.com` (the `.eu` is required for an EU bucket)
- `R2_BUCKET`
- `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`: an "Object Read & Write" token limited to this bucket

The project must sign logins with an asymmetric JWT key, not the legacy secret.
The first administrator is added by hand, once, in the SQL editor:
`insert into members (user_id, role) values ('<their user id>', 'admin');`

## Checks on a real project

`tests/real-project.mjs` checks an installed project and R2. All 25 checks passed on 30 December 2026: R2 enforces the announced type and size, the expiry in the link and "do not replace".

To repeat, logged in to the Supabase CLI: `node tests/real-project.mjs <project ref>`, adding `refusals` to store no file. It creates three temporary logins and removes them.

To install changes: `supabase db push --remote=<ref>` and `supabase functions deploy recording-links --use-api --remote=<ref>`.

## Before real use

- Turn off email sign-up in Supabase. Such a login gets no access without an invitation, but it is not needed.
- Add the first administrator.

## Not tested yet

- Apple and Google login
- Background uploads from an iPhone, and large files
- Waiting for a link to expire on the real R2 (tested on the stand-in store)
- The 9 GB total on the real project (tested locally)

## Licence

The code is under the [MIT licence](LICENSE). It does not cover the recordings, which are not part of this repository.
