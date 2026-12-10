const statuses = new Set(['pass', 'fail', 'na']);

export function normalizeReviewChecklist(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return {
    status: 'not_provided', complete: false,
    items: [{ item: '审查席未提供清单', status: 'not_provided', note: '缺少独立审查依据，不能批准交付。' }],
  };
  const items = raw.map(item => ({ item: typeof item?.item === 'string' ? item.item.trim() : '',
    status: statuses.has(item?.status) ? item.status : 'not_provided',
    note: typeof item?.note === 'string' ? item.note.trim() : '' }));
  const complete = items.length <= 30 && items.every(item => item.item && item.note && statuses.has(item.status))
    && items.some(item => item.status !== 'na');
  return { items, complete, status: complete ? 'provided' : 'incomplete' };
}
