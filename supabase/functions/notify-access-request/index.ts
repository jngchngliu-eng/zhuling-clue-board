import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const secretKey = Deno.env.get("CLUE_SUPABASE_SECRET_KEY");
    const resendKey = Deno.env.get("RESEND_API_KEY");
    const fromEmail = Deno.env.get("RESEND_FROM_EMAIL");
    const authorization = request.headers.get("Authorization") || "";

    if (!supabaseUrl || !secretKey || !resendKey || !fromEmail) {
      throw new Error("server_configuration_missing");
    }
    if (!authorization.startsWith("Bearer ")) throw new Error("login_required");

    const token = authorization.slice(7);
    const admin = createClient(supabaseUrl, secretKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const userResult = await admin.auth.getUser(token);
    if (userResult.error || !userResult.data.user) throw new Error("invalid_session");

    const body = await request.json();
    const requestId = String(body.requestId || "");
    if (!requestId) throw new Error("request_id_required");

    const accessResult = await admin
      .from("permission_requests")
      .select("id,requester_id,requester_email,status,requested_at,projects!inner(name,owner_id)")
      .eq("id", requestId)
      .single();
    if (accessResult.error || !accessResult.data) throw new Error("request_not_found");

    const access = accessResult.data as {
      id: string;
      requester_id: string;
      requester_email: string;
      status: string;
      requested_at: string;
      projects: { name: string; owner_id: string };
    };
    if (access.requester_id !== userResult.data.user.id || access.status !== "pending") {
      throw new Error("request_access_denied");
    }

    const ownerResult = await admin.auth.admin.getUserById(access.projects.owner_id);
    const ownerEmail = ownerResult.data.user?.email;
    if (!ownerEmail) throw new Error("owner_email_missing");

    const emailResponse = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${resendKey}`,
        "Idempotency-Key": `clue-access-request-${access.id}-${access.requested_at}`,
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [ownerEmail],
        subject: `“${access.projects.name}”收到新的编辑申请`,
        html: `
          <div style="font-family:system-ui,-apple-system,'PingFang SC',sans-serif;color:#252520;line-height:1.8">
            <h2 style="font-family:serif;font-weight:500">新的编辑权限申请</h2>
            <p><strong>${escapeHtml(access.requester_email)}</strong> 申请编辑“${escapeHtml(access.projects.name)}”。</p>
            <p>请登录线索板，在“待审批的编辑申请”中批准或拒绝。</p>
          </div>
        `,
      }),
    });

    if (!emailResponse.ok) {
      const detail = await emailResponse.text();
      throw new Error(`email_send_failed:${detail}`);
    }

    return Response.json({ sent: true }, { headers: corsHeaders });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Response.json({ error: message }, { status: 400, headers: corsHeaders });
  }
});

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
