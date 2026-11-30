'use client';

import { useState } from 'react';
import { Panel } from '@/components/crm';
import { Alert, Field, Form, Page, useCan } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Row {
  id: number;
  title: string;
  token: string;
  active: boolean;
  responses: number;
}
interface Results {
  title: string;
  total: number;
  results: { id: number; text: string; type: string; answered: number; counts: Record<string, number>; texts: string[] }[];
}
interface Question {
  key: number;
  id?: number;
  text: string;
  type: 'text' | 'choice' | 'rating';
  options: string;
  required: boolean;
}
let nextKey = 1;
const blank = (): Question => ({ key: nextKey++, text: '', type: 'rating', options: '', required: false });

interface Existing {
  id: number;
  title: string;
  description: string;
  total: number;
  results: { id: number; text: string; type: Question['type']; options: string[]; required: boolean }[];
}

function SurveyForm({ survey, onSaved }: { survey?: Existing; onSaved: () => Promise<void> }) {
  const [questions, setQuestions] = useState<Question[]>(() =>
    survey
      ? survey.results.map((q) => ({ key: nextKey++, id: q.id, text: q.text, type: q.type, options: q.options.join(', '), required: q.required }))
      : [blank()],
  );
  // Answers hang on to their questions, so an answered survey keeps those it has.
  const answered = !!survey && survey.total > 0;
  const update = (key: number, change: Partial<Question>) => setQuestions((all) => all.map((q) => (q.key === key ? { ...q, ...change } : q)));

  return (
    <Form
      submit={survey ? 'Save survey' : 'Create survey'}
      onSubmit={async (values, form) => {
        await api(survey ? `/extras/surveys/${survey.id}` : '/extras/surveys', survey ? 'PUT' : 'POST', {
          title: values.title,
          description: values.description,
          questions: questions.map((q) => ({
            ...(q.id ? { id: q.id } : {}),
            text: q.text,
            type: q.type,
            required: q.required,
            options: q.type === 'choice' ? q.options.split(',').map((o) => o.trim()).filter(Boolean) : [],
          })),
        });
        if (!survey) {
          form.reset();
          setQuestions([blank()]);
        }
        await onSaved();
      }}
    >
      <Field label="Title">
        <input className="input" name="title" required defaultValue={survey?.title} />
      </Field>
      <Field label="Introduction">
        <input className="input" name="description" defaultValue={survey?.description} />
      </Field>
      {questions.map((question, index) => (
        <fieldset key={question.key} className="space-y-2 rounded-md border border-slate-200 p-3">
          <legend className="px-1 text-sm font-medium">Question {index + 1}</legend>
          <input className="input" required aria-label="Question" placeholder="Question" value={question.text} onChange={(e) => update(question.key, { text: e.target.value })} />
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <select className="input w-auto" aria-label="Answer type" disabled={answered && !!question.id} value={question.type} onChange={(e) => update(question.key, { type: e.target.value as Question['type'] })}>
              <option value="rating">Rating 1 to 5</option>
              <option value="choice">Pick one</option>
              <option value="text">Free text</option>
            </select>
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={question.required} onChange={(e) => update(question.key, { required: e.target.checked })} /> Required
            </label>
            {questions.length > 1 && !(answered && question.id) && (
              <button type="button" className="ml-auto text-red-700 hover:underline" onClick={() => setQuestions(questions.filter((q) => q.key !== question.key))}>
                Remove
              </button>
            )}
          </div>
          {question.type === 'choice' && (
            <input className="input" required aria-label="Choices" placeholder="Choices, comma separated" value={question.options} onChange={(e) => update(question.key, { options: e.target.value })} />
          )}
        </fieldset>
      ))}
      <button type="button" className="btn-light" onClick={() => setQuestions([...questions, blank()])}>
        Add question
      </button>
    </Form>
  );
}

