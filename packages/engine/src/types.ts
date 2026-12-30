/* Meridian forecast model specification.
 *
 * A model is data, not code: a set of markets, a monthly timeline, driver assumptions with time paths,
 * and a flow graph of building blocks (population → rates/splits → stocks/schedules → billable units).
 * Leaves of the flow carry revenue terms. The same deterministic engine evaluates every model, so an
 * oncology patient-flow, an immunology prevalence model, a one-time gene therapy and a paediatric
 * vaccine schedule are all just different flows.
 */

/** A value that may differ by market. A plain value applies everywhere; an object maps market id → value with `all` as fallback. */
export type MV<T> = T | { [market: string]: T };

export type CurveShape = 's' | 'bass' | 'gompertz' | 'fast' | 'linear' | 'slow' | 'custom';

export type Unit =
  | 'pct' | 'number' | 'currency' | 'count' | 'millions' | 'per100k' | 'months' | 'years' | 'date' | 'ratio' | 'weeks';

export type Confidence = 'high' | 'medium' | 'low';
export type DriverStatus = 'confirmed' | 'draft' | 'locked' | 'needs';

/** How an assumption moves over time from its starting value. */
export interface TimePath {
  method: 'flat' | 'growth' | 'target' | 'points' | 'steps' | 'monthly' | 'diffusion';
  /** YYYY-MM the path starts from (default: timeline start). */
  from?: MV<string>;
  /** growth: annual rate. */
  growth?: MV<number>;
  /** growth: 'annual' compounds in whole years (step each period start), 'continuous' compounds monthly. */
  step?: 'annual' | 'continuous';
  /** diffusion: peak in `to`, time to peak in `months`, starting at `from`; Slow = S-curve, Fast = fast start, Medium = blend. */
  speed?: MV<'slow' | 'medium' | 'fast'>;
  /** target: value reached at `by` (YYYY-MM), or after `months`. */
  to?: MV<number>;
  by?: MV<string>;
  months?: MV<number>;
  curve?: Exclude<CurveShape, 'bass' | 'gompertz' | 'custom'>;
  /** points: market → {YYYY or YYYY-MM → value}; linear interpolation (points) or piecewise constant (steps). */
  points?: { [market: string]: { [date: string]: number } };
  /** monthly: market → explicit monthly values from the timeline start (missing months hold the last value). */
  series?: { [market: string]: number[] };
  /** 'year' evaluates the path once per reporting period (e.g. per season), 'month' every month. */
  granularity?: 'month' | 'year';
}

export interface Driver {
  id: string;
  label: string;
  /** Grouping used for the assumption book and the version bridge (e.g. "Epidemiology", "Share & uptake", "Price & GTN"). */
  group?: string;
  unit: Unit;
  /** 'rate' values are clamped to [0, 1]; 'date' values are YYYY-MM strings (null = not applicable in that market). */
  kind?: 'rate' | 'value' | 'date';
  value: MV<number | string | null>;
  path?: TimePath;
  /** Tags let events, scenario shifts and permissions address several drivers at once (e.g. "share", "price", "launch", "t2p"). */
  tags?: string[];
  source?: string;
  confidence?: Confidence;
  status?: DriverStatus;
  owner?: string;
  notes?: string;
  /** Relative uncertainty for sensitivity and Monte Carlo (0.2 = −20% / +20%). */
  range?: { low: number; high: number };
}

/** A multiplicative term in a node: a driver, optionally shaped by an uptake curve or a linear ramp from launch. */
export interface Factor {
  driver: string;
  /** Use 1/value instead of value. */
  invert?: boolean;
  /** Multiply by share-of-peak reached on an adoption curve since launch. */
  uptake?: { launch: string; t2p: string; curve?: CurveShape; points?: number[] };
  /** Ramp linearly from `from` (a driver; 0 if omitted) to the full value over `months` after launch. */
  ramp?: { launch: string; from?: string; months: string | number; offset?: number };
  /** Cap on this factor's value (e.g. 0.95 on peak share × uptake). */
  max?: number;
}

