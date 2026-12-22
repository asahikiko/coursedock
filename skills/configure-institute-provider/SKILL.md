---
name: configure-institute-provider
description: Add or change an institute, a model provider, its models, pricing, budgets, or the routes an institute's students may use. Use when onboarding a new institute, rotating to a new provider/relay, changing prices or monthly budgets, or enabling/disabling a model for an institute.
---

# Configure an institute and provider

1. In `config/models.yaml`, choose a model and harness. Check the wire protocol
   against the provider. Use `responses` for Codex, `anthropic` for Claude Code
   and `chat` for Kimi Code.
2. In `config/providers.yaml`, give each credential its own provider ID.
   Set `apiKeyEnv` to a variable name, use environment references for URLs,
   and map canonical model names to upstream IDs. Set pricing in USD per
   million tokens. Replace the synthetic rates before recording real usage.
3. Add the institute in `config/institutes.yaml`. Set its email domains,
   allowed routes and budgets. Review `adminRoutes` separately. An optional
   `examAssistant` applies to every institute during exams.
4. Supply credentials and endpoints only on the server. Keep private YAML
   outside the checkout and select it with CONFIG_DIR. Restart the server.
5. Run `pnpm typecheck` and `pnpm test`. Check the picker as a student
   from each institute and as an admin. Verify the ledger with a small
   authorized request before opening access.
