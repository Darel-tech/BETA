# Credential rotation checklist — isolated hardening demo

No secret values are recorded in this file, in the diff, or in the isolated
worktree. Runtime `.env` copies were removed from the isolated worktree. The
main working checkout was deliberately left untouched.

## Categories found in local runtime env files

- LLM provider keys: Groq, OpenRouter, and Gemini-style keys
- Application auth/session secret
- Service-to-service internal API key
- Neon PostgreSQL connection credentials and host
- Hugging Face token requirement for gated `google/gemma-2-2b-it`

Tracked examples and Python defaults were replaced with placeholders where
they looked credential-like (`services/retrieval/.env.example`,
`services/retrieval/app/config.py`). Git history was not rewritten.

## Required external rotation

1. Revoke/rotate every key in the categories above at its provider dashboard.
2. Generate a fresh shared `INTERNAL_API_KEY` and update it everywhere it is
   consumed (web app, blackbox, interpretability, retrieval).
3. Generate a fresh `AUTH_SECRET` / `USAGE_SIGNING_SECRET` and update deployed
   environment settings.
4. Update the Neon connection string and `NEON_REALTIME_SECRET` in the secret
   manager or hosting platform — not in source control.
5. Issue a new Hugging Face token with access to the gated Gemma repository if
   the interpretability microservice must become healthy.
6. Copy placeholders from the `*.env.example` files into local `.env` files
   outside version control, fill them, and re-run the secret scan.
7. Confirm no old credential still works, then delete the old credentials from
   any password manager or device where they were stored in plaintext.

## Verification rule

A scan may report only file paths and categories. It must never print, echo, or
diff a credential value.
