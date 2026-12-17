import type { OnlookerFinding, OnlookerSeverity } from "./onlooker-contract.js";

export function normalized(message: string): string {
  return message
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(?<!\w)(\*\*|__|\*|_)(?=\S)(.+?)\1(?!\w)/g, "$2")
    .replace(/^\s*(?:#{1,6}|[-*+])\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

export const severityRank = {
  nit: 1,
  concern: 2,
  blocker: 3,
} as const satisfies Record<OnlookerSeverity, number>;

/** A new excerpt or a reworded fix does not establish a new defect. */
function issueKey({ issue }: OnlookerFinding) {
  if (!issue) return;
  return JSON.stringify([issue.target.trim(), issue.defect.trim()]);
}

export function supersedes(next: OnlookerFinding, prior: OnlookerFinding) {
  if (next.issue && prior.issue) return issueKey(next) === issueKey(prior);
  return normalized(next.message) === normalized(prior.message);
}

function exactKey(finding: OnlookerFinding) {
  return JSON.stringify([issueKey(finding), normalized(finding.message)]);
}

/** Only bridge formats when both the wording and the supplied proof match. */
function proofKey(finding: OnlookerFinding) {
  return JSON.stringify([normalized(finding.message), findingEvidence(finding)]);
}

/** Never suppress a material warning based on a model-generated issue label. */
export class FindingHistory {
  private readonly exact = new Map<string, number>();
  private readonly recent = new Set<string>();
  private readonly proofs = new Map<string, boolean>();

  clear() {
    this.exact.clear();
    this.recent.clear();
    this.proofs.clear();
  }

  remember(finding: OnlookerFinding) {
    const key = exactKey(finding);
    this.exact.set(key, Math.max(this.exact.get(key) ?? 0, severityRank[finding.severity]));
    this.proofs.set(proofKey(finding), !!finding.issue);
    const first = this.proofs.keys().next();
    if (this.proofs.size > 64 && !first.done) this.proofs.delete(first.value);
    const nit = issueKey(finding);
    if (!nit) return;
    this.recent.add(nit);
    const oldest = this.recent.values().next();
    if (this.recent.size > 64 && !oldest.done) this.recent.delete(oldest.value);
  }

  accepts(finding: OnlookerFinding) {
    if ((this.exact.get(exactKey(finding)) ?? 0) >= severityRank[finding.severity]) return false;
    if (finding.severity !== "nit") return true;
    if (this.proofs.get(proofKey(finding)) === !finding.issue) return false;
    const key = issueKey(finding);
    return !key || !this.recent.has(key);
  }
}

/** Keep report order while replacing same-message findings with their highest severity. */
export function selectFindings(
  findings: readonly OnlookerFinding[],
  limit: number,
): OnlookerFinding[] {
  const distinct = new Map<string, OnlookerFinding>();
  for (const finding of findings) {
    const key = exactKey(finding);
    const previous = distinct.get(key);
    if (!previous || severityRank[finding.severity] > severityRank[previous.severity])
      distinct.set(key, finding);
  }
  // Prefer explicit identities over an ambiguous legacy duplicate in either order.
  const labeled = new Set(findings.filter((f) => f.issue).map(proofKey));
  const batch = new FindingHistory();
  const ordered = [...distinct.values()].filter((finding) => {
    if (!finding.issue && finding.severity === "nit" && labeled.has(proofKey(finding)))
      return false;
    if (!batch.accepts(finding)) return false;
    batch.remember(finding);
    return true;
  });
  if (ordered.length <= limit) return ordered;
  const selected = new Set(
    ordered
      .toSorted((left, right) => severityRank[right.severity] - severityRank[left.severity])
      .slice(0, limit),
  );
  return ordered.filter((finding) => selected.has(finding));
}

function findingEvidence(finding: OnlookerFinding) {
  const refs = (finding.evidence?.refs ?? []).map((ref) => ref.trim().replace(/^`(.*)`$/, "$1"));
  const quote = finding.evidence?.quote?.trim();
  return { refs, quote, instruction: finding.evidence?.instruction?.trim() };
}

function cites(fields: readonly string[], quote: string | undefined) {
  return !quote || fields.some((field) => field.includes(quote));
}

function grounded(
  finding: OnlookerFinding,
  { refs, quote, instruction }: ReturnType<typeof findingEvidence>,
) {
  const evidence: NonNullable<OnlookerFinding["evidence"]> = {};
  if (refs.length) evidence.refs = refs;
  if (quote) evidence.quote = quote;
  if (instruction) evidence.instruction = instruction;
  return { ...finding, evidence };
}

/**
 * Split reported findings by their evidence: each must cite a Tool-Call Reference or a quote.
 * Every cited reference and quote must occur in the evidence supplied to this Onlooker Session.
 */
export function checkEvidence(
  findings: readonly OnlookerFinding[],
  known: ReadonlyMap<string, string>,
  suppliedText: readonly string[],
  instructions: readonly string[],
  toolFields: ReadonlyMap<string, readonly string[]>,
) {
  const supported: OnlookerFinding[] = [];
  const unsupported: OnlookerFinding[] = [];
  for (const finding of findings) {
    const { refs, quote, instruction } = findingEvidence(finding);
    if (
      (!refs.length && !quote) ||
      refs.some((ref) => !known.has(ref)) ||
      !cites(
        refs.length ? refs.flatMap((ref) => toolFields.get(ref) ?? []) : suppliedText,
        quote,
      ) ||
      !cites(instructions, instruction)
    ) {
      unsupported.push(finding);
      continue;
    }
    supported.push(grounded(finding, { refs, quote, instruction }));
  }
  return { supported, unsupported };
}
