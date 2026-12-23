const DOMAINS = [
  { host: 'app.notion.so', pcFresh: true, cloudFresh: true, updated: '2m ago' },
  { host: 'dash.cloudflare.com', pcFresh: true, cloudFresh: true, updated: '5m ago' },
  { host: 'vercel.com', pcFresh: true, cloudFresh: true, updated: '4m ago' }
];

const SCENARIOS = [
  {
    id: 'http-fast',
    label: 'Read public docs (fast HTTP, no browser)',
    needsBrowser: false,
    needsResidential: false,
    tabs: [],
    domain: null,
    summary: 'Fetches public API docs via direct HTTP text extractor in 42 ms without launching Chrome.'
  },
  {
    id: 'cloud-dash',
    label: 'Check cloud dashboard (synced session)',
    needsBrowser: true,
    needsResidential: false,
    tabs: [{ id: 'tab-401', agent: 'ops-worker-1', site: 'dash.cloudflare.com', lease: '90s' }],
    domain: 'dash.cloudflare.com',
    summary: 'Opens an isolated headless tab on Cloud Chrome using encrypted synced cookies.'
  },
  {
    id: 'pc-checkout',
    label: 'Bank or Stripe portal (home PC fallback)',
    needsBrowser: true,
    needsResidential: true,
    tabs: [{ id: 'tab-712', agent: 'finance-worker', site: 'billing.stripe.com', lease: '120s' }],
    domain: 'vercel.com',
    summary: 'Site requires residential IP and local sign-in; routes directly to Local PC Chrome.'
  },
  {
    id: 'parallel-tabs',
    label: '3 agents at once (isolated tabs)',
    needsBrowser: true,
    needsResidential: false,
    tabs: [
      { id: 'tab-501', agent: 'research-1', site: 'app.notion.so', lease: '60s' },
      { id: 'tab-502', agent: 'research-2', site: 'vercel.com', lease: '60s' },
      { id: 'tab-503', agent: 'qa-verify', site: 'dash.cloudflare.com', lease: '45s' }
    ],
    domain: 'app.notion.so',
    summary: 'Leases 3 isolated background tabs with per-agent ownership locks while user window stays untouched.'
  },
  {
    id: 'human-gate',
    label: 'CAPTCHA check (phone live handoff)',
    needsBrowser: true,
    needsResidential: false,
    humanGate: true,
    tabs: [{ id: 'tab-911', agent: 'checkout-prep', site: 'portal.example.com', lease: '90s' }],
    domain: 'vercel.com',
    summary: 'Detects interactive bot check, refuses bypass, and opens a temporary private live view for owner tap.'
  },
  {
    id: 'doctor-heal',
    label: 'Crashed browser (auto-restart & recovery)',
    needsBrowser: true,
    needsResidential: false,
    doctorHeal: true,
    tabs: [{ id: 'tab-609', agent: 'build-verify', site: 'vercel.com', lease: '60s' }],
    domain: 'vercel.com',
    summary: 'Browser Doctor detects a stale lock file and unresponsive browser port, clears locks, and restarts cleanly.'
  },
  {
    id: 'otp-firewall',
    label: 'Login code vs. bank OTP firewall',
    needsBrowser: true,
    needsResidential: false,
    otpDemo: true,
    tabs: [{ id: 'tab-804', agent: 'portal-worker', site: 'app.notion.so', lease: '60s' }],
    domain: 'app.notion.so',
    summary: 'Routine login OTP enters 15-minute host-local inbox; bank/payment OTP is hard-dropped by firewall.'
  },
  {
    id: 'portal-blocklist',
    label: 'Known login-gated site (0-token block)',
    needsBrowser: false,
    needsResidential: false,
    guardBlock: 'blocklist',
    tabs: [],
    domain: null,
    summary: 'Matches a known login-gated domain in the local blocklist before HTTP or Chrome starts (0 tokens, 0 tabs).'
  },
  {
    id: 'circuit-breaker',
    label: 'Repeated HTTP 403 block (24h auto-pause)',
    needsBrowser: false,
    needsResidential: false,
    guardBlock: 'breaker',
    tabs: [],
    domain: null,
    summary: 'Automatically pauses retries for 24 hours after two HTTP 403 or login-wall blocks on the same host.'
  },
  {
    id: 'pc-affinity',
    label: 'Remembered PC-only site (30-day cache)',
    needsBrowser: true,
    needsResidential: true,
    affinityHit: true,
    tabs: [{ id: 'tab-740', agent: 'ops-worker-2', site: 'internal.workshop.example', lease: '90s' }],
    domain: 'internal.workshop.example',
    summary: 'Matches a 30-day learned PC host record and routes straight to Local PC Chrome without retrying cloud first.'
  },
  {
    id: 'broker-macros',
    label: 'Tab isolation + 1-call form macros',
    needsBrowser: true,
    needsResidential: false,
    brokerMacros: true,
    tabs: [
      { id: 'tab-820', agent: 'form-worker', site: 'app.notion.so', lease: '60s' },
      { id: 'tab-821', agent: 'audit-worker', site: 'vercel.com', lease: '60s' }
    ],
    domain: 'app.notion.so',
    summary: 'Leases isolated per-origin tabs through the broker, rejects conflicting tab access, and runs fillForm, extractStructured, and waitAndVerify in one call.'
  },
  {
    id: 'offline-pc-split',
    label: 'Offline PC: queue vs. human checkpoint',
    needsBrowser: true,
    needsResidential: true,
    offlineSplit: true,
    tabs: [
      { id: 'queue-pc-1', agent: 'ops-worker', site: 'invoices.workshop.example', lease: 'Queued for PC wake' },
      { id: 'human-gate-2', agent: 'billing-worker', site: 'checkout.workshop.example', lease: 'Human-only checkpoint' }
    ],
    domain: 'invoices.workshop.example',
    summary: 'Separates routine offline-PC work (queued for automatic pull on wake) from human-only CAPTCHA or payment approvals (escalated immediately).'
  },
  {
    id: 'mcp-adapter',
    label: 'MCP tool adapter (playwright-mcp)',
    needsBrowser: true,
    needsResidential: false,
    mcpAdapter: true,
    tabs: [{ id: 'tab-mcp-1', agent: 'mcp-connector-hub', site: 'docs.workshop.example', lease: '60s' }],
    domain: 'app.notion.so',
    summary: 'Coding harness calls browser_extract and browser_fill_form through MCP Connector Hub -> silent background Playwright tab with accessibility-tree reads.'
  },
  {
    id: 'spa-storage',
    label: 'Web app storage sync (opt-in)',
    needsBrowser: true,
    needsResidential: false,
    spaSync: true,
    tabs: [{ id: 'tab-835', agent: 'spa-worker', site: 'app.workshop.example', lease: '90s' }],
    domain: 'app.workshop.example',
    summary: 'Syncs allowlisted web app storage (localStorage) inside the same encrypted bundle as cookies, replacing the whole origin cleanly with the newest snapshot.'
  }
];

