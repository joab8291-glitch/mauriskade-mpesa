-- Per-account staff login lockout and generic failure auditing.
ALTER TABLE public.admin_staff ADD COLUMN IF NOT EXISTS failed_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE public.admin_staff ADD COLUMN IF NOT EXISTS locked_until timestamptz;
