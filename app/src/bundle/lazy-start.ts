// Issue #2501 (L-035): the background downloads of the lazy files begin when the engine starts, before its first idle. The first idle does not begin them; it only runs the OPFS clean-up (main.ts).
// The downloads begin once: at the first call with the step 'started', and at no other step.

/** the steps of the engine's start that the page sees, in order: the engine is started (client.start), then it reaches its first idle */
export type EngineStep = 'started' | 'first-idle';

/** the function that begins the background downloads (`begin`) at the engine's start; it returns the step function that main.ts calls at each step */
export function lazyStartGate(begin: () => void): (step: EngineStep) => void {
  let begun = false;
  return (step) => {
    if (step !== 'started' || begun) return;
    begun = true;
    begin();
  };
}
