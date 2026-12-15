const { contextBridge, ipcRenderer } = require('electron');
if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('taskflow', {
    close: () => ipcRenderer.invoke('desktop-close'),
    call: (op, params = {}) => ipcRenderer.invoke('desktop', op, params),
    listen: (callback) => {
      const handler = (_, event) => callback(event);
      ipcRenderer.on('desktop-event', handler);
      return () => ipcRenderer.removeListener('desktop-event', handler);
    },
  });
}
