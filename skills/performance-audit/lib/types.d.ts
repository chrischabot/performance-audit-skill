/** Shared shapes, used only by the type checker. Nothing loads this file at run time. */

export type Severity = "low" | "medium" | "high" | "critical";
export type Confidence = "low" | "medium" | "high";
export type Change = "introduced" | "reopened" | "amplified";
export type ImpactTier =
  | "tier-4-hot-proven-micro"
  | "tier-3-large-percent"
  | "tier-2-multiple"
  | "tier-1-order-of-magnitude";

/** A parsed JSON object whose fields are not checked yet. */
export type Json = Record<string, unknown>;

/** A second-check verdict after `readVerdicts` accepted it. */
export interface Verdict {
  verdict: string;
  severity?: Severity;
  impact_tier?: ImpactTier;
  reason: string;
  evidence: string;
  hotness?: string;
  scale_bound?: string;
  existing_mitigation?: string;
  fix_risk?: string;
  would_need?: string;
  would_give?: string;
  dominant_cost?: string;
}

export interface LocationCheck {
  status: "ok" | "bad" | "deleted" | "dependency" | "soft";
  reason?: string;
}

/** What `normaliseFinding` returns: every required field is present and valid. */
export interface Finding {
  title: string;
  severity: Severity;
  confidence: Confidence;
  catalogue_id: string;
  category: string;
  impact_tier: ImpactTier;
  file: string;
  line: number;
  function: string;
  path: string;
  evidence: string;
  expected_gain: string;
  risk: string;
  fix: string;
  change?: Change;
  profile_refs?: string[];
  profile_conflict?: string | null;
  tracked?: string | null;
  holds_if?: string | null;
  sources?: string[];
  // Added by later steps.
  id?: string;
  check_id?: string;
  previous?: string;
  unit?: string;
  step?: string;
  status?: string;
  fingerprint?: string;
  carried?: boolean;
  chain?: boolean;
  first_seen?: string | null;
  reported_severity?: Severity;
  also?: string[];
  runs?: number[];
  verdicts?: string[];
  check?: Verdict | null;
  location_check?: LocationCheck;
}

/** A finding that a merge step has given its stable ID. */
export type IdentifiedFinding = Finding & { id: string };

export interface Review {
  findings: Finding[];
  known: string[];
  not_reviewed: string[];
  profile_updates: string[];
  notes: string;
}

/** One file with its text, as the check, framework and context selectors read it. */
export interface SourceText {
  path: string;
  text: string;
}

export type LineRange = [first: number, last: number];

export interface ReviewedFile {
  path: string;
  deleted?: boolean;
  ranges: LineRange[];
}

/** What build-packet.cjs writes with `--meta` and gate.cjs reads back. */
export interface PacketMeta {
  profile?: { path: string } | null;
  profile_edited?: boolean;
  context_edited?: boolean;
  known_ids?: string[];
  reviewed_files?: ReviewedFile[];
  coverage?: {
    omitted_files?: string[];
    omitted_ranges?: { path: string; ranges: LineRange[] }[];
    skipped_count?: number;
  };
}

export interface SymlinkRecord {
  path: string;
  target: string;
  /** null when the link does not resolve. */
  outside: boolean | null;
}

export interface SymlinkChoice {
  accepted?: boolean;
  skipped?: boolean;
  links?: SymlinkRecord[] | number;
}

export interface Checkout {
  sparse?: number;
  lfs_pointers?: number;
  /** Files left out by --hot-only. */
  cold?: number;
  /** Files left out by --max-units: the time limit of the audit. */
  later?: number;
  shallow?: boolean;
}

export interface ProfileInfo {
  path: string;
  sha256: string;
  unmatched_paths?: string[];
}

export interface OrgContextInfo {
  source: string;
  sha256: string;
  skipped: string[];
}

export interface PlanUnit {
  id: string;
  dirs: string[];
  files: string[];
  /** Git blob ID by file path. */
  blobs: Record<string, string>;
  bytes: number;
  /** True when no file changed since the baseline. */
  current: boolean;
  /** null for a unit carried from the baseline. */
  packet: string | null;
  companions?: unknown[];
  companions_dropped?: unknown[];
  frameworks?: unknown[];
  org_context?: string[];
}

/** plan.json, written by plan-units.cjs. */
export interface Plan {
  version: number;
  skill_version: string;
  repo: string;
  commit: string | null;
  scope: string[];
  baseline_path?: string;
  profile: ProfileInfo | null;
  org_context: OrgContextInfo | null;
  symlinks: SymlinkChoice;
  checkout?: Checkout;
  units: PlanUnit[];
  skipped: Record<string, { count: number; sample: string[] }>;
  summary: { total_units: number; packets_written: number; total_files: number };
}

