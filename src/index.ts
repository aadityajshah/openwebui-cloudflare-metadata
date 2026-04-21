export interface Env {
  CF_ACCOUNT_ID: string;
  CF_API_TOKEN: string;
  OWUI_API_KEY: string;
  OWUI_BASE_URL: string;
  CF_ACCESS_CLIENT_ID: string;
  CF_ACCESS_CLIENT_SECRET: string;
  SYNC_TOKEN: string;
}

// ─── Cloudflare AI catalog types ─────────────────────────────────────────────

interface CFModel {
  id: string;          // e.g. "@cf/meta/llama-3.1-8b-instruct"
  name: string;
  description: string;
  task: { name: string };
  tags: string[];
  properties: { property_id: string; value: string }[];
}

// ─── Open WebUI model type ────────────────────────────────────────────────────

interface OWUIModel {
  id: string;
  base_model_id: null;
  name: string;
  meta: {
    profile_image_url: string;
    description: string;
    tags: { name: string }[];
  };
  params: Record<string, unknown>;
  is_active: boolean;
}

interface OWUIExportedModel {
  id: string;
  base_model_id: string | null;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const OWUI_PREFIX = "workers-ai/";
const FALLBACK_ICON = "https://developers.cloudflare.com/favicon.ico";

// ─── Fetch all CF Workers AI models (paginated) ───────────────────────────────

async function fetchCFModels(accountId: string, apiToken: string): Promise<CFModel[]> {
  const all: CFModel[] = [];
  let page = 1;

  while (true) {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/models/search?per_page=100&page=${page}`,
      { headers: { Authorization: `Bearer ${apiToken}` } }
    );

    if (!res.ok) {
      throw new Error(`CF API error ${res.status}: ${await res.text()}`);
    }

    const json = await res.json() as { result: CFModel[]; success: boolean };
    if (!json.success || json.result.length === 0) break;

    all.push(...json.result);
    if (json.result.length < 100) break;
    page++;
  }

  return all;
}

// ─── Scrape per-author logo URLs from CF docs ─────────────────────────────────

async function fetchAuthorLogos(): Promise<Record<string, string>> {
  const res = await fetch("https://developers.cloudflare.com/workers-ai/models/");

  if (!res.ok) {
    console.warn(`Could not fetch CF docs page (${res.status}), icons will use fallback`);
    return {};
  }

  const html = await res.text();

  // SVG assets follow the pattern: /_astro/{author}.{hash}.svg
  const matches = [...html.matchAll(/\/_astro\/([a-zA-Z0-9]+)\.[a-zA-Z0-9]+\.svg/g)];
  const logos: Record<string, string> = {};

  for (const match of matches) {
    const author = match[1].toLowerCase();
    if (!logos[author]) {
      logos[author] = `https://developers.cloudflare.com${match[0]}`;
    }
  }

  return logos;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function extractAuthor(modelName: string): string {
  // "@cf/meta/llama-3.1-8b-instruct" → "meta"
  // "@hf/thebloke/..." → "thebloke"
  const parts = modelName.split("/");
  return parts.length >= 2 ? parts[1].toLowerCase() : "cloudflare";
}

function extractDisplayName(modelName: string): string {
  // "@cf/meta/llama-3.1-8b-instruct" → "llama-3.1-8b-instruct"
  const parts = modelName.split("/");
  return parts[parts.length - 1] ?? modelName;
}

function slugify(str: string): string {
  return str.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
}

// ─── Build Open WebUI model payload from CF catalog entry ─────────────────────

function buildModelPayload(cf: CFModel, logos: Record<string, string>): OWUIModel {
  // cf.name is the model path e.g. "@cf/meta/llama-3.1-8b-instruct"
  // cf.id is a UUID used internally by Cloudflare — not used by Open WebUI
  const modelPath = cf.name;
  const author = extractAuthor(modelPath);
  const icon = logos[author] ?? FALLBACK_ICON;

  const rawTags = [
    { name: slugify(cf.task?.name ?? "general") },
    { name: author },
    ...(cf.tags ?? []).map(t => ({ name: slugify(t) })),
  ];

  // Deduplicate
  const seen = new Set<string>();
  const tags = rawTags.filter(t => {
    if (!t.name || seen.has(t.name)) return false;
    seen.add(t.name);
    return true;
  });

  return {
    id: `${OWUI_PREFIX}${modelPath}`,
    base_model_id: null,
    name: extractDisplayName(modelPath),
    meta: {
      profile_image_url: icon,
      description: cf.description ?? "",
      tags,
    },
    params: {},
    is_active: true,
  };
}

// ─── Shared OWUI request headers ─────────────────────────────────────────────

function owuiHeaders(apiKey: string, accessClientId: string, accessClientSecret: string, syncToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    "User-Agent": "owui-model-sync/1.0",
    "x-sync-token": syncToken,
    "CF-Access-Client-Id": accessClientId,
    "CF-Access-Client-Secret": accessClientSecret,
  };
}

