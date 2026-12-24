export function runtimeCaptureSource(source) {
  return source==='visible_window_composited' ? 'composited_window' : source;
}

export function experienceCaptureSource(source) {
  return source==='composited_window' ? 'visible_window_composited' : source;
}
