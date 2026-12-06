# Isolated demo runbook

This worktree is a copy for hardening only. Nothing here is pushed or merged,
and the main checkout is not started or modified.

## 1. Start only the isolated microservices

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-isolated-services.ps1
```

The script:

- binds interpretability, blackbox and retrieval to `127.0.0.1` on ports
  `8001`, `8002` and `8003`;
- refuses to start if any of those ports is already occupied, so it cannot
  attach to a product-facing service;
- creates missing local `.env` files from the checked-in examples;
- writes an ephemeral, non-personal `INTERNAL_API_KEY` to the gitignored local
  env files so the web app and services agree, without printing its value;
- waits for each `/health` endpoint and records reachability in
  `.tmp/isolated-services.json`.

Stop them with:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\stop-isolated-services.ps1
```

## 2. Supply optional capabilities locally

The example files contain placeholders only. Fill real values in the local,
gitignored files when a service needs full capability:

- `apps/web/.env.local`: `GROQ_API_KEY` and/or `OPENROUTER_API_KEY` for real
  generation and live in-process verification.
- `services/interpretability/.env`: a Hugging Face token with access to the
  gated Gemma repository if you want the local SAE lane fully loaded.
- `services/blackbox/.env`: provider credentials if you want its detector to
  run in the microservice instead of the in-process engine.
- `services/retrieval/.env`: a database URL and correction-model credentials
  if you want vector retrieval and grounded correction from that service.

Never commit those `.env` files. Placeholder values are deliberately treated as
"not configured", so the status page cannot report a false ready state.

## 3. Start the web app separately

```powershell
cd apps/web
npm run dev -- --port 3100
```

Use port `3100` to avoid the normal product port `3000`.

## Status page semantics

- Overall status depends only on real generation/verification configuration.
- A microservice card is "Reachable" when its health endpoint answers with a
  successful HTTP status. If the service reports a limited optional capability,
  the card says so in its detail text.
- Unreachable microservices are optional. Chat, check and compare continue
  through live providers and the real in-process LLM/NLI firewall.

## Real fallbacks

- Groq is retried once, then OpenRouter is used. For the OpenRouter lane the
  order is reversed. No cached or canned answers are used.
- If the Gemma service is degraded or unavailable, the live LLM provider path
  generates the answer and the UI shows a live fallback notice.
- If a detector microservice fails mid-request, the in-process LLM/NLI firewall
  completes the check. Every result reports its actual `mode`.
- If every real provider genuinely fails, the lane shows an honest unavailable
  result; the stream still completes and the other lanes are unaffected.
