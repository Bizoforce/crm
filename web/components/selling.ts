// Shared by the requirement, submission and deployment screens.
import { choices, type FieldSpec } from '@/components/record-form';
import { date, when } from '@/lib/format';

export const STAGES: [string, string][] = [
  ['shortlisted', 'Shortlisted'],
  ['submitted', 'Sent to client'],
  ['interview', 'Interview'],
  ['selected', 'Selected'],
  ['offered', 'Offered'],
  ['joined', 'Joined'],
  ['rejected', 'Rejected'],
  ['withdrawn', 'Withdrawn'],
];
export const stageName = (value: string) => STAGES.find(([stage]) => stage === value)?.[1] ?? value;

/** A history line as stored (stage codes, ISO dates), worded the way the screens word them. */
export const eventText = (detail: string) =>
  detail
    .replace(/^(\w+) → (\w+)$/, (_, from, to) => `${stageName(from)} → ${stageName(to)}`)
    .replace(/^Interview set for (\d{4}-\d\d-\d\dT[\d:.]+Z)$/, (_, moment) => `Interview set for ${when(moment)}`)
    .replace(/^Deployed from (\d{4}-\d\d-\d\d)$/, (_, day) => `Deployed from ${date(day)}`);

export const REQUIREMENT_STAGES: [string, string][] = [
  ['open', 'Open'],
  ['qualified', 'Qualified'],
  ['proposal', 'Profiles sent'],
  ['won', 'Filled'],
  ['lost', 'Lost'],
];

export const UNITS: [string, string][] = [
  ['month', 'per month'],
  ['day', 'per day'],
  ['hour', 'per hour'],
];

export const rateFields = (currencies: { id: number; name: string }[] | undefined): FieldSpec[] => [
  { name: 'billRate', label: 'Rate charged to the client', type: 'money' },
  { name: 'payRate', label: 'Rate paid to the person or vendor', type: 'money' },
  { name: 'rateUnit', label: 'Rate is', type: 'select', required: true, options: UNITS },
  { name: 'currencyId', label: 'Currency', type: 'select', numeric: true, options: choices(currencies) },
];

export const RATE_NAMES = ['billRate', 'payRate', 'rateUnit', 'currencyId'];

/** What is left of the client's rate, shown only when both are known. */
export const margin = (bill: string | null, pay: string | null) => (bill && pay ? (Number(bill) - Number(pay)).toFixed(2) : null);

export interface Requirement {
  id: number;
  customerId: number;
  customer: string;
  title: string;
  stage: string;
  value: string | null;
  currencyId: number | null;
  currency: string | null;
  positions: number | null;
  skills: string;
  location: string;
  minExperience: number | null;
  expectedClose: string | null;
  ownerId: number | null;
  owner: string | null;
  notes: string;
  nextFollowUp: string | null;
  candidates: number;
  joined: number;
}
export interface RequirementLookups {
  customers: { id: number; name: string }[];
  staff: { id: number; name: string }[];
  currencies: { id: number; name: string }[];
}

export const requirementFields = (lookups: RequirementLookups, current?: Requirement): FieldSpec[] => [
  { name: 'title', label: 'Role wanted', required: true },
  {
    name: 'customerId',
    label: 'Client',
    type: 'select',
    numeric: true,
    required: true,
    // The one already chosen stays listed even if this person cannot browse that client.
    options:
      current && !lookups.customers.some((item) => item.id === current.customerId)
        ? [[current.customerId, current.customer], ...choices(lookups.customers)]
        : choices(lookups.customers),
  },
  { name: 'stage', label: 'Stage', type: 'select', required: true, options: REQUIREMENT_STAGES },
  { name: 'ownerId', label: 'Owner', type: 'select', numeric: true, options: choices(lookups.staff) },
  { name: 'positions', label: 'People needed', type: 'number' },
  { name: 'skills', label: 'Skills needed (comma separated)' },
  { name: 'minExperience', label: 'Least experience in years', type: 'number' },
  { name: 'location', label: 'Location' },
  { name: 'value', label: 'Expected value', type: 'money' },
  { name: 'currencyId', label: 'Currency', type: 'select', numeric: true, options: choices(lookups.currencies) },
  { name: 'expectedClose', label: 'Needed by', type: 'date' },
  { name: 'notes', label: 'Job description and notes', type: 'textarea' },
];
