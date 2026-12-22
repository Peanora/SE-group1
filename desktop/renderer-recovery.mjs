// Recover the view only. The controller owns the run, approvals and CLI sessions.
export function watchRenderer(win, { stopping, load, prompt, record, now = Date.now }) {
  let lastCrash = -Infinity;
  let generation = 0;
  const inactive = () => stopping() || win.isDestroyed() || win.webContents.isDestroyed();

  win.webContents.on('render-process-gone', async (_event, details) => {
    if (inactive() || details.reason === 'clean-exit') return;
    const attempt = ++generation;
    const time = now();
    let ask = time - lastCrash < 60_000;
    lastCrash = time;
    record({ time: new Date(time).toISOString(), reason: details.reason, exitCode: details.exitCode });
    // Wait until Electron has unwound the crash notification before navigating.
    await new Promise(resolve => setImmediate(resolve));
    while (attempt === generation && !inactive()) {
      if (ask) {
        await prompt();
        if (attempt !== generation || inactive()) return;
      }
      try {
        await load();
        return;
      } catch (error) {
        if (attempt !== generation || inactive() || error.code === 'ERR_ABORTED') return;
        ask = true;
      }
    }
  });
}
