# OWUI Model Sync

A Cloudflare Worker that automatically synchronizes AI models from Cloudflare Workers AI catalog to an Open WebUI instance.

## What It Does

This worker keeps your Open WebUI model catalog in sync with Cloudflare's Workers AI model offerings:

1. **Fetches** all available AI models from the Cloudflare Workers AI catalog
2. **Scrapes** vendor logos from Cloudflare documentation for visual identification
3. **Transforms** Cloudflare model metadata into Open WebUI format
4. **Upserts** models to Open WebUI (creates new, updates existing)
5. **Purges** stale custom preset records that may conflict with synced models
6. **Runs automatically** via cron schedule or on-demand via HTTP endpoint

## Architecture

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────┐
│   Cloudflare    │     │   owui-model-    │     │   Open WebUI    │
│   Workers AI    │────▶│   sync Worker    │────▶│   Instance      │
│   Catalog API   │     │                  │     │   (via Access)  │
└─────────────────┘     └──────────────────┘     └─────────────────┘
                                │
                                │ scrapes
                                ▼
                       ┌──────────────────┐
                       │  CF Docs Site    │
                       │  (for logos)     │
                       └──────────────────┘
```

## Model ID Format

Models are prefixed in Open WebUI to avoid collisions:

```
workers-ai/@cf/meta/llama-3.1-8b-instruct
```

- **Prefix**: `workers-ai/`
- **Model Path**: `@cf/meta/llama-3.1-8b-instruct`
- **Display Name**: `llama-3.1-8b-instruct`

## Setup

### 1. Prerequisites

- Cloudflare account with Workers enabled
- Open WebUI instance protected by Cloudflare Access
- Cloudflare API token with Workers AI read permissions

### 2. Configure Environment Variables

Create a `.dev.vars` file for local development:

```bash
CF_ACCOUNT_ID=your_cloudflare_account_id
CF_API_TOKEN=your_cloudflare_api_token_with_ai_read
OWUI_API_KEY=your_openwebui_api_key
OWUI_BASE_URL=https://your-openwebui-instance.example.com
CF_ACCESS_CLIENT_ID=your_access_service_token_id
CF_ACCESS_CLIENT_SECRET=your_access_service_token_secret
SYNC_TOKEN=your_custom_sync_token_for_header_validation
```

For production, set these as Worker secrets:

```bash
wrangler secret put CF_API_TOKEN
wrangler secret put OWUI_API_KEY
wrangler secret put CF_ACCESS_CLIENT_SECRET
wrangler secret put SYNC_TOKEN
```

### 3. Deploy

```bash
# Install dependencies
npm install

# Deploy to Cloudflare
npm run deploy
```

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `CF_ACCOUNT_ID` | Yes | Your Cloudflare account ID |
| `CF_API_TOKEN` | Yes | Cloudflare API token with Workers AI read permissions |
| `OWUI_API_KEY` | Yes | Open WebUI API key for authentication |
| `OWUI_BASE_URL` | Yes | Base URL of your Open WebUI instance |
| `CF_ACCESS_CLIENT_ID` | Yes | Cloudflare Access service token ID |
| `CF_ACCESS_CLIENT_SECRET` | Yes | Cloudflare Access service token secret |
| `SYNC_TOKEN` | Yes | Custom token sent in `x-sync-token` header for request validation |

## Usage

### Automated Sync (Cron)

The worker runs automatically every **Monday at 06:00 UTC** (configurable in `wrangler.toml`).

```toml
[triggers]
crons = ["0 6 * * 1"]
```

### Manual Sync

Trigger a manual sync via HTTP:

```bash
curl https://your-worker.your-subdomain.workers.dev/sync
```

Response:
```json
{
  "success": true,
  "count": 45,
  "failed": 0
}
```

## API Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/sync` | GET | Trigger a full sync operation |
| `/debug-access` | GET | Test Cloudflare Access token authentication |
| `/debug-cf` | GET | Show raw Cloudflare catalog response (first 2 models) |
| `/debug-post` | POST | Test POST to update endpoint with detailed response |
| `/test-update` | GET | Update and read back a single test model |
| `/check` | GET | Check a specific model and list all models |

### Debug Endpoints

Use these to troubleshoot connectivity and authentication issues:

```bash
# Test Access token
curl https://your-worker.your-subdomain.workers.dev/debug-access

# Test model update POST
curl https://your-worker.your-subdomain.workers.dev/debug-post

# Check model status
curl https://your-worker.your-subdomain.workers.dev/check
```

## How It Works

### 1. Fetching Cloudflare Models

```typescript
// Paginated fetch from CF AI catalog
const cfModels = await fetchCFModels(accountId, apiToken);
```

Fetches all models from `/accounts/{account}/ai/models/search` with pagination (100 per page).

### 2. Logo Scraping

```typescript
// Scrapes author logos from CF docs HTML
const logos = await fetchAuthorLogos();
```

Parses `developers.cloudflare.com/workers-ai/models/` to extract SVG logos for model vendors (meta, thebloke, etc.).

### 3. Model Transformation

Each Cloudflare model is transformed:

```typescript
{
  id: "workers-ai/@cf/meta/llama-3.1-8b-instruct",
  name: "llama-3.1-8b-instruct",
  meta: {
    profile_image_url: "https://developers.cloudflare.com/_astro/meta.abc123.svg",
    description: "Meta's Llama 3.1 8B instruction-tuned model",
    tags: [{ name: "text-generation" }, { name: "meta" }]
  },
  is_active: true
}
```

### 4. Stale Model Cleanup

The worker identifies and removes "Type B" records:
- Models with `workers-ai/` prefix
- That have a non-null `base_model_id` (indicating they're custom presets)

These can conflict with the synced catalog models.

### 5. Upsert Logic

```
For each model:
  1. Try UPDATE via /api/v1/models/model/update
  2. If 404 or 401 "could not find", CREATE via /api/v1/models/create
  3. Log any failures
```

## Security Considerations

### Secrets Management

- **All secrets are externalized** to environment variables
- **No hardcoded credentials** in source code
- Use `wrangler secret put` for production secrets
- Use `.dev.vars` for local development (never commit this file)

### Cloudflare Access

The worker authenticates to your Open WebUI instance via Cloudflare Access using:
- `CF-Access-Client-Id` header
- `CF-Access-Client-Secret` header

Generate these via: **Cloudflare Dashboard** → **Access** → **Service Tokens**

### Custom Sync Token

The `x-sync-token` header provides an additional validation layer. Set this to a random string and ensure your Open WebUI instance (or any middleware) validates it.

## Troubleshooting

### "Could not find" errors

If the debug endpoints show authentication errors:

1. Verify `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are correct
2. Ensure the service token is allowed in your Access policies
3. Check that `OWUI_BASE_URL` points to the correct origin

### Missing logos

If model icons don't appear:

1. Check `/debug-cf` to see if models are being fetched
2. The logo scraper may fail if CF docs structure changes
3. Falls back to `https://developers.cloudflare.com/favicon.ico`

### Sync not updating models

1. Check `/check` to verify model IDs match
2. Look at `/test-update` for detailed error messages
3. Verify `OWUI_API_KEY` has sufficient permissions

## Development

```bash
# Local development
npm run dev

# Deploy
npm run deploy
```

## File Structure

```
.
├── src/
│   └── index.ts          # Main worker code
├── package.json          # Dependencies
├── tsconfig.json         # TypeScript config
├── wrangler.toml         # Worker configuration
├── .dev.vars             # Local secrets (gitignored)
└── README.md             # This file
```

## License

MIT
