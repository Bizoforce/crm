'use client';

import { SavedFilters } from '@/components/saved-filters';
import Link from 'next/link';
import { useState } from 'react';
import { BulkBar, Pick, PickAll, usePicked } from '@/components/bulk';
import { ImportCsv, Pager, Panel, SortTh, Tags, useSort, type Lookups } from '@/components/crm';
import { LeadForm, type Lead } from '@/components/lead-form';
import { Alert, Page, useCan, useMe, when } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Column {
  id: number;
  name: string;
  color: string;
  count: number;
  value: string;
  items: Lead[];
}
interface Filters {
  search: string;
  status: string;
  source: string;
  assigned: string;
  state: string;
  tag: string;
  contact: string;
  contactedBefore: string;
  addedFrom: string;
  addedTo: string;
}

const NO_FILTERS: Filters = {
  search: '', status: '', source: '', assigned: '', state: 'open', tag: '', contact: '', contactedBefore: '', addedFrom: '', addedTo: '',
};

function Board({ query }: { query: string }) {
  const can = useCan();
  const board = useApi<Column[]>(`/leads/board?${query}`);
  const [error, setError] = useState('');
  const [over, setOver] = useState<number | null>(null);
  const editable = can('leads', 'edit');

  const move = async (leadId: number, statusId: number) => {
    setError('');
    await api(`/leads/${leadId}`, 'PATCH', { statusId }).catch((reason: Error) => setError(reason.message));
    await board.reload();
  };

  return (
    <>
      <Alert>{board.error || error}</Alert>
      <div className="flex gap-3 overflow-x-auto pb-3">
        {board.data?.map((column) => (
          <section
            key={column.id}
            aria-label={column.name}
            className={`w-64 shrink-0 rounded-lg border p-2 ${over === column.id ? 'border-indigo-400 bg-indigo-50' : 'border-slate-200 bg-slate-100'}`}
            onDragOver={(event) => {
              if (!editable) return;
              event.preventDefault();
              setOver(column.id);
            }}
            onDragLeave={() => setOver(null)}
            onDrop={(event) => {
              event.preventDefault();
              setOver(null);
              const leadId = Number(event.dataTransfer.getData('text/plain'));
              if (leadId && !column.items.some((lead) => lead.id === leadId)) move(leadId, column.id);
            }}
          >
            <h2 className="mb-2 border-b-2 pb-1 text-sm font-semibold" style={{ borderColor: column.color }}>
              {column.name} <span className="font-normal text-slate-500">({column.count} · {column.value})</span>
            </h2>
            <ul className="space-y-2">
              {column.items.map((lead) => (
                <li
                  key={lead.id}
                  draggable={editable}
                  onDragStart={(event) => event.dataTransfer.setData('text/plain', String(lead.id))}
                  className="rounded-md border border-slate-200 bg-white p-2 text-sm"
                >
                  <Link className="font-medium text-indigo-700 hover:underline" href={`/leads/${lead.id}`}>
                    {lead.name}
                  </Link>
                  <p className="text-xs text-slate-500">
                    {[lead.company, lead.value, lead.assignee].filter(Boolean).join(' · ')}
                  </p>
                  {/* The same move without dragging, for keyboards and touch screens. */}
                  {editable && (
                    <select
                      className="mt-1 w-full rounded border border-slate-200 text-xs"
                      aria-label={`Move ${lead.name} to`}
                      value={column.id}
                      onChange={(event) => move(lead.id, Number(event.target.value))}
                    >
                      {board.data!.map((target) => (
                        <option key={target.id} value={target.id}>
                          {target.name}
                        </option>
                      ))}
                    </select>
                  )}
                </li>
              ))}
            </ul>
            {column.count > column.items.length && <p className="mt-2 text-xs text-slate-500">Showing {column.items.length}. See the list for all.</p>}
          </section>
        ))}
      </div>
    </>
  );
}

