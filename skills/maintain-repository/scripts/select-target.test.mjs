import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, modelFamily, selectAllTargets, selectTierTarget } from './select-target.mjs';

const fullCatalog = (overrides = {}) => ({
  inheritedProviderInstanceId: 'omp',
  inheritedModel: 'cloudflare-coding/dynamic/deepseek-v4.1-flash',
  inheritedOptions: [],
  features: { appOwnedSubagents: true },
  providers: [
    {
      providerInstanceId: 'codex',
      driverKind: 'codex',
      canRunChildTask: true,
      canRunCrossProviderChildTask: true,
      models: [
        { id: 'gpt-6.3-astra', options: [{ id: 'reasoningEffort', values: ['low', 'medium', 'high', 'xhigh'] }] },
        { id: 'gpt-6.2-sol', options: [{ id: 'reasoningEffort', values: ['low', 'medium', 'high', 'xhigh'] }] },
        { id: 'gpt-6-luna', options: [{ id: 'reasoningEffort', values: ['low', 'medium', 'high', 'xhigh'] }] },
        { id: 'dynamic/deepseek-v4.1-flash', options: [{ id: 'reasoningEffort', values: ['low', 'medium', 'high'] }] },
      ],
    },
    {
      providerInstanceId: 'claudeAgent',
      driverKind: 'claudeAgent',
      canRunChildTask: true,
      canRunCrossProviderChildTask: true,
      models: [
        { id: 'claude-opus-5-6', options: [{ id: 'effort', values: ['low', 'medium', 'high', 'xhigh'] }] },
        { id: 'claude-sonnet-5-6', options: [{ id: 'effort', values: ['low', 'medium', 'high', 'xhigh'] }] },
        { id: 'claude-haiku-5-5', options: [{ id: 'effort', values: ['low', 'medium', 'high'] }] },
      ],
    },
    {
      providerInstanceId: 'antigravity',
      driverKind: 'antigravity',
      canRunChildTask: true,
      canRunCrossProviderChildTask: true,
      models: [
        { id: 'gemini-4-neon', options: [{ id: 'thought_level', values: ['low', 'medium', 'high', 'xhigh'] }] },
        { id: 'gemini-4-carbon', options: [{ id: 'thought_level', values: ['low', 'medium', 'high'] }] },
      ],
    },
    {
      providerInstanceId: 'opencode',
      driverKind: 'opencode',
      canRunChildTask: true,
      canRunCrossProviderChildTask: true,
      models: [
        { id: 'cloudflare-coding/dynamic/deepseek-v4.1-flash', options: [{ id: 'variant', values: ['t3:default', 'low', 'medium', 'high'] }] },
      ],
    },
    {
      providerInstanceId: 'omp',
      driverKind: 'acpRegistry',
      canRunChildTask: true,
      canRunCrossProviderChildTask: true,
      models: [
        { id: 'cloudflare-coding/dynamic/deepseek-v4.1-flash', options: [{ id: 'thinking', values: ['off', 'auto', 'low', 'high', 'max'] }] },
      ],
    },
  ],
  ...overrides,
});

test('selectAllTargets picks tiered defaults and cross-model verifiers', () => {
  const result = selectAllTargets({ structuredContent: fullCatalog() });
  assert.deepEqual(result.tiers.complex.target, {
    providerInstanceId: 'codex',
    model: 'gpt-6.2-sol',
    options: { reasoningEffort: 'high' },
  });
  assert.equal(result.tiers.complex.tool, 'delegate_task');
  assert.equal(result.tiers.complex.useNative, false);

  assert.deepEqual(result.tiers.standard.target, {
    providerInstanceId: 'opencode',
    model: 'cloudflare-coding/dynamic/deepseek-v4.1-flash',
    options: { variant: 'high' },
  });
  assert.deepEqual(result.tiers.simple.target, {
    providerInstanceId: 'opencode',
    model: 'cloudflare-coding/dynamic/deepseek-v4.1-flash',
    options: { variant: 'low' },
  });

  // Verifier for complex picks standard default (different model family).
  assert.equal(result.verifiers.forComplex.target.providerInstanceId, 'opencode');
  assert.equal(result.verifiers.forComplex.target.model, 'cloudflare-coding/dynamic/deepseek-v4.1-flash');
  assert.equal(result.verifiers.forComplex.crossModel, true);

  // Verifier for standard/simple skips the opencode and codex deepseek-v4.1-flash candidates and picks gpt-6-luna.
  assert.deepEqual(result.verifiers.forStandard.target, {
    providerInstanceId: 'codex',
    model: 'gpt-6-luna',
    options: { reasoningEffort: 'xhigh' },
  });
  assert.equal(result.verifiers.forStandard.crossModel, true);
  assert.equal(result.verifiers.forSimple.target.model, 'gpt-6-luna');
});

