import { timingSafeEqual, base64ToBytes } from "./util.js";
import { buildSystemPrompt } from "./agentLoop.js";

const MAX_BODY_CHARS = 1_000_000;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function bearer(request) {
  const m = (request.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : "";
}

export function isPanelAuthorized(request, env) {
  if (!env.PANEL_TOKEN) return false;
  return timingSafeEqual(bearer(request), env.PANEL_TOKEN);
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > MAX_BODY_CHARS) throw new Error("بدنه‌ی درخواست بیش از حد بزرگ است.");
  try {
    const b = JSON.parse(text);
    return b && typeof b === "object" ? b : {};
  } catch {
    throw new Error("بدنه باید JSON معتبر باشد.");
  }
}

export async function handlePanelApi(request, env, getStub) {
  if (!env.PANEL_TOKEN) {
    return jsonResponse({ ok: false, error: "PANEL_TOKEN روی ورکر تنظیم نشده است." }, 503);
  }
  if (!isPanelAuthorized(request, env)) {
    return jsonResponse({ ok: false, error: "توکن نامعتبر است." }, 401);
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method;
  const stub = getStub(env);

  try {
    if (path === "/admin/api/ping" && method === "GET") {
      return jsonResponse({ ok: true });
    }

    if (path === "/admin/api/history" && method === "GET") {
      const scope = url.searchParams.get("scope") === "all" ? "all" : "window";
      const data = await stub.listMessagesForPanel({ scope });
      return jsonResponse({ ok: true, ...data });
    }

    if (path === "/admin/api/history/delete" && method === "POST") {
      const body = await readBody(request);
      const res = await stub.deleteMessages(body.ids);
      return jsonResponse({ ok: true, ...res });
    }

    const m = path.match(/^\/admin\/api\/history\/(\d+)$/);
    if (m) {
      const id = Number(m[1]);
      if (method === "DELETE") {
        const res = await stub.deleteMessages([id]);
        return jsonResponse({ ok: true, ...res });
      }
      if (method === "PATCH") {
        const body = await readBody(request);
        if (typeof body.content === "string") {
          return jsonResponse(await stub.updateMessageContent(id, body.content));
        }
        if (typeof body.tool_call_id === "string" && typeof body.arguments === "string") {
          return jsonResponse(await stub.updateToolCallArguments(id, body.tool_call_id, body.arguments));
        }
        if (Number.isInteger(body.remove_media_index)) {
          return jsonResponse(await stub.removeMediaRef(id, body.remove_media_index));
        }
        return jsonResponse({ ok: false, error: "یکی از فیلدهای content یا (tool_call_id و arguments) یا remove_media_index لازم است." }, 400);
      }
    }

    if (path === "/admin/api/system-prompt" && method === "GET") {
      const text = await buildSystemPrompt(stub);
      return jsonResponse({ ok: true, text, chars: text.length });
    }

    if (path === "/admin/api/media" && method === "GET") {
      const fileId = url.searchParams.get("file_id") || "";
      const cached = fileId ? await stub.getCachedMedia(fileId) : null;
      if (!cached) return jsonResponse({ ok: false, error: "این رسانه در کش نیست." }, 404);
      if (!/^image\/(jpeg|png|webp|gif)$/i.test(cached.mimeType || "")) {
        return jsonResponse({ ok: false, error: "نوع رسانه پشتیبانی نمی‌شود." }, 415);
      }
      return new Response(base64ToBytes(cached.base64), {
        headers: {
          "content-type": cached.mimeType,
          "cache-control": "private, max-age=300",
          "x-content-type-options": "nosniff",
        },
      });
    }

    return jsonResponse({ ok: false, error: "Not found" }, 404);
  } catch (err) {
    // Errors thrown by the DO methods are validation errors (Persian messages).
    return jsonResponse({ ok: false, error: String(err.message || err) }, 400);
  }
}
