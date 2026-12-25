"use strict";
// Loaded before the stylesheet so a manual light/dark choice applies without a flash.
try {
  const theme = localStorage.getItem("ajs-theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
} catch (e) { /* storage disabled: follow the system */ }
