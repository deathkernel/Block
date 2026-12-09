const params = new URLSearchParams(location.search);
const host = params.get("host");
const limit = Number(params.get("limit"));
document.querySelector("#description").textContent =
  host && Number.isFinite(limit)
    ? `Your daily ${limit}-minute time budget for ${host} has been used.`
    : "Your daily time budget for this website has been used.";

document.querySelector("#back").addEventListener("click", () => {
  location.href = "chrome://newtab/";
});