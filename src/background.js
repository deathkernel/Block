const SETTINGS_KEY = "focusLockSettings";
const USAGE_KEY = "focusLockUsage";
const TICK_ALARM = "focusLockTick";
const DAY_ALARM = "focusLockDayCheck";

const DEFAULT_SETTINGS = { sites: [] };

let activeTabId = null;
let activeWindowId = chrome.windows.WINDOW_ID_NONE;
let windowIsFocused = false;
let lastTickAt = Date.now();
let tickInProgress = false;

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

async function getUsage() {
  const stored = await chrome.storage.local.get(USAGE_KEY);
  const current = stored[USAGE_KEY] || { day: localDayKey(), secondsByHost: {} };
  if (current.day !== localDayKey()) {
    const reset = { day: localDayKey(), secondsByHost: {} };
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

async function getActiveTab() {
  if (!windowIsFocused || activeWindowId === chrome.windows.WINDOW_ID_NONE) return null;
  try {
    const [tab] = await chrome.tabs.query({ active: true, windowId: activeWindowId });
    if (tab) activeTabId = tab.id;
    return tab || null;
  } catch {
    return null;
  }
}

async function checkAndBlock(tabId) {
  if (typeof tabId !== "number") return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.id !== activeTabId || !windowIsFocused) return;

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

async function tick() {
  if (tickInProgress) return;
  tickInProgress = true;
  try {
    const now = Date.now();
    const elapsedSeconds = Math.max(0, Math.min(5, Math.floor((now - lastTickAt) / 1000)));
    lastTickAt = now;

    if (elapsedSeconds > 0 && windowIsFocused) {
      const tab = await getActiveTab();
      const hostname = hostnameFromUrl(tab?.url || "");
      const settings = await getSettings();
      const rule = findSiteRule(settings, hostname);
      if (rule) {
        const usage = await getUsage();
        const current = usage.secondsByHost[hostname] || 0;
        usage.secondsByHost[hostname] = current + elapsedSeconds;
        await chrome.storage.local.set({ [USAGE_KEY]: usage });
        if (usage.secondsByHost[hostname] >= rule.limitMinutes * 60) {
          await checkAndBlock(tab.id);
        }
      }
    }
  } finally {
    tickInProgress = false;
  }
}

async function refreshActiveState() {
  const focused = await chrome.windows.getLastFocused({ populate: false }).catch(() => null);
  windowIsFocused = Boolean(focused && focused.focused);
  activeWindowId = windowIsFocused ? focused.id : chrome.windows.WINDOW_ID_NONE;
  const tab = await getActiveTab();
  activeTabId = tab?.id ?? null;
  lastTickAt = Date.now();
  if (activeTabId !== null) await checkAndBlock(activeTabId);
}

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get([SETTINGS_KEY, USAGE_KEY]);
  if (!existing[SETTINGS_KEY]) {
    await chrome.storage.local.set({ [SETTINGS_KEY]: structuredClone(DEFAULT_SETTINGS) });
  }
  if (!existing[USAGE_KEY]) {
    await chrome.storage.local.set({ [USAGE_KEY]: { day: localDayKey(), secondsByHost: {} } });
  }
  await chrome.alarms.create(TICK_ALARM, { periodInMinutes: 0.1 });
  await chrome.alarms.create(DAY_ALARM, { periodInMinutes: 1 });
  await refreshActiveState();
});

chrome.runtime.onStartup.addListener(async () => {
  await chrome.alarms.create(TICK_ALARM, { periodInMinutes: 0.1 });
  await chrome.alarms.create(DAY_ALARM, { periodInMinutes: 1 });
  await refreshActiveState();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === TICK_ALARM) await tick();
  if (alarm.name === DAY_ALARM) {
    await getUsage();
    await refreshActiveState();
  }
});

chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  await tick();
  activeTabId = tabId;
  activeWindowId = windowId;
  lastTickAt = Date.now();
  const win = await chrome.windows.get(windowId).catch(() => null);
  windowIsFocused = Boolean(win?.focused);
  await checkAndBlock(tabId);
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (tab.active && (changeInfo.status === "complete" || changeInfo.url)) {
    activeTabId = tabId;
    if (typeof tab.windowId === "number") activeWindowId = tab.windowId;
    await checkAndBlock(tabId);
  }
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  await tick();
  windowIsFocused = windowId !== chrome.windows.WINDOW_ID_NONE;
  activeWindowId = windowIsFocused ? windowId : chrome.windows.WINDOW_ID_NONE;
  lastTickAt = Date.now();
  if (windowIsFocused) {
    const tab = await getActiveTab();
    activeTabId = tab?.id ?? null;
    if (activeTabId !== null) await checkAndBlock(activeTabId);
  } else {
    activeTabId = null;
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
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
      await refreshActiveState();
      sendResponse({ ok: true });
      return;
    }
    sendResponse({ error: "Unknown message" });
  })().catch((error) => sendResponse({ error: error.message }));
  return true;
});

chrome.runtime.onSuspend.addListener(() => {
  // Best-effort final tick; persisted usage is updated on every tick.
  void tick();
});

void refreshActiveState();