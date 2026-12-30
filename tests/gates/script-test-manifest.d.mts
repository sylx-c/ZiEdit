export type ScriptTestManifest = {
  paths: string[];
  source: 'dynamic-discovery' | 'generated';
  parityStatus: 'matched' | 'missing' | 'extra' | 'duplicate' | 'unreadable';
};
export function discoverScriptTests(repoRoot?: string): ScriptTestManifest;
export function getScriptTestManifest(repoRoot?: string): ScriptTestManifest;
export function assertScriptTestManifest(repoRoot?: string): ScriptTestManifest;
