const SETTINGS_KEY = "focusLockSettings";
const USAGE_KEY = "focusLockUsage";
const SESSION_KEY = "focusLockActiveSession";
const CHECKPOINT_ALARM = "focusLockCheckpoint";
const DAY_ALARM = "focusLockDayCheck";

// Chrome enforces a 30-second minimum alarm period for installed extensions.
// Allow some scheduling jitter, but never credit an unbounded sleep/offline gap.
const CHECKPOINT_MINUTES = 0.5;
const MAX_CHECKPOINT_GAP_MS = 90_000;

const DEFAULT_SETTINGS = { sites: [] };

// Serialize accounting and session transitions so alarms and tab events cannot
// charge the same interval twice or overwrite one another's active session.
let operationQueue = Promise.resolve();

function enqueue(task) {
  const next = operationQueue.then(task, task);
  operationQueue = next.catch(() => {});
  return next;
}

function localDayKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function localDayStartMs(date = new Date()) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

async function getSettings() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  return stored[SETTINGS_KEY] || structuredClone(DEFAULT_SETTINGS);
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

async function getSession() {
  const stored = await chrome.storage.local.get(SESSION_KEY);
  return stored[SESSION_KEY] || null;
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

async function saveSession(session) {
  await chrome.storage.local.set({ [SESSION_KEY]: session });
}

async function maybeBlock(session, usage) {
  if (!session?.focused || typeof session.tabId !== "number" || !session.hostname) return;

  const settings = await getSettings();
  const rule = findSiteRule(settings, session.hostname);
  if (!rule) return;

  const seconds = usage.secondsByHost[session.hostname] || 0;
  if (seconds < rule.limitMinutes * 60) return;

  const tab = await chrome.tabs.get(session.tabId).catch(() => null);
  if (!tab || tab.url?.startsWith(chrome.runtime.getURL("src/blocked.html"))) return;

  const blockedUrl = chrome.runtime.getURL(
    `src/blocked.html?host=${encodeURIComponent(session.hostname)}&limit=${rule.limitMinutes}`
  );
  await chrome.tabs.update(session.tabId, { url: blockedUrl }).catch(() => {});
  // The blocked page is not a tracked website session.
  await saveSession({ ...session, hostname: null, lastCheckpointAt: Date.now() });
}

async function accountCurrentSession(now = Date.now()) {
  const session = await getSession();
  if (!session) return null;

  const checkpointAt = Number(session.lastCheckpointAt) || now;
  const rawElapsed = Math.max(0, now - checkpointAt);
  const elapsedMs = Math.min(rawElapsed, MAX_CHECKPOINT_GAP_MS);
  const settings = await getSettings();

  let usage = await getUsage();
  if (session.focused && session.hostname && elapsedMs >= 1000) {
    const rule = findSiteRule(settings, session.hostname);
    if (rule) {
      // If a checkpoint spans midnight, only count the portion belonging to today.
      const countFrom = Math.max(checkpointAt, localDayStartMs(new Date(now)));
      const countMs = Math.max(0, Math.min(now, checkpointAt + elapsedMs) - countFrom);
      const seconds = Math.floor(countMs / 1000);
      if (seconds > 0) {
        const current = usage.secondsByHost[session.hostname] || 0;
        usage.secondsByHost[session.hostname] = current + seconds;
        await chrome.storage.local.set({ [USAGE_KEY]: usage });
      }
    }
  }

  const updated = { ...session, lastCheckpointAt: now };
  await saveSession(updated);
  await maybeBlock(updated, usage);
  return updated;
}

async function setSessionFromTab(tab, focused) {
  const now = Date.now();
  const session = {
    tabId: focused && typeof tab?.id === "number" ? tab.id : null,
    windowId: focused && typeof tab?.windowId === "number" ? tab.windowId : chrome.windows.WINDOW_ID_NONE,
    hostname: focused ? hostnameFromUrl(tab?.url || "") : null,
    focused: Boolean(focused && typeof tab?.id === "number"),
    lastCheckpointAt: now
  };
  await saveSession(session);
  if (session.focused) await maybeBlock(session, await getUsage());
}

async function refreshFocusedSession(accountFirst = true) {
  if (accountFirst) await accountCurrentSession();
  const focusedWindow = await chrome.windows.getLastFocused({ populate: false }).catch(() => null);
  if (!focusedWindow?.focused || typeof focusedWindow.id !== "number") {
    await setSessionFromTab(null, false);
    return;
  }

  const [tab] = await chrome.tabs.query({ active: true, windowId: focusedWindow.id });
  await setSessionFromTab(tab || null, Boolean(tab));
}

async function ensureAlarms() {
  await chrome.alarms.create(CHECKPOINT_ALARM, { periodInMinutes: CHECKPOINT_MINUTES });
  await chrome.alarms.create(DAY_ALARM, { periodInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(() => enqueue(async () => {
  const existing = await chrome.storage.local.get([SETTINGS_KEY, USAGE_KEY]);
  if (!existing[SETTINGS_KEY]) {
    await chrome.storage.local.set({ [SETTINGS_KEY]: structuredClone(DEFAULT_SETTINGS) });
  }
  if (!existing[USAGE_KEY]) {
    await chrome.storage.local.set({ [USAGE_KEY]: { day: localDayKey(), secondsByHost: {} } });
  }
  await ensureAlarms();
  // Installation/update starts a fresh checkpoint; previously saved usage is preserved.
  await refreshFocusedSession(false);
}));

chrome.runtime.onStartup.addListener(() => enqueue(async () => {
  await ensureAlarms();
  // Do not credit time while Chrome was closed.
  await refreshFocusedSession(false);
}));

chrome.alarms.onAlarm.addListener((alarm) => enqueue(async () => {
  if (alarm.name === CHECKPOINT_ALARM) {
    await accountCurrentSession();
  } else if (alarm.name === DAY_ALARM) {
    await accountCurrentSession();
    await getUsage();
  }
}));

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => enqueue(async () => {
  await accountCurrentSession();
  const win = await chrome.windows.get(windowId).catch(() => null);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  await setSessionFromTab(tab, Boolean(win?.focused && tab));
}));

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => enqueue(async () => {
  if (typeof changeInfo.url !== "string" && changeInfo.status !== "complete") return;
  const current = await getSession();
  if (current?.tabId !== tabId) return;

  await accountCurrentSession();
  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  await setSessionFromTab(tab, Boolean(win?.focused && tab.active));
}));

chrome.tabs.onRemoved.addListener((tabId) => enqueue(async () => {
  const current = await getSession();
  if (current?.tabId !== tabId) return;
  await accountCurrentSession();
  await setSessionFromTab(null, false);
}));

chrome.windows.onFocusChanged.addListener((windowId) => enqueue(async () => {
  await accountCurrentSession();
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    await setSessionFromTab(null, false);
    return;
  }
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  await setSessionFromTab(tab || null, Boolean(tab));
}));

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message?.type === "GET_STATE") {
      const [settings, usage] = await Promise.all([getSettings(), getUsage()]);
      sendResponse({ settings, usage });
      return;
    }

    if (message?.type === "SAVE_SETTINGS") {
      // Charge the elapsed interval against the old rules before changing settings.
      await enqueue(async () => {
      await accountCurrentSession();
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
      await refreshFocusedSession(false);
      });
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ error: "Unknown message" });
  })().catch((error) => sendResponse({ error: error.message }));
  return true;
});