let selectedId = 'cloud-dash';
let showAllScenarios = false;

const scenariosEl = document.getElementById('browser-scenarios');
const syncGridEl = document.getElementById('sync-grid');
const syncStatusBadgeEl = document.getElementById('sync-status-badge');
const execLogEl = document.getElementById('exec-log');
const execBadgeEl = document.getElementById('exec-badge');
const tabPoolEl = document.getElementById('tab-pool');
const tabCountBadgeEl = document.getElementById('tab-count-badge');
const flowRouteBadgeEl = document.getElementById('flow-route-badge');
const bridgeStatusTextEl = document.getElementById('bridge-status-text');
const cloudSignedOutToggle = document.getElementById('cloud-signedout-toggle');
const pcAsleepToggle = document.getElementById('pc-asleep-toggle');
const syncNowBtn = document.getElementById('sync-now-btn');

function renderScenarios() {
  scenariosEl.innerHTML = '';
  const visible = showAllScenarios ? SCENARIOS : SCENARIOS.slice(0, 5);
  visible.forEach((s) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `sample-chip ${s.id === selectedId ? 'is-active' : ''}`;
    btn.textContent = s.label;
    btn.addEventListener('click', () => {
      selectedId = s.id;
      renderScenarios();
      evaluate();
    });
    scenariosEl.appendChild(btn);
  });
  if (SCENARIOS.length > 5) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'sample-chip';
    toggle.textContent = showAllScenarios ? 'Show fewer scenarios' : `More scenarios (+${SCENARIOS.length - 5})`;
    toggle.setAttribute('aria-expanded', String(showAllScenarios));
    toggle.addEventListener('click', () => {
      showAllScenarios = !showAllScenarios;
      renderScenarios();
    });
    scenariosEl.appendChild(toggle);
  }
}

