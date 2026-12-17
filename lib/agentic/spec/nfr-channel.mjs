// Accept the planner's viewport aliases at intake. Keep unrecognized values
// absent so they cannot override the requirement's actual evidence channel.
export function declaredNfrChannel(nfr) {
  const value = String(nfr?.requiredChannel || nfr?.channel || '').trim().toLowerCase();
  if (value === 'http' || value === 'api') return 'http';
  if (value === 'browser' || value === 'desktop') return 'browser';
  return null;
}

export function nfrChannelFields(nfr) {
  const requiredChannel = declaredNfrChannel(nfr);
  return requiredChannel ? { requiredChannel } : {};
}