test('falls back to the next eligible provider when preferred providers are disabled', () => {
  const catalog = fullCatalog({
    providers: fullCatalog().providers.map(p =>
      p.providerInstanceId === 'codex' || p.providerInstanceId === 'opencode'
        ? { ...p, canRunChildTask: false }
        : p,
    ),
  });
  const result = selectAllTargets(catalog);
  assert.deepEqual(result.tiers.complex.target, {
    providerInstanceId: 'claudeAgent',
    model: 'claude-sonnet-5-6',
    options: { effort: 'high' },
  });
  assert.deepEqual(result.tiers.standard.target, {
    providerInstanceId: 'claudeAgent',
    model: 'claude-haiku-5-5',
    options: { effort: 'high' },
  });
  assert.deepEqual(result.tiers.simple.target, {
    providerInstanceId: 'claudeAgent',
    model: 'claude-haiku-5-5',
    options: { effort: 'medium' },
  });
  // Only one standard candidate remains; verifier falls back and marks crossModel=false.
  assert.equal(result.verifiers.forStandard.target.model, 'claude-haiku-5-5');
  assert.equal(result.verifiers.forStandard.crossModel, false);
});

test('human override selects exact model and fails instead of substituting when missing', () => {
  const selected = selectTierTarget(fullCatalog(), {
    tier: 'complex',
    modelId: 'claude-opus-5-6',
    requestedOptions: { effort: 'xhigh' },
  });
  assert.equal(selected.source, 'human-override');
  assert.equal(selected.tool, 'delegate_task');
  assert.deepEqual(selected.target, {
    providerInstanceId: 'claudeAgent',
    model: 'claude-opus-5-6',
    options: { effort: 'xhigh' },
  });

  assert.throws(
    () => selectTierTarget(fullCatalog(), { tier: 'complex', modelId: 'nonexistent-model' }),
    /No eligible provider lists nonexistent-model/,
  );
  assert.throws(
    () => selectTierTarget(fullCatalog(), { tier: 'complex', modelId: 'gpt-6.2-sol', requestedOptions: { reasoningEffort: 'bogus' } }),
    /does not accept reasoningEffort=bogus/,
  );
});

test('marks native tool only when provider, model, and options match the current session', () => {
  const catalog = fullCatalog({
    inheritedProviderInstanceId: 'codex',
    inheritedModel: 'gpt-6.2-sol',
    inheritedOptions: { reasoningEffort: 'high' },
  });
  const complex = selectTierTarget(catalog, { tier: 'complex' });
  assert.equal(complex.useNative, true);
  assert.equal(complex.tool, 'native');

  const standard = selectTierTarget(catalog, { tier: 'standard' });
  assert.equal(standard.useNative, false);
  assert.equal(standard.tool, 'delegate_task');
});

test('falls back to session model when T3 app-owned subagents are unavailable', () => {
  const catalog = fullCatalog({ features: { appOwnedSubagents: false } });
  const res = selectTierTarget(catalog, { tier: 'complex' });
  assert.equal(res.source, 'session-fallback');
  assert.equal(res.tool, 'native');
  assert.equal(res.delegationAvailable, false);
  assert.throws(
    () => selectTierTarget(catalog, { tier: 'complex', modelId: 'gpt-6.2-sol' }),
    /unavailable/,
  );
});

test('modelFamily normalizes provider prefixes and CLI reads saved JSON file', () => {
  assert.equal(modelFamily('cloudflare-coding/dynamic/deepseek-v4.1-flash'), 'deepseek-v4.1-flash');
  assert.equal(modelFamily('dynamic/deepseek-v4.1-flash'), 'deepseek-v4.1-flash');

  const dir = mkdtempSync(join(tmpdir(), 'maintain-repo-select-target-'));
  try {
    const file = join(dir, 'caps.json');
    writeFileSync(file, JSON.stringify(fullCatalog()));
    const single = main([file, '--tier', 'simple']);
    assert.equal(single.tier, 'simple');
    assert.equal(single.target.options.variant, 'low');

    const all = main([file, '--all']);
    assert.equal(all.tiers.complex.target.model, 'gpt-6.2-sol');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