function renderSyncBoard() {
  const cloudExpired = cloudSignedOutToggle.checked;
  const pcAsleep = pcAsleepToggle.checked;
  const syncedCount = DOMAINS.filter((d) => !cloudExpired && d.cloudFresh).length;
  syncStatusBadgeEl.textContent = cloudExpired ? 'Cloud Expired · Needs PC Sync' : `${syncedCount}/${DOMAINS.length} Domains Synced`;
  syncStatusBadgeEl.className = cloudExpired ? 'result-badge is-warn' : 'result-badge is-ok';
  bridgeStatusTextEl.textContent = pcAsleep
    ? 'Cloud online · Local PC asleep'
    : (cloudExpired ? 'Cloud session expired · PC ready' : 'PC ↔ Cloud synced · AES-256-GCM');

  syncGridEl.innerHTML = DOMAINS.map((d) => {
    const cOk = !cloudExpired && d.cloudFresh;
    return `
      <div class="sync-card ${cOk ? '' : 'is-stale'}">
        <div class="sync-host">${d.host}</div>
        <div class="sync-states">
          <span class="mini-tag ${pcAsleep ? '' : 'tag-teal'}">PC: ${pcAsleep ? 'Asleep' : 'Fresh'}</span>
          <span class="mini-tag ${cOk ? 'tag-teal' : 'tag-warn'}">Cloud: ${cOk ? 'Synced' : 'Expired'}</span>
        </div>
        <div class="sync-meta">AES-256-GCM · ${cOk ? d.updated : 'waiting for sync'}</div>
      </div>
    `;
  }).join('');
}

function updateSvg({ s1T, s1S, s2T, s2S, s3T, s3S, s4T, s4S, warn }) {
  document.getElementById('b-s1-title').textContent = s1T;
  document.getElementById('b-s1-sub').textContent = s1S;
  document.getElementById('b-s2-title').textContent = s2T;
  document.getElementById('b-s2-sub').textContent = s2S;
  document.getElementById('b-s3-title').textContent = s3T;
  document.getElementById('b-s3-sub').textContent = s3S;
  document.getElementById('b-s4-title').textContent = s4T;
  document.getElementById('b-s4-sub').textContent = s4S;

  const stroke = warn ? '#d97706' : '#0369a1';
  const fill = warn ? '#fffbeb' : '#f0f9ff';
  ['b-stage-1', 'b-stage-2', 'b-stage-3', 'b-stage-4'].forEach((id) => {
    const r = document.querySelector(`#${id} rect`);
    r.setAttribute('stroke', stroke);
    r.setAttribute('fill', fill);
  });
  ['b-edge-1', 'b-edge-2', 'b-edge-3'].forEach((id) => {
    const l = document.getElementById(id);
    l.setAttribute('stroke', stroke);
    l.setAttribute('marker-end', warn ? 'url(#b-arrow-warn)' : 'url(#b-arrow-active)');
  });
}

