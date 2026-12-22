import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  InstitutesFileSchema,
  ModelsFileSchema,
  ProvidersFileSchema,
  type HarnessId,
  type InstituteConfig,
  type ModelConfig,
  type Pricing,
  type ProviderConfig,
  type ReasoningEffort,
  type ResolvedRoute,
  type Route,
  type WireApi,
} from '@coursedock/contracts';

export type CourseConfig = {
  defaultModel: string;
  models: Record<string, ModelConfig>;
  harnesses: Record<HarnessId, { wire: WireApi; enabled: boolean }>;
  providers: Record<string, ProviderConfig & { id: string; apiKey: string | null; declaredEndpoints: WireApi[] }>;
  institutes: Record<string, InstituteConfig & { id: string }>;
  adminRoutes: Route[];
  /** The exam assistant's route for every student, outside the institutes' lists; null when the course sets none. */
  examAssistant: { route: Route; effort: ReasoningEffort | null } | null;
};

export class ConfigError extends Error {}

function readYaml(dir: string, name: string): unknown {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) throw new ConfigError(`missing ${file}`);
  return parseYaml(fs.readFileSync(file, 'utf8'));
}

/**
 * Loads config/*.yaml, validates the shapes, and checks the cross-file
 * invariants a maintainer is most likely to break: a route naming an unknown
 * provider or model, a provider that does not carry the model, or a harness
 * whose wire API the provider does not expose.
 */
export function loadCourseConfig(configDir: string, env: NodeJS.ProcessEnv = process.env): CourseConfig {
  const models = ModelsFileSchema.parse(readYaml(configDir, 'models.yaml'));
  const providersFile = ProvidersFileSchema.parse(readYaml(configDir, 'providers.yaml'));
  const institutesFile = InstitutesFileSchema.parse(readYaml(configDir, 'institutes.yaml'));

  const harnesses = {
    codex: { wire: 'responses', enabled: true },
    'claude-code': { wire: 'anthropic', enabled: true },
    kimi: { wire: 'chat', enabled: true },
    ...models.harnesses,
  } as CourseConfig['harnesses'];

  if (!models.models[models.defaultModel]) {
    throw new ConfigError(`models.yaml: defaultModel "${models.defaultModel}" is not defined`);
  }

  const providers: CourseConfig['providers'] = {};
  for (const [id, p] of Object.entries(providersFile.providers)) {
    for (const model of Object.keys(p.models)) {
      if (!models.models[model]) throw new ConfigError(`providers.yaml: ${id} maps unknown model "${model}"`);
    }
    if (!p.pricing.default) throw new ConfigError(`providers.yaml: ${id} needs pricing.default`);
    const apiKey = env[p.apiKeyEnv]?.trim() || null;
    // Endpoints may be `${VAR}` so production keeps its base URLs in .env like v1 did. A declared
    // endpoint whose variable is unset is "not configured here", not a config error.
    const declaredEndpoints = (Object.keys(p.endpoints) as WireApi[]).filter((w) => p.endpoints[w]);
    const endpoints: ProviderConfig['endpoints'] = {};
    for (const w of declaredEndpoints) {
      const resolved = interpolateEnv(p.endpoints[w]!, env, `providers.yaml: ${id}.endpoints.${w}`);
      if (resolved) endpoints[w] = resolved;
    }
    providers[id] = { ...p, endpoints, id, apiKey, declaredEndpoints };
  }

  const checkRoute = (where: string, r: Route) => {
    const provider = providers[r.provider];
    if (!provider) throw new ConfigError(`${where}: unknown provider "${r.provider}"`);
    const model = models.models[r.model];
    if (!model) throw new ConfigError(`${where}: unknown model "${r.model}"`);
    if (!(r.model in provider.models) || provider.models[r.model] === null) {
      throw new ConfigError(`${where}: provider "${r.provider}" does not serve model "${r.model}"`);
    }
    const harness = r.harness ?? model.harness;
    const wire = harnesses[harness].wire;
    if (!provider.declaredEndpoints.includes(wire)) {
      throw new ConfigError(
        `${where}: harness "${harness}" needs a "${wire}" endpoint but provider "${r.provider}" has none`,
      );
    }
  };

  const institutes: CourseConfig['institutes'] = {};
  for (const [id, inst] of Object.entries(institutesFile.institutes)) {
    inst.routes.forEach((r, i) => checkRoute(`institutes.yaml: ${id}.routes[${i}]`, r));
    inst.staffRoutes?.forEach((r, i) => checkRoute(`institutes.yaml: ${id}.staffRoutes[${i}]`, r));
    for (const f of inst.failover) {
      if (!providers[f]) throw new ConfigError(`institutes.yaml: ${id}.failover names unknown provider "${f}"`);
    }
    for (const q of Object.keys(inst.budgets.perStudentProvider)) {
      if (!providers[q]) throw new ConfigError(`institutes.yaml: ${id}.budgets.perStudentProvider names unknown provider "${q}"`);
    }
    institutes[id] = { ...inst, id };
  }
  institutesFile.adminRoutes.forEach((r, i) => checkRoute(`institutes.yaml: adminRoutes[${i}]`, r));

  const exam = institutesFile.examAssistant;
  if (exam) {
    checkRoute('institutes.yaml: examAssistant.route', exam.route);
    const offered = models.models[exam.route.model]!.efforts;
    if (exam.effort && !offered.includes(exam.effort)) {
      throw new ConfigError(`institutes.yaml: examAssistant.effort "${exam.effort}" is not an effort of model "${exam.route.model}" (${offered.join(', ')})`);
    }
  }

  return {
    defaultModel: models.defaultModel,
    models: models.models,
    harnesses,
    providers,
    institutes,
    adminRoutes: institutesFile.adminRoutes,
    examAssistant: exam ? { route: exam.route, effort: exam.effort ?? null } : null,
  };
}

