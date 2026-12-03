// Returns a fresh 1-hour signed URL for an existing ZIP in `document-exports`.
// Used by the client to auto-recover when a previous URL has expired.
// Rate-limited (20/min) since it's cheap but must not be exploitable to enumerate paths.
import { corsHeaders } from "../_shared/cors.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { z } from "https://esm.sh/zod@3.23.8";
import { checkRateLimit, tooMany } from "../_shared/rate-limit.ts";

const Body = z.object({ storage_path: z.string().min(1).max(400) });

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status, headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "method not allowed" });

  try {
    const parsed = Body.safeParse(await req.json());
    if (!parsed.success) return json(400, { error: parsed.error.flatten() });
    const { storage_path } = parsed.data;

    const supa = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const auth = req.headers.get("authorization") ?? "";
    const jwt = auth.replace(/^Bearer\s+/i, "");
    const { data: userData } = jwt ? await supa.auth.getUser(jwt) : { data: { user: null } as any };
    if (!userData?.user) return json(401, { error: "unauthorized" });
    const uid = userData.user.id;

    const rl = await checkRateLimit(uid, "refresh-export-download-url", 20);
    if (!rl.allowed) return tooMany(rl.retry_after_seconds);

    // AuthZ: caller must be either the exporter, the target user, or an admin/assistant.
    // Storage path convention: `<exporterId>/<targetUserId>/<stamp>-<label>.zip`.
    const parts = storage_path.split("/");
    if (parts.length < 3) return json(400, { error: "invalid storage_path" });
    const [exporterId, targetUserId] = parts;

    let allowed = uid === exporterId || uid === targetUserId;
    let isMultiRegionAdmin = false;
    const { data: roles } = await supa.from("user_roles")
      .select("role").eq("user_id", uid);
    const roleList = (roles ?? []).map((r: any) => String(r.role));
    if (roleList.includes("admin")) {
      allowed = true;
      isMultiRegionAdmin = true;
    } else if (roleList.includes("admin_assistant")) {
      const { data: assignment } = await supa
        .from("admin_assistant_user_assignments")
        .select("id")
        .eq("assistant_id", uid)
        .eq("target_user_id", targetUserId)
        .limit(1);
      if (assignment && assignment.length > 0) {
        allowed = true;
        isMultiRegionAdmin = true;
      }
    }
    if (!allowed) return json(404, { error: "export not found" });

    // Confirm the ZIP actually exists in the audit log and enforce regional alignment.
    const { data: audit } = await supa.from("document_export_audit")
      .select("id, region, target_user_id").eq("storage_path", storage_path).limit(1);
    const auditRow = audit?.[0] as { id: string; region?: string | null; target_user_id?: string } | undefined;
    if (!auditRow) return json(404, { error: "export not found" });

    if (!isMultiRegionAdmin && auditRow.region) {
      const { data: callerProfile } = await supa
        .from("profiles")
        .select("preferred_country")
        .eq("user_id", uid)
        .maybeSingle();
      const callerRegion = String((callerProfile as any)?.preferred_country || "").trim().toLowerCase();
      const exportRegion = String(auditRow.region || "").trim().toLowerCase();
      if (!callerRegion || callerRegion !== exportRegion) {
        return json(404, { error: "export not found" });
      }
    }

    const { data, error } = await supa.storage
      .from("document-exports").createSignedUrl(storage_path, 3600);
    if (error) return json(500, { error: error.message });

    return new Response(JSON.stringify({ download_url: data?.signedUrl, expires_in: 3600 }), {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json",
        "Cache-Control": "private, no-store, max-age=0",
      },
    });
  } catch (e) {
    return json(500, { error: String(e) });
  }
});
