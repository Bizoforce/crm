import { z } from 'zod';

// Each phase adds its features here.
export const FEATURES = {
  staff: ['view', 'create', 'edit', 'delete'],
  roles: ['view', 'create', 'edit', 'delete'],
  settings: ['view', 'edit'],
  files: ['view_own', 'view', 'create', 'delete'],
  activity: ['view'],
  customers: ['view_own', 'view', 'create', 'edit', 'delete'],
  leads: ['view_own', 'view', 'create', 'edit', 'delete'],
  crm_setup: ['edit'],
  projects: ['view_own', 'view', 'create', 'edit', 'delete'],
  tasks: ['view_own', 'view', 'create', 'edit', 'delete'],
  items: ['view', 'create', 'edit', 'delete'],
  proposals: ['view_own', 'view', 'create', 'edit', 'delete'],
  estimates: ['view_own', 'view', 'create', 'edit', 'delete'],
  invoices: ['view_own', 'view', 'create', 'edit', 'delete'],
  credit_notes: ['view_own', 'view', 'create', 'edit', 'delete'],
  payments: ['view', 'create', 'delete'],
  expenses: ['view_own', 'view', 'create', 'edit', 'delete'],
  subscriptions: ['view_own', 'view', 'create', 'edit', 'delete'],
  contracts: ['view_own', 'view', 'create', 'edit', 'delete'],
  tickets: ['view_own', 'view', 'create', 'edit', 'delete'],
  knowledge_base: ['view', 'create', 'edit', 'delete'],
  support_setup: ['edit'],
  email_setup: ['edit'],
  reports: ['view'],
  announcements: ['create', 'delete'],
  goals: ['view', 'edit'],
  surveys: ['view', 'create', 'delete'],
  finance_setup: ['edit'],
  employees: ['view', 'edit'],
  salaries: ['view', 'edit'],
  resources: ['view', 'create', 'edit', 'delete'],
  vendors: ['view', 'create', 'edit', 'delete'],
  purchase_orders: ['view', 'create', 'edit', 'delete'],
  opportunities: ['view_own', 'view', 'create', 'edit', 'delete'],
  // What clients are charged and candidates are paid, on submissions and deployments.
  rates: ['view', 'edit'],
} as const;

export type Feature = keyof typeof FEATURES;
export type Action = 'view_own' | 'view' | 'create' | 'edit' | 'delete';
export type Permissions = Partial<Record<Feature, Action[]>>;

export const permissionsSchema = z
  .record(z.string(), z.array(z.string()))
  .refine(
    (value) =>
      Object.entries(value).every(([feature, actions]) => {
        const allowed = FEATURES[feature as Feature] as readonly string[] | undefined;
        return Object.hasOwn(FEATURES, feature) && actions.every((action) => allowed!.includes(action));
      }),
    'Unknown feature or action',
  );

/**
 * Access that reaches pay or lets someone decide for other employees. Only an administrator hands
 * it out: otherwise a holder could make a second account and approve their own requests from it.
 */
export const isSensitive = (permissions: Permissions | null | undefined) =>
  !!permissions?.salaries?.length || !!permissions?.employees?.includes('edit');

export interface Actor {
  id: number;
  isAdmin: boolean;
  permissions: Permissions;
}

export const can = (actor: Actor, feature: Feature, action: Action) =>
  actor.isAdmin || (actor.permissions[feature]?.includes(action) ?? false);

/** True when every permission in `wanted` is already held by the actor. */
export const covers = (actor: Actor, wanted: Permissions) =>
  Object.entries(wanted).every(([feature, actions]) =>
    actions!.every((action) => can(actor, feature as Feature, action)),
  );
