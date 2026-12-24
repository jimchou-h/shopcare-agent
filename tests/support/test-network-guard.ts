import { createRequire } from 'node:module';

export interface TestNetworkAttempt {
  kind: 'fetch' | 'http' | 'https' | 'net';
  host: string;
  blocked: boolean;
  at: number;
}

interface GuardModule {
  install: () => void;
  attempts: () => TestNetworkAttempt[];
  clearAttempts: () => void;
  isLoopbackHost: (host: string) => boolean;
}

const require = createRequire(import.meta.url);
const guard = require('./deny-external-network.cjs') as GuardModule;

export const testNetworkAttempts = (): TestNetworkAttempt[] => guard.attempts();
export const clearTestNetworkAttempts = (): void => guard.clearAttempts();
export const isTestLoopbackHost = guard.isLoopbackHost;
export const installTestNetworkGuard = guard.install;
