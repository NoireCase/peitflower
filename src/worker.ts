import { optimize } from './engine';
import type { Garden, Phase, Plan } from './model';

interface WorkerRequest {
  garden: Garden;
  phase: Phase;
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: Plan[]): void;
}

const scope = typeof self !== 'undefined' ? (self as unknown as WorkerScope) : null;

if (scope) {
  scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
    const { garden, phase } = event.data;
    const plans = optimize(garden, phase);
    scope.postMessage(plans);
  };
}