function evaluate() {
  renderSyncBoard();
  const s = SCENARIOS.find((x) => x.id === selectedId);
  const cloudExpired = cloudSignedOutToggle.checked;
  const pcAsleep = pcAsleepToggle.checked;
  const logs = [];
  let tabs = [];
  let warn = false;

  if (s.guardBlock) {
    warn = true;
    if (s.guardBlock === 'blocklist') {
      logs.push('Portal Guard (0-token pre-flight): matched gated.example in local portal-guard.json blocklist.');
      logs.push('Action: returned action-required (reason: portal-blocklist) with 0 HTTP fetches, 0 tokens, and 0 Chrome tabs.');
      logs.push('Next step: requires a manual signed-in session; automated retries skipped.');
      execBadgeEl.textContent = '0-Token Guard Blocked';
      execBadgeEl.className = 'result-badge is-warn';
      flowRouteBadgeEl.textContent = 'Stopped at Portal Guard (0 tokens · 0 tabs)';
      updateSvg({
        s1T: '0-Token Guard', s1S: 'Blocklist hit',
        s2T: 'Skipped', s2S: 'No HTTP / auth',
        s3T: 'Chrome Skipped', s3S: '0 RAM · 0 retries',
        s4T: '0 Tabs Used', s4S: 'Manual sign-in only',
        warn: true
      });
    } else {
      logs.push('Strike Tracker: strict.example recorded 2 HTTP 403 / login-wall hits within the rolling 24-hour window.');
      logs.push('Circuit Breaker: tripped automatically (reason: circuit-breaker) and paused automated reads for 24 hours.');
      logs.push('Result: blocked at pre-flight with 0 tokens, 0 HTTP calls, and 0 Chrome tabs until the 24h window clears.');
      execBadgeEl.textContent = '24h Breaker Tripped';
      execBadgeEl.className = 'result-badge is-warn';
      flowRouteBadgeEl.textContent = '2-Strike 24h Circuit Breaker active (0 tabs)';
      updateSvg({
        s1T: '2-Strike Breaker', s1S: '2x HTTP 403 in 24h',
        s2T: 'Auto-Paused', s2S: '24h rolling window',
        s3T: 'Chrome Skipped', s3S: 'No wasted retries',
        s4T: '0 Tabs Used', s4S: 'Resumes after 24h',
        warn: true
      });
    }
  } else if (!s.needsBrowser) {
    logs.push('Waterfall Gate: static public page detected -> routed to fast HTTP text extractor.');
    logs.push('Session Sync: skipped (no authenticated browser session needed).');
    logs.push('Completed in 42 ms with 0 browser tabs launched and 0 RAM overhead.');
    execBadgeEl.textContent = '0-Browser Fast Path';
    execBadgeEl.className = 'result-badge is-ok';
    flowRouteBadgeEl.textContent = 'HTTP Extractor (42 ms) -> Browser skipped';
    updateSvg({
      s1T: 'HTTP Extractor', s1S: '42 ms · 0 tabs',
      s2T: 'Skipped', s2S: 'Public read',
      s3T: 'Cloud Direct', s3S: 'No Chrome RAM',
      s4T: '0 Tabs Used', s4S: 'Done cleanly',
      warn: false
    });
  } else {
    logs.push('Waterfall Gate: JS rendering / authenticated interaction required -> browser bridge engaged.');
    if (s.doctorHeal) {
      logs.push('Browser Doctor: detected stale SingletonLock on port 9222 -> cleared lock and restarted headless Chrome in 1.1s.');
    }
    if (s.otpDemo) {
      logs.push('OTP Firewall: accepted routine login code from app.notion.so (15m host-local TTL; password injected via vault:<id>:password).');
      logs.push('OTP Firewall: hard-dropped simulated Bank/Card payment OTP (financial approvals never enter agent inbox).');
    }
    if (s.affinityHit) {
      logs.push('Domain Affinity: matched 30-day learned PC record for internal.workshop.example (origin allowlist rechecked).');
    }
    if (s.brokerMacros) {
      logs.push('Tab Broker: granted isolated origin leases to form-worker (tab-820) and audit-worker (tab-821); refused cross-agent collision.');
      logs.push('Declarative Macros: executed fillForm (3 fields, values redacted), extractStructured, and waitAndVerify in 1 call.');
    }
    if (s.spaSync) {
      logs.push('SPA Storage Sync: app.workshop.example is on BRIDGE_SYNC_STORAGE_ORIGINS -> unsealed newest AES-256-GCM localStorage snapshot (under 100 KB/value, 1 MB/origin).');
      logs.push('SPA Storage Sync: replaced synchronized keys cleanly for the exact origin; unlisted origins stayed local.');
    }
    if (s.offlineSplit) {
      warn = true;
      logs.push('Offline PC Split: Local PC is asleep — classifying two pending browser tasks before acting.');
      logs.push('Task A (invoices.workshop.example — residential invoice download): queued in offline PC pull queue; auto-runs when PC wakes with zero human prompt.');
      logs.push('Task B (checkout.workshop.example — Turnstile CAPTCHA + bank payment OTP): escalated immediately to Memory Hub & Discord #alerts as a human-only checkpoint (never silently queued or bypassed).');
      execBadgeEl.textContent = '1 Queued · 1 Human Gate';
      execBadgeEl.className = 'result-badge is-warn';
      flowRouteBadgeEl.textContent = 'Offline PC -> Queued PC work vs Human-only checkpoint';
      updateSvg({
        s1T: 'Offline PC Split', s1S: '2 pending tasks',
        s2T: 'Task A: Queued', s2S: 'Auto-runs on PC wake',
        s3T: 'Task B: Human Gate', s3S: 'CAPTCHA / payment OTP',
        s4T: '0 Bypass / 0 Leak', s4S: 'Owner notified cleanly',
        warn: true
      });
      execLogEl.innerHTML = logs.map((l) => `<li>${l}</li>`).join('');
      tabCountBadgeEl.textContent = '1 queued · 1 waiting';
      tabPoolEl.innerHTML = `
        <div class="worker-card">
          <div class="worker-top"><span>queue-pc-1 · invoices.workshop.example</span><span>Offline PC Queue</span></div>
          <div class="worker-meta">Queued PC work · No human needed · Pulls automatically when Local PC wakes</div>
        </div>
        <div class="worker-card">
          <div class="worker-top"><span>human-gate-2 · checkout.workshop.example</span><span>Human-Only Checkpoint</span></div>
          <div class="worker-meta">CAPTCHA + Payment OTP · Escalated to Memory Hub &amp; Discord #alerts · Zero bypass</div>
        </div>
      `;
      return;
    }
    if (s.mcpAdapter) {
      logs.push('browser connector: received hub_call(connector="playwright-mcp", tool="browser_extract") from MCP Connector Hub.');
      logs.push('Accessibility Tree: returned structured 4 KB page outline without screenshots or raw 50k-token DOM dumps.');
    }
    if (s.humanGate) {
      warn = true;
      logs.push('Human-Only Gate: interactive Turnstile/reCAPTCHA detected -> automation paused (zero bypass attempts).');
      logs.push('Phone Live-View: emitted temporary private viewer link so owner can clear the check in seconds and resume.');
      tabs = s.tabs.map((t) => ({ ...t, node: 'Cloud Chrome (Paused for Owner)' }));
      execBadgeEl.textContent = 'Awaiting Human Tap';
      execBadgeEl.className = 'result-badge is-warn';
      flowRouteBadgeEl.textContent = 'Paused at CAPTCHA -> Phone Live-View ready';
      updateSvg({
        s1T: 'Browser Needed', s1S: 'Text mode (~7k)',
        s2T: 'Vault Fill', s2S: 'No password echo',
        s3T: 'Human-Only Gate', s3S: 'Zero CAPTCHA bypass',
        s4T: 'Phone Live-View', s4S: 'Tap to resume',
        warn: true
      });
      execLogEl.innerHTML = logs.map((l) => `<li>${l}</li>`).join('');
      tabCountBadgeEl.textContent = `${tabs.length} paused`;
      tabPoolEl.innerHTML = tabs.map((t) => `
        <div class="worker-card">
          <div class="worker-top"><span>${t.id} · ${t.site}</span><span>${t.node}</span></div>
          <div class="worker-meta">Owner: ${t.agent} · Temporary live view active · Resumes immediately after human check</div>
        </div>
      `).join('');
      return;
    }

    const mustUsePc = s.needsResidential || cloudExpired;
    if (mustUsePc && pcAsleep) {
      warn = true;
      const why = s.needsResidential ? 'Residential IP / local sign-in required' : 'Cloud session expired and needs PC fallback';
      logs.push(`Node Router: ${why}, but Local PC is asleep.`);
      logs.push('Offline Queue: held safely for Local PC wake (never leaks local auth or fails silently).');
      execBadgeEl.textContent = 'Queued for PC Wake';
      execBadgeEl.className = 'result-badge is-warn';
      flowRouteBadgeEl.textContent = 'Held safely in offline PC queue';
      updateSvg({
        s1T: 'Browser Needed', s1S: 'Auth / JS page',
        s2T: cloudExpired ? 'Cloud Expired' : 'Local Auth Only', s2S: 'Needs PC node',
        s3T: 'PC Asleep', s3S: 'Queued safely',
        s4T: '0 Tabs Open', s4S: 'Awaiting wake',
        warn: true
      });
    } else if (mustUsePc) {
      warn = cloudExpired;
      const why = s.affinityHit
        ? '30-day PC host affinity hit -> bypassed cloud trial and routed straight to Local PC Chrome.'
        : (s.needsResidential ? 'Residential IP required -> routed to Local PC Chrome.' : 'Cloud session expired -> fell back to Local PC Chrome + queued AES-256-GCM re-sync.');
      logs.push(`Node Router: ${why}`);
      logs.push(`Tab Manager: leased ${s.tabs.length} isolated background tab(s) on Local PC; active user window untouched.`);
      tabs = s.tabs.map((t) => ({ ...t, node: 'Local PC Chrome' }));
      execBadgeEl.textContent = cloudExpired ? 'PC Fallback Active' : (s.affinityHit ? '30-Day PC Affinity' : 'Local PC Routed');
      execBadgeEl.className = cloudExpired ? 'result-badge is-warn' : 'result-badge is-ok';
      flowRouteBadgeEl.textContent = s.affinityHit
        ? `30-Day PC Affinity -> Local PC Chrome (${tabs.length} isolated tab)`
        : `Local PC Chrome (${tabs.length} isolated tab)`;
      updateSvg({
        s1T: 'Browser Needed', s1S: s.affinityHit ? 'Approved PC host' : 'Live interaction',
        s2T: cloudExpired ? 'Cloud Expired' : (s.affinityHit ? '30-Day Affinity' : 'PC Local Vault'), s2S: cloudExpired ? 'Fallback -> PC' : (s.affinityHit ? 'Direct PC route' : 'Residential IP'),
        s3T: 'Local PC Chrome', s3S: 'Background window',
        s4T: `${tabs.length} Isolated Tab`, s4S: 'User tab safe',
        warn
      });
    } else {
      logs.push(`Session Sync: verified fresh AES-256-GCM ${s.spaSync ? 'cookie + SPA localStorage' : 'cookie'} bundle for ${s.domain} on Cloud Node.`);
      logs.push(`Node Router: dispatched to Headless Cloud Chrome (zero laptop load).`);
      logs.push(`Tab Manager: leased ${s.tabs.length} isolated background tab(s) with automatic exit cleanup.`);
      tabs = s.tabs.map((t) => ({ ...t, node: 'Cloud Headless Chrome' }));
      execBadgeEl.textContent = s.doctorHeal ? 'Healed & Completed' : (s.brokerMacros ? '1-Call Macros OK' : (s.spaSync ? 'SPA Synced OK' : 'Cloud Headless OK'));
      execBadgeEl.className = 'result-badge is-ok';
      flowRouteBadgeEl.textContent = s.brokerMacros
        ? `Tab Broker + 1-Call Macros (${tabs.length} isolated tabs)`
        : (s.spaSync ? 'Opt-In SPA localStorage Sync -> Cloud Chrome (1 isolated tab)' : `Cloud Chrome (${tabs.length} isolated tab${tabs.length > 1 ? 's' : ''})`);
      updateSvg({
        s1T: 'Browser Needed', s1S: s.brokerMacros ? '1-call macros' : 'JS / auth flow',
        s2T: 'AES-256-GCM', s2S: s.spaSync ? 'Cookies + SPA storage' : 'Session fresh',
        s3T: 'Cloud Headless', s3S: s.doctorHeal ? 'Doctor auto-healed' : 'Zero laptop load',
        s4T: `${tabs.length} Isolated Tab${tabs.length > 1 ? 's' : ''}`, s4S: s.brokerMacros ? 'Broker leased' : 'Auto-closed on exit',
        warn: false
      });
    }
  }

  execLogEl.innerHTML = logs.map((l) => `<li>${l}</li>`).join('');
  tabCountBadgeEl.textContent = `${tabs.length} active`;
  tabPoolEl.innerHTML = tabs.length
    ? tabs.map((t) => `
        <div class="worker-card">
          <div class="worker-top">
            <span>${t.id} · ${t.site}</span>
            <span>${t.node}</span>
          </div>
          <div class="worker-meta">Owner: ${t.agent} · Lease: ${t.lease} · Active user window untouched</div>
        </div>
      `).join('')
    : '<div class="log-placeholder">No browser tabs opened (handled via HTTP fast path or held in offline queue).</div>';
}

syncNowBtn.addEventListener('click', () => {
  if (pcAsleepToggle.checked) {
    evaluate();
    return;
  }
  cloudSignedOutToggle.checked = false;
  DOMAINS.forEach((d) => { d.cloudFresh = true; d.updated = 'just now'; });
  evaluate();
});

cloudSignedOutToggle.addEventListener('change', evaluate);
pcAsleepToggle.addEventListener('change', evaluate);

renderScenarios();
evaluate();
