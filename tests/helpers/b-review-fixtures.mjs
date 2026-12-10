export function buildValidCodingChecklist(filePath, content, lineNumber = 1) {
  const lines = String(content || '').split(/\r?\n/u);
  const idx = Math.max(0, Math.min(lines.length - 1, lineNumber - 1));
  const quote = lines[idx] ?? '';
  return {
    checklistVersion: 1,
    checks: [
      {
        id: 'REV-INPUT',
        status: 'pass',
        note: 'Verified handler and input path against current candidate source.',
        evidence: {
          path: filePath,
          startLine: idx + 1,
          endLine: idx + 1,
          quote,
        },
      },
      { id: 'REV-AUTH', status: 'na', note: 'No authentication routes in this fixture.' },
      { id: 'REV-PERSIST', status: 'na', note: 'Persistence verified by dedicated tests or not required.' },
      { id: 'REV-FUNCTION', status: 'na', note: 'Fixture functions are concise.' },
      { id: 'REV-ERROR', status: 'na', note: 'No empty catch blocks in fixture.' },
      { id: 'REV-CLEAN', status: 'na', note: 'No unused variables or naming violations.' },
    ],
  };
}

export function buildValidReviewChecklist(note = 'Verified candidate implementation, tests, and evidence.') {
  return [
    { item: 'Verified candidate behavior and evidence', status: 'pass', note },
  ];
}