export interface Revenue {
  /** Price per unit of this stream (driver id). */
  price: string;
  /** Gross-to-net as a fraction of gross (driver id): the single-line rate, or the first line item. */
  gtn?: string;
  /** Further gross-to-net line items, each a fraction of gross (driver ids: commercial rebates, Medicaid, chargebacks, copay…). Added to `gtn`. */
  gtnItems?: string[];
  /** Annual price change applied in whole years since `escalationLaunch` (driver ids). */
  escalation?: string;
  escalationLaunch?: string;
  /** Channel this stream sells through (inherits the nearest ancestor's channel when omitted). */
  channel?: string;
}

interface NodeBase {
  id: string;
  label: string;
  children?: FlowNode[];
  /** level = a stock counted at a point in time (annualised as an average); flow = per-month quantity (annualised as a sum). */
  measure?: 'level' | 'flow';
  /** When this node is a child of a split: the driver giving its share of the parent (omit for the residual branch). */
  shareDriver?: string;
  /** Channel id for every stream below this node. */
  channel?: string;
  /** Leaf streams with revenue terms produce gross and net sales. */
  revenue?: Revenue;
  /** Leaves without revenue can still count towards reported volume. */
  countVolume?: boolean;
  /** Probability of technical and regulatory success for everything below a root (risk adjustment). */
  ptrs?: number;
  ptrsLabel?: string;
  tags?: string[];
  notes?: string;
  /** Display grouping in the flow editor (e.g. "Epidemiology", "Treatment"); the stage holds until the next step that names one. No effect on the numbers. */
  stage?: string;
}

export interface PopulationNode extends NodeBase {
  type: 'population';
  driver: string;
  /** Multiplier on the driver value (e.g. 1e6 when the driver is in millions). */
  scale?: number;
  /** level: the driver is a standing population; annual: the driver is a yearly count spread across months by `shape`. */
  mode: 'level' | 'annual';
  /** 12 calendar-month weights (Jan…Dec) for annual mode. Default: 1/12 each. */
  shape?: number[];
}
export interface MultiplyNode extends NodeBase {
  type: 'multiply';
  factors: Factor[];
  /** Constant multiplier (e.g. 1e-5 for per-100k rates, 1/12 to turn an annual rate into a monthly flow). */
  scale?: number;
  min?: number;
  max?: number;
  /** Round each month's result to whole numbers (e.g. whole new patients, as many Excel models do). */
  round?: boolean;
}
export interface SplitNode extends NodeBase {
  type: 'split';
  /** Children each take `shareDriver` of the flow; children without one share the remainder equally. */
}
export interface PersistenceNode extends NodeBase {
  type: 'persistence';
  /** Median months on therapy (exponential retention). */
  duration?: string;
  /** Alternatively a monthly survival curve: fraction still on therapy after k months (k = 0…n). */
  survival?: number[];
}
export interface DepletionNode extends NodeBase {
  type: 'depletion';
  launch: string;
  /** Annual rate of newly eligible patients relative to the input pool. */
  inflowRate?: string;
  /** Monthly fraction of the remaining pool treated (product of factors). */
  hazard: Factor[];
  /** Brand share of treated patients (product of factors). Competitor treatments also deplete the pool. */
  share?: Factor[];
  /** Monthly treatment capacity for the brand (product of factors). */
  capacity?: Factor[];
}
export interface CoverageGapNode extends NodeBase {
  type: 'coverageGap';
  launch: string;
  /** Coverage ceiling as a fraction of the input population (product of factors). */
  ceiling: Factor[];
  /** Annual rate at which the protected stock leaves (mortality, waning). */
  exitRate: string;
  /** Annual rate at which already-protected people enter (ageing in), × `entryFactors`. */
  entryRate?: string;
  entryFactors?: Factor[];
  /** Calendar month (1–12) when each season's gap is measured. */
  seasonStartMonth: number;
  /** 12 calendar-month weights for how a season's capture is phased. */
  phase: number[];
  capture: string;
  firstSeasonCapture?: string;
  /** Recommendation phase-in: 0 before `start`, `partial` until `full`, 1 after. */
  recommendation?: { start: string; full: string; partial: string };
  initialCoverage?: string;
}
export interface ScheduleNode extends NodeBase {
  type: 'schedule';
  variants: { label: string; share?: string; doses: { label: string; ageMonths: number; retention?: string; eligibility?: string }[] }[];
  /** Share of doses given one to two months late. */
  lateShare?: string;
}
export interface DelayNode extends NodeBase {
  type: 'delay';
  months: number | string;
}

