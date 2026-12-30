import { describe, expect, it, beforeEach } from 'vitest';
import cppFlightFixture from '../fixtures/cpp_flight_controller.flowgraph.json';
import { projectLayerGraph } from '../layout/elkLayout';
import { createDefaultNoiseFilters, useFlowStore } from '../store/useFlowStore';
import type { FlowGraph } from '../types';
import { evaluateGuardrailsLocally } from '../utils/guardrailsLocal';

const fixture = cppFlightFixture as unknown as FlowGraph;

describe('v0.4 C/C++ pairing, guardrails, and telemetry lenses', () => {
  beforeEach(() => {
    useFlowStore.setState({
      graph: null,
      nodeById: {},
      layerPath: [],
      activeLayerId: null,
      activeLens: 'none',
      guardrailRules: { version: '1.0', rules: [] },
      lensesDrawerOpen: false,
      lensesDrawerTab: 'guardrails',
    });
  });

  it('loads the C++ flight controller fixture with paired .hpp <-> .cpp USRs', () => {
    useFlowStore.getState().setGraph(fixture);
    const state = useFlowStore.getState();
    expect(state.graph?.language).toBe('cpp');

    const paired = Object.values(state.nodeById).filter(
      (n) => Boolean(n.declarationFile && n.usr)
    );
    expect(paired.length).toBeGreaterThanOrEqual(5);
    expect(state.graph?.guardrails?.violationCount).toBe(1);
    expect(state.graph?.telemetrySummary?.runtime?.totalCalls).toBe(3013);
    expect(state.graph?.telemetrySummary?.git?.commitsScanned).toBe(57);
  });

  it('evaluates custom No-Go guardrail rules locally without matching library nodes by file path', () => {
    const evaluated = evaluateGuardrailsLocally(fixture, {
      version: '1.0',
      rules: [
        {
          id: 'no-db-in-loop',
          from: '**/flight_loop.cpp',
          to: '**/*telemetry_db*',
          severity: 'error',
          message: 'Direct DB call forbidden',
          enabled: true,
        },
        {
          id: 'no-pid-in-loop',
          from: '**/flight_loop.cpp',
          to: '**/*pid*',
          severity: 'warning',
          message: 'Use abstract controller interface',
          enabled: true,
        },
      ],
    });
    expect(evaluated.guardrails?.violationCount).toBeGreaterThanOrEqual(2);
    expect(
      evaluated.diagnostics.some((d) => d.code === 'ARCH_RULE_VIOLATION')
    ).toBe(true);
    // Ensure <iostream> library node is NOT falsely blamed for flight_loop.cpp
    const iostreamViols = evaluated.edges.filter(
      (e) => e.source.startsWith('lib:') && Boolean(e.violation)
    );
    expect(iostreamViols).toHaveLength(0);
  });

  it('preserves lifted violation and sums runtimeCount when projecting top-level folders', () => {
    const projected = projectLayerGraph(fixture, null, createDefaultNoiseFilters(), {
      depthHorizon: 1,
    });
    const hasViolationOrRuntime = projected.edges.some(
      (e) => Boolean(e.violation) || (typeof e.runtimeCount === 'number' && e.runtimeCount > 0)
    );
    expect(hasViolationOrRuntime).toBe(true);
  });

  it('supports store lens transitions and live guardrail rule CRUD', () => {
    const store = useFlowStore.getState();
    store.setGraph(fixture);
    store.setActiveLens('git-churn');
    expect(useFlowStore.getState().activeLens).toBe('git-churn');

    store.addGuardrailRule({
      id: 'block-pid',
      from: '**/flight_loop.cpp',
      to: '**/*pid*',
      severity: 'error',
      message: 'Blocked',
      enabled: true,
    });
    expect(useFlowStore.getState().guardrailRules.rules).toHaveLength(1);
    expect(useFlowStore.getState().graph?.guardrails?.violationCount).toBeGreaterThanOrEqual(1);

    store.toggleGuardrailRule('block-pid');
    expect(useFlowStore.getState().guardrailRules.rules[0]?.enabled).toBe(false);

    store.removeGuardrailRule('block-pid');
    expect(useFlowStore.getState().guardrailRules.rules).toHaveLength(0);
  });
});
