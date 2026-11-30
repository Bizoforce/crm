'use client';

import { Alert, Field, Form, Page, useCan, useMe } from '@/components/ui';
import { api, useApi } from '@/lib/api';
import { LogoSetting } from '@/components/logo-setting';
import { MenuSetting } from '@/components/menu-setting';
import { SignatureSetting } from '@/components/signature-setting';

export default function SettingsPage() {
  const { reload } = useMe();
  const can = useCan();
  const { data, error } = useApi<Record<string, string>>('/settings');
  const zones = [...new Set(['UTC', 'Asia/Kolkata', ...(data?.timezone ? [data.timezone] : []), ...Intl.supportedValuesOf('timeZone')])];

  return (
    <Page title="Settings">
      <Alert>{error}</Alert>
      <LogoSetting canEdit={can('settings', 'edit')} />
      {can('settings', 'edit') && <SignatureSetting />}
      {data && <MenuSetting hidden={data.hiddenMenu ?? ''} canEdit={can('settings', 'edit')} />}
      {data && (
        <div className="card max-w-lg">
          <Form
            submit="Save settings"
            done="Settings saved."
            onSubmit={async (values) => {
              await api('/settings', 'PUT', values);
              // Screens pick up a new date format or time zone straight away.
              await reload();
            }}
          >
            <fieldset disabled={!can('settings', 'edit')} className="space-y-3">
              <Field label="Company name">
                <input className="input" name="companyName" defaultValue={data.companyName} />
              </Field>
              <Field label="Address">
                <textarea className="input" name="companyAddress" rows={3} defaultValue={data.companyAddress} />
              </Field>
              <Field label="Phone">
                <input className="input" name="companyPhone" defaultValue={data.companyPhone} />
              </Field>
              <Field label="Tax number (printed on documents)">
                <input className="input" name="companyTaxNumber" defaultValue={data.companyTaxNumber} />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                {(
                  [
                    ['proposalPrefix', 'Proposal prefix', 'PRO-'],
                    ['estimatePrefix', 'Estimate prefix', 'EST-'],
                    ['invoicePrefix', 'Invoice prefix', 'INV-'],
                    ['creditNotePrefix', 'Credit note prefix', 'CN-'],
                  ] as const
                ).map(([key, label, fallback]) => (
                  <Field key={key} label={label}>
                    <input className="input" name={key} maxLength={20} defaultValue={data[key] ?? fallback} />
                  </Field>
                ))}
              </div>
              <fieldset className="space-y-2 rounded-md border border-slate-200 p-3">
                <legend className="px-1 text-sm font-medium">Automation (0 means off)</legend>
                <Field label="Email overdue invoice reminders every … days">
                  <input className="input" type="number" min={0} max={999} name="overdueReminderDays" defaultValue={data.overdueReminderDays ?? '0'} />
                </Field>
                <Field label="Email about expiring estimates … days before">
                  <input className="input" type="number" min={0} max={999} name="estimateReminderDays" defaultValue={data.estimateReminderDays ?? '0'} />
                </Field>
                <Field label="Close answered tickets after … quiet days">
                  <input className="input" type="number" min={0} max={999} name="ticketAutoCloseDays" defaultValue={data.ticketAutoCloseDays ?? '0'} />
                </Field>
              </fieldset>
              <Field label="Public help articles">
                <select className="input" name="publicKnowledgeBase" defaultValue={data.publicKnowledgeBase ?? 'no'}>
                  <option value="no">Off</option>
                  <option value="yes">On: anyone can read published, non-internal articles at /help</option>
                </select>
              </Field>
              <Field label="Portal registration">
                <select className="input" name="portalRegistration" defaultValue={data.portalRegistration ?? 'no'}>
                  <option value="no">Off</option>
                  <option value="yes">On: anyone can ask for an account at /portal/register; staff approve it</option>
                </select>
              </Field>
              <Field label="Privacy notice (shown at /legal)">
                <textarea className="input" name="privacyPolicy" rows={4} defaultValue={data.privacyPolicy} />
              </Field>
              <Field label="Terms of use">
                <textarea className="input" name="termsOfUse" rows={4} defaultValue={data.termsOfUse} />
              </Field>
              <Field label="Accent colour">
                <select className="input" name="accentColor" defaultValue={data.accentColor ?? ''}>
                  <option value="">Indigo</option>
                  <option value="teal">Teal</option>
                  <option value="rose">Rose</option>
                  <option value="amber">Amber</option>
                  <option value="slate">Slate</option>
                </select>
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Weekly days off (0 = Sunday)">
                  <input className="input" name="weeklyOffDays" defaultValue={data.weeklyOffDays ?? '0,6'} />
                </Field>
                <Field label="Remind about a PO … days before">
                  <input className="input" name="poReminderDays" defaultValue={data.poReminderDays ?? '30,15,7'} />
                </Field>
              </div>
              <Field label="Time zone">
                <select className="input" name="timezone" defaultValue={data.timezone ?? 'UTC'}>
                  {zones.map((zone, index) => (
                    <option key={`${zone}-${index}`}>{zone}</option>
                  ))}
                </select>
              </Field>
              <Field label="Date format">
                <select className="input" name="dateFormat" defaultValue={data.dateFormat ?? 'DD-MM-YYYY'}>
                  <option>DD-MM-YYYY</option>
                  <option>MM-DD-YYYY</option>
                  <option>YYYY-MM-DD</option>
                </select>
              </Field>
            </fieldset>
          </Form>
        </div>
      )}
    </Page>
  );
}