export type FlowNode =
  | PopulationNode | MultiplyNode | SplitNode | PersistenceNode | DepletionNode | CoverageGapNode | ScheduleNode | DelayNode;
export type NodeType = FlowNode['type'];

export interface ForecastEvent {
  id: string;
  name: string;
  type?: string;
  /** YYYY-MM the event starts. */
  date: string;
  /** Which assumptions it moves: one driver, or every driver with a tag. */
  target: { driver?: string; tag?: string };
  /** multiply: value × (1 + magnitude); add: value + magnitude; set: value → magnitude; stockShock: removes `magnitude` of a stock node. */
  effect: 'multiply' | 'add' | 'set' | 'stockShock';
  magnitude: number;
  shape: 'step' | 'ramp' | 'pulse';
  rampMonths?: number;
  pulseMonths?: number;
  markets?: string[];
  /** stockShock: node ids whose stock is shocked. */
  nodes?: string[];
  /** Only active in these scenarios. */
  scenarios?: string[];
  enabled: boolean;
  source?: string;
  confidence?: Confidence;
}

export interface Scenario {
  id: string;
  name: string;
  kind?: 'base' | 'upside' | 'downside' | 'custom';
  probability?: number;
  narrative?: string;
  /** Driver id → multiplier. */
  multipliers?: { [driver: string]: number };
  /** Driver id → replacement value and/or path. */
  overrides?: { [driver: string]: { value?: MV<number | string | null>; path?: TimePath } };
  /** Event id → on/off. */
  events?: { [event: string]: boolean };
  /** Shifts every date driver tagged "launch". */
  launchShiftMonths?: number;
  /** Added to every driver tagged "t2p" (years to peak). */
  t2pShiftYears?: number;
}

export interface Market { id: string; name: string; currency?: string; fx?: number; note?: string }
export interface Channel { id: string; name: string }

export interface SupplySpec {
  enabled: boolean;
  /** Annual capacity in units across all markets: product of factors evaluated for market "all" at each period start. */
  capacity?: Factor[];
  /** Weeks of channel inventory cover held ahead of demand. */
  inventoryWeeks?: string;
  /** Share of shipments returned or expired. */
  returnsRate?: string;
  /** Credit given on returned units, as a share of net price. */
  returnsCredit?: string;
  /** Recognise revenue on shipments (sell-in) or administrations (sell-out). */
  recognition: 'sellIn' | 'sellOut';
}

export interface Actuals {
  /** Last month with actuals (YYYY-MM). */
  boundary: string;
  /** Months before the boundary used to measure actual ÷ model. */
  anchorWindow?: number;
  /** Months for the anchoring gap to decay by 1/e. */
  decayMonths?: number;
  /** Node id → market → YYYY-MM → value. Replaces the node's output up to the boundary and re-anchors after it. */
  nodes?: { [node: string]: { [market: string]: { [month: string]: number } } };
  /** Market → YYYY-MM → net revenue actuals (replace forecast net up to the boundary). */
  net?: { [market: string]: { [month: string]: number } };
}

/** A documented manual override of a calculated step, typed or pasted in the grid. It replaces the step's output for that
 *  period and market; every step below recomputes from it. Drivers are never adjusted this way: they are edited directly. */
export interface Adjustment {
  id: string;
  /** Flow node id. */
  node: string;
  market: string;
  /** "YYYY" = the reporting period that starts in that year (the months are scaled to hit the value: a total for flows,
   *  an average for stocks); "YYYY-MM" = one month. */
  period: string;
  value: number;
  reason?: string;
  by?: string;
  at?: string;
}