/** `${VAR}` -> env value; a URL with an unset variable resolves to null. Literal URLs pass through. */
export function interpolateEnv(value: string, env: NodeJS.ProcessEnv, where: string): string | null {
  let missing = false;
  const out = value.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (_, name: string) => {
    const v = env[name]?.trim();
    if (!v) { missing = true; return ''; }
    return v;
  });
  if (missing) return null;
  try { new URL(out); } catch { throw new ConfigError(`${where}: "${out}" is not a valid URL`); }
  return out.replace(/\/+$/, '');
}

/** True when the provider can serve this route on this machine: key present and the wire's endpoint resolved. */
export function routeAvailable(config: CourseConfig, r: Route): boolean {
  const res = resolveRoute(config, r);
  const p = config.providers[res.provider]!;
  return Boolean(p.apiKey && p.endpoints[res.wire]);
}

export function routeId(r: Route): string {
  return `${r.provider}:${r.model}${r.harness ? `@${r.harness}` : ''}`;
}

export function resolveRoute(config: CourseConfig, r: Route): ResolvedRoute {
  const provider = config.providers[r.provider]!;
  const model = config.models[r.model]!;
  const harness = r.harness ?? model.harness;
  return {
    id: routeId(r),
    provider: r.provider,
    providerLabel: provider.label,
    model: r.model,
    modelLabel: model.label,
    upstreamModel: provider.models[r.model]!,
    harness,
    wire: config.harnesses[harness].wire,
    efforts: model.efforts,
    defaultEffort: model.defaultEffort,
  };
}

export function pricingFor(config: CourseConfig, providerId: string, model: string): Pricing {
  const p = config.providers[providerId];
  if (!p) throw new ConfigError(`unknown provider ${providerId}`);
  return p.pricing[model] ?? p.pricing.default!;
}

/** Translates a course effort into what the harness should send upstream. */
export function upstreamEffort(model: ModelConfig, effort: ReasoningEffort): string {
  return model.effortMap?.[effort] ?? effort;
}

export function routesForActor(
  config: CourseConfig,
  actor: { role: 'student' | 'institute_ta' | 'admin'; institute: string | null },
): Route[] {
  // Course-wide admins get the admin route set regardless of their own institute.
  if (actor.role === 'admin') return config.adminRoutes;
  const inst = actor.institute ? config.institutes[actor.institute] : null;
  if (!inst) return [];
  if (actor.role === 'institute_ta') return inst.staffRoutes ?? inst.routes;
  return inst.routes;
}

export function findRoute(config: CourseConfig, routes: Route[], id: string | undefined): Route | null {
  if (!routes.length) return null;
  if (!id) return routes[0]!;
  return routes.find((r) => routeId(r) === id) ?? null;
}