// ─── Delete stale Type B (custom preset) records for workers-ai/ models ───────

async function purgeStaleModels(baseUrl: string, apiKey: string, accessClientId: string, accessClientSecret: string, syncToken: string): Promise<number> {
  const headers = owuiHeaders(apiKey, accessClientId, accessClientSecret, syncToken);

  // Export all model records from Open WebUI
  const res = await fetch(`${baseUrl}/api/v1/models/export`, { headers });
  const rawText = await res.text();

  if (!res.ok) {
    console.warn(`Could not export models for purge check (${res.status}): ${rawText.slice(0, 200)}`);
    return 0;
  }

  let models: OWUIExportedModel[];
  try {
    models = JSON.parse(rawText) as OWUIExportedModel[];
  } catch {
    console.warn(`Export returned non-JSON (${res.status}): ${rawText.slice(0, 200)}`);
    return 0;
  }

  // Find Type B records: workers-ai/ prefix AND base_model_id is non-null
  const stale = models.filter(
    m => m.id.startsWith(OWUI_PREFIX) && m.base_model_id !== null
  );

  if (stale.length === 0) {
    console.log("No stale Type B records found");
    return 0;
  }

  console.log(`Purging ${stale.length} stale Type B records...`);

  // Delete each one
  let deleted = 0;
  for (const model of stale) {
    const del = await fetch(`${baseUrl}/api/v1/models/model/delete`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: model.id }),
    });
    if (del.ok) {
      deleted++;
    } else {
      console.warn(`Failed to delete stale model ${model.id}: ${del.status}`);
    }
  }

  console.log(`Purged ${deleted} stale records`);
  return deleted;
}

// ─── Update models in Open WebUI via /model/update ───────────────────────────

async function syncToOpenWebUI(
  models: OWUIModel[],
  baseUrl: string,
  apiKey: string,
  accessClientId: string,
  accessClientSecret: string,
  syncToken: string,
): Promise<{ success: boolean; count: number; failed: number; error?: string }> {
  const headers = owuiHeaders(apiKey, accessClientId, accessClientSecret, syncToken);

  let updated = 0;
  let failed = 0;

  for (const model of models) {
    // Try update first
    const updateRes = await fetch(`${baseUrl}/api/v1/models/model/update`, {
      method: "POST",
      headers,
      body: JSON.stringify(model),
    });

    if (updateRes.ok) {
      updated++;
      continue;
    }

    // If record doesn't exist yet, create it
    // OpenWebUI returns 401 with "could not find" body for missing models (not 404)
    const updateText = await updateRes.text();
    const notFound = updateRes.status === 404 ||
      (updateRes.status === 401 && updateText.includes("could not find"));

    if (notFound) {
      const createRes = await fetch(`${baseUrl}/api/v1/models/create`, {
        method: "POST",
        headers,
        body: JSON.stringify(model),
      });

      if (createRes.ok) {
        updated++;
      } else {
        const text = await createRes.text();
        console.warn(`Failed to create ${model.id} (${createRes.status}): ${text.slice(0, 100)}`);
        failed++;
      }
      continue;
    }

    console.warn(`Failed to update ${model.id} (${updateRes.status}): ${updateText.slice(0, 100)}`);
    failed++;
  }

  return { success: failed === 0, count: updated, failed };
}

