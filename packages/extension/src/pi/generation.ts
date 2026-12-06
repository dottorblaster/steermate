const GENERATION_KEY = Symbol.for("steermate.pi.sessionGeneration");

interface GenerationState {
  [GENERATION_KEY]?: number;
}

export function nextSessionGeneration(): number {
  const state = globalThis as typeof globalThis & GenerationState;
  const next = (state[GENERATION_KEY] ?? 0) + 1;
  state[GENERATION_KEY] = next;
  return next;
}
