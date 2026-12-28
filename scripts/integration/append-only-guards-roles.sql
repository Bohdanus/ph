-- The roles of the disposable stand-in. Roles belong to a cluster, so no database dump carries them: a restore
-- into a new cluster creates them from this file first.
create role king_owner nosuperuser;
create role service_role nosuperuser bypassrls;
-- A role that only inherits service_role, so effective privileges can be checked through membership.
create role service_member nosuperuser in role service_role;
