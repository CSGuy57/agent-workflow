// A phase's entry in the project's plan file, in any of the formats the projects use:
//   1. a phase-list entry:  "3. [ ] **Phase 73.** Split one donation. **Tier:** high-risk." (or "**73.** … **Tier:**"),
//      or a lettered phase with its title in the bold: "**W1. Scaffold.** … **Agent:** Claude / Codex. **Tier:** standard."
//      A lettered entry starts its line and may put its Tier on a later line of the same paragraph.
//   2. a heading whose section has a Tier line:  "## Phase 13 — chargers" (or "## W5b. Sponsor feed") … "**Tier:** standard"
//   3. a table row naming the phase:  "| 2 | Phase 13: chargers | Sonnet | … |", with a cell that is a tier
//      (light, standard, high-risk) or the Claude model the step runs on (Haiku light, Sonnet standard, Opus high-risk).
// The first format that has the phase wins. Returns { tier, text, agents } (text: the lines the kind of work is read
// from; agents: the entry's "**Agent:** primary / fallback", lower-case, or null) or null.
// A phase is a number with an optional letter (68, 74b) or a letter, a number and an optional letter (W1, W5b). A
// numbered phase is always written "Phase 68" in headings and tables (a "## 3. Architecture" heading is no phase).
const TIERS = ['light', 'standard', 'high-risk'];
const MODEL_TIERS = { haiku: 'light', sonnet: 'standard', opus: 'high-risk' };
const PHASE_ID = /^(?:\d+[a-z]?|[A-Za-z]\d+[a-z]?)$/;

const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tierWord = text => (/\*{0,2}Tier:\*{0,2}\s*\**\s*(light|standard|high-risk)\b/i.exec(text) || [])[1];
// "**Agent:** Antigravity (owns PR #13) / Claude." → { primary: 'antigravity', fallback: 'claude' }.
function agentsOf(text) {
  const m = /\*\*Agent:\*\*[ \t]*([^\n]*?)(?:\.\s|\.$|\*\*|$)/im.exec(text);
  if (!m) return null;
  const [primary, fallback] = m[1].split('/').map(s => (/[A-Za-z][\w-]*/.exec(s) || [''])[0].toLowerCase());
  return primary ? { primary, fallback: fallback || null } : null;
}
// How the tools name a phase in text: "Phase 68", but a lettered phase by its own name ("W1").
const phaseLabel = phase => /^\d/.test(String(phase)) ? `Phase ${phase}` : String(phase);

function phaseEntry(planText, phase) {
  if (phase === null || phase === undefined || phase === '') return null;
  const p = esc(phase);
  const lettered = !/^\d/.test(String(phase));
  const lines = String(planText || '').split(/\r?\n/);
  const entry = (tier, text) => ({ tier, text, agents: agentsOf(text) });

  // 1. The phase list. An unrecognised tier word counts as standard, as before. A numbered phase's Tier is on its line.
  const listed = new RegExp(`\\*\\*(?:Phase )?${p}\\.\\*\\*`);
  if (!lettered) {
    const line = lines.find(l => listed.test(l) && /\*\*Tier:\*\*/.test(l));
    if (line) return entry((tierWord(line) || 'standard').toLowerCase(), line);
  } else {
    // A lettered phase starts its line (after any list marker) with its bold name, title allowed inside the bold
    // ("**W1. Scaffold.**"); its Tier may be on a later line of the same paragraph, which ends at a blank line, a
    // heading, a list item or another bold phase name.
    const start = new RegExp(`^\\s*(?:(?:[-*+]|\\d+\\.)\\s+(?:\\[.\\]\\s+)?)?\\*\\*(?:Phase )?${p}\\.(?:\\s[^*]*)?\\*\\*`, 'i');
    const stop = l => !l.trim() || /^#{1,6}\s/.test(l) || /^\s*(?:[-*+]|\d+\.)\s/.test(l) || /\*\*(?:Phase )?(?:\d+[a-z]?|[A-Za-z]\d+[a-z]?)\.(?:\s[^*]*)?\*\*/i.test(l);
    for (let i = 0; i < lines.length; i++) {
      if (!start.test(lines[i])) continue;
      const para = [lines[i]];
      for (let j = i + 1; j < lines.length && !stop(lines[j]); j++) para.push(lines[j]);
      const text = para.join('\n');
      if (/\*\*Tier:\*\*/.test(text)) return entry((tierWord(text) || 'standard').toLowerCase(), text);
    }
  }

  // 2. A heading for the phase ("## Phase 13", "### Phase 13 —", "## Phase 13: …", "## W5b. …"), with a Tier line in its section.
  const named = new RegExp(lettered ? `^(#{1,6})\\s+(?:Phase )?${p}(?![\\w])` : `^(#{1,6})\\s+Phase ${p}(?![\\w])`, lettered ? 'i' : '');
  for (let i = 0; i < lines.length; i++) {
    const h = named.exec(lines[i]);
    if (!h) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const next = /^(#{1,6})\s/.exec(lines[j]);
      if (next && next[1].length <= h[1].length) break;
      const t = tierWord(lines[j]);
      if (t) {
        let end = j + 1;   // the Agent line may sit anywhere in the section
        while (end < lines.length && !((/^(#{1,6})\s/.exec(lines[end]) || [, '#######'])[1].length <= h[1].length)) end++;
        const section = lines.slice(i, end).join('\n');
        return { tier: t.toLowerCase(), text: `${lines[i]}\n${lines[j]}`, agents: agentsOf(section) };
      }
    }
  }

  // 3. A table row naming the phase in one of its cells.
  const inCell = new RegExp(lettered ? `\\b(?:Phase )?${p}(?![\\w])` : `\\bPhase ${p}(?![\\w])`, lettered ? 'i' : '');
  for (const row of lines.filter(l => /^\s*\|/.test(l))) {
    const cells = row.split('|').slice(1, -1).map(c => c.replace(/[*_`]/g, '').trim());
    if (!cells.some(c => inCell.test(c))) continue;
    const exact = cells.map(c => c.toLowerCase()).find(c => TIERS.includes(c));
    const model = cells.map(c => (/^(haiku|sonnet|opus)\b/i.exec(c) || [])[1]).find(Boolean);
    const tier = exact || (model && MODEL_TIERS[model.toLowerCase()]);
    if (tier) return { tier, text: row, agents: null };
  }
  return null;
}

module.exports = { phaseEntry, phaseLabel, agentsOf, TIERS, MODEL_TIERS, PHASE_ID };
