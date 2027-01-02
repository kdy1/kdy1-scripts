#!/usr/bin/env node
// Select subagent targets for maintain-repository from a saved T3
// orchestrator_capabilities JSON response.
//
// Usage:
//   node select-target.mjs <capabilities.json> [--all | --tier complex|standard|simple]
//     [--exclude-model <model-id>]...
//     [--model <model-id>] [--provider <provider-instance-id>]
//     [--option ID=VALUE]...

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const COORDINATOR_CANDIDATES = [
  { providerInstanceId: 'claudeAgent', model: 'claude-opus-5-6', options: { effort: 'high' } },
  { providerInstanceId: 'codex', model: 'gpt-6.3-astra', options: { reasoningEffort: 'high' } },
  { providerInstanceId: 'claudeAgent', model: 'claude-sonnet-5-6', options: { effort: 'high' } },
  { providerInstanceId: 'antigravity', model: 'gemini-4-neon', options: { thought_level: 'high' } },
];

export const TIER_CANDIDATES = {
  complex: [
    { providerInstanceId: 'codex', model: 'gpt-6.2-sol', options: { reasoningEffort: 'high' } },
    { providerInstanceId: 'claudeAgent', model: 'claude-sonnet-5-6', options: { effort: 'high' } },
    { providerInstanceId: 'codex', model: 'gpt-6.3-astra', options: { reasoningEffort: 'high' } },
    { providerInstanceId: 'claudeAgent', model: 'claude-opus-5-6', options: { effort: 'high' } },
    { providerInstanceId: 'antigravity', model: 'gemini-4-neon', options: { thought_level: 'high' } },
    { providerInstanceId: 'antigravity', model: 'gemini-4-carbon', options: { thought_level: 'high' } },
  ],
  standard: [
    { providerInstanceId: 'opencode', model: 'cloudflare-coding/dynamic/deepseek-v4.1-flash', options: { variant: 'high' } },
    { providerInstanceId: 'codex', model: 'dynamic/deepseek-v4.1-flash', options: { reasoningEffort: 'high' } },
    { providerInstanceId: 'codex', model: 'gpt-6-luna', options: { reasoningEffort: 'xhigh' } },
    { providerInstanceId: 'claudeAgent', model: 'claude-haiku-5-5', options: { effort: 'high' } },
  ],
  simple: [
    { providerInstanceId: 'opencode', model: 'cloudflare-coding/dynamic/deepseek-v4.1-flash', options: { variant: 'low' } },
    { providerInstanceId: 'codex', model: 'dynamic/deepseek-v4.1-flash', options: { reasoningEffort: 'low' } },
    { providerInstanceId: 'claudeAgent', model: 'claude-haiku-5-5', options: { effort: 'medium' } },
    { providerInstanceId: 'codex', model: 'gpt-6-luna', options: { reasoningEffort: 'medium' } },
  ],
};

export const VALID_TIERS = Object.keys(TIER_CANDIDATES);

export function modelFamily(modelId) {
  if (typeof modelId !== 'string') return '';
  const parts = modelId.split('/').filter(Boolean);
  return (parts[parts.length - 1] || modelId).toLowerCase();
}

function findModel(provider, modelId) {
  const models = Array.isArray(provider?.models) ? provider.models : [];
  return models.find(m => m?.id === modelId) || null;
}

function optionValues(option) {
  if (Array.isArray(option?.values)) return option.values;
  if (Array.isArray(option?.options)) {
    return option.options.map(v => (v && typeof v === 'object' ? v.id : v));
  }
  return [];
}

function resolveOption(model, optionId, raw) {
  const options = Array.isArray(model?.options) ? model.options : [];
  const option = options.find(o => o?.id === optionId);
  if (!option) {
    throw new Error(`Model ${model.id} has no option ${optionId}`);
  }
  const values = optionValues(option);
  const rawLower = String(raw).toLowerCase();
  for (const value of values) {
    if (value === raw || String(value).toLowerCase() === rawLower) {
      return value;
    }
  }
  throw new Error(`Model ${model.id} does not accept ${optionId}=${raw}`);
}

function eligible(provider, inheritedProviderId) {
  if (provider?.canRunChildTask !== true) return false;
  return (
    provider.providerInstanceId === inheritedProviderId ||
    provider.canRunCrossProviderChildTask === true
  );
}

function inheritedOptionsMap(raw) {
  if (!raw) return {};
  if (Array.isArray(raw)) {
    const out = {};
    for (const item of raw) {
      if (item && typeof item === 'object' && item.id !== undefined && item.value !== undefined) {
        out[item.id] = item.value;
      }
    }
    return out;
  }
  if (typeof raw === 'object') return raw;
  return {};
}