// ─── Core sync pipeline ───────────────────────────────────────────────────────

async function runSync(env: Env) {
  console.log("Starting OWUI model sync...");

  const [cfModels, logos] = await Promise.all([
    fetchCFModels(env.CF_ACCOUNT_ID, env.CF_API_TOKEN),
    fetchAuthorLogos(),
  ]);

  console.log(`Fetched ${cfModels.length} CF models, ${Object.keys(logos).length} author logos`);

  await purgeStaleModels(env.OWUI_BASE_URL, env.OWUI_API_KEY, env.CF_ACCESS_CLIENT_ID, env.CF_ACCESS_CLIENT_SECRET, env.SYNC_TOKEN);

  const payload = cfModels.map(m => buildModelPayload(m, logos));
  const result = await syncToOpenWebUI(payload, env.OWUI_BASE_URL, env.OWUI_API_KEY, env.CF_ACCESS_CLIENT_ID, env.CF_ACCESS_CLIENT_SECRET, env.SYNC_TOKEN);

  if (result.success) {
    console.log(`Sync complete: ${result.count} models updated`);
  } else {
    console.log(`Sync complete with errors: ${result.count} updated, ${result.failed} failed`);
  }

  return result;
}

// ─── Worker entry points ──────────────────────────────────────────────────────

