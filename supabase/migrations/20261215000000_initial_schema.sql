-- =============================================================================
-- Vaultix: initial database schema (structure only, no user data)
--
-- Generated from the live project with:
--   npx supabase db dump --remote "<session-pooler-uri>" --schema public
--
-- Contents:
--   * Tables: credentials, folders, wrapped_keys, user_devices
--   * Row Level Security enabled on every table
--   * Owner policies: each user can only read/write rows where user_id = auth.uid()
--   * "require_mfa_aal2" (RESTRICTIVE): rows are only reachable from a session that
--     passed the second factor (TOTP), so a password alone never exposes vault data.
--     It must stay RESTRICTIVE; as PERMISSIVE it would OR with the owner policy and
--     let any aal2 user read every user's rows.
--
-- Restore into a new/empty project: Dashboard -> SQL Editor -> paste this file -> Run.
-- Dashboard-only settings are NOT included and must be set by hand:
--   Authentication -> Multi-Factor: TOTP enabled, "Limit duration of AAL1 sessions" on.
--
-- Emergency rollback of the MFA requirement (e.g. users locked out):
--   drop policy if exists "require_mfa_aal2" on public.credentials;
--   drop policy if exists "require_mfa_aal2" on public.folders;
--   drop policy if exists "require_mfa_aal2" on public.wrapped_keys;
--   drop policy if exists "require_mfa_aal2" on public.user_devices;
-- =============================================================================

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;


CREATE SCHEMA IF NOT EXISTS "public";


ALTER SCHEMA "public" OWNER TO "pg_database_owner";


COMMENT ON SCHEMA "public" IS 'standard public schema';


SET default_tablespace = '';

SET default_table_access_method = "heap";


CREATE TABLE IF NOT EXISTS "public"."credentials" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "folder_id" "uuid",
    "data_encrypted" "text" NOT NULL,
    "iv" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."credentials" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."folders" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "parent_id" "uuid",
    "name_encrypted" "text" NOT NULL,
    "iv" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."folders" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."user_devices" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "device_id" "text" NOT NULL,
    "device_type" "text" DEFAULT 'desktop'::"text" NOT NULL,
    "os_name" "text" DEFAULT 'Unknown OS'::"text" NOT NULL,
    "browser_name" "text" DEFAULT 'Unknown Browser'::"text" NOT NULL,
    "last_active" timestamp with time zone DEFAULT "now"(),
    "created_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."user_devices" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."wrapped_keys" (
    "user_id" "uuid" NOT NULL,
    "wrapped_data_key_mp" "text" NOT NULL,
    "wrapped_data_key_rp" "text" NOT NULL,
    "master_password_salt" "text" NOT NULL,
    "recovery_phrase_salt" "text" NOT NULL,
    "iv_mp" "text" NOT NULL,
    "iv_rp" "text" NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"()
);


ALTER TABLE "public"."wrapped_keys" OWNER TO "postgres";


ALTER TABLE ONLY "public"."credentials"
    ADD CONSTRAINT "credentials_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."folders"
    ADD CONSTRAINT "folders_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."user_devices"
    ADD CONSTRAINT "user_devices_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."user_devices"
    ADD CONSTRAINT "user_devices_user_id_device_id_key" UNIQUE ("user_id", "device_id");



ALTER TABLE ONLY "public"."wrapped_keys"
    ADD CONSTRAINT "wrapped_keys_pkey" PRIMARY KEY ("user_id");



ALTER TABLE ONLY "public"."credentials"
    ADD CONSTRAINT "credentials_folder_id_fkey" FOREIGN KEY ("folder_id") REFERENCES "public"."folders"("id");



ALTER TABLE ONLY "public"."credentials"
    ADD CONSTRAINT "credentials_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id");



ALTER TABLE ONLY "public"."folders"
    ADD CONSTRAINT "folders_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "public"."folders"("id");



ALTER TABLE ONLY "public"."folders"
    ADD CONSTRAINT "folders_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id");



ALTER TABLE ONLY "public"."user_devices"
    ADD CONSTRAINT "user_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."wrapped_keys"
    ADD CONSTRAINT "wrapped_keys_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id");



CREATE POLICY "Users can manage their own credentials" ON "public"."credentials" USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can manage their own folders" ON "public"."folders" USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can manage their own keys" ON "public"."wrapped_keys" USING (("auth"."uid"() = "user_id"));



CREATE POLICY "Users can view and manage their own devices" ON "public"."user_devices" USING (("auth"."uid"() = "user_id")) WITH CHECK (("auth"."uid"() = "user_id"));



ALTER TABLE "public"."credentials" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."folders" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "require_mfa_aal2" ON "public"."credentials" AS RESTRICTIVE TO "authenticated" USING ((( SELECT ("auth"."jwt"() ->> 'aal'::"text")) = 'aal2'::"text")) WITH CHECK ((( SELECT ("auth"."jwt"() ->> 'aal'::"text")) = 'aal2'::"text"));



CREATE POLICY "require_mfa_aal2" ON "public"."folders" AS RESTRICTIVE TO "authenticated" USING ((( SELECT ("auth"."jwt"() ->> 'aal'::"text")) = 'aal2'::"text")) WITH CHECK ((( SELECT ("auth"."jwt"() ->> 'aal'::"text")) = 'aal2'::"text"));



CREATE POLICY "require_mfa_aal2" ON "public"."user_devices" AS RESTRICTIVE TO "authenticated" USING ((( SELECT ("auth"."jwt"() ->> 'aal'::"text")) = 'aal2'::"text")) WITH CHECK ((( SELECT ("auth"."jwt"() ->> 'aal'::"text")) = 'aal2'::"text"));



CREATE POLICY "require_mfa_aal2" ON "public"."wrapped_keys" AS RESTRICTIVE TO "authenticated" USING ((( SELECT ("auth"."jwt"() ->> 'aal'::"text")) = 'aal2'::"text")) WITH CHECK ((( SELECT ("auth"."jwt"() ->> 'aal'::"text")) = 'aal2'::"text"));



ALTER TABLE "public"."user_devices" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."wrapped_keys" ENABLE ROW LEVEL SECURITY;


GRANT USAGE ON SCHEMA "public" TO "postgres";
GRANT USAGE ON SCHEMA "public" TO "anon";
GRANT USAGE ON SCHEMA "public" TO "authenticated";
GRANT USAGE ON SCHEMA "public" TO "service_role";



GRANT ALL ON TABLE "public"."credentials" TO "anon";
GRANT ALL ON TABLE "public"."credentials" TO "authenticated";
GRANT ALL ON TABLE "public"."credentials" TO "service_role";



GRANT ALL ON TABLE "public"."folders" TO "anon";
GRANT ALL ON TABLE "public"."folders" TO "authenticated";
GRANT ALL ON TABLE "public"."folders" TO "service_role";



GRANT ALL ON TABLE "public"."user_devices" TO "anon";
GRANT ALL ON TABLE "public"."user_devices" TO "authenticated";
GRANT ALL ON TABLE "public"."user_devices" TO "service_role";



GRANT ALL ON TABLE "public"."wrapped_keys" TO "anon";
GRANT ALL ON TABLE "public"."wrapped_keys" TO "authenticated";
GRANT ALL ON TABLE "public"."wrapped_keys" TO "service_role";



ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "service_role";






ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "service_role";






ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "service_role";