function matchesInheritedSession(target, catalog) {
  if (target.providerInstanceId !== catalog.inheritedProviderInstanceId) return false;
  if (target.model !== catalog.inheritedModel) return false;
  const targetOpts = target.options || {};
  const keys = Object.keys(targetOpts);
  if (keys.length === 0) return true;
  const inheritedOpts = inheritedOptionsMap(catalog.inheritedOptions);
  return keys.every(k => inheritedOpts[k] !== undefined && String(inheritedOpts[k]) === String(targetOpts[k]));
}

function parseCatalog(response) {
  if (!response || typeof response !== 'object') {
    throw new Error('Expected a JSON object from orchestrator_capabilities');
  }
  if (response.isError) {
    throw new Error('T3 capabilities returned an error');
  }
  const catalog = response.structuredContent ?? response;
  if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.providers)) {
    throw new Error('Expected a T3 capabilities object with providers');
  }
  const providers = new Map();
  for (const provider of catalog.providers) {
    if (provider?.providerInstanceId) {
      providers.set(provider.providerInstanceId, provider);
    }
  }
  return { catalog, providers };
}

function buildResolvedOptions(model, baseOptions, requestedOptions) {
  const merged = { ...(baseOptions || {}), ...(requestedOptions || {}) };
  const resolved = {};
  for (const [optionId, value] of Object.entries(merged)) {
    resolved[optionId] = resolveOption(model, optionId, value);
  }
  return resolved;
}

function sessionFallback(tier, catalog, extra = {}) {
  const target = {
    providerInstanceId: catalog.inheritedProviderInstanceId ?? null,
    model: catalog.inheritedModel ?? null,
  };
  return {
    tier,
    source: 'session-fallback',
    tool: 'native',
    useNative: true,
    target,
    ...extra,
  };
}

function resolveCandidate(candidate, providers, inherited, requestedOptions) {
  const provider = providers.get(candidate.providerInstanceId);
  if (!provider || !eligible(provider, inherited)) return null;
  const model = findModel(provider, candidate.model);
  if (!model) return null;
  let options;
  try {
    options = buildResolvedOptions(model, candidate.options, requestedOptions);
  } catch {
    return null;
  }
  const target = { providerInstanceId: candidate.providerInstanceId, model: candidate.model };
  if (Object.keys(options).length > 0) target.options = options;
  return target;
}

export function selectTierTarget(response, {
  tier = 'standard',
  modelId = null,
  providerId = null,
  requestedOptions = {},
  excludeModels = [],
} = {}) {
  if (!VALID_TIERS.includes(tier)) {
    throw new Error(`Unknown tier ${JSON.stringify(tier)}; expected one of ${VALID_TIERS.join(', ')}`);
  }
  const { catalog, providers } = parseCatalog(response);
  const inherited = catalog.inheritedProviderInstanceId;
  const canDelegate = catalog.features?.appOwnedSubagents === true;
  const hasHumanOverride = Boolean(modelId || providerId || Object.keys(requestedOptions).length > 0);

  if (!canDelegate) {
    if (hasHumanOverride) {
      throw new Error('T3 app-owned subagents are unavailable for the requested target');
    }
    return sessionFallback(tier, catalog, { delegationAvailable: false });
  }

  if (modelId || providerId) {
    if (!modelId) {
      throw new Error('--provider requires --model');
    }
    let chosenProviderId = providerId;
    if (!chosenProviderId) {
      const listing = [...providers.entries()]
        .filter(([, p]) => eligible(p, inherited) && findModel(p, modelId))
        .map(([pid]) => pid);
      if (listing.includes(inherited)) {
        chosenProviderId = inherited;
      } else if (listing.length === 1) {
        chosenProviderId = listing[0];
      } else if (listing.length > 1) {
        throw new Error(`Several providers list ${modelId}: ${listing.join(', ')}; pass --provider`);
      } else {
        throw new Error(`No eligible provider lists ${modelId}; rerun orchestrator_capabilities with search=${JSON.stringify(modelId)}`);
      }
    }
    const provider = providers.get(chosenProviderId);
    if (!provider) {
      throw new Error(`Provider ${chosenProviderId} is not in the capabilities response`);
    }
    if (!eligible(provider, inherited)) {
      throw new Error(`Provider ${chosenProviderId} cannot run delegated child tasks`);
    }
    const model = findModel(provider, modelId);
    if (!model) {
      throw new Error(`Provider ${chosenProviderId} does not list ${modelId}; rerun orchestrator_capabilities with search=${JSON.stringify(modelId)}`);
    }
    const options = buildResolvedOptions(model, {}, requestedOptions);
    const target = { providerInstanceId: chosenProviderId, model: modelId };
    if (Object.keys(options).length > 0) target.options = options;
    const useNative = matchesInheritedSession(target, catalog);
    return {
      tier,
      source: 'human-override',
      tool: useNative ? 'native' : 'delegate_task',
      useNative,
      target,
    };
  }

  const excludedFamilies = new Set(excludeModels.map(modelFamily).filter(Boolean));
  const candidates = TIER_CANDIDATES[tier];

  const pick = skipExcluded => {
    for (const candidate of candidates) {
      if (skipExcluded && excludedFamilies.has(modelFamily(candidate.model))) {
        continue;
      }
      const target = resolveCandidate(candidate, providers, inherited, requestedOptions);
      if (target) return target;
    }
    return null;
  };

  let target = pick(true);
  let crossModel = excludedFamilies.size > 0 ? true : undefined;
  if (!target && excludedFamilies.size > 0) {
    target = pick(false);
    crossModel = false;
  }

  if (!target) {
    if (Object.keys(requestedOptions).length > 0) {
      throw new Error(`No eligible model in tier ${tier} supports the requested options`);
    }
    return sessionFallback(tier, catalog, crossModel !== undefined ? { crossModel: false } : {});
  }

  const useNative = matchesInheritedSession(target, catalog);
  const result = {
    tier,
    source: 'tier-default',
    tool: useNative ? 'native' : 'delegate_task',
    useNative,
    target,
  };
  if (crossModel !== undefined) result.crossModel = crossModel;
  return result;
}

