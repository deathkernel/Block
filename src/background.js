const SETTINGS_KEY = "focusLockSettings";
const USAGE_KEY = "focusLockUsage";
const SESSION_KEY = "focusLockActiveSession";
const HEARTBEAT_ALARM = "focusLockHeartbeat";
const DAY_ALARM = "focusLockDayCheck";
const HEARTBEAT_MINUTES = 0.5;
const MAX_HEARTBEAT_GAP_MS = 45_000;

const DEFAULT_SETTINGS = { sites: [] };

let operationQueue = Promise.resolve();

function serialize(operation) {
  const next = operationQueue.then(operation, operation);
  operationQueue = next.catch((error) => console.error("FOCUS LOCK operation failed:", error));
  return next;
}

async function getSettings() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  return stored[SETTINGS_KEY] || structuredClone(DEFAULT_SETTINGS);
}

function localDayKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function startOfLocalDay(timestamp) {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

async function getUsage() {
  const stored = await chrome.storage.local.get(USAGE_KEY);
  const today = localDayKey();
  const current = stored[USAGE_KEY] || { day: today, secondsByHost: {} };
  if (current.day !== today) {
    const reset = { day: today, secondsByHost: {} };
    await chrome.storage.local.set({ [USAGE_KEY]: reset });
    return reset;
  }
  return current;
}

function hostnameFromUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function findSiteRule(settings, hostname) {
  if (!hostname) return null;
  return settings.sites.find((site) => site.enabled && site.hostname === hostname) || null;
}

async function getFocusedTab() {
  const focusedWindow = await chrome.windows.getLastFocused({ populate: false }).catch(() => null);
  if (!focusedWindow || !focusedWindow.focused || focusedWindow.id === chrome.windows.WINDOW_ID_NONE) {
    return { tab: null, focused: false, windowId: chrome.windows.WINDOW_ID_NONE };
  }
  const [tab] = await chrome.tabs.query({ active: true, windowId: focusedWindow.id });
  return { tab: tab || null, focused: true, windowId: focusedWindow.id };
}

async function readSession() {
  const stored = await chrome.storage.local.get(SESSION_KEY);
  return stored[SESSION_KEY] || null;
}

async function writeSession(session) {
  await chrome.storage.local.set({ [SESSION_KEY]: session });
}

async function accountSession(now = Date.now(), maxGapMs = Number.POSITIVE_INFINITY) {
  const session = await readSession();
  if (!session || !session.focused || !session.hostname) return;

  const today = localDayKey(new Date(now));
  const dayChanged = session.day !== today;
  const effectiveStart = dayChanged
    ? startOfLocalDay(now)
    : Number(session.startedAt || now);
  const rawElapsed = Math.max(0, now - effectiveStart);
  const elapsedMs = Math.min(rawElapsed, maxGapMs);
  const carryMs = dayChanged ? 0 : Math.max(0, Number(session.remainderMs) || 0);
  const totalMs = elapsedMs + carryMs;
  const wholeSeconds = Math.floor(totalMs / 1000);
  const remainderMs = totalMs - wholeSeconds * 1000;

  if (wholeSeconds > 0) {
    const usage = await getUsage();
    usage.secondsByHost[session.hostname] = (usage.secondsByHost[session.hostname] || 0) + wholeSeconds;
    await chrome.storage.local.set({ [USAGE_KEY]: usage });
  }

  await writeSession({
    ...session,
    day: today,
    startedAt: now,
    remainderMs
  });
}

async function makeSession(tab, windowId, focused, now = Date.now()) {
  return {
    tabId: typeof tab?.id === "number" ? tab.id : null,
    windowId: typeof windowId === "number" ? windowId : chrome.windows.WINDOW_ID_NONE,
    hostname: hostnameFromUrl(tab?.url || ""),
    focused: Boolean(focused && tab),
    startedAt: now,
    day: localDayKey(new Date(now)),
    remainderMs: 0
  };
}

async function checkAndBlock(tabId) {
  if (typeof tabId !== "number") return;
  const session = await readSession();
  if (!session || !session.focused || session.tabId !== tabId) return;

  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;

  const hostname = hostnameFromUrl(tab.url || "");
  const settings = await getSettings();
  const rule = findSiteRule(settings, hostname);
  if (!rule) return;

  const usage = await getUsage();
  const seconds = usage.secondsByHost[hostname] || 0;
  if (seconds >= rule.limitMinutes * 60) {
    const blockedUrl = chrome.runtime.getURL(
      `src/blocked.html?host=${encodeURIComponent(hostname)}&limit=${rule.limitMinutes}`
    );
    if (tab.url !== blockedUrl) {
      await chrome.tabs.update(tab.id, { url: blockedUrl });
    }
  }
}

async function transitionToTab(tab, windowId, focused) {
  await accountSession();
  const nextSession = await makeSession(tab, windowId, focused);
  await writeSession(nextSession);
  if (nextSession.focused && nextSession.tabId !== null) {
    await checkAndBlock(nextSession.tabId);
  }
}

async function startFreshFocusedSession() {
  const { tab, focused, windowId } = await getFocusedTab();
  const session = await makeSession(tab, windowId, focused);
  await writeSession(session);
  if (session.focused && session.tabId !== null) {
    await checkAndBlock(session.tabId);
  }
}

async function heartbeat() {
  await accountSession(Date.now(), MAX_HEARTBEAT_GAP_MS);
  const session = await readSession();
  if (session?.focused && typeof session.tabId === "number") {
    await checkAndBlock(session.tabId);
  }
}

async function ensureSessionExists() {
  const session = await readSession();
  if (!session) await startFreshFocusedSession();
}

async function ensureAlarms() {
  await chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: HEARTBEAT_MINUTES });
  await chrome.alarms.create(DAY_ALARM, { periodInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(() => serialize(async () => {
  const existing = await chrome.storage.local.get([SETTINGS_KEY, USAGE_KEY]);
  if (!existing[SETTINGS_KEY]) {
    await chrome.storage.local.set({ [SETTINGS_KEY]: structuredClone(DEFAULT_SETTINGS) });
  }
  if (!existing[USAGE_KEY]) {
    await chrome.storage.local.set({ [USAGE_KEY]: { day: localDayKey(), secondsByHost: {} } });
  }
  await ensureAlarms();
  await startFreshFocusedSession();
}));

chrome.runtime.onStartup.addListener(() => serialize(async () => {
  await ensureAlarms();
  // Do not count time while Chrome was closed or starting up.
  await startFreshFocusedSession();
}));

chrome.alarms.onAlarm.addListener((alarm) => serialize(async () => {
  if (alarm.name === HEARTBEAT_ALARM) await heartbeat();
  if (alarm.name === DAY_ALARM) {
    await getUsage();
    const session = await readSession();
    if (session && session.day !== localDayKey()) {
      await accountSession();
    }
    const current = await readSession();
    if (current?.focused && typeof current.tabId === "number") {
      await checkAndBlock(current.tabId);
    }
  }
}));

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => serialize(async () => {
  const win = await chrome.windows.get(windowId).catch(() => null);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  await transitionToTab(tab, windowId, Boolean(win?.focused));
}));

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== "complete") return;
  serialize(async () => {
    const session = await readSession();
    if (!session || session.tabId !== tabId || !session.focused) return;
    await transitionToTab(tab, tab.windowId, true);
  });
});

