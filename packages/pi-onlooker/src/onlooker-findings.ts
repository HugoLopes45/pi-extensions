import type { OnlookerFinding, OnlookerSeverity } from "./onlooker-contract.js";

export function normalized(message: string): string {
  return message
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(?<!\w)(\*\*|__|\*|_)(?=\S)(.+?)\1(?!\w)/g, "$2")
    .replace(/^\s*(?:#{1,6}|[-*+])\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

export const severityRank = { nit: 1, concern: 2, blocker: 3 } as const satisfies Record<
  OnlookerSeverity,
  number
>;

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

/** A proof can bridge formats only while it identifies at most one explicit defect. */
class ProofHistory {
  private identity: string | null | undefined;
  private labeled = 0;
  private legacy = 0;

  remember(finding: OnlookerFinding) {
    const rank = severityRank[finding.severity];
    const identity = issueKey(finding);
    if (!identity) {
      this.legacy = Math.max(this.legacy, rank);
      return;
    }
    if (this.identity === undefined) this.identity = identity;
    else if (this.identity !== identity) this.identity = null;
    this.labeled = Math.max(this.labeled, rank);
  }

  repeats(finding: OnlookerFinding) {
    if (this.identity === null) return false;
    if (finding.issue && this.identity && issueKey(finding) !== this.identity) return false;
    return (finding.issue ? this.legacy : this.labeled) >= severityRank[finding.severity];
  }
}

/** Never suppress a material warning based on a model-generated issue label. */
export class FindingHistory {
  private readonly exact = new Map<string, number>();
  private readonly recent = new Set<string>();
  private readonly proofs = new Map<string, ProofHistory>();

  clear() {
    this.exact.clear();
    this.recent.clear();
    this.proofs.clear();
  }

  remember(finding: OnlookerFinding) {
    const key = exactKey(finding);
    this.exact.set(key, Math.max(this.exact.get(key) ?? 0, severityRank[finding.severity]));
    const proof = proofKey(finding);
    const ranks = this.proofs.get(proof) ?? new ProofHistory();
    ranks.remember(finding);
    this.proofs.set(proof, ranks);
    const first = this.proofs.keys().next();
    if (this.proofs.size > 64 && !first.done) this.proofs.delete(first.value);
    const nit = issueKey(finding);
    if (!nit) return;
    this.recent.add(nit);
    const oldest = this.recent.values().next();
    if (this.recent.size > 64 && !oldest.done) this.recent.delete(oldest.value);
  }

  accepts(finding: OnlookerFinding, bridge = true) {
    const rank = severityRank[finding.severity];
    if ((this.exact.get(exactKey(finding)) ?? 0) >= rank) return false;
    if (bridge && this.proofs.get(proofKey(finding))?.repeats(finding)) return false;
    if (finding.severity !== "nit") return true;
    const key = issueKey(finding);
    return !key || !this.recent.has(key);
  }
}

/** Filtering a delivered target must not make an ambiguous proof identify the remaining target. */
function ambiguousProofs(findings: readonly OnlookerFinding[]) {
  const ambiguous = new Set<string>();
  for (const [proof, group] of Map.groupBy(findings, proofKey)) {
    const identities = new Set(group.map(issueKey));
    identities.delete(undefined);
    if (identities.size > 1) ambiguous.add(proof);
  }
  return ambiguous;
}

/** Compare an unlabeled report with explicit identities, never those identities with each other. */
function mixedDuplicates(findings: OnlookerFinding[], ambiguous: ReadonlySet<string>) {
  const duplicates = new Set<OnlookerFinding>();
  const groups = Map.groupBy(findings, proofKey);
  for (const [proof, group] of groups) {
    const labeled = group.filter((finding) => finding.issue);
    const legacy = group.find((finding) => !finding.issue);
    if (!legacy) continue;
    if (
      labeled.some((finding) => severityRank[finding.severity] >= severityRank[legacy.severity])
    ) {
      duplicates.add(legacy);
    } else if (!ambiguous.has(proof) && labeled[0]) {
      duplicates.add(labeled[0]);
    }
  }
  return duplicates;
}

/** Resolve identities before spending any of the review's delivery slots. */
export function selectFindings(
  findings: readonly OnlookerFinding[],
  limit: number,
  ...histories: FindingHistory[]
): OnlookerFinding[] {
  const distinct = new Map<string, OnlookerFinding>();
  const ambiguous = ambiguousProofs(findings);
  for (const finding of findings) {
    const bridge = !ambiguous.has(proofKey(finding));
    if (!histories.every((history) => history.accepts(finding, bridge))) continue;
    const key = exactKey(finding);
    const previous = distinct.get(key);
    if (!previous || severityRank[finding.severity] > severityRank[previous.severity])
      distinct.set(key, finding);
  }
  const candidates = [...distinct.values()];
  const duplicates = mixedDuplicates(candidates, ambiguous);
  const batch = new FindingHistory();
  const ordered = candidates.filter((finding) => {
    if (duplicates.has(finding) || !batch.accepts(finding, false)) return false;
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