export default function SurveysPage() {
  const can = useCan();
  const list = useApi<Row[]>('/extras/surveys');
  const [results, setResults] = useState<Results | null>(null);
  const [editing, setEditing] = useState<Existing | null>(null);
  const [error, setError] = useState('');

  const act = async (work: () => Promise<unknown>) => {
    setError('');
    await work().catch((reason: Error) => setError(reason.message));
  };

  return (
    <Page title="Surveys">
      <Alert>{list.error || error}</Alert>
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Survey</th>
              <th>Responses</th>
              <th>Address</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data?.map((row) => (
              <tr key={row.id}>
                <td>
                  <button className="text-indigo-700 hover:underline" onClick={() => act(async () => setResults(await api<Results>(`/extras/surveys/${row.id}`)))}>
                    {row.title}
                  </button>
                </td>
                <td>{row.responses}</td>
                <td>
                  {row.active ? (
                    <a className="break-all text-indigo-700 hover:underline" href={`/survey/${row.token}`} target="_blank" rel="noreferrer">
                      /survey/{row.token}
                    </a>
                  ) : (
                    <span className="text-slate-500">Closed</span>
                  )}
                </td>
                <td className="space-x-3 whitespace-nowrap">
                  {row.active && can('surveys', 'create') && can('customers', 'view') && (
                    <button
                      className="text-indigo-700 hover:underline"
                      onClick={() =>
                        window.confirm('Email this survey to the primary contact of every active customer?') &&
                        act(async () => {
                          const result = await api<{ queued: number; held: boolean }>(`/extras/surveys/${row.id}/send`, 'POST', {});
                          window.alert(
                            result.held
                              ? `${result.queued} messages are held: no mail service is connected.`
                              : `${result.queued} messages queued.`,
                          );
                        })
                      }
                    >
                      Email to customers
                    </button>
                  )}
                  {can('surveys', 'create') && (
                    <button
                      className="text-indigo-700 hover:underline"
                      onClick={() => act(async () => setEditing({ ...(await api<Existing>(`/extras/surveys/${row.id}`)), id: row.id }))}
                    >
                      Edit
                    </button>
                  )}
                  {can('surveys', 'create') && (
                    <button
                      className="text-indigo-700 hover:underline"
                      onClick={() => act(async () => { await api(`/extras/surveys/${row.id}`, 'PATCH', { active: !row.active }); await list.reload(); })}
                    >
                      {row.active ? 'Close' : 'Reopen'}
                    </button>
                  )}
                  {can('surveys', 'delete') && (
                    <button
                      className="text-red-700 hover:underline"
                      onClick={() =>
                        window.confirm(`Delete "${row.title}" and all its responses?`) &&
                        act(async () => { await api(`/extras/surveys/${row.id}`, 'DELETE'); setResults(null); await list.reload(); })
                      }
                    >
                      Delete
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.data?.length === 0 && <p className="pt-3 text-sm text-slate-500">No surveys yet.</p>}
      </div>

      {results && (
        <Panel title={`${results.title}: ${results.total} responses`} onClose={() => setResults(null)}>
          {results.results.map((question) => (
            <div key={question.id} className="border-t border-slate-100 pt-2 text-sm">
              <p className="font-medium">
                {question.text} <span className="font-normal text-slate-500">({question.answered} answered)</span>
              </p>
              <ul>
                {Object.entries(question.counts).map(([answer, count]) => (
                  <li key={answer}>
                    {answer}: {count}
                  </li>
                ))}
                {question.texts.map((value, index) => (
                  <li key={index} className="whitespace-pre-wrap">
                    “{value}”
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </Panel>
      )}

      {can('surveys', 'create') && (
        <div className="max-w-2xl">
          <Panel title={editing ? 'Edit survey' : 'New survey'} onClose={editing ? () => setEditing(null) : undefined}>
            {editing && editing.total > 0 && (
              <p className="text-sm text-slate-500">There are responses, so existing questions keep their type and choices. You can reword and add.</p>
            )}
            <SurveyForm
              key={editing?.id ?? 'new'}
              survey={editing ?? undefined}
              onSaved={async () => {
                setEditing(null);
                await list.reload();
              }}
            />
          </Panel>
        </div>
      )}
    </Page>
  );
}