export default function LeadsPage() {
  const can = useCan();
  const { me } = useMe();
  const [view, setView] = useState<'list' | 'board'>('list');
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [page, setPage] = useState(1);
  const sort = useSort(() => setPage(1));
  const [panel, setPanel] = useState<'new' | 'import' | null>(null);
  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value)).toString();
  const list = useApi<{ total: number; items: Lead[] }>(`/leads?${query}&page=${page}${sort.query}`);
  const picked = usePicked(`${query}&${page}${sort.query}`);
  const lookups = useApi<Lookups>('/crm/lookups');
  const change = (key: keyof Filters, value: string) => {
    setFilters({ ...filters, [key]: value });
    setPage(1);
  };
  const select = (key: keyof Filters, label: string, all: string, options: { id: number; name: string }[] = []) => (
    <select className="input w-auto" aria-label={label} value={filters[key]} onChange={(event) => change(key, event.target.value)}>
      <option value="">{all}</option>
      {options.map((option) => (
        <option key={option.id} value={option.id}>
          {option.name}
        </option>
      ))}
    </select>
  );

  return (
    <Page
      title="Leads"
      action={
        <div className="flex flex-wrap gap-2">
          <button className="btn-light" onClick={() => setView(view === 'list' ? 'board' : 'list')}>
            {view === 'list' ? 'Board view' : 'List view'}
          </button>
          <a className="btn-light" href={`/api/leads/export?${query}`}>
            Export CSV
          </a>
          {can('leads', 'create') && (
            <>
              <button className="btn-light" onClick={() => setPanel('import')}>
                Import
              </button>
              <button className="btn" onClick={() => setPanel('new')}>
                Add lead
              </button>
            </>
          )}
        </div>
      }
    >
      <Alert>{list.error || lookups.error}</Alert>
      {panel === 'new' && lookups.data && (
        <Panel title="New lead" onClose={() => setPanel(null)}>
          <LeadForm lookups={lookups.data} defaultAssignee={me.id} onSaved={(id) => window.location.assign(`/leads/${id}`)} />
        </Panel>
      )}
      {panel === 'import' && (
        <ImportCsv
          path="/leads/import"
          columns="name (required), company, title, email, phone, website, address, city, state, zip, country, value, description, status, source, tags, assignee, and your custom field names"
          check
          onDone={list.reload}
          onClose={() => setPanel(null)}
        />
      )}

      <div className="flex flex-wrap gap-2">
        <input
          className="input max-w-xs"
          placeholder="Search name, company, email, phone"
          aria-label="Search leads"
          value={filters.search}
          onChange={(event) => change('search', event.target.value)}
        />
        {view === 'list' && select('status', 'Status', 'All statuses', lookups.data?.statuses)}
        {select('source', 'Source', 'All sources', lookups.data?.sources)}
        {select('assigned', 'Assigned to', 'Anyone', lookups.data?.staff)}
        <select className="input w-auto" aria-label="Tag" value={filters.tag} onChange={(event) => change('tag', event.target.value)}>
          <option value="">Any tag</option>
          {lookups.data?.tags.map((tag) => (
            <option key={tag}>{tag}</option>
          ))}
        </select>
        <select className="input w-auto" aria-label="Contact" value={filters.contact} onChange={(event) => change('contact', event.target.value)}>
          <option value="">Contacted or not</option>
          <option value="today">Contacted today</option>
          <option value="not_today">Not contacted today</option>
          <option value="never">Never contacted</option>
        </select>
        {(['contactedBefore', 'addedFrom', 'addedTo'] as const).map((key) => (
          <label key={key} className="flex items-center gap-1 text-sm text-slate-600">
            {key === 'contactedBefore' ? 'Not contacted since' : key === 'addedFrom' ? 'Added from' : 'to'}
            <input className="input w-auto" type="date" value={filters[key]} onChange={(event) => change(key, event.target.value)} />
          </label>
        ))}
        {view === 'list' && (
          <select className="input w-auto" aria-label="Show" value={filters.state} onChange={(event) => change('state', event.target.value)}>
            <option value="open">Open</option>
            <option value="converted">Converted</option>
            <option value="lost">Lost</option>
            <option value="junk">Junk</option>
            <option value="all">All</option>
          </select>
        )}
      </div>

      <SavedFilters
        page="leads"
        current={{ ...filters }}
        onUse={(saved) => {
          setFilters({ ...NO_FILTERS, ...saved });
          setPage(1);
        }}
      />

      {view === 'board' ? (
        // Changing filters or adding a lead reloads the board.
        <Board key={`${query}-${list.data?.total}`} query={query} />
      ) : (
        <div className="card space-y-3 overflow-x-auto">
          <BulkBar
            picked={picked}
            path="/bulk/leads"
            onDone={list.reload}
            choices={[
              ...(can('leads', 'edit')
                ? [
                    { label: 'Move to status', body: (value: string) => ({ action: 'status', statusId: Number(value) }), options: lookups.data?.statuses ?? [] },
                    { label: 'Assign to', body: (value: string) => ({ action: 'assign', assignedTo: Number(value) }), options: lookups.data?.staff ?? [] },
                  ]
                : []),
              ...(can('leads', 'delete') ? [{ label: 'Delete', body: () => ({ action: 'delete' }), confirm: 'Delete the chosen leads? This cannot be undone.' }] : []),
            ]}
          />
          <table className="table">
            <thead>
              <tr>
                <th>
                  <PickAll picked={picked} ids={list.data?.items.map((lead) => lead.id) ?? []} />
                </th>
                <SortTh sort={sort} by="name">Name</SortTh>
                <SortTh sort={sort} by="company">Company</SortTh>
                <SortTh sort={sort} by="status">Status</SortTh>
                <th>Source</th>
                <SortTh sort={sort} by="value">Value</SortTh>
                <SortTh sort={sort} by="assignee">Assigned to</SortTh>
                <SortTh sort={sort} by="lastContact">Last contact</SortTh>
                <SortTh sort={sort} by="created">Added</SortTh>
                <th>Tags</th>
              </tr>
            </thead>
            <tbody>
              {list.data?.items.map((lead) => (
                <tr key={lead.id}>
                  <td>
                    <Pick picked={picked} id={lead.id} label={lead.name} />
                  </td>
                  <td>
                    <Link className="text-indigo-700 hover:underline" href={`/leads/${lead.id}`}>
                      {lead.name}
                    </Link>
                    {lead.email && <span className="block text-xs text-slate-500">{lead.email}</span>}
                  </td>
                  <td>{lead.company}</td>
                  <td>
                    <span className="mr-1 inline-block h-2 w-2 rounded-full" style={{ background: lead.statusColor }} />
                    {lead.convertedAt ? 'Customer' : lead.lost ? 'Lost' : lead.junk ? 'Junk' : lead.status}
                  </td>
                  <td>{lead.source ?? '—'}</td>
                  <td>{lead.value}</td>
                  <td>{lead.assignee ?? '—'}</td>
                  <td>{lead.lastContactedAt ? when(lead.lastContactedAt) : 'Never'}</td>
                  <td>{when(lead.createdAt)}</td>
                  <td>
                    <Tags tags={lead.tags} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {list.data?.total === 0 && <p className="text-sm text-slate-500">No leads match.</p>}
          <Pager page={page} total={list.data?.total ?? 0} onPage={setPage} />
        </div>
      )}
    </Page>
  );
}
