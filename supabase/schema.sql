-- 烛灵线索板：Supabase 数据库、权限与编辑锁
-- 在 Supabase Dashboard → SQL Editor 中完整执行一次。

create extension if not exists pgcrypto;

create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null default '未命名线索板',
  document jsonb not null default '{}'::jsonb,
  version bigint not null default 1,
  public_enabled boolean not null default false,
  public_token uuid not null default gen_random_uuid() unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.project_members (
  project_id uuid not null references public.projects(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'editor' check (role = 'editor'),
  created_at timestamptz not null default now(),
  primary key (project_id, user_id)
);

create table if not exists public.edit_invites (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  created_by uuid not null references auth.users(id) on delete cascade,
  token uuid not null default gen_random_uuid() unique,
  active boolean not null default true,
  expires_at timestamptz not null default (now() + interval '30 days'),
  created_at timestamptz not null default now()
);

create table if not exists public.permission_requests (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  invite_id uuid references public.edit_invites(id) on delete set null,
  requester_id uuid not null references auth.users(id) on delete cascade,
  requester_email text not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  requested_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by uuid references auth.users(id) on delete set null,
  unique (project_id, requester_id)
);

create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null,
  title text not null,
  body text not null default '',
  payload jsonb not null default '{}'::jsonb,
  read_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.edit_locks (
  project_id uuid primary key references public.projects(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  user_email text not null,
  acquired_at timestamptz not null default now(),
  heartbeat_at timestamptz not null default now()
);

create index if not exists projects_owner_idx on public.projects(owner_id);
create index if not exists project_members_user_idx on public.project_members(user_id);
create index if not exists permission_requests_owner_lookup_idx on public.permission_requests(project_id, status);
create index if not exists notifications_user_idx on public.notifications(user_id, created_at desc);
create index if not exists edit_locks_heartbeat_idx on public.edit_locks(heartbeat_at);

create or replace function public.touch_project_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists projects_touch_updated_at on public.projects;
create trigger projects_touch_updated_at
before update on public.projects
for each row execute function public.touch_project_updated_at();

create or replace function public.is_project_owner(p_project_id uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.projects p
    where p.id = p_project_id and p.owner_id = auth.uid()
  );
$$;

create or replace function public.is_project_editor(p_project_id uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.project_members m
    where m.project_id = p_project_id and m.user_id = auth.uid() and m.role = 'editor'
  );
$$;

create or replace function public.can_access_project(p_project_id uuid)
returns boolean
language sql stable security definer set search_path = public
as $$
  select public.is_project_owner(p_project_id) or public.is_project_editor(p_project_id);
$$;

alter table public.projects enable row level security;
alter table public.project_members enable row level security;
alter table public.edit_invites enable row level security;
alter table public.permission_requests enable row level security;
alter table public.notifications enable row level security;
alter table public.edit_locks enable row level security;

drop policy if exists projects_select_accessible on public.projects;
create policy projects_select_accessible on public.projects
for select to authenticated
using (owner_id = auth.uid() or public.is_project_editor(id));

drop policy if exists members_select_self_or_owner on public.project_members;
create policy members_select_self_or_owner on public.project_members
for select to authenticated
using (user_id = auth.uid() or public.is_project_owner(project_id));

drop policy if exists requests_select_requester_or_owner on public.permission_requests;
create policy requests_select_requester_or_owner on public.permission_requests
for select to authenticated
using (requester_id = auth.uid() or public.is_project_owner(project_id));

drop policy if exists notifications_select_own on public.notifications;
create policy notifications_select_own on public.notifications
for select to authenticated using (user_id = auth.uid());

drop policy if exists notifications_update_own on public.notifications;
create policy notifications_update_own on public.notifications
for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists locks_select_accessible on public.edit_locks;
create policy locks_select_accessible on public.edit_locks
for select to authenticated using (public.can_access_project(project_id));

grant select on public.projects, public.project_members, public.permission_requests, public.notifications, public.edit_locks to authenticated;
grant update (read_at) on public.notifications to authenticated;

create or replace function public.create_project(p_name text, p_document jsonb)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_project public.projects;
begin
  if auth.uid() is null then raise exception 'login_required' using errcode = '42501'; end if;
  insert into public.projects(owner_id, name, document)
  values (auth.uid(), coalesce(nullif(trim(p_name), ''), '未命名线索板'), coalesce(p_document, '{}'::jsonb))
  returning * into v_project;
  return jsonb_build_object(
    'id', v_project.id, 'name', v_project.name, 'version', v_project.version,
    'role', 'owner', 'updated_at', v_project.updated_at
  );
end;
$$;

create or replace function public.list_my_projects()
returns table (
  project_id uuid,
  name text,
  role text,
  version bigint,
  updated_at timestamptz,
  owner_email text,
  public_enabled boolean
)
language sql stable security definer set search_path = public, auth
as $$
  select p.id,
         p.name,
         case when p.owner_id = auth.uid() then 'owner' else 'editor' end,
         p.version,
         p.updated_at,
         coalesce(u.email, ''),
         p.public_enabled
  from public.projects p
  left join auth.users u on u.id = p.owner_id
  where p.owner_id = auth.uid()
     or exists (
       select 1 from public.project_members m
       where m.project_id = p.id and m.user_id = auth.uid()
     )
  order by p.updated_at desc;
$$;

create or replace function public.get_project(p_project_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = public, auth
as $$
declare
  v_project public.projects;
  v_role text;
  v_owner_email text;
  v_lock jsonb;
begin
  if not public.can_access_project(p_project_id) then
    raise exception 'project_access_denied' using errcode = '42501';
  end if;
  select * into v_project from public.projects where id = p_project_id;
  v_role := case when v_project.owner_id = auth.uid() then 'owner' else 'editor' end;
  select coalesce(email, '') into v_owner_email from auth.users where id = v_project.owner_id;
  select jsonb_build_object(
    'user_id', l.user_id,
    'user_email', l.user_email,
    'acquired_at', l.acquired_at,
    'heartbeat_at', l.heartbeat_at
  ) into v_lock
  from public.edit_locks l
  where l.project_id = p_project_id and l.heartbeat_at > now() - interval '45 seconds';

  return jsonb_build_object(
    'id', v_project.id,
    'name', v_project.name,
    'document', v_project.document,
    'version', v_project.version,
    'role', v_role,
    'owner_email', v_owner_email,
    'public_enabled', v_project.public_enabled,
    'public_token', case when v_role = 'owner' then v_project.public_token else null end,
    'lock', v_lock,
    'updated_at', v_project.updated_at
  );
end;
$$;

create or replace function public.save_project(p_project_id uuid, p_document jsonb, p_expected_version bigint)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_project public.projects;
  v_has_lock boolean;
begin
  if not public.can_access_project(p_project_id) then
    raise exception 'project_access_denied' using errcode = '42501';
  end if;
  select exists (
    select 1 from public.edit_locks l
    where l.project_id = p_project_id
      and l.user_id = auth.uid()
      and l.heartbeat_at > now() - interval '45 seconds'
  ) into v_has_lock;
  if not v_has_lock then raise exception 'edit_lock_required' using errcode = '42501'; end if;

  update public.projects
  set document = coalesce(p_document, '{}'::jsonb),
      name = coalesce(nullif(trim(p_document->>'name'), ''), name),
      version = version + 1
  where id = p_project_id and version = p_expected_version
  returning * into v_project;

  if not found then raise exception 'version_conflict' using errcode = '40001'; end if;
  return jsonb_build_object('version', v_project.version, 'updated_at', v_project.updated_at, 'name', v_project.name);
end;
$$;

create or replace function public.acquire_edit_lock(p_project_id uuid, p_force boolean default false)
returns jsonb
language plpgsql security definer set search_path = public, auth
as $$
declare
  v_owner uuid;
  v_email text;
  v_lock public.edit_locks;
begin
  if not public.can_access_project(p_project_id) then
    raise exception 'project_access_denied' using errcode = '42501';
  end if;
  select owner_id into v_owner from public.projects where id = p_project_id;
  select coalesce(email, '') into v_email from auth.users where id = auth.uid();
  perform pg_advisory_xact_lock(hashtextextended(p_project_id::text, 0));
  delete from public.edit_locks
  where project_id = p_project_id and heartbeat_at <= now() - interval '45 seconds';
  select * into v_lock from public.edit_locks where project_id = p_project_id for update;

  if not found then
    insert into public.edit_locks(project_id, user_id, user_email)
    values (p_project_id, auth.uid(), v_email)
    returning * into v_lock;
    return jsonb_build_object('acquired', true, 'user_id', v_lock.user_id, 'user_email', v_lock.user_email);
  end if;

  if v_lock.user_id = auth.uid() then
    update public.edit_locks set heartbeat_at = now() where project_id = p_project_id returning * into v_lock;
    return jsonb_build_object('acquired', true, 'user_id', v_lock.user_id, 'user_email', v_lock.user_email);
  end if;

  if p_force and v_owner = auth.uid() then
    update public.edit_locks
    set user_id = auth.uid(), user_email = v_email, acquired_at = now(), heartbeat_at = now()
    where project_id = p_project_id returning * into v_lock;
    return jsonb_build_object('acquired', true, 'forced', true, 'user_id', v_lock.user_id, 'user_email', v_lock.user_email);
  end if;

  return jsonb_build_object(
    'acquired', false, 'user_id', v_lock.user_id, 'user_email', v_lock.user_email,
    'acquired_at', v_lock.acquired_at, 'heartbeat_at', v_lock.heartbeat_at
  );
end;
$$;

create or replace function public.heartbeat_edit_lock(p_project_id uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
begin
  update public.edit_locks set heartbeat_at = now()
  where project_id = p_project_id and user_id = auth.uid();
  return found;
end;
$$;

create or replace function public.release_edit_lock(p_project_id uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
begin
  delete from public.edit_locks
  where project_id = p_project_id and user_id = auth.uid();
  return found;
end;
$$;

create or replace function public.set_public_sharing(p_project_id uuid, p_enabled boolean)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_project public.projects;
begin
  if not public.is_project_owner(p_project_id) then
    raise exception 'owner_required' using errcode = '42501';
  end if;
  update public.projects set public_enabled = p_enabled where id = p_project_id returning * into v_project;
  return jsonb_build_object('enabled', v_project.public_enabled, 'token', v_project.public_token);
end;
$$;

create or replace function public.rotate_public_share_token(p_project_id uuid)
returns uuid
language plpgsql security definer set search_path = public
as $$
declare v_token uuid;
begin
  if not public.is_project_owner(p_project_id) then
    raise exception 'owner_required' using errcode = '42501';
  end if;
  update public.projects set public_token = gen_random_uuid() where id = p_project_id returning public_token into v_token;
  return v_token;
end;
$$;

create or replace function public.get_public_project(p_token uuid)
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare v_project public.projects;
begin
  select * into v_project from public.projects
  where public_token = p_token and public_enabled = true;
  if not found then raise exception 'public_link_unavailable' using errcode = '22023'; end if;
  return jsonb_build_object(
    'id', v_project.id, 'name', v_project.name, 'document', v_project.document,
    'version', v_project.version, 'updated_at', v_project.updated_at
  );
end;
$$;

create or replace function public.create_edit_invite(p_project_id uuid)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare v_invite public.edit_invites;
begin
  if not public.is_project_owner(p_project_id) then
    raise exception 'owner_required' using errcode = '42501';
  end if;
  insert into public.edit_invites(project_id, created_by)
  values (p_project_id, auth.uid()) returning * into v_invite;
  return jsonb_build_object('token', v_invite.token, 'expires_at', v_invite.expires_at);
end;
$$;

create or replace function public.inspect_edit_invite(p_token uuid)
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare v_name text;
begin
  select p.name into v_name
  from public.edit_invites i join public.projects p on p.id = i.project_id
  where i.token = p_token and i.active = true and i.expires_at > now();
  if not found then raise exception 'invite_unavailable' using errcode = '22023'; end if;
  return jsonb_build_object('project_name', v_name, 'role', 'editor');
end;
$$;

create or replace function public.request_edit_access(p_token uuid)
returns jsonb
language plpgsql security definer set search_path = public, auth
as $$
declare
  v_invite public.edit_invites;
  v_project public.projects;
  v_email text;
  v_request public.permission_requests;
  v_existing public.permission_requests;
begin
  if auth.uid() is null then raise exception 'login_required' using errcode = '42501'; end if;
  select * into v_invite from public.edit_invites
  where token = p_token and active = true and expires_at > now();
  if not found then raise exception 'invite_unavailable' using errcode = '22023'; end if;
  select * into v_project from public.projects where id = v_invite.project_id;
  if v_project.owner_id = auth.uid() or public.is_project_editor(v_project.id) then
    return jsonb_build_object('status', 'approved', 'project_id', v_project.id, 'project_name', v_project.name);
  end if;
  select * into v_existing from public.permission_requests
  where project_id = v_project.id and requester_id = auth.uid();
  if found and v_existing.status = 'pending' then
    return jsonb_build_object(
      'status', 'pending', 'created', false, 'request_id', v_existing.id,
      'project_id', v_project.id, 'project_name', v_project.name
    );
  end if;
  select coalesce(email, '') into v_email from auth.users where id = auth.uid();
  insert into public.permission_requests(project_id, invite_id, requester_id, requester_email, status, requested_at, decided_at, decided_by)
  values (v_project.id, v_invite.id, auth.uid(), v_email, 'pending', now(), null, null)
  on conflict (project_id, requester_id) do update
    set invite_id = excluded.invite_id, requester_email = excluded.requester_email,
        status = 'pending', requested_at = now(), decided_at = null, decided_by = null
  returning * into v_request;

  insert into public.notifications(user_id, kind, title, body, payload)
  values (
    v_project.owner_id, 'access_request', '新的编辑权限申请',
    v_email || ' 申请编辑“' || v_project.name || '”。',
    jsonb_build_object('request_id', v_request.id, 'project_id', v_project.id)
  );
  return jsonb_build_object(
    'status', 'pending', 'created', true, 'request_id', v_request.id,
    'project_id', v_project.id, 'project_name', v_project.name
  );
end;
$$;

create or replace function public.list_pending_access_requests()
returns table (
  request_id uuid,
  project_id uuid,
  project_name text,
  requester_email text,
  requested_at timestamptz
)
language sql stable security definer set search_path = public
as $$
  select r.id, r.project_id, p.name, r.requester_email, r.requested_at
  from public.permission_requests r
  join public.projects p on p.id = r.project_id
  where p.owner_id = auth.uid() and r.status = 'pending'
  order by r.requested_at desc;
$$;

create or replace function public.approve_access_request(p_request_id uuid)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare v_request public.permission_requests; v_project public.projects;
begin
  select * into v_request from public.permission_requests where id = p_request_id for update;
  if not found then raise exception 'request_not_found' using errcode = '22023'; end if;
  select * into v_project from public.projects where id = v_request.project_id;
  if v_project.owner_id <> auth.uid() then raise exception 'owner_required' using errcode = '42501'; end if;
  insert into public.project_members(project_id, user_id, role)
  values (v_request.project_id, v_request.requester_id, 'editor')
  on conflict (project_id, user_id) do update set role = 'editor';
  update public.permission_requests
  set status = 'approved', decided_at = now(), decided_by = auth.uid()
  where id = p_request_id;
  insert into public.notifications(user_id, kind, title, body, payload)
  values (
    v_request.requester_id, 'access_approved', '编辑权限已批准',
    '你现在可以编辑“' || v_project.name || '”。',
    jsonb_build_object('project_id', v_project.id)
  );
  return jsonb_build_object('approved', true, 'project_id', v_project.id);
end;
$$;

create or replace function public.reject_access_request(p_request_id uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare v_request public.permission_requests; v_project public.projects;
begin
  select * into v_request from public.permission_requests where id = p_request_id for update;
  if not found then raise exception 'request_not_found' using errcode = '22023'; end if;
  select * into v_project from public.projects where id = v_request.project_id;
  if v_project.owner_id <> auth.uid() then raise exception 'owner_required' using errcode = '42501'; end if;
  update public.permission_requests
  set status = 'rejected', decided_at = now(), decided_by = auth.uid()
  where id = p_request_id;
  insert into public.notifications(user_id, kind, title, body, payload)
  values (
    v_request.requester_id, 'access_rejected', '编辑权限申请未通过',
    '“' || v_project.name || '”的所有者没有批准本次申请。',
    jsonb_build_object('project_id', v_project.id)
  );
  return true;
end;
$$;

create or replace function public.list_project_members(p_project_id uuid)
returns table (user_id uuid, email text, role text, created_at timestamptz)
language sql stable security definer set search_path = public, auth
as $$
  select m.user_id, coalesce(u.email, ''), m.role, m.created_at
  from public.project_members m
  left join auth.users u on u.id = m.user_id
  where m.project_id = p_project_id and public.is_project_owner(p_project_id)
  order by m.created_at;
$$;

create or replace function public.revoke_project_member(p_project_id uuid, p_user_id uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
begin
  if not public.is_project_owner(p_project_id) then raise exception 'owner_required' using errcode = '42501'; end if;
  delete from public.project_members where project_id = p_project_id and user_id = p_user_id;
  delete from public.edit_locks where project_id = p_project_id and user_id = p_user_id;
  return true;
end;
$$;

create or replace function public.mark_notifications_read()
returns boolean
language plpgsql security definer set search_path = public
as $$
begin
  update public.notifications set read_at = now() where user_id = auth.uid() and read_at is null;
  return true;
end;
$$;

create or replace function public.delete_project(p_project_id uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
begin
  if not public.is_project_owner(p_project_id) then raise exception 'owner_required' using errcode = '42501'; end if;
  delete from public.projects where id = p_project_id;
  return true;
end;
$$;

revoke all on function public.create_project(text, jsonb) from public;
revoke all on function public.list_my_projects() from public;
revoke all on function public.get_project(uuid) from public;
revoke all on function public.save_project(uuid, jsonb, bigint) from public;
revoke all on function public.acquire_edit_lock(uuid, boolean) from public;
revoke all on function public.heartbeat_edit_lock(uuid) from public;
revoke all on function public.release_edit_lock(uuid) from public;
revoke all on function public.set_public_sharing(uuid, boolean) from public;
revoke all on function public.rotate_public_share_token(uuid) from public;
revoke all on function public.create_edit_invite(uuid) from public;
revoke all on function public.request_edit_access(uuid) from public;
revoke all on function public.list_pending_access_requests() from public;
revoke all on function public.approve_access_request(uuid) from public;
revoke all on function public.reject_access_request(uuid) from public;
revoke all on function public.list_project_members(uuid) from public;
revoke all on function public.revoke_project_member(uuid, uuid) from public;
revoke all on function public.mark_notifications_read() from public;
revoke all on function public.delete_project(uuid) from public;

grant execute on function public.create_project(text, jsonb) to authenticated;
grant execute on function public.list_my_projects() to authenticated;
grant execute on function public.get_project(uuid) to authenticated;
grant execute on function public.save_project(uuid, jsonb, bigint) to authenticated;
grant execute on function public.acquire_edit_lock(uuid, boolean) to authenticated;
grant execute on function public.heartbeat_edit_lock(uuid) to authenticated;
grant execute on function public.release_edit_lock(uuid) to authenticated;
grant execute on function public.set_public_sharing(uuid, boolean) to authenticated;
grant execute on function public.rotate_public_share_token(uuid) to authenticated;
grant execute on function public.create_edit_invite(uuid) to authenticated;
grant execute on function public.request_edit_access(uuid) to authenticated;
grant execute on function public.list_pending_access_requests() to authenticated;
grant execute on function public.approve_access_request(uuid) to authenticated;
grant execute on function public.reject_access_request(uuid) to authenticated;
grant execute on function public.list_project_members(uuid) to authenticated;
grant execute on function public.revoke_project_member(uuid, uuid) to authenticated;
grant execute on function public.mark_notifications_read() to authenticated;
grant execute on function public.delete_project(uuid) to authenticated;

revoke all on function public.get_public_project(uuid) from public;
revoke all on function public.inspect_edit_invite(uuid) from public;
grant execute on function public.get_public_project(uuid) to anon, authenticated;
grant execute on function public.inspect_edit_invite(uuid) to anon, authenticated;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'edit_locks'
  ) then alter publication supabase_realtime add table public.edit_locks; end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'notifications'
  ) then alter publication supabase_realtime add table public.notifications; end if;
end;
$$;
