// A phase's entry in the project's plan file, in any of the formats the projects use:
//   1. a phase-list line:  "3. [ ] **Phase 73.** Split one donation. **Tier:** high-risk." (or "**73.** … **Tier:**")
//   2. a heading whose section has a Tier line:  "## Phase 13 — chargers" … "**Tier:** standard"
//   3. a table row naming the phase:  "| 2 | Phase 13: chargers | Sonnet | … |", with a cell that is a tier
//      (light, standard, high-risk) or the Claude model the step runs on (Haiku light, Sonnet standard, Opus high-risk).
// The first format that has the phase wins. Returns { tier, text } (text: the lines the kind of work is read from)
// or null.
const TIERS = ['light', 'standard', 'high-risk'];
const MODEL_TIERS = { haiku: 'light', sonnet: 'standard', opus: 'high-risk' };

const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tierWord = text => (/\*{0,2}Tier:\*{0,2}\s*\**\s*(light|standard|high-risk)\b/i.exec(text) || [])[1];

function phaseEntry(planText, phase) {
  if (phase === null || phase === undefined || phase === '') return null;
  const p = esc(phase);
  const lines = String(planText || '').split(/\r?\n/);

  // 1. The phase list. An unrecognised tier word counts as standard, as before.
  const listed = new RegExp(`\\*\\*(?:Phase )?${p}\\.\\*\\*`);
  const line = lines.find(l => listed.test(l) && /\*\*Tier:\*\*/.test(l));
  if (line) return { tier: (tierWord(line) || 'standard').toLowerCase(), text: line };

  // 2. A heading for the phase ("## Phase 13", "### Phase 13 —", "## Phase 13: …"), with a Tier line in its section.
  const named = new RegExp(`^(#{1,6})\\s+Phase ${p}(?![\\w])`);
  for (let i = 0; i < lines.length; i++) {
    const h = named.exec(lines[i]);
    if (!h) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const next = /^(#{1,6})\s/.exec(lines[j]);
      if (next && next[1].length <= h[1].length) break;
      const t = tierWord(lines[j]);
      if (t) return { tier: t.toLowerCase(), text: `${lines[i]}\n${lines[j]}` };
    }
  }

  // 3. A table row naming the phase in one of its cells.
  const inCell = new RegExp(`\\bPhase ${p}(?![\\w])`);
  for (const row of lines.filter(l => /^\s*\|/.test(l))) {
    const cells = row.split('|').slice(1, -1).map(c => c.replace(/[*_`]/g, '').trim());
    if (!cells.some(c => inCell.test(c))) continue;
    const exact = cells.map(c => c.toLowerCase()).find(c => TIERS.includes(c));
    const model = cells.map(c => (/^(haiku|sonnet|opus)\b/i.exec(c) || [])[1]).find(Boolean);
    const tier = exact || (model && MODEL_TIERS[model.toLowerCase()]);
    if (tier) return { tier, text: row };
  }
  return null;
}

module.exports = { phaseEntry, TIERS, MODEL_TIERS };
