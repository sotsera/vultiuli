-- Who may use the archive. A login without a row here gets nothing.
create table public.members (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  role       text not null check (role in ('collector', 'reviewer', 'admin')),
  active     boolean not null default true,
  created_at timestamptz not null default now()
);

-- Only a fingerprint of each code is kept, so reading this table reveals no usable code.
create table public.invitations (
  id          uuid primary key default gen_random_uuid(),
  code_hash   bytea not null unique,
  role        text not null check (role in ('collector', 'reviewer', 'admin')),
  created_by  uuid references auth.users (id) on delete set null,
  expires_at  timestamptz not null,
  redeemed_by uuid references auth.users (id) on delete set null,
  redeemed_at timestamptz
);

create table public.recordings (
  id           uuid primary key,
  created_by   uuid references auth.users (id) on delete set null,
  storage_key  text not null unique,
  content_type text not null,
  byte_size    bigint not null check (byte_size > 0),
  saved_at     timestamptz, -- empty until the file has been checked in storage
  created_at   timestamptz not null default now()
);

alter table public.members     enable row level security;
alter table public.invitations enable row level security;
alter table public.recordings  enable row level security;

revoke all on public.members, public.invitations, public.recordings from anon, authenticated;
grant select on public.members to authenticated;
grant select on public.members to service_role;
grant select, insert, update on public.recordings to service_role;

create policy "see your own membership" on public.members
  for select to authenticated using (user_id = (select auth.uid()));

create function public.hash_invitation_code(code text) returns bytea
language sql immutable set search_path = ''
as $$ select sha256(convert_to(upper(regexp_replace(code, '[^a-zA-Z0-9]', '', 'g')), 'UTF8')) $$;

-- Active admins only. Returns the code once; it cannot be looked up later.
create function public.create_invitation(invited_role text, valid_days int default 14) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; -- 32 symbols, no 0/O or 1/I
  bytes bytea := extensions.gen_random_bytes(12);
  code text := '';
begin
  if not exists (select 1 from public.members
                 where user_id = auth.uid() and role = 'admin' and active) then
    raise exception 'not_an_admin' using errcode = '42501';
  end if;
  if valid_days is null or valid_days not between 1 and 60 then
    raise exception 'invalid_duration' using errcode = '22023';
  end if;
  for i in 0..11 loop
    code := code || substr(alphabet, get_byte(bytes, i) % 32 + 1, 1);
    if i in (3, 7) then code := code || '-'; end if;
  end loop;
  insert into public.invitations (code_hash, role, created_by, expires_at)
  values (public.hash_invitation_code(code), invited_role, auth.uid(), now() + make_interval(days => valid_days));
  return code;
end $$;

-- Turns a logged-in person into a member. One code, one person.
create function public.redeem_invitation(code text) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  granted_role text;
begin
  if auth.uid() is null then
    raise exception 'not_logged_in' using errcode = '42501';
  end if;
  -- Also stops a deactivated person from coming back with another code.
  if exists (select 1 from public.members where user_id = auth.uid()) then
    raise exception 'already_a_member' using errcode = 'P0001';
  end if;
  update public.invitations
     set redeemed_by = auth.uid(), redeemed_at = now()
   where code_hash = public.hash_invitation_code(code)
     and redeemed_at is null and expires_at > now()
  returning role into granted_role;
  if granted_role is null then
    raise exception 'invalid_code' using errcode = 'P0001';
  end if;
  insert into public.members (user_id, role) values (auth.uid(), granted_role);
  return granted_role;
end $$;

revoke all on function public.hash_invitation_code(text) from public, anon, authenticated;
revoke all on function public.create_invitation(text, int) from public, anon;
revoke all on function public.redeem_invitation(text) from public, anon;
grant execute on function public.create_invitation(text, int) to authenticated;
grant execute on function public.redeem_invitation(text) to authenticated;

-- Sets space aside for a recording before any link is given out. Every recording counts,
-- uploaded or not, because a link that was handed out may still be used.
-- Returns null when there is room, otherwise the reason for refusing.
create function public.reserve_recording(
  recording_id uuid, member_id uuid, file_key text, file_type text, file_bytes bigint,
  total_limit bigint, daily_limit bigint
) returns text
language plpgsql set search_path = ''
as $$
begin
  -- One at a time, so simultaneous requests cannot all claim the same free space.
  perform pg_advisory_xact_lock(hashtext('reserve_recording'));
  if exists (select 1 from public.recordings where id = recording_id) then
    return null; -- already counted; the caller checks whose it is
  end if;
  if (select coalesce(sum(byte_size), 0) from public.recordings) + file_bytes > total_limit then
    return 'storage_full';
  end if;
  if (select coalesce(sum(byte_size), 0) from public.recordings
      where created_by = member_id and created_at > now() - interval '24 hours') + file_bytes > daily_limit then
    return 'daily_limit_reached';
  end if;
  insert into public.recordings (id, created_by, storage_key, content_type, byte_size)
  values (recording_id, member_id, file_key, file_type, file_bytes);
  return null;
end $$;

revoke all on function public.reserve_recording(uuid, uuid, text, text, bigint, bigint, bigint) from public, anon, authenticated;
grant execute on function public.reserve_recording(uuid, uuid, text, text, bigint, bigint, bigint) to service_role;