chrome.tabs.onRemoved.addListener((tabId) => serialize(async () => {
  const session = await readSession();
  if (session?.tabId === tabId) {
    await transitionToTab(null, chrome.windows.WINDOW_ID_NONE, false);
  }
}));

chrome.windows.onFocusChanged.addListener((windowId) => serialize(async () => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    await transitionToTab(null, chrome.windows.WINDOW_ID_NONE, false);
    return;
  }
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  await transitionToTab(tab || null, windowId, Boolean(tab));
}));

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  serialize(async () => {
    if (message?.type === "GET_STATE") {
      const [settings, usage] = await Promise.all([getSettings(), getUsage()]);
      sendResponse({ settings, usage });
      return;
    }

    if (message?.type === "SAVE_SETTINGS") {
      const sites = Array.isArray(message.sites) ? message.sites : [];
      const normalized = sites.map((site) => ({
        hostname: String(site.hostname || "").trim().toLowerCase(),
        limitMinutes: Math.max(1, Math.min(1440, Math.floor(Number(site.limitMinutes) || 30))),
        enabled: site.enabled !== false
      })).filter((site) =>
        site.hostname &&
        /^[a-z0-9.-]+$/.test(site.hostname) &&
        !site.hostname.startsWith(".") &&
        !site.hostname.endsWith(".") &&
        !site.hostname.includes("..")
      );

      await chrome.storage.local.set({ [SETTINGS_KEY]: { sites: normalized } });
      const session = await readSession();
      if (session?.focused && typeof session.tabId === "number") {
        await checkAndBlock(session.tabId);
      }
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ error: "Unknown message" });
  }).catch((error) => sendResponse({ error: error.message }));
  return true;
});

// Best-effort checkpoint. Regular alarms and transition events are the primary
// accounting paths; service-worker suspension is not guaranteed to run this.
chrome.runtime.onSuspend.addListener(() => {
  void serialize(() => accountSession(Date.now(), MAX_HEARTBEAT_GAP_MS));
});

void ensureSessionExists().catch((error) => console.error("FOCUS LOCK initialization failed:", error));
