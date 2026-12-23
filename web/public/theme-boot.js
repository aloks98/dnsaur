// Apply the saved theme or OS preference before first paint. The CSP requires an
// external script.
(function () {
  var stored = null;
  try {
    stored = localStorage.getItem("dnsaur.theme");
  } catch (e) {
    // localStorage unavailable (private browsing, disabled storage) — fall
    // through to the OS preference, exactly as getStoredTheme() does.
  }
  var dark =
    stored === "dark" ||
    (stored !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
})();
