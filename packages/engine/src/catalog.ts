import type { NodeType } from './types.ts';

/** Building blocks, described for the flow editor and the agent. */
export const NODE_TYPES: Record<NodeType, { name: string; does: string; examples: string }> = {
  population: { name: 'Population', does: 'Starts a flow: a standing population (level) or a yearly count spread over months (annual).', examples: 'Adults 18+, births, prevalent patients, a market volume' },
  multiply: { name: 'Rate / conversion', does: 'Multiplies the flow by one or more assumptions. Factors can follow an uptake curve or ramp after launch.', examples: 'Incidence per 100k, diagnosed, treated, biomarker positive, peak share × uptake, access' },
  split: { name: 'Split', does: 'Divides the flow into branches by share; one branch can take the remainder.', examples: 'Lines of therapy, channels, regimens, public vs private' },
  persistence: { name: 'On-therapy stock', does: 'Turns new starts into patients on therapy using a median duration or a survival curve.', examples: 'Chronic therapies, oncology duration of treatment' },
  depletion: { name: 'Backlog depletion', does: 'Treats a prevalent pool once, with a monthly treatment rate, brand share and capacity cap; refills with new incidence.', examples: 'Gene and cell therapies, one-time curative treatments' },
  coverageGap: { name: 'Coverage gap', does: 'Holds a protected stock against a coverage ceiling; each season captures part of the gap; ageing-in and exits move the stock.', examples: 'Adult vaccines (RSV, shingles, pneumococcal), catch-up programmes' },
  schedule: { name: 'Dose schedule', does: 'Turns each monthly cohort into doses at given ages, with retention between doses and late dosing.', examples: 'Paediatric series, induction + maintenance, multi-dose regimens' },
  delay: { name: 'Delay', does: 'Shifts the flow later by a number of months.', examples: 'Time from diagnosis to treatment, order-to-delivery lag' }
};
