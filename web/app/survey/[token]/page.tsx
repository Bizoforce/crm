'use client';

// Public survey: no sign-in.
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { Alert, Form } from '@/components/ui';
import { api, useApi } from '@/lib/api';

interface Survey {
  title: string;
  description: string;
  questions: { id: number; text: string; type: 'text' | 'choice' | 'rating'; options: string[]; required: boolean }[];
}

export default function SurveyPage() {
  const { token } = useParams<{ token: string }>();
  const survey = useApi<Survey>(`/public/surveys/${token}`);
  const [done, setDone] = useState(false);

  return (
    <main className="mx-auto max-w-lg p-4">
      <Alert>{survey.error}</Alert>
      {done && <Alert kind="ok">Thank you for your answers.</Alert>}
      {survey.data && !done && (
        <div className="card space-y-3">
          <h1 className="text-xl font-semibold">{survey.data.title}</h1>
          <p className="text-sm text-slate-600">{survey.data.description}</p>
          <Form
            submit="Send answers"
            onSubmit={async (values) => {
              const answers = Object.fromEntries(
                survey.data!.questions.map((q) => [q.id, values[`q${q.id}`] ?? '']).filter(([, value]) => value !== ''),
              );
              await api(`/public/surveys/${token}`, 'POST', { answers, website: values.website });
              setDone(true);
            }}
          >
            {survey.data.questions.map((question) => (
              <fieldset key={question.id} className="space-y-1 text-sm">
                <legend className="font-medium">
                  {question.text}
                  {question.required && ' *'}
                </legend>
                {question.type === 'text' ? (
                  <textarea className="input" name={`q${question.id}`} rows={3} required={question.required} aria-label={question.text} />
                ) : (
                  <div className="flex flex-wrap gap-4">
                    {(question.type === 'rating' ? ['1', '2', '3', '4', '5'] : question.options).map((option) => (
                      <label key={option} className="flex items-center gap-1">
                        <input type="radio" name={`q${question.id}`} value={option} required={question.required} />
                        {option}
                      </label>
                    ))}
                  </div>
                )}
              </fieldset>
            ))}
            {/* Hidden from people; bots tend to fill it in. */}
            <input type="text" name="website" tabIndex={-1} autoComplete="off" aria-hidden="true" className="absolute -left-[9999px]" />
          </Form>
        </div>
      )}
    </main>
  );
}