/** baseline.json: what the next audit needs to carry unchanged units. */
export interface Baseline {
  version: number;
  skill_version?: string;
  commit?: string | null;
  scope?: string[];
  profile?: ProfileInfo | null;
  org_context?: OrgContextInfo | null;
  files: Record<string, string>;
  findings: IdentifiedFinding[];
}

/** A place outside its unit that a reviewer asks the cross-unit pass to read. */
export interface Lead {
  file: string;
  line: number | null;
  question: string;
  from: string;
}

/** A condition that a reviewer could not decide inside its unit. */
export interface OpenItem {
  file: string;
  line: number | null;
  claim: string;
  decides: string;
  look: string;
  from: string;
}

export interface SecondCheckCounts {
  checked: number;
  confirmed: number;
  multiplier: number;
  refuted: number;
  negligible: number;
  unclear: number;
  missing: number;
  outputs_missing: string[];
}

/** findings.json, written by merge-units.cjs. */
export interface UnitReport {
  version: number;
  skill_version: string;
  commit: string | null;
  scope: string[];
  model: string | null;
  effort: string | null;
  profile: ProfileInfo | null;
  org_context: OrgContextInfo | null;
  symlinks?: SymlinkChoice;
  checkout?: Checkout;
  summary: {
    units: { total: number; reviewed: number; carried: number; missing: number };
    findings: number;
    rejected_findings?: number;
    /** Baseline findings of carried units that failed the output contract. */
    rejected_baseline_findings?: number;
    leads: number;
    open: number;
    second_check?: SecondCheckCounts;
  };
  findings: IdentifiedFinding[];
  leads: Lead[];
  open: OpenItem[];
  notes: { unit: string; text: string }[];
  missing_units: { unit: string; error: string }[];
}

/** The answer of a cross-unit pass to one item of its packet. */
export interface Resolution {
  id: string;
  pass?: string;
  packet?: string;
  claim: string;
  verdict: string;
  reason: string;
  evidence: string;
  decides: string;
  finding: string;
}

export interface RootCauseGroup {
  ids: string[];
  root_cause: string;
  severity: Severity;
  pass?: string;
}

/** cross-unit.json, written by cross-unit-merge.cjs. */
export interface CrossUnitReport {
  kind: string;
  summary: {
    packets: number;
    missing: number;
    findings: number;
    rejected_findings: number;
    resolutions: number;
    unresolved: number;
    groups: number;
    out_of_scope: number;
    second_check?: SecondCheckCounts;
  };
  findings: IdentifiedFinding[];
  resolutions: Resolution[];
  groups: RootCauseGroup[];
  missing: { packet: string; error: string }[];
}

/** items.json, written by cross-unit.cjs next to its packets. */
export interface CrossUnitItems {
  kind: string;
  packets: string[];
  reason?: string | null;
  flows?: number;
  flows_total?: number;
  flows_dropped?: number;
  groups?: number;
  groups_total?: number;
  groups_dropped?: number;
  unreadable_inventories?: { file: string; error: string }[];
  history?: { seeds: number; commits: number; reason: string | null };
  multipliers?: number;
  items?: number;
  invariants?: number;
  context?: { name: string; dir: string }[];
}

/** A hot path of PERFORMANCE-PROFILE.md. `paths` and `rawPaths` are parallel. */
export interface HotPath {
  name: string;
  paths: RegExp[];
  rawPaths: string[];
}

export interface MeasurementTools {
  benchFiles: string[];
  tools: string[];
}

/** A Node.js file-system or process error, or anything else that was thrown. */
export interface CodedError extends Error {
  code?: string;
  signal?: string | null;
  stderr?: Buffer;
}

export interface ApplyBatch {
  batch_id: string;
  files: string[];
  top_tier: ImpactTier;
  top_severity: Severity;
  catalogue_ids: string[];
  finding_ids: string[];
  /** Files with other content than the reviewers read. */
  changed_since_audit?: string[];
  packet: string;
}

/** apply-plan.json, written by plan-apply.cjs. */
export interface ApplyPlan {
  version: number;
  plan_id: string;
  repo: string;
  head_commit: string | null;
  audited_commit: string | null;
  batches: ApplyBatch[];
  skipped: { id: string; title: string; reason: string }[];
}

export interface DefectIndex<T extends Finding> {
  find(f: Finding): T | undefined;
  add(f: T): void;
}
