/**
 * BlockDive v0.4 types for architectural guardrail rules and telemetry lenses.
 */

export type ActiveLens =
  | 'none'
  | 'guardrails'
  | 'git-churn'
  | 'ownership'
  | 'runtime-pulse';

export interface ArchRule {
  id: string;
  from: string;
  to: string;
  severity: 'error' | 'warning';
  message: string;
  enabled?: boolean;
}

export interface ArchRulesConfig {
  version: '1.0';
  rules: ArchRule[];
}
