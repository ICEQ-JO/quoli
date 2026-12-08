import { HOSTED_SUPABASE } from "../../../shared/hosted.ts";

export const PROJECT_SERVICE_URL = import.meta.env.VITE_SUPABASE_URL || HOSTED_SUPABASE.url;
export const PROJECT_SERVICE_KEY =
  import.meta.env.VITE_SUPABASE_ANON_KEY ||
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
  HOSTED_SUPABASE.publishableKey;
