// The fields of a resource (candidate), used when adding and editing one.
import { choices, type FieldSpec } from '@/components/record-form';

export interface Lookups {
  customers: { id: number; name: string }[];
  vendors: { id: number; name: string }[];
  candidates: { id: number; name: string }[];
  orders: { id: number; number: string; customerId: number | null; vendorId: number | null }[];
  staff: { id: number; name: string }[];
  currencies: { id: number; name: string }[];
}

export const AVAILABILITY: Record<string, string> = { available: 'Available', shortlisted: 'Shortlisted', not_available: 'Not available' };
export const PAYROLL: Record<string, string> = { vendor: 'Vendor’s payroll', company: 'Our payroll', other: 'Other' };

export const candidateFields = (lookups: Lookups | null): FieldSpec[] => [
  { name: 'name', label: 'Full name', required: true },
  { name: 'title', label: 'Current title' },
  { name: 'email', label: 'Email', type: 'email' },
  { name: 'phone', label: 'Phone' },
  { name: 'skills', label: 'Skills (comma separated)', type: 'tags', wide: true },
  { name: 'experienceYears', label: 'Experience in years', type: 'number' },
  { name: 'location', label: 'Location' },
  { name: 'source', label: 'Where the profile came from' },
  { name: 'status', label: 'Availability when not deployed', type: 'select', required: true, options: Object.entries(AVAILABILITY) },
  { name: 'payroll', label: 'Payroll', type: 'select', required: true, options: Object.entries(PAYROLL) },
  { name: 'vendorId', label: 'Vendor', type: 'select', numeric: true, options: choices(lookups?.vendors) },
  { name: 'notes', label: 'Notes', type: 'textarea' },
];