export function selectAllTargets(response, override = {}) {
  const { catalog, providers } = parseCatalog(response);
  const inherited = catalog.inheritedProviderInstanceId;
  const canDelegate = catalog.features?.appOwnedSubagents === true;

  const tiers = {};
  for (const tier of VALID_TIERS) {
    tiers[tier] = selectTierTarget(response, { ...override, tier });
  }

  const hasModelOverride = Boolean(override.modelId || override.providerId);
  const verifierFor = sourceTier => {
    if (hasModelOverride) {
      return selectTierTarget(response, { ...override, tier: 'standard' });
    }
    const exclude = tiers[sourceTier]?.target?.model ? [tiers[sourceTier].target.model] : [];
    return selectTierTarget(response, {
      ...override,
      tier: 'standard',
      excludeModels: exclude,
    });
  };

  const coordinatorRecommended = COORDINATOR_CANDIDATES
    .map(c => {
      const provider = providers.get(c.providerInstanceId);
      if (!provider || provider.canRunChildTask !== true) return null;
      const model = findModel(provider, c.model);
      if (!model) return null;
      try {
        const options = buildResolvedOptions(model, c.options, {});
        return { providerInstanceId: c.providerInstanceId, model: c.model, options };
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  return {
    session: {
      providerInstanceId: inherited ?? null,
      model: catalog.inheritedModel ?? null,
      delegationAvailable: canDelegate,
    },
    coordinatorRecommended,
    tiers,
    verifiers: {
      forComplex: verifierFor('complex'),
      forStandard: verifierFor('standard'),
      forSimple: verifierFor('simple'),
    },
  };
}

export function parseArgs(argv) {
  let capabilitiesPath = null;
  let all = false;
  let tier = null;
  let modelId = null;
  let providerId = null;
  const requestedOptions = {};
  const excludeModels = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--all') {
      all = true;
    } else if (arg === '--tier') {
      tier = argv[++i];
    } else if (arg === '--model') {
      modelId = argv[++i];
    } else if (arg === '--provider') {
      providerId = argv[++i];
    } else if (arg === '--exclude-model') {
      excludeModels.push(argv[++i]);
    } else if (arg === '--option') {
      const pair = argv[++i] || '';
      const eq = pair.indexOf('=');
      if (eq <= 0 || eq === pair.length - 1) {
        throw new Error(`Expected --option ID=VALUE, got ${JSON.stringify(pair)}`);
      }
      requestedOptions[pair.slice(0, eq)] = pair.slice(eq + 1);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!capabilitiesPath) {
      capabilitiesPath = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  if (!capabilitiesPath) {
    throw new Error('Usage: select-target.mjs <capabilities.json> [--all | --tier complex|standard|simple] [--exclude-model ID] [--model ID] [--provider ID] [--option ID=VALUE]');
  }
  if (all && tier) {
    throw new Error('Use either --all or --tier, not both');
  }
  return {
    capabilitiesPath,
    all: all || !tier,
    tier: tier || 'standard',
    modelId,
    providerId,
    requestedOptions,
    excludeModels,
  };
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const response = JSON.parse(readFileSync(args.capabilitiesPath, 'utf8'));
  const override = {
    modelId: args.modelId,
    providerId: args.providerId,
    requestedOptions: args.requestedOptions,
    excludeModels: args.excludeModels,
  };
  return args.all
    ? selectAllTargets(response, override)
    : selectTierTarget(response, { ...override, tier: args.tier });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.stdout.write(`${JSON.stringify(main(), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`maintain-repository target selection failed: ${error.message}\n`);
    process.exit(1);
  }
}
