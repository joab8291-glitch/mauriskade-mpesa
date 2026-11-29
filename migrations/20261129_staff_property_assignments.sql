-- Add property-scoped authorization for caretaker staff.
CREATE TABLE IF NOT EXISTS public.admin_staff_property_assignments (
 staff_id uuid NOT NULL REFERENCES public.admin_staff(id) ON DELETE CASCADE,
 property_id uuid NOT NULL REFERENCES public.properties(id) ON DELETE CASCADE,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (staff_id, property_id)
);
ALTER TABLE public.admin_staff_property_assignments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.admin_staff_property_assignments FROM anon, authenticated;
