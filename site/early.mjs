// Loaded as a classic blocking script so the saved colours apply before the first paint.
try {
  const saved = JSON.parse(localStorage.getItem('focusreader')) ?? {};
  if (saved.theme) document.documentElement.dataset.theme = saved.theme;
  document.documentElement.toggleAttribute('data-dark', Boolean(saved.dark));
} catch { /* No saved settings. */ }
