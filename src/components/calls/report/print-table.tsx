'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';

/**
 * True while the browser prints. The table has to be in the page before
 * the browser lays it out, hence flushSync in `beforeprint` (Ctrl+P too).
 */
export function usePrintTable() {
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    const on = () => flushSync(() => setPrinting(true));
    const off = () => setPrinting(false);
    window.addEventListener('beforeprint', on);
    window.addEventListener('afterprint', off);
    return () => {
      window.removeEventListener('beforeprint', on);
      window.removeEventListener('afterprint', off);
    };
  }, []);
  const print = useCallback(() => window.print(), []);
  return { printing, print };
}

interface PrintProps {
  title: string;
  subtitle: string;
  children: ReactNode;
}

export function PrintSheet({ title, subtitle, children }: PrintProps) {
  return (
    <div id="call-report-print">
      <h1>{title}</h1>
      <p>{subtitle}</p>
      {children}
    </div>
  );
}

/**
 * Render it only while `printing`. The dashboard shell is cut to the
 * screen, so it hangs off the body; the rules are in globals.css.
 */
export function PrintTable(props: PrintProps) {
  return createPortal(<PrintSheet {...props} />, document.body);
}
