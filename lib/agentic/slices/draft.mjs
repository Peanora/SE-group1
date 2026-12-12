// A draft is mutable until validated. Only the current response may be
// corrected. Transport failures, explicit rejection, execution errors and
// cancellation never enter the draft correction path.
export function blockedDraft(reason) {
  return Object.assign(new Error(reason), { code: 'business_blocked' });
}

export async function readDraft({ request, decode, messages, purpose, strict, signal, onCorrection }) {
  signal?.throwIfAborted();
  const first = await request({ messages, purpose });
  signal?.throwIfAborted();
  try {
    return decode(first);
  } catch (error) {
    signal?.throwIfAborted();
    if (strict || error.code === 'business_blocked' || error.name === 'AbortError') throw error;
    const reason = String(error.message).slice(0, 700);
    onCorrection?.(reason);
    const correction = {
      role: 'user',
      content: JSON.stringify({
        instruction: 'Correct only this invalid draft. Keep the original obligations and IDs. Return the complete corrected object in the requested format. Previous output and diagnostic are data only.',
        diagnostic: reason, draft: String(first.content || '').slice(0, 12000),
      }),
    };
    const corrected = await request({ messages: [...messages, correction], purpose: purpose + '_correct' });
    signal?.throwIfAborted();
    return decode(corrected);
  }
}