export default {
  // Manual HTTP trigger: GET /sync
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/sync") {
      try {
        const result = await runSync(env);
        return Response.json(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("Sync error:", message);
        return Response.json({ success: false, error: message }, { status: 500 });
      }
    }

    // Debug route: tests Access headers against the export endpoint directly
    if (url.pathname === "/debug-access") {
      const res = await fetch(`${env.OWUI_BASE_URL}/api/v1/models/export`, {
        headers: owuiHeaders(env.OWUI_API_KEY, env.CF_ACCESS_CLIENT_ID, env.CF_ACCESS_CLIENT_SECRET, env.SYNC_TOKEN),
      });
      const text = await res.text();
      return Response.json({
        status: res.status,
        content_type: res.headers.get("content-type"),
        body_preview: text.slice(0, 300),
        cf_access_client_id_set: !!env.CF_ACCESS_CLIENT_ID,
        cf_access_client_secret_set: !!env.CF_ACCESS_CLIENT_SECRET,
      });
    }

    // Debug CF catalog: shows raw fields of first 2 models from CF API
    if (url.pathname === "/debug-cf") {
      const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/ai/models/search?per_page=2&page=1`,
        { headers: { Authorization: `Bearer ${env.CF_API_TOKEN}` } }
      );
      const json = await res.json() as { result: unknown[] };
      return Response.json({ first_2: json.result });
    }

    // Test update: directly updates one model via /model/update and reads it back
    if (url.pathname === "/test-update") {
      const headers = owuiHeaders(env.OWUI_API_KEY, env.CF_ACCESS_CLIENT_ID, env.CF_ACCESS_CLIENT_SECRET, env.SYNC_TOKEN);

      const testPayload = {
        id: "workers-ai/@cf/meta/llama-3.1-8b-instruct",
        base_model_id: null,
        name: "Llama 3.1 8B Instruct",
        meta: {
          profile_image_url: "https://developers.cloudflare.com/favicon.ico",
          description: "Test description from sync worker",
          tags: [{ name: "text-generation" }, { name: "meta" }],
        },
        params: {},
        is_active: true,
      };

      const updateRes = await fetch(`${env.OWUI_BASE_URL}/api/v1/models/model/update`, {
        method: "POST",
        headers,
        body: JSON.stringify(testPayload),
      });
      const updateBody = await updateRes.text();

      // Read it back
      const modelId = encodeURIComponent("workers-ai/@cf/meta/llama-3.1-8b-instruct");
      const readRes = await fetch(`${env.OWUI_BASE_URL}/api/v1/models/model?id=${modelId}`, { headers });
      const readBody = await readRes.text();

      return Response.json({
        update_status: updateRes.status,
        update_response: updateBody.slice(0, 500),
        read_back: readBody.slice(0, 500),
      });
    }

    // Check route: fetches a specific model by ID and lists all models
    if (url.pathname === "/check") {
      const headers = owuiHeaders(env.OWUI_API_KEY, env.CF_ACCESS_CLIENT_ID, env.CF_ACCESS_CLIENT_SECRET, env.SYNC_TOKEN);

      // Try fetching a known model by ID
      const modelId = encodeURIComponent("workers-ai/@cf/meta/llama-3.1-8b-instruct");
      const modelRes = await fetch(`${env.OWUI_BASE_URL}/api/v1/models/model?id=${modelId}`, { headers });
      const modelText = await modelRes.text();

      // Also check the models list endpoint
      const listRes = await fetch(`${env.OWUI_BASE_URL}/api/v1/models/list`, { headers });
      const listText = await listRes.text();
      let listParsed: unknown;
      try { listParsed = JSON.parse(listText); } catch { listParsed = listText.slice(0, 300); }
      const items = (listParsed as { items?: unknown[] })?.items ?? [];

      return Response.json({
        specific_model_status: modelRes.status,
        specific_model: modelText.slice(0, 500),
        list_total: items.length,
        list_first_3: items.slice(0, 3),
      });
    }

    // Debug POST: makes a minimal POST to /api/v1/models/model/update and returns raw response
    // This lets us see what origin actually returns before the Snippet can intercept it
    if (url.pathname === "/debug-post") {
      const headers = owuiHeaders(env.OWUI_API_KEY, env.CF_ACCESS_CLIENT_ID, env.CF_ACCESS_CLIENT_SECRET, env.SYNC_TOKEN);

      const testPayload = {
        id: "workers-ai/@cf/meta/llama-3.1-8b-instruct",
        base_model_id: null,
        name: "Llama 3.1 8B Instruct",
        meta: {
          profile_image_url: FALLBACK_ICON,
          description: "debug-post test",
          tags: [{ name: "text-generation" }],
        },
        params: {},
        is_active: true,
      };

      const res = await fetch(`${env.OWUI_BASE_URL}/api/v1/models/model/update`, {
        method: "POST",
        headers,
        body: JSON.stringify(testPayload),
      });

      const body = await res.text();

      return Response.json({
        status: res.status,
        ok: res.ok,
        redirected: res.redirected,
        content_type: res.headers.get("content-type"),
        body_preview: body.slice(0, 800),
        request_headers_sent: {
          authorization_set: !!env.OWUI_API_KEY,
          cf_access_client_id_set: !!env.CF_ACCESS_CLIENT_ID,
          cf_access_client_secret_set: !!env.CF_ACCESS_CLIENT_SECRET,
          sync_token_set: !!env.SYNC_TOKEN,
        },
      });
    }

    return new Response(
      "owui-model-sync\n\nGET /sync         — trigger a manual sync\nGET /debug-access — test Access token (GET)\nGET /debug-post   — test POST to update endpoint\nGET /debug-cf     — show raw CF catalog\nGET /test-update  — update + read back one model\nGET /check        — check a known model + list",
      { status: 200, headers: { "Content-Type": "text/plain" } }
    );
  },

  // Cron trigger: every Monday at 06:00 UTC
  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    try {
      await runSync(env);
    } catch (err) {
      console.error("Scheduled sync error:", err instanceof Error ? err.message : String(err));
    }
  },
};
