import { z } from 'zod';
import { HarnessIdSchema, type HarnessId } from './agent-events.ts';

/**
 * Operator configuration lives in three YAML files under config/. Secrets never
 * do: every provider names the environment variable that carries its key. The
 * maintainer skills in skills/ describe how to edit these files.
 */

export const WireApiSchema = z.enum(['responses', 'chat', 'anthropic']);
export type WireApi = z.infer<typeof WireApiSchema>;

export const ReasoningEffortSchema = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const PricingSchema = z.object({
  /** USD per million uncached input tokens. */
  input: z.number().nonnegative(),
  /** USD per million cached input tokens. */
  cachedInput: z.number().nonnegative(),
  /** USD per million output tokens (reasoning tokens count as output). */
  output: z.number().nonnegative(),
  /** Final multiplier applied to the sum, e.g. 0.7 for a negotiated discount. */
  multiplier: z.number().positive().default(1),
});
export type Pricing = z.infer<typeof PricingSchema>;

export const ProviderConfigSchema = z.object({
  label: z.string(),
  /** Environment variable holding the API key. The value is never in YAML. */
  apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  /** Base URLs per wire API. A harness can only use a provider that exposes its wire. */
  endpoints: z
    .object({
      responses: z.string().min(1).optional(),
      chat: z.string().min(1).optional(),
      anthropic: z.string().min(1).optional(),
    })
    .refine((e) => e.responses || e.chat || e.anthropic, 'a provider needs at least one endpoint'),
  /** Canonical model id -> upstream slug. null disables that model on this provider. */
  models: z.record(z.string(), z.string().nullable()),
  /** Pricing per canonical model, with `default` as the fallback. */
  pricing: z.record(z.string(), PricingSchema),
  /** Extra static headers some relays require. */
  headers: z.record(z.string(), z.string()).optional(),
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export const ProvidersFileSchema = z.object({
  providers: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), ProviderConfigSchema),
});

export const ModelConfigSchema = z.object({
  label: z.string(),
  family: z.enum(['gpt', 'claude', 'kimi', 'other']),
  /** Default harness for this model; an institute route may override it. */
  harness: HarnessIdSchema,
  contextWindow: z.number().int().positive().optional(),
  efforts: z.array(ReasoningEffortSchema).default(['low', 'medium', 'high']),
  defaultEffort: ReasoningEffortSchema.default('medium'),
  /** Harness-specific translation of course efforts, e.g. Kimi only accepts low/high. */
  effortMap: z.record(ReasoningEffortSchema, z.string()).optional(),
});
export type ModelConfig = z.infer<typeof ModelConfigSchema>;

export const HarnessConfigSchema = z.object({
  wire: WireApiSchema,
  enabled: z.boolean().default(true),
});

export const ModelsFileSchema = z.object({
  defaultModel: z.string(),
  models: z.record(z.string(), ModelConfigSchema),
  harnesses: z.partialRecord(HarnessIdSchema, HarnessConfigSchema).default({}),
});

export const RouteSchema = z.object({
  provider: z.string(),
  model: z.string(),
  /** Overrides the model's default harness, e.g. drive Codex with Kimi. */
  harness: HarnessIdSchema.optional(),
});
export type Route = z.infer<typeof RouteSchema>;

export const ProviderQuotaSchema = z.object({
  usd: z.number().nonnegative(),
  /** `monthly` refills at the start of each calendar month in Hong Kong; `never` is a one-off allowance for the whole course. */
  renews: z.enum(['monthly', 'never']).default('monthly'),
});
export type ProviderQuota = z.infer<typeof ProviderQuotaSchema>;

export const InstituteConfigSchema = z.object({
  label: z.string(),
  emailDomains: z.array(z.string()).default([]),
  /**
   * Routes students may pick, in display order. The first is the default. An
   * empty list turns the AI TA off for the institute: its students keep their
   * chats, discussions and course pages, and a message to the AI is refused.
   */
  routes: z.array(RouteSchema),
  /** Routes for TAs/admins of this institute; defaults to `routes`. */
  staffRoutes: z.array(RouteSchema).optional(),
  /** Ordered provider ids for credit failover on a provider-side exhaustion. */
  failover: z.array(z.string()).default([]),
  budgets: z
    .object({
      monthlyUsd: z.number().nonnegative().nullable().default(null),
      /**
       * One student across every provider. `v1` defers to v1's budget tables
       * instead: the institute's default and each student's override, as course
       * staff set them in v1's Admin → AI spending, over v1's renewal window.
       */
      perStudentMonthlyUsd: z.union([z.number().nonnegative(), z.literal('v1')]).nullable().default(null),
      /**
       * Per-student allowance on one provider's credential, keyed by provider id.
       * Independent of each other and of `perStudentMonthlyUsd`: exhausting one
       * closes that provider's routes only, leaving the rest usable. Every limit
       * that applies is enforced, so a turn is refused as soon as any one binds.
       */
      perStudentProvider: z.record(z.string(), ProviderQuotaSchema).default({}),
    })
    .default({ monthlyUsd: null, perStudentMonthlyUsd: null, perStudentProvider: {} }),
});
export type InstituteConfig = z.infer<typeof InstituteConfigSchema>;

/**
 * The exam assistant's own route (docs/exams.md, "Which model answers"). Every
 * student sitting an exam is answered through it first, whether or not their
 * institute's `routes` offer it: the one place a route is used outside an
 * institute's list, and only for the exam assistant, never for a chat turn.
 */
export const ExamAssistantConfigSchema = z.object({
  route: RouteSchema,
  /** The effort asked of this route in an exam; the lowest the model offers when left out. */
  effort: ReasoningEffortSchema.optional(),
});
export type ExamAssistantConfig = z.infer<typeof ExamAssistantConfigSchema>;

export const InstitutesFileSchema = z.object({
  institutes: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), InstituteConfigSchema),
  /** Route used for staff whose account has no institute (course-wide admins). */
  adminRoutes: z.array(RouteSchema).min(1),
  /** Left out: the exam assistant uses each institute's own routes and nothing else. */
  examAssistant: ExamAssistantConfigSchema.optional(),
});

export type ResolvedRoute = {
  id: string;
  provider: string;
  providerLabel: string;
  model: string;
  modelLabel: string;
  upstreamModel: string;
  harness: HarnessId;
  wire: WireApi;
  efforts: ReasoningEffort[];
  defaultEffort: ReasoningEffort;
};
