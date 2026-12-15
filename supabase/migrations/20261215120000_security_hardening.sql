-- =============================================================================
-- Vaultix: security hardening
--
-- Run this BEFORE deploying the app version that uses it
-- (Dashboard -> SQL Editor -> paste -> Run). Every change is additive and safe for the
-- currently deployed app: new columns are nullable or have a default matching the old
-- behaviour. The whole script runs in one transaction: it either fully applies or not at all.
--
--  1. wrapped_keys.kdf_iterations   PBKDF2 cost per vault; old rows = 300000, the app
--                                   re-wraps them at 600000 on the next unlock.
--  2. user_devices.session_id       links a device to its auth session, so revoking the
--                                   device also ends that session.
--     user_devices.biometric_*      biometric enrollment (public key) stored server-side,
--                                   so clearing browser storage cannot switch the gate off.
--  3. Indexes on user_id / parent ids (every query and RLS check filters on them).
--  4. Composite foreign keys: a credential/folder can only reference a folder of the
--     SAME user (RLS alone does not stop pointing at someone else's folder id).
--  5. "require_active_session" (RESTRICTIVE): a revoked or signed-out session loses
--     access immediately, not only when its access token expires.
--  6. revoke_device(): deletes the device row and its auth session, own devices only.
--
-- Emergency rollback of step 5 only (if users are unexpectedly locked out):
--   drop policy if exists "require_active_session" on public.credentials;
--   drop policy if exists "require_active_session" on public.folders;
--   drop policy if exists "require_active_session" on public.wrapped_keys;
--   drop policy if exists "require_active_session" on public.user_devices;
-- =============================================================================

begin;

-- 1. KDF cost per vault ---------------------------------------------------------
alter table public.wrapped_keys
  add column if not exists kdf_iterations integer not null default 300000;

alter table public.wrapped_keys
  add constraint wrapped_keys_kdf_iterations_check check (kdf_iterations >= 100000);

-- 2. Device session link + server-side biometric enrollment ---------------------------
alter table public.user_devices
  add column if not exists session_id uuid,
  add column if not exists biometric_credential_id text,
  add column if not exists biometric_public_key text,
  add column if not exists biometric_algorithm integer;

alter table public.user_devices
  add constraint user_devices_biometric_complete_check check (
    (biometric_credential_id is null and biometric_public_key is null and biometric_algorithm is null)
    or (biometric_credential_id is not null and biometric_public_key is not null and biometric_algorithm in (-7, -257))
  );

-- 3. Indexes ----------------------------------------------------------------------------
create index if not exists credentials_user_id_idx on public.credentials (user_id);
create index if not exists credentials_folder_id_idx on public.credentials (folder_id);
create index if not exists folders_user_id_idx on public.folders (user_id);
create index if not exists folders_parent_id_idx on public.folders (parent_id);

-- 4. Folder references must stay inside one user's vault -----------------------------------
alter table public.folders
  add constraint folders_id_user_id_key unique (id, user_id);

alter table public.credentials drop constraint if exists credentials_folder_id_fkey;
alter table public.credentials
  add constraint credentials_folder_same_owner_fkey
  foreign key (folder_id, user_id) references public.folders (id, user_id);

alter table public.folders drop constraint if exists folders_parent_id_fkey;
alter table public.folders
  add constraint folders_parent_same_owner_fkey
  foreign key (parent_id, user_id) references public.folders (id, user_id);

-- 5. Only sessions that still exist may touch vault data ---------------------------------------
-- Lives in a schema the API does not expose, so it is not callable via /rpc.
create schema if not exists private;

create or replace function private.is_current_session_active()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from auth.sessions s
    where s.id = nullif(auth.jwt() ->> 'session_id', '')::uuid
      and s.user_id = auth.uid()
  );
$$;

revoke all on function private.is_current_session_active() from public;
grant usage on schema private to authenticated;
grant execute on function private.is_current_session_active() to authenticated;

create policy "require_active_session" on public.credentials
  as restrictive for all to authenticated
  using ((select private.is_current_session_active()))
  with check ((select private.is_current_session_active()));

create policy "require_active_session" on public.folders
  as restrictive for all to authenticated
  using ((select private.is_current_session_active()))
  with check ((select private.is_current_session_active()));

create policy "require_active_session" on public.wrapped_keys
  as restrictive for all to authenticated
  using ((select private.is_current_session_active()))
  with check ((select private.is_current_session_active()));

create policy "require_active_session" on public.user_devices
  as restrictive for all to authenticated
  using ((select private.is_current_session_active()))
  with check ((select private.is_current_session_active()));

-- 6. Remote logout ---------------------------------------------------------------------------
create or replace function public.revoke_device(p_device_record_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session_id uuid;
begin
  -- Same bar as the table policies: a signed-in, MFA-verified, still-active session.
  if auth.uid() is null
     or (auth.jwt() ->> 'aal') is distinct from 'aal2'
     or not private.is_current_session_active() then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  delete from public.user_devices
  where id = p_device_record_id
    and user_id = auth.uid()
  returning session_id into v_session_id;

  if not found then
    raise exception 'Device not found' using errcode = 'P0002';
  end if;

  -- Ending the session also deletes its refresh tokens (cascade in the auth schema).
  if v_session_id is not null then
    delete from auth.sessions
    where id = v_session_id
      and user_id = auth.uid();
  end if;
end;
$$;

revoke all on function public.revoke_device(uuid) from public, anon;
grant execute on function public.revoke_device(uuid) to authenticated;

commit;
