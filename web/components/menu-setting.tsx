'use client';

// Which parts of the menu everybody sees. Hiding only tidies: permissions still decide who may do what.
import { useState } from 'react';
import { Panel } from '@/components/crm';
import { GROUPS } from '@/components/sidebar';
import { Alert, useMe } from '@/components/ui';
import { api } from '@/lib/api';

/** What a staffing business does not need. Selling candidates still uses quotes and invoices. */
const STAFFING_HIDES = [
  '/estimate-requests',
  '/subscriptions',
  '/expenses',
  '/projects',
  '/tickets',
  '/knowledge',
  '/goals',
  '/surveys',
];

export function MenuSetting({ hidden: saved, canEdit }: { hidden: string; canEdit: boolean }) {
  const { reload } = useMe();
  const [hidden, setHidden] = useState(() => saved.split(',').filter(Boolean));
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  return (
    <Panel title="Menu">
      <p className="text-sm text-slate-500">Untick what nobody needs. Nothing is deleted, and it can be ticked again at any time.</p>
      <fieldset disabled={!canEdit} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-3">
          {GROUPS.map((group) => (
            <div key={group.title} className="text-sm">
              <p className="font-semibold">{group.title}</p>
              {group.items.map(([href, label]) => (
                <label key={href} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={!hidden.includes(href)}
                    onChange={(e) => {
                      setNote('');
                      setHidden(e.target.checked ? hidden.filter((item) => item !== href) : [...hidden, href]);
                    }}
                  />
                  {label}
                </label>
              ))}
            </div>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="btn"
            onClick={async () => {
              setError('');
              try {
                await api('/settings', 'PUT', { hiddenMenu: hidden.join(',') });
                await reload();
                setNote('Menu saved.');
              } catch (reason) {
                setError((reason as Error).message);
              }
            }}
          >
            Save menu
          </button>
          <button
            type="button"
            className="btn-light"
            onClick={() => {
              setHidden(STAFFING_HIDES);
              setNote('Staffing layout ticked. Press “Save menu” to use it.');
            }}
          >
            Use the staffing layout
          </button>
        </div>
      </fieldset>
      <Alert>{error}</Alert>
      <Alert kind="ok">{note}</Alert>
    </Panel>
  );
}
