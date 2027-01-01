// Deterministic execution ladder. Each stage is an adapter you supply.
// 1. api: official API or CLI. 2. cloudBrowser: silent background browser.
// 3. pcBrowser: home-IP browser on your PC, after a slot is reserved and cookies are synced.
// 4. human: only at a true hard gate.
export const LADDER_STAGES = Object.freeze(['api', 'cloud-browser', 'pc-handoff', 'human']);
export const HARD_GATES = Object.freeze(['two-factor', 'payment', 'irreversible-delete']);
const antiBotReasons = new Set(['captcha', 'bot-check', 'access-restricted', 'rate-limit']);

function safe(adapter) {
  return async (...args) => {
    try {
      return (await adapter(...args)) ?? { status: 'unavailable', reason: 'empty-result' };
    } catch {
      return { status: 'unavailable', reason: 'adapter-error' };
    }
  };
}

function humanResult(trail, gate, url) {
  trail.push({ stage: 'human', status: 'action-required', reason: gate });
  return { status: 'action-required', stage: 'human', gate, url, trail };
}

export function createExecutionLadder({
  api, cloudBrowser, pcBrowser, syncCookies, reserveSlot, releaseSlot, hardGates = HARD_GATES
} = {}) {
  const gates = new Set(hardGates);
  const stages = { api: api && safe(api), cloud: cloudBrowser && safe(cloudBrowser), pc: pcBrowser && safe(pcBrowser) };
  const isGate = result => result.gate && gates.has(result.gate);
  const antiBot = result => result.status === 'action-required'
    && (result.gate === 'captcha' || antiBotReasons.has(result.reason) || antiBotReasons.has(result.signal));

  async function pcHandoff(task, trail) {
    if (!stages.pc) return null;
    const slot = reserveSlot ? await reserveSlot(task) : { id: 'default' };
    if (!slot) {
      trail.push({ stage: 'pc-handoff', status: 'unavailable', reason: 'no-slot' });
      return null;
    }
    try {
      // Cookies move before the PC browser launches, so it starts already signed in.
      if (syncCookies) await syncCookies({ url: task.url, domains: task.domains, slot });
      const result = await stages.pc(task, { slot });
      trail.push({ stage: 'pc-handoff', status: result.status, reason: result.reason });
      return result;
    } catch {
      trail.push({ stage: 'pc-handoff', status: 'unavailable', reason: 'sync-failed' });
      return null;
    } finally {
      if (releaseSlot) await releaseSlot(slot);
    }
  }

  return {
    async run(task) {
      const trail = [];
      if (task.irreversible === true || gates.has(task.gate)) {
        return humanResult(trail, task.irreversible === true ? 'irreversible-delete' : task.gate, task.url);
      }
      for (const [stage, key] of [['api', 'api'], ['cloud-browser', 'cloud']]) {
        if (!stages[key]) continue;
        const result = await stages[key](task);
        trail.push({ stage, status: result.status, reason: result.reason });
        if (result.status === 'ok') return { ...result, stage, trail };
        if (isGate(result)) return humanResult(trail, result.gate, task.url);
        if (stage === 'cloud-browser' && antiBot(result)) {
          const pc = await pcHandoff(task, trail);
          if (pc?.status === 'ok') return { ...pc, stage: 'pc-handoff', trail };
          const gate = pc?.gate ?? result.gate ?? 'captcha';
          return humanResult(trail, gate, task.url);
        }
      }
      return { status: 'unavailable', reason: 'no-usable-route', trail };
    }
  };
}
