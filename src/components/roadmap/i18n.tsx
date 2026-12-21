/**
 * English-only stand-ins for the gt-react helpers the ported Roadmap code uses (Chud Code has no
 * translations). The fork's source strings are already English, so each helper returns its input:
 *   <T>text</T>        -> text
 *   <Var>{x}</Var>     -> x
 *   gt`Hi ${{ n: x }}` -> "Hi " + x   (a one-key object stands for a named variable)
 *   msg("text"), m(x)  -> the string itself
 */
import React from 'react';

export function T({ children }: { children?: React.ReactNode }): React.ReactElement {
  return <>{children}</>;
}

export function Var({ children }: { children?: React.ReactNode }): React.ReactElement {
  return <>{children}</>;
}

function interpolationValue(value: unknown): string {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const values = Object.values(value as Record<string, unknown>);
    return values.length > 0 ? String(values[0]) : '';
  }
  return String(value);
}

export function gt(strings: TemplateStringsArray | string, ...values: unknown[]): string {
  if (typeof strings === 'string') return strings;
  let out = strings[0] ?? '';
  for (let i = 0; i < values.length; i += 1) out += interpolationValue(values[i]) + (strings[i + 1] ?? '');
  return out;
}

export function useGT(): typeof gt {
  return gt;
}

export function msg<S extends string>(text: S): S {
  return text;
}

export function m(text: string): string {
  return text;
}

export function useMessages(): typeof m {
  return m;
}

export function useLocale(): string | undefined {
  return undefined;
}
