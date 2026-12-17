import { Fragment, useEffect, useState } from 'react';
import { fmtDateTime } from '../lib/format';
import { leadApi, addDays, CLOSED, fmtDay, fmtTime, STATUS_LABEL, type CallResult, type LeadBase, type LeadDetail } from '../lib/calling';
import { Icon } from './ui';

type Step = 'call' | 'outcome' | 'followup' | 'disqualify' | 'done';
const eventText = (e: { action: string; detail: string | null }) => e.action === 'uploaded' ? 'Uploaded' : e.action === 'assigned' ? `Given to ${e.detail ?? ''}` : e.detail ?? e.action;
const REASONS = ['Wrong or fake number', 'Not a student / wrong person', 'Already joined elsewhere', 'Other'];

/** One lead: call outcome steps, numbers (add / make primary) and history. `today` is the IST day of the list. */
export function CallingLead({ id, today, base, onClose, onSaved }: { id: number; today: string; base: LeadBase; onClose: () => void; onSaved: () => void }) {
  const api = leadApi(base);
  const [d, setD] = useState<LeadDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [step, setStep] = useState<Step>('call');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [fuDate, setFuDate] = useState(addDays(today, 1));
  const [reason, setReason] = useState(REASONS[0]!);
  const [saved, setSaved] = useState<string | null>(null);
  const [num, setNum] = useState(''); const [numPrimary, setNumPrimary] = useState(true); const [numErr, setNumErr] = useState<string | null>(null);

  const load = async () => { try { setD(await api.lead(id)); setErr(null); } catch (e) { setErr((e as Error).message); } };
  useEffect(() => { load(); }, [id]);
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; document.addEventListener('keydown', k); return () => document.removeEventListener('keydown', k); }, [onClose]);

  const save = async (result: CallResult, extra: { date?: string; reason?: string } = {}) => {
    setBusy(true);
    try { const r = await api.outcome(id, { result, note: note || null, ...extra }); setSaved(r.label); setStep('done'); onSaved(); await load(); }
    catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };
  const addNumber = async (e: React.FormEvent) => {
    e.preventDefault(); setNumErr(null);
    try { await api.addNumber(id, num, numPrimary); setNum(''); await load(); onSaved(); } catch (x) { setNumErr((x as Error).message); }
  };
  const makePrimary = async (nid: number) => { try { await api.setPrimary(id, nid); await load(); onSaved(); } catch (x) { setNumErr((x as Error).message); } };

  const l = d?.lead;
  const primary = d?.numbers.find((n) => n.is_primary)?.number ?? d?.numbers[0]?.number ?? '';
  const closed = l ? CLOSED.includes(l.status) : false;
  const doneToday = d?.task?.done ?? false;
  const locked = !!(l && l.status === 'retry' && l.retry_after && new Date(l.retry_after).getTime() > Date.now());
  const canAct = l && !closed && l.status !== 'new' && step !== 'done';
  const big = 'btn justify-center !py-3 !text-sm';

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-start sm:p-6" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }} role="dialog" aria-modal="true">
      <div className="max-h-[92vh] w-full max-w-xl overflow-y-auto rounded-t-2xl bg-surface p-5 shadow-pop sm:rounded-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-ink">{l?.name || (d ? 'No name' : 'Loading…')}</h2>
            <p className="text-xs text-ink-3">{[l?.school, l?.owner ? `Member: ${l.owner}` : null].filter(Boolean).join(' · ')}</p>
          </div>
          <button className="btn" onClick={onClose}><Icon.Close /> Close</button>
        </div>
        {err && <div className="mt-3 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-700">{err}</div>}
        {l && (
          <>
            <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
              <span className="chip">{STATUS_LABEL[l.status]}</span>
              {l.due_date && (l.status === 'followup' || l.status === 'retry') && <span className="text-ink-2">Next: <b>{fmtDay(l.due_date)}</b>{l.status === 'retry' && l.retry_after ? ` after ${fmtTime(l.retry_after)}` : ''}</span>}
              {doneToday && d?.task?.outcome && <span className="text-ink-2">Today: <b>{d.task.outcome}</b></span>}
            </div>

            {canAct && (
              <div className="mt-4 rounded-xl border border-line bg-surface-2 p-4">
                {step === 'call' && (
                  <>
                    <p className="text-sm font-semibold">Call <a className="text-accent" href={`tel:${primary.replace(/[^\d+]/g, '')}`}>{primary}</a>. Did it connect?</p>
                    {locked && <p className="mt-1 text-xs text-amber-700">Second try opens at {fmtTime(l.retry_after)}.</p>}
                    {l.status === 'retry' && !locked && <p className="mt-1 text-xs text-ink-3">Second try. If it does not connect now, the lead closes as not connected.</p>}
                    <div className="mt-3 grid grid-cols-2 gap-2">
                      <button className={`${big} btn-primary`} disabled={busy || locked} onClick={() => setStep('outcome')}>Connected</button>
                      <button className={big} disabled={busy || locked} onClick={() => save('not_connected')}>Not connected</button>
                    </div>
                  </>
                )}
                {step === 'outcome' && (
                  <>
                    <p className="text-sm font-semibold">What did the student say?</p>
                    <div className="mt-3 grid grid-cols-2 gap-2">
                      <button className={`${big} btn-primary`} disabled={busy} onClick={() => save('interested')}>Interested</button>
                      <button className={big} disabled={busy} onClick={() => setStep('followup')}>Follow-up</button>
                      <button className={big} disabled={busy} onClick={() => save('not_interested')}>Not interested</button>
                      <button className={big} disabled={busy} onClick={() => setStep('disqualify')}>Disqualify</button>
                    </div>
                    <button className="mt-2 text-xs text-ink-3 underline" onClick={() => setStep('call')}>Back</button>
                  </>
                )}
                {step === 'followup' && (
                  <>
                    <label className="block text-sm font-semibold" htmlFor="fuDate">Next follow-up (tomorrow if left as is)</label>
                    <input id="fuDate" type="date" className="input mt-2 !py-2 !text-sm" min={addDays(today, 1)} value={fuDate} onChange={(e) => setFuDate(e.target.value)} />
                    <div className="mt-3 flex gap-2"><button className={`${big} btn-primary`} disabled={busy} onClick={() => save('followup', { date: fuDate })}>Save follow-up</button><button className="btn" onClick={() => setStep('outcome')}>Back</button></div>
                  </>
                )}
                {step === 'disqualify' && (
                  <>
                    <label className="block text-sm font-semibold" htmlFor="dqWhy">Why disqualify?</label>
                    <select id="dqWhy" className="input mt-2 !py-2 !text-sm" value={reason} onChange={(e) => setReason(e.target.value)}>{REASONS.map((r) => <option key={r}>{r}</option>)}</select>
                    <div className="mt-3 flex gap-2"><button className={`${big} border-red-600 bg-red-600 text-white hover:bg-red-700 hover:text-white`} disabled={busy} onClick={() => save('disqualified', { reason })}>Disqualify lead</button><button className="btn" onClick={() => setStep('outcome')}>Back</button></div>
                  </>
                )}
                <label className="mt-3 block text-xs font-medium text-ink-2" htmlFor="note">Note (optional)
                  <textarea id="note" className="input mt-1 block w-full !text-sm" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
                </label>
              </div>
            )}
            {step === 'done' && saved && (
              <div className="mt-4 flex items-center justify-between gap-2 rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
                <span>Saved: {saved}</span><button className="btn btn-primary" onClick={onClose}>Back to tasks</button>
              </div>
            )}

            <h3 className="mt-5 text-xs font-semibold uppercase tracking-wider text-ink-3">Numbers</h3>
            <div className="mt-2 space-y-1.5">
              {d!.numbers.map((n) => (
                <div key={n.id} className="flex items-center justify-between gap-2 rounded-lg bg-surface-2 px-3 py-2 text-sm">
                  <span><a className="font-semibold" href={`tel:${n.number.replace(/[^\d+]/g, '')}`}>{n.number}</a>{n.is_primary && <span className="chip ml-2">Primary</span>}</span>
                  {!n.is_primary && !closed && <button className="text-xs text-accent underline" onClick={() => makePrimary(n.id)}>Make primary</button>}
                </div>
              ))}
            </div>
            {!closed && (
              <form className="mt-2 flex flex-wrap items-center gap-2" onSubmit={addNumber}>
                <input className="input min-w-[10rem] flex-1 !py-2 !text-sm" inputMode="tel" placeholder="Add another number" value={num} onChange={(e) => setNum(e.target.value)} aria-label="New number" />
                <label className="flex items-center gap-1.5 text-xs text-ink-2"><input type="checkbox" checked={numPrimary} onChange={(e) => setNumPrimary(e.target.checked)} /> Make primary</label>
                <button className="btn !py-2" disabled={!num.trim()}>Add</button>
              </form>
            )}
            {numErr && <p className="mt-1 text-xs text-red-600">{numErr}</p>}

            {Object.keys(l.extra ?? {}).length > 0 && (
              <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-xs">
                {Object.entries(l.extra).map(([k, v]) => <Fragment key={k}><dt className="text-ink-3">{k}</dt><dd className="font-medium">{v}</dd></Fragment>)}
              </dl>
            )}

            <h3 className="mt-5 text-xs font-semibold uppercase tracking-wider text-ink-3">History</h3>
            <div className="mt-2 max-h-48 space-y-1 overflow-y-auto text-xs">
              {d!.events.map((e, i) => (
                <div key={i} className="grid grid-cols-[8.5rem_1fr] gap-2"><span className="text-ink-3">{fmtDateTime(e.at)}</span><span>{eventText(e)} <span className="text-ink-3">· {e.actor}</span></span></div>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
