// This self-contained function is embedded in the isolated HTTP harness.
// Keep identifiers and response bodies inside that process. Only numeric
// projections under local, positional aliases may reach the test report.
export function createCapacityObserver() {
  const states = new Map();
  const pending = new Map();
  let pair = null;
  let restarted = false;

  function actorOf(body) {
    return body?.memberId ?? body?.member ?? body?.userId ?? body?.accountId;
  }

  function fieldsOf(value) {
    const bookings = value.activeBookings ?? value.bookings;
    const records = Array.isArray(bookings) ? bookings.filter(b => !/^(?:cancelled|canceled)$/iu.test(b?.status)) : null;
    const count = records?.length ?? value.activeBookings ?? value.bookingCount ?? value.count;
    const balances = value.balances ?? value.memberBalances ?? value.members ?? value;
    const winner = value.bookedMemberId ?? value.winnerId ?? value.winnerAlias;
    return { count, records, balances, winner };
  }

  function snapshot(json) {
    const value = json?.data ?? json;
    if (!value || typeof value !== 'object') return null;
    const seats = value.seatsRemaining ?? value.remainingSeats ?? value.remaining ?? value.availableSeats;
    if (!Number.isInteger(seats)) return null;
    return { seats, ...fieldsOf(value) };
  }

  function balancesOf(state) {
    if (!state || !pair?.actors) return null;
    const amounts = pair.actors.map(actor => {
      const value = Array.isArray(state.balances)
        ? state.balances.find(m => String(actorOf(m) ?? m?.id) === actor)
        : Object.hasOwn(state.balances, actor) ? state.balances[actor] : null;
      return value?.balance ?? value?.credits ?? value;
    });
    return amounts.every(Number.isFinite) ? { p0: amounts[0], p1: amounts[1] } : null;
  }

  function resourceKey(verb, url, body) {
    const resource = body?.scheduleId ?? body?.slotId ?? body?.resourceId ?? body?.classId ?? '';
    return JSON.stringify([verb, url.pathname, url.search, resource]);
  }

  function start({ verb, url, body, alias }) {
    const actor = actorOf(body) ?? alias;
    const key = resourceKey(verb, url, body);
    const entry = { key, actor: actor == null ? null : String(actor), status: null };
    const first = pending.get(key);
    if (first) {
      const actors = [first.actor, entry.actor];
      pair = {
        writes: [first, entry],
        actors: actors.every(Boolean) && actors[0] !== actors[1] ? actors : null,
        initial: new Map(states),
        ambiguous: Boolean(pair),
      };
      restarted = false;
    } else pending.set(key, entry);
    return entry;
  }

  function finish(entry, status) {
    entry.status = status;
    if (pending.get(entry.key) === entry) pending.delete(entry.key);
  }

  function read(path, json) {
    const state = snapshot(json);
    if (!state) return;
    if (!pair) {
      if (state.seats !== 1) states.delete(path);
      else if (states.has(path) || states.size < 8) states.set(path, state);
      return;
    }
    if (!pair.initial.has(path) || pair.writes.some(w => w.status == null)) return;
    const before = pair.initial.get(path);
    // Prefer the same state resource before and after the writes. Unrelated
    // GETs after a restart must never stand in for re-reading this state.
    if (pair.path && pair.path !== path) return;
    pair.path = path;
    pair.before = before;
    if (restarted) pair.afterRestartState = state;
    if (!pair.after || !restarted) pair.after = state;
    pair.afterRestart = restarted;
  }

  function winnerOf(state) {
    if (!pair.actors || !state) return null;
    let winner = state.winner;
    if (winner == null && state.records && pair.before?.records) {
      const before = new Set(pair.before.records.map(actorOf).map(String));
      const added = state.records.map(actorOf).filter(id => id != null && !before.has(String(id)));
      if (added.length === 1) winner = added[0];
    }
    if (winner == null) return null;
    const index = pair.actors.indexOf(String(winner));
    return index < 0 ? 'other' : 'p' + index;
  }

  function project(state) {
    return {
      seatsAfter: state?.seats ?? null,
      activeBookings: Number.isInteger(state?.count) ? state.count : null,
      balancesAfter: balancesOf(state),
      winnerAlias: winnerOf(state),
    };
  }

  function evidence() {
    if (!pair || pair.ambiguous) return null;
    const before = pair.before;
    const after = pair.after;
    return {
      concurrentWrites: true,
      statuses: pair.writes.map(w => w.status),
      distinctActors: Boolean(pair.actors),
      startedWithOne: before?.seats === 1,
      ...project(after),
      initialBookingCount: Number.isInteger(before?.count) ? before.count : null,
      initialBalances: balancesOf(before),
      ...(pair.afterRestartState ? { afterRestart: project(pair.afterRestartState) } : {}),
      restartReads: pair.afterRestart ? 1 : 0,
    };
  }

  return { start, finish, read, evidence, restart() { restarted = true; } };
}
