// What to do with issues, decided apart from the calls that do it. The caller passes only
// issues the Actions bot opened: anyone else's issue with a similar title is not ours.
export const KEYS = ['D1', 'D2', 'D3', 'D4', 'D5E', 'renewal'];

const prefix = (key) => (key === 'renewal' ? 'Timetable renewal:' : `Timetable ${key}:`);

/**
 * @param open   the bot's open issues: [{ number, title }]
 * @param report what needs attention now: [{ line, title, body }]
 */
export function planAlerts(open, report) {
  const actions = [];
  for (const key of KEYS) {
    const matching = open.filter((i) => i.title.startsWith(prefix(key)));
    const wanted = report.find((r) => r.line === key);
    if (wanted && !matching.length) {
      actions.push({ do: 'create', title: wanted.title, body: wanted.body });
    } else if (wanted) {
      const [keep, ...dups] = matching;
      // A comment notifies, a silent body edit would not: speak only when the state changes.
      if (keep.title !== wanted.title) {
        actions.push({ do: 'update', number: keep.number, title: wanted.title, body: wanted.body });
      }
      for (const dup of dups) {
        actions.push({ do: 'close', number: dup.number, comment: `Duplicate of #${keep.number}.` });
      }
    } else {
      for (const issue of matching) actions.push({ do: 'close', number: issue.number });
    }
  }
  return actions;
}
