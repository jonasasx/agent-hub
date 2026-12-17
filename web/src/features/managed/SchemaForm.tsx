/**
 * The settings of a provider of managed machines as a form built from its JSON Schema (Requirement «Площадка управляемых машин»): strings,
 * multi-line strings (`format: "textarea"` or `"x-multiline": true`), numbers with bounds (`minimum`/`maximum`, `integer`), booleans, enums,
 * secret fields (`"x-secret": true`). A stored secret is never sent back: its field is empty with the tag «задано» and the placeholder «Задан,
 * введите новый для замены»; an empty secret field keeps it.
 */
import { useId } from 'react';
import { useT } from '../../i18n';

export type SchemaValues = Record<string, string | boolean>;

interface Prop {
  type?: string;
  title?: string;
  description?: string;
  enum?: unknown[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  format?: string;
  'x-secret'?: boolean;
  'x-multiline'?: boolean;
}

export interface SchemaField {
  key: string;
  label: string;
  hint: string | null;
  kind: 'text' | 'textarea' | 'number' | 'boolean' | 'enum' | 'secret';
  integer: boolean;
  required: boolean;
  options: string[];
  min: number | null;
  max: number | null;
}

/** The fields of an object schema in the order of `properties`; anything that is not an object gives no fields. */
export function schemaFields(schema: Record<string, unknown> | null | undefined): SchemaField[] {
  const props = (schema?.properties ?? {}) as Record<string, Prop>;
  const required = new Set(Array.isArray(schema?.required) ? (schema.required as string[]) : []);
  return Object.entries(props).map(([key, p]) => {
    const kind: SchemaField['kind'] = p['x-secret']
      ? 'secret'
      : Array.isArray(p.enum)
        ? 'enum'
        : p.type === 'boolean'
          ? 'boolean'
          : p.type === 'integer' || p.type === 'number'
            ? 'number'
            : p.format === 'textarea' || p['x-multiline']
              ? 'textarea'
              : 'text';
    return {
      key,
      label: p.title ?? key,
      hint: p.description ?? null,
      kind,
      integer: p.type === 'integer',
      required: required.has(key),
      options: Array.isArray(p.enum) ? p.enum.map(String) : [],
      min: typeof p.minimum === 'number' ? p.minimum : null,
      max: typeof p.maximum === 'number' ? p.maximum : null,
    };
  });
}

/** The values of the form: the stored settings, else the defaults of the schema; secrets always start empty. */
export function initialValues(fields: SchemaField[], schema: Record<string, unknown> | null | undefined, config: Record<string, unknown> = {}): SchemaValues {
  const props = (schema?.properties ?? {}) as Record<string, Prop>;
  const out: SchemaValues = {};
  for (const f of fields) {
    if (f.kind === 'secret') {
      out[f.key] = '';
      continue;
    }
    const v = config[f.key] ?? props[f.key]?.default;
    if (f.kind === 'boolean') out[f.key] = v === true;
    else out[f.key] = v === undefined || v === null ? (f.kind === 'enum' ? (f.options[0] ?? '') : '') : String(v);
  }
  return out;
}

/** Errors by field: a required field left empty (a stored secret counts as filled), a number out of its bounds. */
export function schemaErrors(
  fields: SchemaField[],
  values: SchemaValues,
  secretsSet: string[],
  t: (key: 'managed.form.required' | 'managed.form.number' | 'managed.form.range', p?: Record<string, string | number>) => string,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const f of fields) {
    const v = values[f.key];
    if (f.kind === 'boolean') continue;
    const text = typeof v === 'string' ? v.trim() : '';
    if (!text) {
      if (f.required && !(f.kind === 'secret' && secretsSet.includes(f.key))) errors[f.key] = t('managed.form.required');
      continue;
    }
    if (f.kind !== 'number') continue;
    const n = Number(text);
    if (!Number.isFinite(n) || (f.integer && !Number.isInteger(n))) {
      errors[f.key] = t('managed.form.number');
      continue;
    }
    if ((f.min !== null && n < f.min) || (f.max !== null && n > f.max)) errors[f.key] = t('managed.form.range', { min: f.min ?? '−∞', max: f.max ?? '∞' });
  }
  return errors;
}

/** The settings for the request: numbers as numbers, an empty optional field absent, an empty secret absent (the stored one is kept). */
export function schemaConfig(fields: SchemaField[], values: SchemaValues): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const v = values[f.key];
    if (f.kind === 'boolean') {
      out[f.key] = v === true;
      continue;
    }
    const text = typeof v === 'string' ? v.trim() : '';
    if (!text) continue;
    out[f.key] = f.kind === 'number' ? Number(text) : f.kind === 'textarea' || f.kind === 'secret' ? String(v) : text;
  }
  return out;
}

export function SchemaForm({
  fields,
  values,
  errors,
  secretsSet,
  onChange,
}: {
  fields: SchemaField[];
  values: SchemaValues;
  errors: Record<string, string>;
  secretsSet: string[];
  onChange: (key: string, value: string | boolean) => void;
}) {
  const t = useT();
  const id = useId();
  if (!fields.length) return <p className="hint">{t('managed.form.noSettings')}</p>;
  return (
    <>
      {fields.map(f => {
        const fid = `${id}-${f.key}`;
        const err = errors[f.key];
        const set = f.kind === 'secret' && secretsSet.includes(f.key);
        const hint = [f.hint, set ? t('managed.form.secretKeep') : null].filter(Boolean).join(' ');
        const describedBy = err || hint ? `${fid}-h` : undefined;
        const v = values[f.key];
        if (f.kind === 'boolean')
          return (
            <div key={f.key} className="field">
              <label className="check-row">
                <input type="checkbox" checked={v === true} onChange={e => onChange(f.key, e.target.checked)} aria-describedby={describedBy} />
                {f.label}
              </label>
              {hint && (
                <span className="hint" id={`${fid}-h`}>
                  {hint}
                </span>
              )}
            </div>
          );
        const text = typeof v === 'string' ? v : '';
        const common = { id: fid, className: 'input', 'aria-invalid': !!err || undefined, 'aria-describedby': describedBy, 'aria-required': f.required || undefined };
        return (
          <div key={f.key} className="field">
            <label htmlFor={fid}>
              {f.label}
              {f.required ? ' *' : ''}
              {set && <span className="tag ok">{t('managed.form.secretSet')}</span>}
            </label>
            {f.kind === 'enum' ? (
              <select {...common} value={text} onChange={e => onChange(f.key, e.target.value)}>
                {f.options.map(o => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            ) : f.kind === 'textarea' ? (
              <textarea {...common} rows={4} value={text} onChange={e => onChange(f.key, e.target.value)} />
            ) : (
              <input
                {...common}
                type={f.kind === 'secret' ? 'password' : f.kind === 'number' ? 'number' : 'text'}
                inputMode={f.kind === 'number' ? (f.integer ? 'numeric' : 'decimal') : undefined}
                min={f.min ?? undefined}
                max={f.max ?? undefined}
                autoComplete={f.kind === 'secret' ? 'new-password' : 'off'}
                placeholder={set ? t('managed.form.secretPlaceholder') : undefined}
                value={text}
                onChange={e => onChange(f.key, e.target.value)}
              />
            )}
            {(err || hint) && (
              <span className={err ? 'field-error' : 'hint'} id={`${fid}-h`} role={err ? 'alert' : undefined}>
                {err ?? hint}
              </span>
            )}
          </div>
        );
      })}
    </>
  );
}
