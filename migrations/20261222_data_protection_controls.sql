ALTER TABLE public.rent_leases ADD COLUMN IF NOT EXISTS national_id_ciphertext text;
ALTER TABLE public.admin_staff DROP CONSTRAINT IF EXISTS admin_staff_role_check;
ALTER TABLE public.admin_staff ADD CONSTRAINT admin_staff_role_check CHECK(role IN ('owner','manager','finance','caretaker'));
ALTER TABLE public.admin_staff ADD COLUMN IF NOT EXISTS totp_secret_ciphertext text;
ALTER TABLE public.admin_staff ADD COLUMN IF NOT EXISTS totp_pending_ciphertext text;
ALTER TABLE public.admin_staff ADD COLUMN IF NOT EXISTS totp_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE public.admin_staff ADD COLUMN IF NOT EXISTS totp_last_counter bigint;
ALTER TABLE public.admin_staff_sessions ADD COLUMN IF NOT EXISTS mfa_verified boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS public.privacy_requests (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
 lease_id uuid REFERENCES public.rent_leases(id) ON DELETE SET NULL,
 request_type text NOT NULL CHECK(request_type IN ('access','export','correction','erasure','restriction')),
 details text, status text NOT NULL DEFAULT 'submitted' CHECK(status IN ('submitted','identity_check','in_review','approved','rejected','completed')),
 response_note text, requested_at timestamptz NOT NULL DEFAULT now(), reviewed_by text, reviewed_at timestamptz, completed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS privacy_requests_status_idx ON public.privacy_requests(status,requested_at DESC);
CREATE INDEX IF NOT EXISTS privacy_requests_user_idx ON public.privacy_requests(user_id,requested_at DESC);
ALTER TABLE public.privacy_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.privacy_requests FROM PUBLIC, anon, authenticated;
CREATE TABLE IF NOT EXISTS public.privacy_retention_policies (
 data_category text PRIMARY KEY, retention_days integer NOT NULL CHECK(retention_days BETWEEN 30 AND 36500),
 action text NOT NULL CHECK(action IN ('delete','anonymise','review')), enabled boolean NOT NULL DEFAULT false,
 updated_by text, updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.privacy_retention_policies(data_category,retention_days,action,enabled) VALUES
 ('expired_staff_sessions',90,'delete',true),('failed_auth_audit',365,'delete',false),
 ('ended_tenancy_national_id',2555,'delete',false),('ended_tenancy_contact_details',2555,'anonymise',false)
ON CONFLICT(data_category) DO NOTHING;
ALTER TABLE public.privacy_retention_policies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.privacy_retention_policies FROM PUBLIC, anon, authenticated;

ALTER TABLE public.rent_approvals DROP CONSTRAINT IF EXISTS rent_approvals_independent_approver_check;
ALTER TABLE public.rent_approvals ADD CONSTRAINT rent_approvals_independent_approver_check CHECK(decided_by IS NULL OR decided_by <> requested_by) NOT VALID;
