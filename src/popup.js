const $ = (selector) => document.querySelector(selector);

function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  return minutes ? `${minutes}m ${remaining}s` : `${remaining}s`;
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

async function loadState() {
  const state = await chrome.runtime.sendMessage({ type: "GET_STATE" });
  if (state?.error) throw new Error(state.error);

  const sites = state.settings?.sites || [];
  const secondsByHost = state.usage?.secondsByHost || {};
  $("#site-count").textContent = `${sites.length} site${sites.length === 1 ? "" : "s"}`;
  $("#empty").hidden = sites.length > 0;

  $("#sites").innerHTML = sites.map((site, index) => {
    const used = secondsByHost[site.hostname] || 0;
    const limitSeconds = site.limitMinutes * 60;
    const percent = Math.min(100, Math.round((used / limitSeconds) * 100));
    const blocked = used >= limitSeconds;
    return `
      <article class="site">
        <div class="site-top">
          <span class="hostname">${escapeHtml(site.hostname)}</span>
          <div class="site-actions">
            <button class="small-button" data-action="toggle" data-index="${index}">${site.enabled ? "On" : "Off"}</button>
            <button class="small-button danger" data-action="remove" data-index="${index}">Remove</button>
          </div>
        </div>
        <div class="usage">${formatDuration(used)} / ${site.limitMinutes} min today · ${blocked ? "Blocked" : "Available"}</div>
        <div class="track"><div class="fill" style="width:${percent}%"></div></div>
      </article>`;
  }).join("");
}

$("#add-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const hostname = $("#hostname").value.trim().toLowerCase();
  const limitMinutes = Number($("#limit").value);
  if (!/^[a-z0-9.-]+$/.test(hostname) || hostname.startsWith(".") || hostname.endsWith(".") || hostname.includes("..")) {
    $("#message").textContent = "Enter a valid hostname, such as www.youtube.com.";
    return;
  }
  if (!Number.isInteger(limitMinutes) || limitMinutes < 1 || limitMinutes > 1440) {
    $("#message").textContent = "Daily limit must be between 1 and 1440 minutes.";
    return;
  }

  const state = await chrome.runtime.sendMessage({ type: "GET_STATE" });
  const sites = state.settings?.sites || [];
  if (sites.some((site) => site.hostname === hostname)) {
    $("#message").textContent = "That hostname already has a limit.";
    return;
  }
  sites.push({ hostname, limitMinutes, enabled: true });
  const result = await chrome.runtime.sendMessage({ type: "SAVE_SETTINGS", sites });
  $("#message").textContent = result?.error || "Website limit saved.";
  $("#hostname").value = "";
  await loadState();
});

$("#sites").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const state = await chrome.runtime.sendMessage({ type: "GET_STATE" });
  const sites = state.settings?.sites || [];
  const index = Number(button.dataset.index);
  if (!Number.isInteger(index) || !sites[index]) return;

  if (button.dataset.action === "remove") sites.splice(index, 1);
  if (button.dataset.action === "toggle") sites[index].enabled = !sites[index].enabled;

  const result = await chrome.runtime.sendMessage({ type: "SAVE_SETTINGS", sites });
  $("#message").textContent = result?.error || "Settings updated.";
  await loadState();
});

loadState().catch((error) => {
  $("#message").textContent = `Could not load settings: ${error.message}`;
});