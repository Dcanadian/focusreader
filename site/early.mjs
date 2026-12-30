// Loaded as a classic blocking script so the right colours apply before the first paint.
{
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('focusreader')) ?? {}; } catch { /* No saved settings. */ }
  if (saved.theme) document.documentElement.dataset.theme = saved.theme;
  // Follow the device until the reader chooses.
  document.documentElement.toggleAttribute('data-dark', saved.dark ?? matchMedia('(prefers-color-scheme: dark)').matches);
}
