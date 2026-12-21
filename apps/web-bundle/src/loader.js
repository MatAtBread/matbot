// The web bundle's start: host-web's page loader (inlined before this) has installed matbot's modules and
// the import map naming them, so the bootstrap imports by name. What is the bundle's own — its baked
// configuration — goes to the bootstrap from the inlined payload.
(async () => {
  const MB = globalThis.__MB__;
  try {
    const mod = await import('mbmod:' + MB.entry);
    await mod.boot({
      config: MB.config, specNames: MB.specNames, specRuntimes: MB.specRuntimes, specVersions: MB.specVersions,
      harnessVersion: MB.harnessVersion, pluginContracts: MB.pluginContracts,
    });
  } catch (err) {
    console.error('[matbot] boot failed:', err);
    const pre = document.createElement('pre');
    pre.style.cssText = 'color:#b91c1c;padding:16px;white-space:pre-wrap;font:13px monospace';
    pre.textContent = 'matbot failed to start:\n' + (err && err.stack ? err.stack : String(err));
    document.body.appendChild(pre);
  }
})();