export interface Valuation {
  margin: number;
  wacc: number;
  /** First year discounted (mid-year convention). */
  baseYear: number;
  /** Cumulative revenue window. */
  windowStart: number;
  windowEnd: number;
}

export interface Model {
  id: string;
  name: string;
  /** Free-form descriptive fields (brand, generic, indication, MoA, lifecycle, TPP…). */
  meta: { [k: string]: unknown };
  timeline: { start: string; end: string; yearStartMonth?: number };
  currency: string;
  volumeUnit: string;
  markets: Market[];
  channels: Channel[];
  drivers: { [id: string]: Driver };
  flow: { roots: FlowNode[] };
  events: ForecastEvent[];
  scenarios: Scenario[];
  supply?: SupplySpec;
  actuals?: Actuals;
  /** Manual overrides of calculated steps (see Adjustment). Applied after actuals. */
  adjustments?: Adjustment[];
  valuation: Valuation;
  /** Drivers included in tornado and Monte Carlo. */
  uncertain: string[];
  /** Driver groups in bridge order. */
  groups?: string[];
}

/* --------------------------------------------------------------------------------------- run context */
export interface RunOptions {
  scenarioId?: string;
  /** Extra multipliers (sensitivity, Monte Carlo, goal seek), applied on top of the scenario. */
  multipliers?: { [driver: string]: number };
  eventsOn?: { [event: string]: boolean };
  ignoreActuals?: boolean;
  ignoreAnchoring?: boolean;
  /** Restrict to these markets. */
  markets?: string[];
  /** Skip node series and QA checks (fast path for Monte Carlo and tornado). */
  lite?: boolean;
  /** Evaluate without manual adjustments (to show what the model calculates on its own). */
  ignoreAdjustments?: boolean;
}

export interface Series {
  volume: number[]; gross: number[]; gtn: number[]; returns: number[]; net: number[]; netRA: number[];
  demand: number[]; administered: number[]; shipments: number[]; lost: number[];
  actual: boolean[];
}

export interface AnnualRow {
  label: string; year: number; months: number; actualMonths: number;
  volume: number; gross: number; gtn: number; returns: number; net: number; netRA: number;
  demand: number; administered: number; shipments: number; lost: number; gtnPct: number;
}

export interface Kpis {
  peakNet: number; peakYear: number | null; cumNet: number; cumNetRA: number; npv: number;
  peakVolume: number; peakPatients: number; lostUnits: number; constrainedYears: string[];
  window: [number, number];
}

export interface StreamSeries { units: number[]; price: number[]; gross: number[]; gtn: number[]; net: number[] }

export interface Check { id: string; level: 'pass' | 'warn' | 'fail'; label: string; detail?: string }

export interface NodeMeta { id: string; label: string; type: NodeType; measure: 'level' | 'flow'; depth: number; parent: string | null; root: string; leaf: boolean; channel: string | null }

export interface RunResult {
  modelId: string;
  scenarioId: string;
  hash: string;
  months: string[];
  periods: { label: string; year: number; startMonth: number; endMonth: number }[];
  markets: string[];
  total: Series;
  byMarket: { [market: string]: Series };
  byRoot: { [root: string]: { net: number[]; netRA: number[]; volume: number[] } };
  byChannel: { [channel: string]: number[] };
  annual: AnnualRow[];
  annualByMarket: { [market: string]: AnnualRow[] };
  annualByRoot: { [root: string]: { net: number[]; netRA: number[]; volume: number[] } };
  annualByChannel: { [channel: string]: number[] };
  nodes: { [node: string]: { [market: string]: number[] } };
  nodeAnnual: { [node: string]: { [market: string]: number[] } };
  nodeMeta: { [node: string]: NodeMeta };
  /** Per priced end of the flow and market, monthly: units, price per unit, gross, gross-to-net and net (after returns). Empty in lite runs. */
  streams: { [leaf: string]: { [market: string]: StreamSeries } };
  capacity: number[];
  kpis: Kpis;
  checks: Check[];
}
